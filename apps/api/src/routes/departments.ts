import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { RolePreset } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { inDepartments, rehomeOpenTasks } from '../services/departmentMembership.js';
import { authenticate, hasPermission, requirePermission, resolvePermissions, type AuthRequest } from '../middleware/auth.js';
import { emitToOrganization } from '../sse.js';
import { isDepartmentScoped } from '../services/teamScope.js';
import {
  composeDepartmentOverview,
  composeDepartmentWork,
  departmentForPage,
  departmentPeople,
  type DepartmentPerson,
  type PageDepartment,
} from '../services/departmentPage.js';

/**
 * /api/departments — departments as real records (Departments Plan 1).
 *
 * `User.dept` was free text, checked against nothing: the same team sat under
 * "Video & Production" and "Video / Production", a renamed department left its
 * people on the old spelling, and every screen built its list from a different
 * place. Now a department is a row, everybody points at one by id, and a
 * rename happens once.
 *
 * Read by anybody signed in — every picker and filter needs the list. Changed
 * only with `setup.admin`. Never deleted: merged into another, or archived
 * once nobody active is left in it, so history keeps its name.
 *
 * The old text column went in Departments Plan 4: a person's department name is
 * read off this record everywhere, and the API still hands it out as `dept`
 * (services/taskPeople.ts `personOut`) so no screen had to change.
 */
export const departmentsRouter = Router();
departmentsRouter.use(authenticate);

/** Who may be a head: a person whose access is Department head or Management. */
export const HEAD_PRESETS: RolePreset[] = [RolePreset.HEAD, RolePreset.MANAGEMENT];

/**
 * People with Department head access who lead no department.
 *
 * Their team view is not limited yet — teamScope leaves them seeing everybody
 * until they are given a department — so Settings says so, by the same test
 * the routes use.
 */
async function headsLeadingNothing(orgId: string) {
  const [people, led] = await Promise.all([
    prisma.user.findMany({
      where: { organizationId: orgId, active: true, preset: { not: RolePreset.MANAGEMENT } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, preset: true, permissions: true },
    }),
    prisma.department.findMany({
      where: { organizationId: orgId, archivedAt: null, headId: { not: null } },
      select: { headId: true },
    }),
  ]);
  const heads = new Set(led.map((d) => d.headId));
  return people
    .filter(
      (p) =>
        !heads.has(p.id) &&
        isDepartmentScoped({
          userId: p.id,
          organizationId: orgId,
          preset: p.preset,
          permissions: resolvePermissions(p.preset, p.permissions),
          active: true,
        }),
    )
    .map((p) => ({ id: p.id, name: p.name }));
}

const nameSchema = z.string().trim().min(1, 'A department needs a name.').max(60, 'Keep the name under 60 characters.');

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** The org's active departments, in their order, with head and people. */
export async function listDepartments(orgId: string, opts: { includeArchived?: boolean; withPeople?: boolean } = {}) {
  const rows = await prisma.department.findMany({
    where: { organizationId: orgId, ...(opts.includeArchived ? {} : { archivedAt: null }) },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      headId: true,
      sortOrder: true,
      archivedAt: true,
      head: { select: { name: true } },
      members: {
        where: { active: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, designation: true, preset: true },
      },
      // People who also work here, with another department as their main one (Departments Plan 5).
      extraMembers: {
        where: { user: { active: true } },
        orderBy: { user: { name: 'asc' } },
        select: {
          user: { select: { id: true, name: true, designation: true, preset: true, department: { select: { name: true } } } },
        },
      },
    },
  });
  return rows.map((d) => {
    // Everybody in it: main members, then the people who also work here, each
    // saying which department is their main one ("main: Design").
    const also = d.extraMembers
      .map((e) => e.user)
      .filter((u) => !d.members.some((m) => m.id === u.id))
      .map(({ department, ...u }) => ({ ...u, main: false as const, mainDepartment: department?.name ?? null }));
    const people = [...d.members.map((m) => ({ ...m, main: true as const, mainDepartment: d.name })), ...also];
    return {
      id: d.id,
      name: d.name,
      headId: d.headId,
      headName: d.head?.name ?? null,
      sortOrder: d.sortOrder,
      archived: Boolean(d.archivedAt),
      peopleCount: people.length,
      /** Of `peopleCount`, how many work here as an extra. */
      alsoCount: also.length,
      ...(opts.withPeople ? { people } : {}),
    };
  });
}

/** Another department already called this, ignoring case — archived ones included. */
async function nameTaken(orgId: string, name: string, exceptId?: string) {
  return prisma.department.findFirst({
    where: { organizationId: orgId, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true, name: true, archivedAt: true },
  });
}

const takenMessage = (t: { name: string; archivedAt: Date | null }) =>
  t.archivedAt
    ? `There is already an archived department called "${t.name}". Restore it instead.`
    : `There is already a department called "${t.name}".`;

/** A department of this org, or null. */
const findDepartment = (orgId: string, id: string) =>
  prisma.department.findFirst({ where: { id, organizationId: orgId } });

/**
 * Move people's MAIN department. Their department's name is read from its
 * record. Somebody who had the new one as an extra loses that extra — the main
 * department is never one of the extras too (Departments Plan 5).
 */
async function moveInto(tx: Tx, orgId: string, where: { id?: { in: string[] }; departmentId?: string }, to: { id: string; name: string }) {
  const r = await tx.user.updateMany({
    where: { organizationId: orgId, ...where },
    data: { departmentId: to.id },
  });
  await tx.userDepartment.deleteMany({ where: { departmentId: to.id, user: { organizationId: orgId, departmentId: to.id } } });
  return r;
}

const log = (orgId: string, actorId: string, departmentId: string, verb: string, payload: Record<string, unknown>) =>
  prisma.activity.create({
    data: { organizationId: orgId, entityType: 'Department', entityId: departmentId, actorId, verb, payload: payload as never },
  });

const changed = (orgId: string) => emitToOrganization(orgId, 'member:changed', { departments: true });

/**
 * GET /api/departments — the active departments, in order.
 * `?includeArchived=1` (setup.admin) adds the archived ones; `?withPeople=1`
 * adds who is in each, and the people in none.
 */
departmentsRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const includeArchived = req.query.includeArchived === '1';
    if (includeArchived && !hasPermission(req.user!, 'setup.admin')) {
      res.status(403).json({ success: false, error: 'Only an admin can see archived departments.' });
      return;
    }
    const withPeople = req.query.withPeople === '1';
    const [departments, unplaced, leadingNothing] = await Promise.all([
      listDepartments(orgId, { includeArchived, withPeople }),
      withPeople
        ? prisma.user.findMany({
            where: { organizationId: orgId, active: true, departmentId: null },
            orderBy: { name: 'asc' },
            select: { id: true, name: true, designation: true, preset: true },
          })
        : Promise.resolve(null),
      withPeople ? headsLeadingNothing(orgId) : Promise.resolve(null),
    ]);
    res.json({
      success: true,
      departments,
      ...(unplaced ? { unplaced } : {}),
      ...(leadingNothing ? { headsLeadingNothing: leadingNothing } : {}),
    });
  } catch (e) {
    next(e);
  }
});

// ── My Department (Department head page plan) ───────────────────────────────
//
// The head's page for one department. Each route answers only for the
// department's head or Management (`departmentForPage`), and its people are
// narrowed by the caller's team scope on top of that. The page's other tabs
// reuse the calendar, allocation and asset routes as they are.

/** Runs a department page compute for an allowed caller, or answers why not. */
function pageRoute(
  compute: (req: AuthRequest, department: PageDepartment, people: DepartmentPerson[]) => Promise<object>,
) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const allowed = await departmentForPage(req.user!, String(req.params.id));
      if ('error' in allowed) {
        res.status(allowed.status).json({ success: false, error: allowed.error });
        return;
      }
      const people = await departmentPeople(req.user!, allowed.department.id);
      res.json({ success: true, ...(await compute(req, allowed.department, people)) });
    } catch (e) {
      next(e);
    }
  };
}

/** GET /api/departments/:id/overview — the header, the People tab, and the team's gear. */
departmentsRouter.get(
  '/:id/overview',
  pageRoute((req, department, people) => composeDepartmentOverview(req.user!.organizationId, department, people)),
);

/** GET /api/departments/:id/work — client work by client then retainer or project, and internal projects. */
departmentsRouter.get(
  '/:id/work',
  pageRoute((req, department, people) => composeDepartmentWork(req.user!.organizationId, department, people)),
);

/** POST /api/departments — add one, at the end of the list. */
departmentsRouter.post('/', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ name: nameSchema }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const { name } = parsed.data;
    const taken = await nameTaken(orgId, name);
    if (taken) {
      res.status(409).json({ success: false, error: takenMessage(taken) });
      return;
    }
    const last = await prisma.department.findFirst({
      where: { organizationId: orgId },
      orderBy: { sortOrder: 'desc' },
      select: { sortOrder: true },
    });
    const created = await prisma.department.create({
      data: { organizationId: orgId, name, sortOrder: (last?.sortOrder ?? -1) + 1 },
    });
    await log(orgId, req.user!.userId, created.id, 'department_created', { name });
    changed(orgId);
    res.status(201).json({ success: true, department: { id: created.id, name: created.name } });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/departments/move-people — put people in a department. Declared
 * before the `/:id` routes so "move-people" is never read as an id.
 */
departmentsRouter.post('/move-people', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({ userIds: z.array(z.string().min(1)).min(1, 'Choose at least one person.').max(200), departmentId: z.string().min(1) })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const { userIds, departmentId } = parsed.data;
    const to = await findDepartment(orgId, departmentId);
    if (!to || to.archivedAt) {
      res.status(400).json({ success: false, error: to ? `${to.name} is archived. Restore it first.` : 'No such department.' });
      return;
    }
    const people = await prisma.user.findMany({
      where: { organizationId: orgId, id: { in: userIds } },
      select: { id: true, departmentId: true },
    });
    if (people.length !== new Set(userIds).size) {
      res.status(400).json({ success: false, error: 'Somebody in that list is not in this organisation.' });
      return;
    }
    const moving = people.filter((p) => p.departmentId !== to.id).map((p) => p.id);
    if (moving.length) {
      await prisma.$transaction((tx) => moveInto(tx, orgId, { id: { in: moving } }, to));
      // Their open tasks on the department they left follow them.
      await rehomeOpenTasks(prisma, orgId, moving);
      await log(orgId, req.user!.userId, to.id, 'department_people_moved', { name: to.name, userIds: moving });
      changed(orgId);
    }
    res.json({ success: true, moved: moving.length });
  } catch (e) {
    next(e);
  }
});

/** PATCH /api/departments/:id — rename, change the head, or move it in the order. */
departmentsRouter.patch('/:id', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        name: nameSchema.optional(),
        headId: z.string().min(1).nullable().optional(),
        sortOrder: z.number().int().min(0).max(10_000).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const dept = await findDepartment(orgId, String(req.params.id));
    if (!dept) {
      res.status(404).json({ success: false, error: 'No such department.' });
      return;
    }
    const { name, headId, sortOrder } = parsed.data;

    if (name !== undefined && name !== dept.name) {
      const taken = await nameTaken(orgId, name, dept.id);
      if (taken) {
        res.status(409).json({ success: false, error: takenMessage(taken) });
        return;
      }
    }
    if (headId) {
      const head = await prisma.user.findFirst({
        where: { id: headId, organizationId: orgId },
        select: { name: true, active: true, preset: true },
      });
      if (!head || !head.active) {
        res.status(400).json({ success: false, error: 'A head has to be somebody active in this organisation.' });
        return;
      }
      if (!HEAD_PRESETS.includes(head.preset)) {
        res.status(400).json({
          success: false,
          error: `${head.name} does not have Department head access. Give it to them in Team → Access first.`,
        });
        return;
      }
    }

    const renamed = name !== undefined && name !== dept.name;
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.department.update({
        where: { id: dept.id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(headId !== undefined ? { headId } : {}),
          ...(sortOrder !== undefined ? { sortOrder } : {}),
        },
      });
      // A rename shows everywhere by itself: every screen reads the name off this record.
      return row;
    });

    if (renamed) await log(orgId, req.user!.userId, dept.id, 'department_renamed', { from: dept.name, to: name });
    if (headId !== undefined && headId !== dept.headId) {
      await log(orgId, req.user!.userId, dept.id, 'department_head_changed', { name: updated.name, headFrom: dept.headId, headTo: headId });
    }
    if (sortOrder !== undefined && sortOrder !== dept.sortOrder) {
      await log(orgId, req.user!.userId, dept.id, 'department_reordered', { name: updated.name, from: dept.sortOrder, to: sortOrder });
    }
    changed(orgId);
    res.json({ success: true, department: { id: updated.id, name: updated.name, headId: updated.headId, sortOrder: updated.sortOrder } });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/departments/:id/merge { intoId } — everybody in this department
 * moves into another, in one go, and this one is archived.
 */
departmentsRouter.post('/:id/merge', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ intoId: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Choose the department to merge into.' });
      return;
    }
    const orgId = req.user!.organizationId;
    const [from, into] = await Promise.all([
      findDepartment(orgId, String(req.params.id)),
      findDepartment(orgId, parsed.data.intoId),
    ]);
    if (!from || !into) {
      res.status(404).json({ success: false, error: 'No such department.' });
      return;
    }
    if (from.id === into.id) {
      res.status(400).json({ success: false, error: 'A department cannot be merged into itself.' });
      return;
    }
    if (into.archivedAt) {
      res.status(400).json({ success: false, error: `${into.name} is archived. Restore it first, or merge into another.` });
      return;
    }
    // Everybody, active or not: an old account still belongs somewhere real.
    const { moved, alsoMoved, tasksMoved } = await prisma.$transaction(async (tx) => {
      const r = await moveInto(tx, orgId, { departmentId: from.id }, into);
      /*
       * "Also works in" (Departments Plan 5): an extra in the old department
       * becomes an extra in the new one — unless the new one is already that
       * person's main department or one of their extras, when it simply goes.
       */
      await tx.userDepartment.deleteMany({
        where: {
          departmentId: from.id,
          user: { organizationId: orgId, OR: [{ departmentId: into.id }, { extraDepartments: { some: { departmentId: into.id } } }] },
        },
      });
      const extras = await tx.userDepartment.updateMany({ where: { departmentId: from.id }, data: { departmentId: into.id } });
      // And its tasks are for the new department now.
      const tasks = await tx.task.updateMany({ where: { organizationId: orgId, departmentId: from.id }, data: { departmentId: into.id } });
      await tx.department.update({ where: { id: from.id }, data: { archivedAt: from.archivedAt ?? new Date(), headId: null } });
      return { moved: r.count, alsoMoved: extras.count, tasksMoved: tasks.count };
    });
    await log(orgId, req.user!.userId, from.id, 'department_merged', {
      name: from.name,
      into: into.name,
      intoId: into.id,
      moved,
      alsoMoved,
      tasksMoved,
    });
    changed(orgId);
    res.json({ success: true, moved, alsoMoved, tasksMoved });
  } catch (e) {
    next(e);
  }
});

/** POST /api/departments/:id/archive — only once nobody active is in it. */
departmentsRouter.post('/:id/archive', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const dept = await findDepartment(orgId, String(req.params.id));
    if (!dept) {
      res.status(404).json({ success: false, error: 'No such department.' });
      return;
    }
    // Main members and the people who also work here (Departments Plan 5). Its
    // tasks keep it, and show it as "(archived)".
    const people = await prisma.user.count({ where: { organizationId: orgId, active: true, ...inDepartments([dept.id]) } });
    if (people > 0) {
      res.status(409).json({
        success: false,
        error: `Move its ${people} ${people === 1 ? 'person' : 'people'} first (or take it off their "Also works in"), or merge it.`,
        code: 'HAS_PEOPLE',
      });
      return;
    }
    if (!dept.archivedAt) {
      await prisma.department.update({ where: { id: dept.id }, data: { archivedAt: new Date() } });
      await log(orgId, req.user!.userId, dept.id, 'department_archived', { name: dept.name });
      changed(orgId);
    }
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});

/** POST /api/departments/:id/restore — back into the pickers. */
departmentsRouter.post('/:id/restore', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const dept = await findDepartment(orgId, String(req.params.id));
    if (!dept) {
      res.status(404).json({ success: false, error: 'No such department.' });
      return;
    }
    if (dept.archivedAt) {
      await prisma.department.update({ where: { id: dept.id }, data: { archivedAt: null } });
      await log(orgId, req.user!.userId, dept.id, 'department_restored', { name: dept.name });
      changed(orgId);
    }
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});

/**
 * The department a person is being put in, checked: this organisation's, and
 * not archived. For the invite and edit routes.
 */
export async function departmentFor(orgId: string, departmentId: string) {
  const d = await prisma.department.findFirst({
    where: { id: departmentId, organizationId: orgId },
    select: { id: true, name: true, archivedAt: true },
  });
  if (!d) return { error: 'Choose one of this organisation’s departments.' } as const;
  if (d.archivedAt) return { error: `${d.name} is archived. Choose another department.` } as const;
  return { department: { id: d.id, name: d.name } } as const;
}
