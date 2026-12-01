import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/**
 * Who is in which department, and which department a task is for
 * (Departments Plan 5).
 *
 * A person has one MAIN department (`User.departmentId`, which everything that
 * read it before still reads) and may also work in others ("Also works in",
 * the `UserDepartment` rows). A person is IN a department when it is either.
 *
 * Two kinds of question, never mixed:
 *   - a person question ("who is in Video?") asks `inDepartments` here;
 *   - a task question ("Video's work") reads `Task.departmentId`.
 *
 * This file is the one place the person rule is written, so no route hand-
 * writes the OR.
 */

/** A department choice the task's people can't have. `status` is what the error handler answers with. */
export class TaskDepartmentError extends Error {
  status = 400;
}

/** People in any of these departments, as their main one or an extra. */
export const inDepartments = (ids: string[]): Prisma.UserWhereInput => ({
  OR: [{ departmentId: { in: ids } }, { extraDepartments: { some: { departmentId: { in: ids } } } }],
});

/** Select this on a user to call `departmentIdsOf` on it. */
export const DEPARTMENT_IDS_SELECT = {
  departmentId: true,
  extraDepartments: { select: { departmentId: true } },
} satisfies Prisma.UserSelect;

type WithDepartments = { departmentId: string | null; extraDepartments?: { departmentId: string }[] | null };

/** Every department a person is in, the main one first. */
export function departmentIdsOf(user: WithDepartments): string[] {
  const out: string[] = [];
  if (user.departmentId) out.push(user.departmentId);
  for (const e of user.extraDepartments ?? []) if (!out.includes(e.departmentId)) out.push(e.departmentId);
  return out;
}

/** Whether a person is in this department, as main or extra. */
export const isInDepartment = (user: WithDepartments, departmentId: string): boolean =>
  departmentIdsOf(user).includes(departmentId);

/** The client or a transaction inside it. */
type Db = Pick<typeof prisma, 'user'>;

/**
 * The departments a task's people are in between them, for its Department
 * choice: the lead's main department first, then the rest in the order the
 * people come. Archived departments are not offered.
 */
export async function departmentChoicesFor(db: Db, organizationId: string, peopleIds: string[]): Promise<string[]> {
  if (peopleIds.length === 0) return [];
  const users = await db.user.findMany({
    where: { organizationId, id: { in: peopleIds } },
    select: {
      id: true,
      departmentId: true,
      department: { select: { archivedAt: true } },
      extraDepartments: { select: { departmentId: true, department: { select: { archivedAt: true } } } },
    },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const out: string[] = [];
  for (const id of peopleIds) {
    const u = byId.get(id);
    if (!u) continue;
    if (u.departmentId && !u.department?.archivedAt && !out.includes(u.departmentId)) out.push(u.departmentId);
  }
  for (const id of peopleIds) {
    for (const e of byId.get(id)?.extraDepartments ?? []) {
      if (!e.department.archivedAt && !out.includes(e.departmentId)) out.push(e.departmentId);
    }
  }
  return out;
}

/**
 * Which department a task is for (decision 3).
 *
 *   - `chosen` given: it must be one of the people's departments (or the one
 *     the task already has), else 400. Null is only allowed when the people
 *     have no department.
 *   - Not given, `keep` given (a reassign): the task keeps its department when
 *     the new people are still in it.
 *   - Otherwise: the people's one department; with several, the lead's main
 *     one (the form starts there too, and everything that makes tasks without
 *     a form — repeat copies aside, which copy theirs — lands there); with
 *     none, no department.
 */
export async function resolveTaskDepartment(
  db: Db,
  organizationId: string,
  peopleIds: string[],
  { chosen, keep }: { chosen?: string | null; keep?: string | null } = {},
): Promise<string | null> {
  const choices = await departmentChoicesFor(db, organizationId, peopleIds);
  if (chosen !== undefined) {
    if (chosen === null) {
      if (choices.length === 0) return null;
      throw new TaskDepartmentError('Choose which department this task is for.');
    }
    if (choices.includes(chosen) || chosen === keep) return chosen;
    throw new TaskDepartmentError("That department isn't one the people on this task work in.");
  }
  if (keep && choices.includes(keep)) return keep;
  return choices[0] ?? null;
}

/** A task still being worked on. Done and cancelled tasks keep the department they were done for. */
export const OPEN_TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'ON_HOLD'] as const;

/**
 * After people's departments change (Edit person, Move people): their open
 * tasks whose department nobody on the task is in any more follow the lead's
 * main department — or, if the lead has none, the next person's.
 *
 * A task tagged with a helper's department stays while that helper is still
 * in it, and a person who keeps the old department under "Also works in"
 * keeps their tasks there. Done and cancelled tasks never move, so past
 * months' figures stay true (the user's call, 2026-12-01).
 *
 * Returns how many tasks moved.
 */
export async function rehomeOpenTasks(db: Pick<typeof prisma, 'task'>, organizationId: string, userIds: string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const tasks = await db.task.findMany({
    where: { organizationId, deletedAt: null, status: { in: [...OPEN_TASK_STATUSES] }, assignees: { some: { userId: { in: userIds } } } },
    select: {
      id: true,
      departmentId: true,
      assigneeId: true,
      assignees: { select: { user: { select: { id: true, ...DEPARTMENT_IDS_SELECT } } } },
    },
  });
  const moves = new Map<string, string[]>();
  for (const t of tasks) {
    const people = t.assignees.map((a) => a.user).sort((a, b) => Number(b.id === t.assigneeId) - Number(a.id === t.assigneeId));
    if (t.departmentId && people.some((p) => isInDepartment(p, t.departmentId!))) continue;
    const to = people.find((p) => p.departmentId)?.departmentId;
    if (!to || to === t.departmentId) continue;
    moves.set(to, [...(moves.get(to) ?? []), t.id]);
  }
  let moved = 0;
  for (const [departmentId, ids] of moves) {
    moved += (await db.task.updateMany({ where: { organizationId, id: { in: ids } }, data: { departmentId } })).count;
  }
  return moved;
}
