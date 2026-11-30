/**
 * What every task payload carries about its people (and its repeat) — one
 * include, shared by the task routes, the retainer and internal-project
 * screens, and the repeat job, so a copy the job makes comes back in the same
 * shape as one a person made.
 */

/**
 * The people on a task, in one shape wherever a task is read.
 *
 * `assignee` is the lead and `assignees` is everybody, the lead included, so a
 * caller can render "Janani +2" without joining two lists itself.
 *
 * `assignedBy` and `creator` are two different people asked two different
 * questions: who wanted this done, and who typed it in. They are usually the
 * same, which is why one column pretended to be both for so long — but a
 * manager writing up what a Head asked for in a meeting is exactly the case
 * the product exists to record, and it was the one it got wrong.
 */
/**
 * A person's department, read from its record (Departments Plan 4). The
 * free-text `User.dept` column is gone; `personOut` puts the name back under
 * the same field, so every screen and Zen read it as before.
 */
export const DEPT_NAME = { department: { select: { name: true } } } as const;

type HasDepartment = { department?: { name: string } | null };
type PersonOut<T extends HasDepartment> = Omit<T, 'department'> & { dept: string };

/** A person as the API hands one out: `dept` is the department's name, '' for none. */
export function personOut<T extends HasDepartment>(person: T): PersonOut<T>;
export function personOut<T extends HasDepartment>(person: T | null): PersonOut<T> | null;
export function personOut<T extends HasDepartment>(person: T | null): PersonOut<T> | null {
  if (!person) return null;
  const { department, ...rest } = person;
  return { ...rest, dept: department?.name ?? '' };
}

export const TASK_PEOPLE = {
  assignee: { select: { id: true, name: true, designation: true, ...DEPT_NAME } },
  assignedBy: { select: { id: true, name: true, designation: true } },
  creator: { select: { id: true, name: true, designation: true } },
  reviewer: { select: { id: true, name: true, designation: true } },
  assignees: {
    orderBy: { assignedAt: 'asc' as const },
    select: { user: { select: { id: true, name: true, designation: true, ...DEPT_NAME } } },
  },
  /*
   * The repeat, when the task is a copy in one: the rule and whether it has
   * stopped. Every list carries it for the small repeat mark; the screens that
   * open a task also get `nextDue` (see `withRepeatNext`).
   */
  repeat: {
    select: { id: true, frequency: true, weekday: true, dayOfMonth: true, stoppedAt: true, stoppedReason: true },
  },
  /*
   * Which department the task is for (Departments Plan 5) — kept when the
   * department is archived, and shown as "Video (archived)".
   */
  department: { select: { id: true, name: true, archivedAt: true } },
} as const;
