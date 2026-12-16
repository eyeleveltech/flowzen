import { TASK_PEOPLE, personOut } from '../services/taskPeople.js';
import { taskHasClient, waitingOnShown } from '../services/taskWaiting.js';
import { createTaskRecord } from '../services/taskCreate.js';
import { resolveTaskDepartment } from '../services/departmentMembership.js';
import { deliverableRefusal } from '../services/deliverables.js';
import { dayOf, ruleFromDueDate, withRepeatNext } from '../services/taskRepeat.js';
import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { authenticate, requirePermission, hasPermission, type AuthRequest } from '../middleware/auth.js';
import { addDays, dayMinutesOf, formatWorkingMinutes, heldMinutesOn, loadWorkCalendar, taskWorkingTime } from '../utils/workCalendar.js';
import { cachedTaskTypeMedians, taskTypeGroupKey } from '../utils/taskTypeMedian.js';
import { dayStartUtc } from '../utils/zonedTime.js';
import { ttlCache } from '../utils/ttlCache.js';
import { defaultProjectId } from '../services/retainerProjects.js';
import { TaskStatus, TaskWorkType, WaitingOn, Priority, TaskType, RepeatFrequency, type Prisma } from '@prisma/client';
import { TASK_TYPE_LABEL } from '../services/taskTypes.js';

import { parsePagination } from '../utils/query.js';
import { toCsv } from '../utils/csv.js';
import { sendCsv } from '../utils/csvResponse.js';
import { taskInScope } from '../services/teamScope.js';
/*
 * Changing a task goes through taskChangeableWhere, not taskInScope (security
 * fixes plan, H2): taskInScope narrows only a department Head, so for anybody
 * else every task in the organisation was in reach — renamed, closed, held,
 * taken over and deleted by id. Out of reach now reads "Task not found".
 */
import { changeableTaskIds, taskChangeableWhere, taskReadableWhere } from '../services/taskAccess.js';
import { findOpenTwin, twinDay, twinStatus } from '../services/taskDuplicates.js';
import { pushTaskAssigned, pushTaskEdited, pushTaskFinished } from '../services/push.js';
import { clearFocusOff, clearFocusOn, ENDS_FOCUS, focusRefusal } from '../services/taskFocus.js';
import { NO_PROJECT_WHERE } from '../services/internalWork.js';
import { recordFollowUpDone } from '../services/followUpTask.js';
import { studioToday } from '../services/salesFollowUp.js';
import { moneyClock, orgToday } from '../utils/moneyDates.js';
import { codeWord, TASK_STATUS_WORD, WORK_TYPE_WORD } from '../utils/codeWords.js';

export const tasksRouter = Router();

export { TASK_PEOPLE } from '../services/taskPeople.js';

/**
 * Flattens the join rows, so the wire carries people rather than link records.
 *
 * `Omit` in the return type is load-bearing: a plain spread keeps the source's
 * `assignees` type, so the flattened array still looked like `{ user }[]` to
 * every caller and the CSV column reading `a.name` failed to compile.
 */
export type TaskPerson = { id: string; name: string; designation: string | null; dept?: string };
type TaskPersonRow = { id: string; name: string; designation: string | null; department?: { name: string } | null };

/*
 * The lead and everybody on it go out with `dept` — the department's name,
 * read from its record now the text column is gone (Departments Plan 4).
 */
export function withPeople<T extends { assignees: { user: TaskPersonRow }[]; assignee?: TaskPersonRow | null }>(task: T) {
  return {
    ...task,
    ...('assignee' in task ? { assignee: personOut(task.assignee ?? null) } : {}),
    assignees: task.assignees.map((a) => personOut(a.user)),
  } as Omit<T, 'assignees' | 'assignee'> & {
    assignee: TaskPerson | null;
    assignees: TaskPerson[];
  };
}



tasksRouter.use(authenticate);

// ── 1. Personal Daily Cockpit Tasks (/api/tasks/my) ─────────────────────────

/*
 * ─── My Work's rows ─────────────────────────────────────────────────────────
 *
 * Finished work is the last 14 days (Perf Plan 2, decision 1). The query read
 * every task this person had ever finished, on every load, to show the few
 * done this week; a few months in that was most of the payload. Older work is
 * one click away, 50 at a time (GET /tasks/my/done).
 */
const MY_DONE_DAYS = 14;
const MY_DONE_PAGE = 50;

/** What a My Work row reads of its relations — names, not whole client rows. */
const MY_TASK_INCLUDE = {
  monthCard: {
    select: { month: true, retainerId: true, retainer: { select: { company: { select: { name: true } } } } },
  },
  project: { select: { name: true, company: { select: { name: true } } } },
  // An internal task has no client to be labelled by, so without this
  // every one of them reads as nothing at all on this screen.
  internalProject: { select: { id: true, name: true } },
  // A follow-up hangs off the client directly — no project, no month —
  // and read as "Internal" until this was included.
  company: { select: { name: true } },
  ...TASK_PEOPLE,
} satisfies Prisma.TaskInclude;
type MyTaskRow = Prisma.TaskGetPayload<{ include: typeof MY_TASK_INCLUDE }>;

/** The studio's day, as My Work buckets it. */
async function myWorkDay(orgId: string, now: Date) {
  // The studio's day, not the server's UTC one: between midnight and 05:30
  // IST the UTC date is still yesterday, which put yesterday's work in
  // "Due today" and coloured it late.
  const { timezone } = await moneyClock(orgId);
  const todayStr = orgToday(timezone, now);
  // "Done this week" is since Monday, as My Department counts it.
  const weekday = (new Date(`${todayStr}T00:00:00Z`).getUTCDay() + 6) % 7;
  const mondayStr = new Date(Date.parse(`${todayStr}T00:00:00Z`) - weekday * 86_400_000).toISOString().slice(0, 10);
  return {
    now,
    timezone,
    todayStr,
    mondayStr,
    endOfWeek: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
    /** Where the Done group starts: the studio's midnight, 13 days before today. */
    doneSince: dayStartUtc(addDays(todayStr, -(MY_DONE_DAYS - 1)), timezone),
  };
}

/*
 * Brief §8/§11.4: "Elapsed is shown against the median for that task type" —
 * same grouping the TASK_AGING alert rule uses, computed once for every task
 * type these buckets touch. Held ten minutes per studio (Perf Plan 2).
 */
const myWorkMeasures = (orgId: string) =>
  Promise.all([cachedTaskTypeMedians(orgId), loadWorkCalendar(orgId)]).then(([medianByGroup, calendar]) => ({
    medianByGroup,
    calendar,
  }));

/** The day, and the figures every My Work row is measured against. */
type MyWorkClock = Awaited<ReturnType<typeof myWorkDay>> & Awaited<ReturnType<typeof myWorkMeasures>>;

/** One task, as a My Work row. */
function formatMyTask(t: MyTaskRow, clock: MyWorkClock) {
  const { now, timezone, todayStr, mondayStr, endOfWeek, medianByGroup, calendar } = clock;
  const clientName =
    t.monthCard?.retainer.company.name || t.project?.company.name || t.company?.name || 'Internal';
  const workingHours = taskWorkingTime(calendar, t, now);
  const typeMedianMinutes = medianByGroup.get(taskTypeGroupKey(t)) ?? null;

  const dueStr = new Date(t.dueDate).toISOString().slice(0, 10);
  // On hold is never overdue (services/internalWork.ts isLate): a held
  // task past its date sits with today's, where its hold is shown.
  const held = t.status === 'ON_HOLD';
  const isOverdue = t.status !== 'DONE' && !held && dueStr < todayStr;
  const isToday = t.status !== 'DONE' && (dueStr === todayStr || (held && dueStr < todayStr));
  const isThisWeek = t.status !== 'DONE' && !isOverdue && !isToday && new Date(t.dueDate) <= endOfWeek;
  const isDone = t.status === 'DONE';
  const doneThisWeek = isDone && t.completedAt != null && orgToday(timezone, t.completedAt) >= mondayStr;
  // Anything open and due beyond the 7-day window still needs a bucket —
  // a retainer's template tasks are created a month out, and a task that
  // fits none of overdue/today/thisWeek/done was silently disappearing
  // from the one screen ~25 people rely on to see their work.
  const isLater = !isOverdue && !isToday && !isThisWeek && !isDone;

  return {
    id: t.id,
    title: t.title,
    workType: t.workType,
    workId: t.workId,
    status: t.status,
    priority: t.priority,
    // An old client hold on a task with no client shows as plain On hold (QA19, F06).
    waitingOn: waitingOnShown(t),
    /** Whether "Waiting on the client" can be offered when it goes on hold. */
    hasClient: taskHasClient(t),
    waitingSince: t.waitingSince,
    waitingTotalMinutes: t.waitingTotalMinutes,
    dueDate: t.dueDate,
    dueTime: t.dueTime,
    assignedAt: t.assignedAt,
    completedAt: t.completedAt,
    reopenCount: t.reopenCount,
    notes: t.notes,
    /*
     * The people, and the piece of work.
     *
     * `TASK_PEOPLE` has been in this query's include since multi-assignee
     * landed, and every one of those rows was dropped on the floor right
     * here — the screen asked the database for who else is on a task and
     * who handed it over, and then returned none of it. So the one screen
     * ~25 people open every day was the only place a task could not say.
     *
     * Same field names as every other task endpoint, so the shared drawer
     * reads this without a translation layer.
     */
    taskType: t.taskType,
    assignee: personOut(t.assignee),
    assignees: t.assignees.map((a) => personOut(a.user)),
    assignedBy: t.assignedBy,
    creator: t.creator,
    reviewer: t.reviewer,
    // Which department it is for (Departments Plan 5).
    department: t.department,
    // The retainer deliverable it counts towards, and how many (retainer health plan).
    deliverableId: t.deliverableId,
    deliverableQty: t.deliverableQty,
    monthCardId: t.monthCardId,
    clientName,
    // Which job it hangs off. A month card's task never has a project and
    // a project's task never has a month card, so exactly one of these is
    // ever set. Formatted on the web, the way the retainer screen already
    // does it — "2026-09" is a key, not a label.
    monthCardMonth: t.monthCard?.month ?? null,
    projectName: t.project?.name ?? t.internalProject?.name ?? null,
    // The drawer reads this to show what the task is already filed under.
    // Without it, opening a filed task would show "Not part of anything"
    // and saving would clear it. (workType is already above.)
    internalProjectId: t.internalProjectId,
    internalProjectName: t.internalProject?.name ?? null,
    // What the drawer's edit form moves it between: the retainer's pieces of
    // work, and (on an internal task) the client it is about.
    retainerId: t.monthCard?.retainerId ?? null,
    retainerProjectId: t.retainerProjectId,
    companyId: t.companyId,
    workingHoursText: workingHours.formatted,
    workingMinutes: workingHours.totalMinutes,
    typeMedianMinutes,
    typeMedianText: typeMedianMinutes != null ? formatWorkingMinutes(typeMedianMinutes, dayMinutesOf(calendar)) : null,
    // The repeat, if it is a copy in one; `nextDue` is added below.
    repeat: t.repeat,
    isOverdue,
    isToday,
    isThisWeek,
    isLater,
    isDone,
    doneThisWeek,
  };
}

tasksRouter.get('/my', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;

    const day = await myWorkDay(orgId, new Date());
    const mine = {
      organizationId: orgId,
      // Every task this person is on, not only the ones they lead. Three
      // people sharing a task are three people who have to do something
      // about it, and My Work showing it to one of them is how the other two
      // find out too late.
      assignees: { some: { userId } },
      deletedAt: null,
    } satisfies Prisma.TaskWhereInput;

    const [allMyTasks, olderDone, measures] = await Promise.all([
      prisma.task.findMany({
        where: {
          ...mine,
          // Cancelled work isn't "done", but it doesn't belong in any of this
          // screen's buckets either — it's not pending and it wasn't finished.
          status: { not: TaskStatus.CANCELLED },
          // Finished work: the last 14 days. "Show older" pages back.
          OR: [{ status: { not: TaskStatus.DONE } }, { completedAt: { gte: day.doneSince } }],
        },
        // The id last, so tasks made in the same moment keep one order load to load.
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
        include: MY_TASK_INCLUDE,
      }),
      // Whether there is anything for "Show older" to show.
      prisma.task.findFirst({
        where: { ...mine, status: TaskStatus.DONE, completedAt: { lt: day.doneSince } },
        select: { id: true },
      }),
      // Alongside the tasks rather than before them: a cold median is the slow part.
      myWorkMeasures(orgId),
    ]);
    const clock: MyWorkClock = { ...day, ...measures };
    const { calendar } = clock;

    const formattedTasks = allMyTasks.map((t) => formatMyTask(t, clock));

    /*
     * The order this person has arranged their own desk into.
     *
     * Read off their own assignee rows — not the task, since three people on
     * one task each have their own order. A separate query because Prisma
     * cannot include the same relation twice, and TASK_PEOPLE already takes
     * `assignees` for the list of names.
     */
    const places = await prisma.taskAssignee.findMany({
      where: { userId, taskId: { in: allMyTasks.map((t) => t.id) } },
      select: { taskId: true, sortOrder: true, boardOrder: true },
    });
    const placeOf = new Map(places.map((p) => [p.taskId, p]));
    const placed = (await withRepeatNext(orgId, formattedTasks)).map((t) => ({
      ...t,
      sortOrder: placeOf.get(t.id)?.sortOrder ?? null,
      // Its place in its column on the Workboard, which reads this same list.
      boardOrder: placeOf.get(t.id)?.boardOrder ?? null,
    }));

    /*
     * Arranged tasks in the order given; anything not yet arranged FIRST.
     *
     * First, not last: a task that arrives after somebody has put their day in
     * order is new work, and filing it under the list they already arranged is
     * how it goes unseen until it is late. Among themselves the unarranged
     * keep the query's order — due date, then newest — because the sort is
     * stable and they compare equal.
     */
    const inTheirOrder = <T extends { sortOrder: number | null }>(list: T[]): T[] =>
      [...list].sort((a, b) => {
        if (a.sortOrder == null && b.sortOrder == null) return 0;
        if (a.sortOrder == null) return -1;
        if (b.sortOrder == null) return 1;
        return a.sortOrder - b.sortOrder;
      });

    const today = inTheirOrder(placed.filter((t) => t.isToday));
    const overdue = inTheirOrder(placed.filter((t) => t.isOverdue));
    const thisWeek = inTheirOrder(placed.filter((t) => t.isThisWeek));
    const later = inTheirOrder(placed.filter((t) => t.isLater));
    // History, not a plan: the last 14 days, newest finished first — the
    // order "Show older" carries on in.
    const completed = placed
      .filter((t) => t.isDone)
      .sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));

    res.json({
      success: true,
      counts: {
        today: today.length,
        overdue: overdue.length,
        thisWeek: thisWeek.length,
        later: later.length,
        completed: completed.length,
      },
      tasks: {
        today,
        overdue,
        thisWeek,
        later,
        completed,
      },
      // One working day in minutes — what My Work's Elapsed filter counts a "day" as.
      dayMinutes: dayMinutesOf(calendar),
      // Finished work before the last 14 days, for "Show older".
      doneDays: MY_DONE_DAYS,
      hasOlderDone: olderDone != null,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/tasks/my/last-choices — what this person picked on the last task
 * they wrote down themselves (Ease Plan 1, decision 2): its type of work and
 * what it belongs to, so the next new-task form, and the quick add on My Work,
 * start from there.
 *
 * Worked out from the tasks themselves — no column remembers it:
 *   - only tasks this person created by hand: not a repeat's later copies
 *     (they carry the first one's creator), not the scanner's follow-ups
 *     (made under the deal owner's name), not deleted;
 *   - what it belongs to comes back only while the pickers still offer it
 *     (GET /tasks/targets); a closed job or project gives the type alone.
 *
 * Same gate as /tasks/targets. `today` is the studio's day, for the quick add.
 */
tasksRouter.get('/my/last-choices', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const today = await studioToday(orgId);

    const recent = await prisma.task.findMany({
      where: {
        organizationId: orgId,
        createdById: userId,
        deletedAt: null,
        // The scanner's follow-ups carry their key here; a person's own tasks never do.
        OR: [{ workId: null }, { NOT: { workId: { startsWith: 'proposal_followup:' } } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 25,
      select: {
        id: true,
        createdAt: true,
        taskType: true,
        workType: true,
        repeatId: true,
        monthCardId: true,
        retainerProjectId: true,
        projectId: true,
        internalProjectId: true,
        companyId: true,
        monthCard: { select: { retainerId: true } },
      },
    });
    // A repeat's first task was written by hand; the copies after it were not.
    const series = [...new Set(recent.map((t) => t.repeatId).filter((r): r is string => Boolean(r)))];
    const firsts =
      series.length === 0
        ? new Map<string, Date>()
        : new Map(
            (
              await prisma.task.groupBy({
                by: ['repeatId'],
                where: { repeatId: { in: series }, deletedAt: undefined },
                _min: { createdAt: true },
              })
            ).map((g) => [g.repeatId!, g._min.createdAt!]),
          );
    const last = recent.find((t) => !t.repeatId || firsts.get(t.repeatId)?.getTime() === t.createdAt.getTime());
    if (!last) {
      res.json({ success: true, today, choices: null });
      return;
    }

    const { companies, internalProjects } = await taskTargetsFor(orgId);
    type Remembered =
      | { scope: 'INTERNAL'; internalProjectId: string | null; name: string }
      | ({ scope: 'CLIENT'; companyId: string; name: string } & Omit<TaskTargetJob, 'retainerId'>);
    let target: Remembered | null = null;

    if (last.workType === 'INTERNAL' && !last.projectId && !last.monthCardId) {
      if (last.companyId && !last.internalProjectId) {
        // A follow-up on a client: not something the pickers offer.
        target = null;
      } else if (!last.internalProjectId) {
        target = { scope: 'INTERNAL', internalProjectId: null, name: 'Internal' };
      } else {
        const ip = internalProjects.find((p) => p.id === last.internalProjectId);
        target = ip ? { scope: 'INTERNAL', internalProjectId: ip.id, name: ip.name } : null;
      }
    } else {
      for (const c of companies) {
        const job = c.jobs.find((j) =>
          last.retainerProjectId
            ? j.retainerProjectId === last.retainerProjectId
            : last.projectId
              ? j.projectId === last.projectId
              : // A retainer month with no piece of work: this month's card of the same retainer.
                last.monthCard?.retainerId != null && !j.retainerProjectId && j.retainerId === last.monthCard.retainerId,
        );
        if (job) {
          const { retainerId: _r, ...shown } = job;
          target = { scope: 'CLIENT', companyId: c.id, name: c.name, ...shown };
          break;
        }
      }
    }

    res.json({ success: true, today, choices: { taskType: last.taskType, target } });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/tasks/my/done?skip=0 — "Show older" under My Work's Done group:
 * this person's finished work from before the last 14 days, newest first, 50
 * at a time. Rows in the same shape as GET /tasks/my.
 */
tasksRouter.get('/my/done', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const asked = Number(req.query.skip);
    const skip = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 100_000) : 0;
    const [day, measures] = await Promise.all([myWorkDay(orgId, new Date()), myWorkMeasures(orgId)]);
    const clock: MyWorkClock = { ...day, ...measures };
    const rows = await prisma.task.findMany({
      where: {
        organizationId: orgId,
        assignees: { some: { userId } },
        deletedAt: null,
        status: TaskStatus.DONE,
        completedAt: { lt: clock.doneSince },
      },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: MY_DONE_PAGE + 1,
      include: MY_TASK_INCLUDE,
    });
    const page = rows.slice(0, MY_DONE_PAGE);
    const tasks = (await withRepeatNext(orgId, page.map((t) => formatMyTask(t, clock)))).map((t) => ({
      ...t,
      sortOrder: null,
    }));
    res.json({ success: true, tasks, hasMore: rows.length > MY_DONE_PAGE, nextSkip: skip + page.length });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/tasks/my/order — the order of one group on the caller's own desk.
 *
 * Sent as the whole group, top to bottom, after a drag. The whole group rather
 * than "move X above Y" because that is what the screen holds, and replaying
 * a single move against a list that changed underneath it is how two orders
 * end up disagreeing.
 *
 * It only ever writes the caller's OWN assignee rows. A task somebody shares
 * with two colleagues is theirs to place on their desk and theirs alone — and
 * an id that is not on this person's desk is refused rather than skipped, so
 * a stale screen cannot quietly half-apply.
 */
const orderSchema = z.object({
  taskIds: z.array(z.string().min(1)).min(1, 'Nothing to arrange').max(500, 'Too many tasks at once'),
});

/** `field` is which screen was arranged: My Work (`sortOrder`) or the Workboard (`boardOrder`). */
const saveOrder = (field: 'sortOrder' | 'boardOrder') => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = orderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const userId = req.user!.userId;
    const ids = [...new Set(parsed.data.taskIds)];

    const mine = await prisma.taskAssignee.findMany({
      where: { userId, taskId: { in: ids }, task: { organizationId: req.user!.organizationId } },
      select: { taskId: true },
    });
    if (mine.length !== ids.length) {
      res.status(400).json({
        success: false,
        error: 'Some of those tasks are no longer on your list. Refresh and arrange them again.',
      });
      return;
    }

    await prisma.$transaction(
      ids.map((taskId, index) =>
        prisma.taskAssignee.update({
          where: { taskId_userId: { taskId, userId } },
          data: field === 'sortOrder' ? { sortOrder: index } : { boardOrder: index },
        }),
      ),
    );

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
};

tasksRouter.put('/my/order', requirePermission('work.own'), saveOrder('sortOrder'));

/** PUT /api/tasks/my/board-order — one column of the Workboard, top to bottom. Never moves My Work. */
tasksRouter.put('/my/board-order', requirePermission('work.own'), saveOrder('boardOrder'));

// ── Everything, for the people who run the work ─────────────────────────────
//
// `/my` answers "what am I doing", and every screen after it answers "what is
// happening on this one job". Neither answers the question a head of department
// or the management actually asks: what is the whole team carrying right now,
// who is behind, and what is stuck waiting on somebody else.
//
// It was reachable only by opening fourteen people's drawers one at a time, or
// by asking. `work.all` is exactly the right gate — it is what Head and
// Management hold and nobody else does, and it is the same switch that lets
// them open Live work and a project.

/**
 * GET /api/tasks/targets — everything a task form has to offer.
 *
 * ─── Why this exists ────────────────────────────────────────────────────────
 *
 * The task forms built their pickers out of three endpoints: `/companies` and
 * `/companies/:id`, both gated on `company.read`, and `/internal-projects`,
 * gated on `work.all`. Nobody but Management holds all three — an EMPLOYEE
 * holds `work.own` and nothing else, a HEAD has no `company.read`, BD and
 * ACCOUNTS have no `work.all` — so on My Work everybody except Management met
 * an empty Company list, an empty job list, or both, and could not write down
 * a task at all.
 *
 * The permissions were not wrong. `company.read` opens the client book —
 * owners, statuses, verticals, the pipeline behind it — and that is a
 * commercial view an employee has no business in. What a task form needs is
 * far smaller: the NAMES of things work can be filed against. So that is all
 * this returns — ids and labels, no values, no owners, no statuses, nothing
 * that could be totalled — and it is gated on `work.own`, because anybody who
 * can hold a task can write one down.
 *
 * It is also one request where there were N+1: the forms used to fetch the
 * company list, then fetch a whole company detail payload again every time the
 * picker changed.
 */
/**
 * GET /api/tasks/targets/company/:id — what a task inside one client's work
 * can be filed under: every month of its running retainers, and its live
 * projects. Names and months only.
 *
 * The project and retainer pages' New task form read this off the full
 * client record, which needs `company.read` — a Head opens those pages
 * (work.all) without it, so the form sat on "Loading…" and could not save.
 */
tasksRouter.get('/targets/company/:id', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const company = await prisma.company.findFirst({
      where: { id: String(req.params.id), organizationId: orgId },
      select: {
        retainers: {
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          select: { monthCards: { orderBy: { month: 'desc' }, select: { id: true, month: true } } },
        },
        projects: {
          where: { status: 'LIVE', deletedAt: null },
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        },
      },
    });
    if (!company) {
      res.status(404).json({ success: false, error: 'Client not found' });
      return;
    }
    res.json({
      success: true,
      monthCards: company.retainers.flatMap((r) => r.monthCards),
      projects: company.projects,
    });
  } catch (error) {
    next(error);
  }
});

/** One thing a task can be filed under, as the new-task pickers offer it. */
export type TaskTargetJob = {
  key: string;
  label: string;
  workType: 'RETAINER' | 'PROJECT';
  monthCardId?: string;
  retainerProjectId?: string;
  projectId?: string;
  month?: string;
  /** Kept for matching a remembered retainer month to this month's card; not sent. */
  retainerId?: string;
};

/**
 * Everything a new task can be filed under: the clients' live jobs and the
 * active internal projects. Names and ids only. Shared by GET /tasks/targets
 * and GET /tasks/my/last-choices, so a remembered choice is only offered back
 * while the pickers would still offer it.
 */
async function taskTargetsFor(orgId: string) {
  // The studio's month — on the 1st before 05:30 IST the UTC one is last month.
  const thisMonth = (await studioToday(orgId)).slice(0, 7);

  const [companies, internalProjects] = await Promise.all([
    prisma.company.findMany({
      // Somewhere work can actually be filed: a prospect has nothing to do
      // for yet, and the server would refuse the task anyway.
      where: {
        organizationId: orgId,
        OR: [
          { retainers: { some: { status: 'ACTIVE' } } },
          { projects: { some: { status: 'LIVE', deletedAt: null } } },
        ],
      },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        retainers: {
          where: { status: 'ACTIVE' },
          select: {
            id: true,
            // The month being worked. A retainer task must sit on the month
            // that pays for it, so a retainer with no open card has nothing
            // to offer yet.
            monthCards: { where: { month: thisMonth }, select: { id: true, month: true } },
            projects: {
              where: { status: 'ACTIVE' },
              orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
              select: { id: true, name: true },
            },
          },
        },
        projects: {
          where: { status: 'LIVE', deletedAt: null },
          orderBy: { name: 'asc' },
          // Sample work is offered too — it is where real effort and real
          // cost go, and tasks are how that gets recorded. It is labelled,
          // so nobody files billable work against something unbilled.
          select: { id: true, name: true, isSample: true },
        },
      },
    }),
    prisma.internalProject.findMany({
      where: { organizationId: orgId, status: 'ACTIVE' },
      orderBy: [{ name: 'asc' }],
      select: { id: true, name: true },
    }),
  ]);

  /*
   * The jobs, already flattened the way the picker shows them.
   *
   * A retainer contributes one option per piece of work inside it, not one
   * for the retainer: "Retainer — 2026-09" is a month, and a month is not a
   * job. The month rides along on the option so the task still lands on the
   * card that bills it.
   */
  const shaped = companies
    .map((c) => {
      const jobs: TaskTargetJob[] = [];

      for (const r of c.retainers) {
        const card = r.monthCards[0];
        if (!card) continue;
        if (r.projects.length === 0) {
          jobs.push({
            key: card.id,
            label: `Retainer · ${card.month}`,
            workType: 'RETAINER',
            monthCardId: card.id,
            month: card.month,
            retainerId: r.id,
          });
          continue;
        }
        for (const rp of r.projects) {
          jobs.push({
            key: rp.id,
            label: `Retainer · ${rp.name}`,
            workType: 'RETAINER',
            monthCardId: card.id,
            retainerProjectId: rp.id,
            month: card.month,
          });
        }
      }

      for (const pr of c.projects) {
        jobs.push({
          key: pr.id,
          label: pr.isSample ? `Sample · ${pr.name}` : `Project · ${pr.name}`,
          workType: 'PROJECT',
          projectId: pr.id,
        });
      }

      return { id: c.id, name: c.name, jobs };
    })
    // A client whose only retainer has no open month yet would otherwise sit
    // in the list offering nothing.
    .filter((c) => c.jobs.length > 0);

  return { companies: shaped, internalProjects };
}

tasksRouter.get('/targets', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const { companies, internalProjects } = await taskTargetsFor(req.user!.organizationId);
    res.json({
      success: true,
      // Without the retainer id the matching keeps: the pickers never needed it.
      companies: companies.map((c) => ({ ...c, jobs: c.jobs.map(({ retainerId: _r, ...job }) => job) })),
      internalProjects,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * The columns All tasks can be sorted by, and the order statuses sort in: the
 * order work moves through, not the alphabet.
 */
const ALL_SORTS = ['assigned', 'task', 'type', 'for', 'who', 'due', 'status', 'elapsed'] as const;
type AllSort = (typeof ALL_SORTS)[number];
const STATUS_SORT_ORDER: string[] = [
  TaskStatus.TODO,
  TaskStatus.IN_PROGRESS,
  TaskStatus.ON_HOLD,
  TaskStatus.DONE,
  TaskStatus.CANCELLED,
];

/*
 * All tasks' filter lists — clients, projects, Internal — held five minutes
 * per studio (Perf Plan 2, decision 5). Seven queries over every project,
 * month and client ran on each load and each change of filter, for lists that
 * change when a project is set up.
 */
const FILTER_OPTIONS_KEEP_MS = 5 * 60_000;
const filterOptionsCache = ttlCache<Awaited<ReturnType<typeof computeAllTasksFilterOptions>>>(FILTER_OPTIONS_KEEP_MS);
const allTasksFilterOptions = (orgId: string) => filterOptionsCache.get(orgId, () => computeAllTasksFilterOptions(orgId));

async function computeAllTasksFilterOptions(orgId: string) {
  /*
   * What the filter can offer, from EVERY task rather than the filtered ones.
   *
   * Derived from `rows`, choosing one client would rebuild the dropdown with
   * one option in it and there would be no way to get to a second without
   * clearing first — the same fault the team screen's department filter had.
   */
  const withTasks = { some: { deletedAt: null } };
  const [projectClients, retainerClients, followUpClients, internalCount, noProjectCount, retainerProjects, internalProjects] =
    await Promise.all([
      /*
       * Projects still running, and any finished one that still has tasks.
       *
       * Only projects with tasks were offered, so a project set up this
       * morning — internal ones especially, which start empty — could not
       * be found in the list at all, and picking its client showed "No
       * results". A live project with nothing in it is still a project
       * somebody is about to fill; a delivered one with no tasks is not
       * worth a row.
       */
      prisma.project.findMany({
        where: { organizationId: orgId, OR: [{ status: 'LIVE' }, { tasks: withTasks }] },
        select: {
          id: true,
          name: true,
          isSample: true,
          company: { select: { id: true, name: true } },
          _count: { select: { tasks: { where: { deletedAt: null } } } },
        },
      }).then((rows) => rows.map((r) => ({ ...r, hasTasks: r._count.tasks > 0 }))),
      prisma.monthCard.findMany({
        where: { retainer: { organizationId: orgId }, tasks: withTasks },
        select: { retainer: { select: { company: { select: { id: true, name: true } } } } },
      }),
      prisma.company.findMany({
        where: { organizationId: orgId, tasks: withTasks },
        select: { id: true, name: true },
      }),
      prisma.task.count({
        where: { organizationId: orgId, deletedAt: null, projectId: null, monthCardId: null, companyId: null },
      }),
      prisma.task.count({ where: { organizationId: orgId, deletedAt: null, ...NO_PROJECT_WHERE } }),
      prisma.retainerProject.findMany({
        where: {
          retainer: { organizationId: orgId },
          OR: [{ status: 'ACTIVE', retainer: { status: 'ACTIVE' } }, { tasks: withTasks }],
        },
        select: { id: true, name: true, retainer: { select: { company: { select: { id: true, name: true } } } } },
      }),
      prisma.internalProject.findMany({
        where: { organizationId: orgId, OR: [{ status: 'ACTIVE' }, { tasks: withTasks }] },
        select: { id: true, name: true },
      }),
    ]);

  const byId = new Map<string, string>();
  for (const pr of projectClients.filter((x) => x.hasTasks)) byId.set(pr.company.id, pr.company.name);
  for (const mc of retainerClients) byId.set(mc.retainer.company.id, mc.retainer.company.name);
  for (const c of followUpClients) byId.set(c.id, c.name);

  /*
   * Every project that has work in it, whatever kind, with the client it is
   * for — so the screen can narrow this list to the clients already chosen.
   */
  const projectOptions = [
    ...projectClients.map((pr) => ({
      value: `P:${pr.id}`,
      name: pr.isSample ? `${pr.name} (sample)` : pr.name,
      client: pr.company.name,
      companyId: pr.company.id as string | null,
    })),
    ...retainerProjects.map((rp) => ({
      value: `RP:${rp.id}`,
      name: rp.name,
      client: rp.retainer.company.name,
      companyId: rp.retainer.company.id as string | null,
    })),
    ...internalProjects.map((ip) => ({
      value: `IP:${ip.id}`,
      name: ip.name,
      client: 'Internal',
      companyId: null as string | null,
    })),
  ].sort((a, b) => a.client.localeCompare(b.client) || a.name.localeCompare(b.name));

  return {
    clients: Array.from(byId, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    hasInternal: internalCount > 0,
    // Whether "Internal — no project" is worth offering.
    hasNoProject: noProjectCount > 0,
    projects: projectOptions,
  };
}

tasksRouter.get('/all', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const { assigneeId, departmentId, status, overdue, q, companyId, project, taskType } = req.query;
    const wantsCsv = req.query.format === 'csv';
    /*
     * Which column the list is sorted by — due date, oldest first, unless a
     * header was clicked. Sorted here rather than in the browser because the
     * list is capped: the database has to hand back the RIGHT 500, and the CSV
     * has to come out in the order on screen.
     */
    const sortBy: AllSort = ALL_SORTS.includes(req.query.sort as AllSort) ? (req.query.sort as AllSort) : 'due';
    const sortDir: 'asc' | 'desc' = req.query.dir === 'desc' ? 'desc' : 'asc';

    /*
     * Filters that stack rather than overwrite each other — an AND array is
     * the only shape that means "both". Person narrows by who is ON the task;
     * department by which department the task is FOR (Departments Plan 5), so
     * somebody in Design and Video has their Video work under Video.
     */
    /*
     * Each filter takes a list, comma separated.
     *
     * One value each was the wrong shape for the question: "how are Design and
     * Content doing this week" and "what are these two carrying between them"
     * are the normal asks, and a single-value filter makes somebody run the
     * screen twice and add up in their head.
     */
    const list = (v: unknown): string[] =>
      typeof v === 'string' && v.trim()
        ? v.split(',').map((x) => x.trim()).filter(Boolean)
        : [];

    const and: any[] = [];
    const people = list(assigneeId);
    // Departments by id: a name with a comma in it ("Design, Print") used to
    // split into two filters that matched nothing.
    const departments = list(departmentId);
    if (people.length > 0) and.push({ assignees: { some: { userId: { in: people } } } });
    if (departments.length > 0) and.push({ departmentId: { in: departments } });
    if (typeof q === 'string' && q.trim()) and.push({ title: { contains: q.trim(), mode: 'insensitive' } });
    // Type of work, with NONE for tasks nobody gave a type — "what has no type
    // yet" is as much a question as "what is Video".
    const types = list(taskType);
    if (types.length > 0) {
      const named = types.filter((t) => t !== 'NONE' && (Object.values(TaskType) as string[]).includes(t)) as TaskType[];
      and.push({
        OR: [...(named.length ? [{ taskType: { in: named } }] : []), ...(types.includes('NONE') ? [{ taskType: null }] : [])],
      });
    }
    /*
     * Clients, with `INTERNAL` among them.
     *
     * Work with no project and no month card is the studio's own — the showreel,
     * the website, the thing nobody is billed for — and it is labelled Internal
     * everywhere it is shown. It is the one "client" that is not a row in the
     * companies table, so it is a value in this filter rather than a separate
     * switch: "Internal and Carlton Wellness" is one question, and two controls
     * would make it two.
     */
    const clients = list(companyId);
    /*
     * `noProject=1` is "Internal — no project" (Internal work plan): the
     * studio's one-off jobs, filed under no internal project. One more choice
     * in the same OR as the clients — "Internal — no project and Carlton" is
     * one question — not a second filter that would AND them to nothing.
     */
    const noProject = req.query.noProject === '1' || req.query.noProject === 'true';
    if (clients.length > 0 || noProject) {
      const named = clients.filter((c) => c !== 'INTERNAL');
      const or: any[] = [];
      if (named.length > 0) {
        or.push({ project: { companyId: { in: named } } });
        or.push({ monthCard: { retainer: { companyId: { in: named } } } });
        // A follow-up belongs to its client without a project or a month.
        or.push({ companyId: { in: named } });
      }
      if (clients.includes('INTERNAL')) {
        or.push({ AND: [{ projectId: null }, { monthCardId: null }, { companyId: null }] });
      }
      if (noProject) or.push({ ...NO_PROJECT_WHERE });
      and.push({ OR: or });
    }

    /*
     * Projects, of all three kinds, in one list.
     *
     * A task sits in a one-off project, in a project inside a retainer, or in
     * an internal project — three columns — and "the website redo and the
     * Carlton reels" is one question whichever kinds they are. Each value says
     * which column it is: `P:` a project, `RP:` a retainer's project, `IP:` an
     * internal one.
     */
    const projects = list(project);
    if (projects.length > 0) {
      const of = (prefix: string) =>
        projects.filter((v) => v.startsWith(prefix)).map((v) => v.slice(prefix.length)).filter(Boolean);
      const or: any[] = [];
      if (of('P:').length) or.push({ projectId: { in: of('P:') } });
      if (of('RP:').length) or.push({ retainerProjectId: { in: of('RP:') } });
      if (of('IP:').length) or.push({ internalProjectId: { in: of('IP:') } });
      // Nothing recognisable asked for: match nothing, rather than everything.
      and.push(or.length > 0 ? { OR: or } : { id: { in: [] } });
    }

    /*
     * `UNFINISHED` is not a status, it is the question.
     *
     * Sorted by due date and including everything, the screen opened on work
     * delivered in June — true, and not what somebody running a team came to
     * find out. "Not done and not cancelled" spans three statuses, so it cannot
     * be a value in the column, and asking the browser to filter it would make
     * the counts describe a different list than the one on screen.
     */
    /*
     * `UNFINISHED` stands for the three statuses that mean "still owed", so it
     * expands rather than filtering on a column — and it can be picked
     * alongside, say, Done, which is how "everything except cancelled" is
     * asked for.
     */
    const statuses = list(status).flatMap((v) =>
      v === 'UNFINISHED' ? [TaskStatus.TODO, TaskStatus.IN_PROGRESS, TaskStatus.ON_HOLD] : [v as TaskStatus],
    );
    const statusWhere = statuses.length > 0 ? { status: { in: Array.from(new Set(statuses)) } } : {};

    /*
     * A Head sees the work of the departments they lead — even though the HEAD
     * preset carries `work.all`, which would otherwise open the whole studio.
     */
    const where: any = await taskInScope(req.user!, {
      organizationId: orgId,
      deletedAt: null,
      ...statusWhere,
      ...(and.length > 0 ? { AND: and } : {}),
    });

    // Started alongside the list, not after it; held five minutes, so mostly instant.
    const optionsLoad = wantsCsv ? null : allTasksFilterOptions(orgId);

    const tasks = await prisma.task.findMany({
      where,
      // Oldest due first: the point of the screen is what is late, and a list
      // that opens on next month's work buries it. A column the database holds
      // is sorted by it here, so the cap keeps the right rows; the worked-out
      // ones (client, person, status order, elapsed) are sorted below.
      orderBy:
        sortBy === 'assigned'
          ? [{ assignedAt: sortDir }, { dueDate: 'asc' }]
          : sortBy === 'task'
            ? [{ title: sortDir }, { dueDate: 'asc' }]
            : [{ dueDate: sortBy === 'due' ? sortDir : 'asc' }, { createdAt: 'desc' }],
      take: wantsCsv ? 5000 : 500,
      include: {
        // Names and ids only — whole client rows came back for each of 500 tasks (Perf Plan 2).
        monthCard: {
          select: {
            month: true,
            retainerId: true,
            retainer: { select: { companyId: true, company: { select: { name: true } } } },
          },
        },
        project: { select: { name: true, companyId: true, company: { select: { name: true } } } },
        /*
         * A retainer task's project.
         *
         * `projectId` is the one-off kind; a task inside a retainer month
         * carries `retainerProjectId` alongside its month card instead. Reading
         * only the first left every retainer row labelled "2026-09", which is
         * the month it is billed in, not the work it is.
         */
        retainerProject: { select: { id: true, name: true } },
        /*
         * And the internal kind. An internal task has no client to be labelled
         * by, so without this every one of them read as "Internal" and nothing
         * else — the studio's website refresh and a hiring round looked like
         * the same row.
         */
        internalProject: { select: { id: true, name: true } },
        company: { select: { id: true, name: true } },
        ...TASK_PEOPLE,
      },
    });

    const calendar = await loadWorkCalendar(orgId);
    const now = new Date();
    /*
     * The calendar day, not the UTC one.
     *
     * `toISOString().slice(0, 10)` is yesterday until half past five each
     * morning in IST, which would mark a day's work overdue before anybody
     * started it. Same fix as zenDraft.ts.
     */
    // The studio's day. The local-getter version above did nothing on a server
    // that runs in UTC. A due date is a stored day (UTC midnight), read as one.
    const today = await studioToday(orgId, now);

    const formatted = tasks.map((t) => {
      const dueStr = new Date(t.dueDate).toISOString().slice(0, 10);
      const settled = t.status === TaskStatus.DONE || t.status === TaskStatus.CANCELLED;
      const workingHours = taskWorkingTime(calendar, t, now);

      return {
        id: t.id,
        title: t.title,
        workType: t.workType,
        workId: t.workId,
        status: t.status,
        priority: t.priority,
        taskType: t.taskType,
        waitingOn: waitingOnShown(t),
        hasClient: taskHasClient(t),
        waitingSince: t.waitingSince,
        dueDate: t.dueDate,
        dueTime: t.dueTime,
        assignedAt: t.assignedAt,
        completedAt: t.completedAt,
        reopenCount: t.reopenCount,
        notes: t.notes,
        assignee: personOut(t.assignee),
        assignees: t.assignees.map((a) => personOut(a.user)),
        assignedBy: t.assignedBy,
        creator: t.creator,
        reviewer: t.reviewer,
        // Which department it is for (Departments Plan 5).
        department: t.department,
        // The retainer deliverable it counts towards, and how many (retainer health plan).
        deliverableId: t.deliverableId,
        deliverableQty: t.deliverableQty,
        monthCardId: t.monthCardId,
        // What it is for, in the words the rest of the app uses.
        clientName: t.monthCard?.retainer.company.name || t.project?.company.name || t.company?.name || 'Internal',
        companyId: t.monthCard?.retainer.companyId || t.project?.companyId || t.companyId || null,
        projectId: t.projectId,
        // Whichever kind of project it is — a one-off, or a stream of work
        // inside a retainer.
        projectName: t.project?.name ?? t.retainerProject?.name ?? t.internalProject?.name ?? null,
        retainerProjectId: t.retainerProjectId,
        internalProjectId: t.internalProjectId,
        internalProjectName: t.internalProject?.name ?? null,
        monthCardMonth: t.monthCard?.month ?? null,
        retainerId: t.monthCard?.retainerId ?? null,
        workingHoursText: workingHours.formatted,
        workingMinutes: workingHours.totalMinutes,
        // The repeat, if it is a copy in one; `nextDue` is added below.
        repeat: t.repeat,
        // Not on hold: a held task is waiting, not late (internalWork.ts isLate).
        isOverdue: !settled && t.status !== TaskStatus.ON_HOLD && dueStr < today,
        isToday: !settled && dueStr === today,
      };
    });

    // Applied after formatting, because "overdue" is a question about the
    // calendar and the status together rather than a column to filter on.
    const withRepeats = await withRepeatNext(orgId, formatted);
    const filteredRows = overdue === '1' || overdue === 'true' ? withRepeats.filter((t) => t.isOverdue) : withRepeats;

    // The clicked column, then due date and title so equal rows keep a steady
    // order. Blanks (nobody on it, never assigned) go last either way.
    const sortValue = (t: (typeof filteredRows)[number]): string | number | null => {
      switch (sortBy) {
        case 'assigned':
          return t.assignedAt ? new Date(t.assignedAt).getTime() : null;
        case 'task':
          return t.title.toLowerCase();
        case 'type':
          // The type's name, so it sorts as read; tasks with none go last.
          return t.taskType ? TASK_TYPE_LABEL[t.taskType].toLowerCase() : null;
        case 'for':
          return `${t.clientName} ${t.projectName ?? ''}`.toLowerCase();
        case 'who':
          return t.assignees[0]?.name.toLowerCase() ?? null;
        case 'status':
          return STATUS_SORT_ORDER.indexOf(t.status);
        case 'elapsed':
          return t.workingMinutes;
        default:
          return new Date(t.dueDate).getTime();
      }
    };
    const sign = sortDir === 'desc' ? -1 : 1;
    const rows = [...filteredRows].sort((a, b) => {
      const va = sortValue(a);
      const vb = sortValue(b);
      if (va !== vb) {
        if (va == null) return 1;
        if (vb == null) return -1;
        const byColumn = typeof va === 'string' ? va.localeCompare(String(vb)) : va - (vb as number);
        if (byColumn !== 0) return byColumn * sign;
      }
      return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime() || a.title.localeCompare(b.title);
    });

    if (wantsCsv) {
      const csv = toCsv(rows, [
        { label: 'Task', value: (t) => t.title },
        { label: 'Type of work', value: (t) => (t.taskType ? TASK_TYPE_LABEL[t.taskType] : '') },
        { label: 'For', value: (t) => t.clientName },
        { label: 'Project', value: (t) => t.projectName ?? '' },
        { label: 'Assigned to', value: (t) => t.assignees.map((a) => a.name).join(', ') },
        { label: 'Designation', value: (t) => t.assignees.map((a) => a.designation ?? '').join(', ') },
        { label: 'Status', value: (t) => codeWord(t.status, TASK_STATUS_WORD) },
        { label: 'Assigned on', value: (t) => t.assignedAt.toISOString().slice(0, 10) },
        { label: 'Due', value: (t) => t.dueDate.toISOString().slice(0, 10) },
        { label: 'Due time', value: (t) => t.dueTime ?? '' },
        { label: 'Overdue', value: (t) => (t.isOverdue ? 'yes' : '') },
        { label: 'Elapsed', value: (t) => t.workingHoursText },
      ]);
      sendCsv(res, `all-tasks-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    const options = await optionsLoad!;

    res.json({
      success: true,
      tasks: rows,
      ...options,
      counts: {
        total: rows.length,
        // Open is "not finished with", not a single status: TODO and
        // IN_PROGRESS are both work somebody still owes.
        open: rows.filter((t) => t.status === TaskStatus.TODO || t.status === TaskStatus.IN_PROGRESS).length,
        waiting: rows.filter((t) => t.status === TaskStatus.ON_HOLD).length,
        overdue: rows.filter((t) => t.isOverdue).length,
        unassigned: rows.filter((t) => t.assignees.length === 0).length,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── 2. List Tasks with Filters ──────────────────────────────────────────────

tasksRouter.get('/', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const { workType, workId, monthCardId, projectId, assigneeId, status } = req.query;
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    /*
     * Narrowed to what this person may see.
     *
     * This was organisation-scoped and nothing else: `GET /tasks` is gated on
     * `work.own`, which every employee holds, and it returned EVERY task in the
     * agency to any of them. The screens all pass a filter, so nobody noticed —
     * but the endpoint is the boundary, not the screen that happens to call it.
     * Everything for `work.all`, your own otherwise.
     */
    const seesEverything = (req.user!.permissions ?? []).includes('work.all');

    const where: any = {
      organizationId: orgId,
      deletedAt: null,
      ...(seesEverything ? {} : { OR: [{ assignees: { some: { userId: req.user!.userId } } }, { createdById: req.user!.userId }] }),
    };
    if (workType && typeof workType === 'string') where.workType = workType as TaskWorkType;
    if (workId && typeof workId === 'string') where.workId = workId;
    if (monthCardId && typeof monthCardId === 'string') where.monthCardId = monthCardId;
    if (projectId && typeof projectId === 'string') where.projectId = projectId;
    // Anybody on it, so filtering by a person finds the work they share.
    if (assigneeId && typeof assigneeId === 'string') where.assignees = { some: { userId: assigneeId } };
    if (status && typeof status === 'string') where.status = status as TaskStatus;

    const [tasks, total] = await Promise.all([
      prisma.task.findMany({
        where,
        orderBy: { dueDate: 'asc' },
        skip,
        take,
        include: TASK_PEOPLE,
      }),
      prisma.task.count({ where }),
    ]);

    const calendar = await loadWorkCalendar(orgId);
    const mayChange = await changeableTaskIds(req.user!, tasks.map((t) => t.id));

    const formatted = tasks.map((t) => {
      const workingHours = taskWorkingTime(calendar, t);
      return {
        ...withPeople(t),
        workingHoursText: workingHours.formatted,
        workingMinutes: workingHours.totalMinutes,
        // Whether this person's edit will be accepted (a Head: their departments').
        canChange: mayChange.has(t.id),
      };
    });

    const listed = await withRepeatNext(orgId, formatted);

    if (wantsCsv) {
      const csv = toCsv(listed, [
        { label: 'Title', value: (t) => t.title },
        { label: 'Work type', value: (t) => codeWord(t.workType, WORK_TYPE_WORD) },
        { label: 'Assigned to', value: (t) => t.assignees.map((a) => a.name).join(', ') },
        // Two questions, two columns: who wanted it, and who typed it.
        { label: 'Assigned by', value: (t) => t.assignedBy?.name ?? t.creator.name },
        { label: 'Added by', value: (t) => t.creator.name },
        { label: 'Reviewer', value: (t) => t.reviewer?.name ?? '' },
        { label: 'Type', value: (t) => (t.taskType ? TASK_TYPE_LABEL[t.taskType] : '') },
        { label: 'Status', value: (t) => codeWord(t.status, TASK_STATUS_WORD) },
        { label: 'Due date', value: (t) => t.dueDate.toISOString().slice(0, 10) },
        { label: 'Elapsed', value: (t) => t.workingHoursText },
        { label: 'Reopen count', value: (t) => t.reopenCount },
      ]);
      sendCsv(res, `tasks-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    res.json({
      success: true,
      tasks: listed,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    next(error);
  }
});

// ── 3. Create Task ──────────────────────────────────────────────────────────

/**
 * The optional due time: "17:30", 24-hour, office time. An empty string clears
 * it, which is what a cleared time field sends.
 */
const dueTimeSchema = z.preprocess(
  (v) => (v === '' ? null : v),
  z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Give the due time as hours and minutes, like 17:30.')
    .nullable()
    .optional(),
);

const taskCreateSchema = z.object({
  title: z.string().min(1, 'Task title is required'),
  workType: z.nativeEnum(TaskWorkType).default(TaskWorkType.INTERNAL),
  workId: z.string().optional().nullable(),
  monthCardId: z.string().optional().nullable(),
  projectId: z.string().optional().nullable(),
  /** Which piece of retainer work this is part of. Set alongside the month card, never instead of it. */
  retainerProjectId: z.string().optional().nullable(),
  /** Which piece of the studio's own work this is part of. Internal tasks only, and always optional. */
  internalProjectId: z.string().optional().nullable(),
  /**
   * Which client this task is ABOUT — chasing them, mostly.
   *
   * Internal tasks only. A month-card or project task already knows its client
   * through the work it sits on, and a second answer is a second thing that
   * can disagree with the first.
   */
  companyId: z.string().optional().nullable(),
  assigneeId: z.string().optional(),
  /** Everybody on it. The first is the lead; `assigneeId` still works on its own. */
  assigneeIds: z.array(z.string().min(1)).min(1).max(20).optional(),
  /** Who asked for the work. Defaults to whoever is typing. */
  assignedById: z.string().min(1).optional(),
  reviewerId: z.string().min(1).nullable().optional(),
  taskType: z.nativeEnum(TaskType).nullable().optional(),
  dueDate: z.string().min(1, 'Due date is required'),
  dueTime: dueTimeSchema,
  priority: z.nativeEnum(Priority).optional(),
  notes: z.string().optional().nullable(),
  /**
   * Repeat it: just the word. The weekday or day of the month comes from the
   * due date (services/taskRepeat). Null or absent is "doesn't repeat".
   */
  repeat: z.nativeEnum(RepeatFrequency).nullable().optional(),
  /**
   * Refuse a copy of a task that is already on the board — the same title,
   * one of the same people, the same due day, still open. Sent by Zen's
   * drafts (services/zenDraft), so a card pressed twice or the same ask in a
   * second chat does not put the task up twice. The forms do not send it.
   */
  duplicateCheck: z.boolean().optional(),
  /**
   * Which department it is for (Departments Plan 5). Only needed when its
   * people work in more than one between them; otherwise it is worked out —
   * see `resolveTaskDepartment`.
   */
  departmentId: z.string().min(1).nullable().optional(),
  /**
   * Which of the retainer's deliverables this counts towards, and how many
   * (retainer health plan). Only on a retainer month's task.
   */
  deliverableId: z.string().min(1).nullable().optional(),
  deliverableQty: z.number().int().min(1, 'At least 1.').max(999).optional(),
});

/**
 * Everybody named on a task must be on this team and still here.
 *
 * One query for the whole set rather than one per person, and it doubles as
 * the de-duplicator: `findMany` over a Set returns each id once, so a form
 * that submits the same person twice cannot make two rows the unique index
 * would then reject with a 500.
 */
async function resolvePeople(orgId: string, ids: string[]): Promise<string[] | null> {
  const wanted = [...new Set(ids)];
  const found = await prisma.user.findMany({
    where: { id: { in: wanted }, organizationId: orgId, active: true },
    select: { id: true },
  });
  if (found.length !== wanted.length) return null;
  // Caller's order, so "the first is the lead" survives the round trip.
  return wanted;
}

/**
 * Whether this caller may put work on somebody else's plate.
 *
 * §9 spells the two switches out: `work.own` is "see and complete work assigned
 * to me, create my own tasks", and `work.team` is "see and **assign** work for
 * my people". So handing a task to another person is a work.team act, and
 * doing it across the company is a work.all one.
 *
 * Nothing checked this. POST /tasks asks only for work.own, and `assigneeIds`
 * was taken at face value — so anybody signed in could put a task on anybody
 * else's My Work, and stamp a third person as the one who asked for it. That
 * is not a data leak; it is worse in its way, because the person it lands on
 * has no reason to doubt it.
 */
const mayAssignOthers = (req: AuthRequest): boolean =>
  hasPermission(req.user!, 'work.team') || hasPermission(req.user!, 'work.all');

/**
 * The rule, as one sentence: someone who can only manage their own work may
 * put work only on themselves.
 *
 * Who ASKED for it is theirs to say, though. An employee writing up what their
 * head asked for in a meeting needs to record the head as "Assigned by", or
 * the task reads as their own idea. That was refused too, and it is not the
 * same act: it puts nothing on anybody's list. The record stays honest because
 * the task keeps `createdById` — who actually typed it — and the task shows
 * "Added by" whenever that is someone else.
 *
 * Returns the refusal to send, or null when the request is allowed.
 */
function assignmentRefusal(
  req: AuthRequest,
  people: string[] | null,
  /** For an edit: what the task already says, which they are allowed to leave alone. */
  existingPeople?: string[],
): string | null {
  if (mayAssignOthers(req)) return null;
  const me = req.user!.userId;

  if (people) {
    const others = people.filter((id) => id !== me);
    // Leaving an existing set untouched is not assigning. Without this, a
    // person could not edit the title of a task a manager put them on with a
    // colleague, because the form sends the assignees back as they are.
    const unchanged =
      existingPeople !== undefined &&
      people.length === existingPeople.length &&
      people.every((id) => existingPeople.includes(id));
    if (others.length > 0 && !unchanged) {
      return 'You can only assign work to yourself. Ask a head or management to put it on somebody else.';
    }
  }

  return null;
}

tasksRouter.post('/', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = taskCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const { title, workType, workId, monthCardId, projectId, retainerProjectId, internalProjectId, companyId, assigneeId, assigneeIds, assignedById, reviewerId, taskType, dueDate, dueTime, priority, notes, repeat, duplicateCheck, departmentId: chosenDepartmentId, deliverableId, deliverableQty } =
      parsed.data;

    // `assigneeIds` wins when both arrive; `assigneeId` alone still means a
    // task with one person on it, which is what every existing caller sends.
    const people = await resolvePeople(orgId, assigneeIds ?? [assigneeId || req.user!.userId]);
    if (!people) {
      res.status(400).json({ success: false, error: 'One of those people is not on the team' });
      return;
    }

    // §9: putting work on somebody else's plate is a work.team act.
    const refusal = assignmentRefusal(req, people);
    if (refusal) {
      res.status(403).json({ success: false, error: refusal });
      return;
    }
    if (reviewerId) {
      const reviewer = await resolvePeople(orgId, [reviewerId]);
      if (!reviewer) {
        res.status(400).json({ success: false, error: 'That reviewer is not on the team' });
        return;
      }
    }
    if (assignedById) {
      const assigner = await resolvePeople(orgId, [assignedById]);
      if (!assigner) {
        res.status(400).json({ success: false, error: 'That person is not on the team' });
        return;
      }
    }

    // Which department it is for: the people's one, the one chosen among
    // theirs, or the lead's main one (Departments Plan 5, decision 3).
    const departmentId = await resolveTaskDepartment(prisma, orgId, people, { chosen: chosenDepartmentId });

    const resolvedMonthCardId = monthCardId || (workType === 'MONTH_CARD' ? workId : null);

    /*
     * A closed month does not lock its tasks.
     *
     * It did: adding, editing, finishing, deleting or sending a task for
     * approval on a closed month was refused ("September 2026 is closed…"),
     * so work that ran past the 1st — a video still being approved, a task
     * somebody forgot to tick — could not be touched without reopening the
     * month. A task carries no money; the month's profit is its fee and its
     * costs, and the cost routes keep their lock.
     */

    /*
     * A task's project and its month card have to belong to the same retainer.
     *
     * Without this a Carlton task could be filed under a VOSO campaign — which
     * reads as nonsense on the board and, worse, moves work between two
     * clients' month lists. The database enforces it too (a trigger added with
     * the retainer_projects migration); this is the check that produces a
     * sentence somebody can act on rather than a 500.
     */
    /*
     * A task on a month card names a project. Always.
     *
     * Optional grouping that most work skipped was not grouping — it was a
     * second list called "Not in a project" holding two thirds of the work.
     * A caller that does not choose gets the retainer's default rather than a
     * refusal: the rule is about where the task ENDS UP, and making every
     * existing caller pick would break four forms to enforce a filing decision
     * the app can make correctly on its own.
     *
     * The database agrees — `tasks_month_card_needs_project` is a CHECK, so
     * this is a friendly path to the same guarantee, not the guarantee itself.
     */
    let resolvedProjectId = retainerProjectId ?? null;
    if (resolvedMonthCardId && !resolvedProjectId) {
      const card = await prisma.monthCard.findFirst({
        where: { id: resolvedMonthCardId, retainer: { organizationId: orgId } },
        select: { retainer: { select: { id: true, ownerId: true } } },
      });
      if (!card) {
        res.status(400).json({ success: false, error: 'That month card is not one of yours' });
        return;
      }
      resolvedProjectId = await defaultProjectId(card.retainer);
    }

    /*
     * The studio's own work, if it was named.
     *
     * No default to fall back on, unlike the retainer side: a retainer task
     * must name a project because the database says so, and most internal work
     * genuinely belongs to nothing. An empty bucket per loose task would be
     * worse than no bucket at all.
     */
    if (companyId) {
      if (workType !== TaskWorkType.INTERNAL) {
        res.status(400).json({
          success: false,
          error: 'Only an internal task names the client it is about. Work on a retainer or a project already knows.',
        });
        return;
      }
      const owned = await prisma.company.findFirst({
        where: { id: companyId, organizationId: orgId },
        select: { id: true },
      });
      if (!owned) {
        res.status(404).json({ success: false, error: 'Company not found' });
        return;
      }
    }

    if (internalProjectId) {
      if (workType !== TaskWorkType.INTERNAL) {
        res.status(400).json({
          success: false,
          error: 'Only an internal task can belong to a piece of internal work.',
        });
        return;
      }
      const owned = await prisma.internalProject.findFirst({
        where: { id: internalProjectId, organizationId: orgId },
        select: { id: true },
      });
      if (!owned) {
        res.status(400).json({ success: false, error: 'That internal project is not one of yours.' });
        return;
      }
    }

    if (retainerProjectId) {
      if (!resolvedMonthCardId) {
        res.status(400).json({
          success: false,
          error: 'A task on a retainer project has to sit on one of that retainer\u2019s months.',
        });
        return;
      }
      const pairing = await prisma.retainerProject.findFirst({
        where: {
          id: retainerProjectId,
          retainer: { organizationId: orgId, monthCards: { some: { id: resolvedMonthCardId } } },
        },
        select: { id: true },
      });
      if (!pairing) {
        res.status(400).json({
          success: false,
          error: 'That project and that month belong to different retainers.',
        });
        return;
      }
    }

    /*
     * A client project: this organisation's, and not in the bin.
     *
     * The month card, the internal project, the company and the retainer
     * project were each checked above; the client project was written as
     * given. Any project id would do, another organisation's included — and
     * the task then sat on that organisation's project page.
     */
    const clientProjectId = projectId || (workType === TaskWorkType.PROJECT ? workId : null);
    if (clientProjectId) {
      const owned = await prisma.project.findFirst({
        where: { id: clientProjectId, organizationId: orgId, deletedAt: null },
        select: { id: true },
      });
      if (!owned) {
        res.status(400).json({ success: false, error: 'That project is not one of yours.' });
        return;
      }
    }

    // A deliverable only on a month of its own retainer (retainer health plan).
    if (deliverableId) {
      const refusal = await deliverableRefusal(resolvedMonthCardId ?? null, deliverableId);
      if (refusal) {
        res.status(400).json({ success: false, error: refusal });
        return;
      }
    }

    /*
     * Written through the shared create (services/taskCreate) — the repeat
     * job makes its copies with the same function, so a copy is a task like
     * any other. A repeating task gets its rule first, in the same
     * transaction, with the day taken from the due date.
     *
     * "Assigned by" is nobody unless somebody was named; `createdById` always
     * records who typed it, and the drawer falls back to it.
     */
    if (duplicateCheck) {
      const twin = await findOpenTwin(orgId, { title, assigneeIds: people, dueDate });
      if (twin) {
        res.status(409).json({
          success: false,
          code: 'DUPLICATE_TASK',
          error: `Already on the board: "${twin.title}" for ${twin.people.join(', ')}, due ${twinDay(twin.dueDate)} (${twinStatus(twin.status)}).`,
          existingTaskId: twin.id,
        });
        return;
      }
    }

    const task = await prisma.$transaction(async (tx) => {
      const series = repeat
        ? await tx.taskRepeat.create({
            data: {
              organizationId: orgId,
              ...ruleFromDueDate(repeat, dayOf(new Date(dueDate))),
              createdById: req.user!.userId,
            },
          })
        : null;
      return createTaskRecord(tx, {
        orgId,
        createdById: req.user!.userId,
        actorId: req.user!.userId,
        title,
        workType,
        workId,
        monthCardId: resolvedMonthCardId,
        projectId,
        retainerProjectId: resolvedProjectId,
        internalProjectId,
        companyId,
        people,
        assignedById,
        reviewerId,
        taskType,
        dueDate: new Date(dueDate),
        dueTime,
        priority,
        notes,
        repeatId: series?.id ?? null,
        departmentId,
        deliverableId: deliverableId ?? null,
        deliverableQty: deliverableQty ?? 1,
      });
    });
    await pushTaskAssigned(req.user!, task, people);

    // The people on the way back out, in the same shape as every task endpoint.
    res.status(201).json({ success: true, task: withPeople(task) });
  } catch (error) {
    next(error);
  }
});

// ── 3b. Edit a Task ──────────────────────────────────────────────────────────
//
// This accepted `notes` and nothing else, so a task created with the wrong due
// date or pointed at the wrong person could never be corrected — the only way
// out was to cancel it and type it again, losing the thread. Every field here
// is optional, so the notes-only call My Work has always made still works
// unchanged.
//
// `work.own`, matching creation: POST already lets anybody with that
// permission create a task assigned to anybody, so refusing to let them move
// it afterwards would be a door with no wall beside it. Status has its own
// route below and is deliberately not settable here.

const taskEditSchema = z
  .object({
    title: z.string().min(1, 'Task title cannot be empty').max(300).optional(),
    assigneeId: z.string().min(1).optional(),
    assigneeIds: z.array(z.string().min(1)).min(1).max(20).optional(),
    assignedById: z.string().min(1).optional(),
    reviewerId: z.string().min(1).nullable().optional(),
    taskType: z.nativeEnum(TaskType).nullable().optional(),
    dueDate: z.string().min(1).optional(),
    dueTime: dueTimeSchema,
    priority: z.nativeEnum(Priority).optional(),
    notes: z.string().max(4000).nullable().optional(),
    /** Start, change or (null) stop the repeat — see the edit route. */
    repeat: z.nativeEnum(RepeatFrequency).nullable().optional(),
    /** Move it to a different piece of retainer work, or null to ungroup it. */
    retainerProjectId: z.string().min(1).nullable().optional(),
    /**
     * File an internal task under a piece of the studio's own work, or null to
     * take it back out.
     *
     * This is the path that matters most for internal projects: nothing is
     * backfilled when a bucket is created, so every task that already exists
     * gets filed by editing it.
     */
    internalProjectId: z.string().min(1).nullable().optional(),
    /**
     * The client an internal task is about — a follow-up call, a pitch — or
     * null for none. Set on create and never changeable after, so a follow-up
     * filed without one never showed on the client's page. Client work already
     * says its client through its project or month.
     */
    companyId: z.string().min(1).nullable().optional(),
    /**
     * Which department it is for (Departments Plan 5): one of its people's.
     * Reassigning without it keeps the department when the new people are in
     * it, and otherwise moves it to theirs (the lead's main one if several).
     */
    departmentId: z.string().min(1).nullable().optional(),
    /** The deliverable it counts towards (null takes it off), and how many. */
    deliverableId: z.string().min(1).nullable().optional(),
    deliverableQty: z.number().int().min(1, 'At least 1.').max(999).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });

tasksRouter.patch('/:id', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = taskEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    // Somebody else's task outside a Head's departments is "not found" to them.
    const existing = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    const { title, assigneeId, assigneeIds, assignedById, reviewerId, taskType, dueDate, dueTime, priority, notes, repeat } =
      parsed.data;

    // Everybody named has to be on this team and still here — without it the
    // contents of a picker are the only thing standing between a typo and a
    // task assigned into another company.
    const people = assigneeIds ?? (assigneeId ? [assigneeId] : null);
    if (people) {
      const ok = await resolvePeople(orgId, people);
      if (!ok) {
        res.status(400).json({ success: false, error: 'One of those people is not on the team' });
        return;
      }
    }
    if (reviewerId) {
      const ok = await resolvePeople(orgId, [reviewerId]);
      if (!ok) {
        res.status(400).json({ success: false, error: 'That reviewer is not on the team' });
        return;
      }
    }
    if (assignedById) {
      const ok = await resolvePeople(orgId, [assignedById]);
      if (!ok) {
        res.status(400).json({ success: false, error: 'That person is not on the team' });
        return;
      }
    }

    /*
     * The same §9 rule as create, with one difference that matters: an edit is
     * compared against what the task already says. Somebody a manager put on a
     * shared task must still be able to fix its title, and the form sends the
     * assignees back untouched when they do — refusing that would lock them
     * out of their own work.
     */
    let assigneesBefore: string[] | null = null;
    if (people || assignedById) {
      const current = await prisma.taskAssignee.findMany({ where: { taskId: id }, select: { userId: true } });
      assigneesBefore = people ? (current ?? []).map((a) => a.userId) : null;
      const refusal = assignmentRefusal(req, people, (current ?? []).map((a) => a.userId));
      if (refusal) {
        res.status(403).json({ success: false, error: refusal });
        return;
      }
    }

    if (parsed.data.internalProjectId) {
      if (existing.workType !== TaskWorkType.INTERNAL) {
        res.status(400).json({
          success: false,
          error: 'Only an internal task can belong to a piece of internal work.',
        });
        return;
      }
      const owned = await prisma.internalProject.findFirst({
        where: { id: parsed.data.internalProjectId, organizationId: orgId },
        select: { id: true },
      });
      if (!owned) {
        res.status(400).json({ success: false, error: 'That internal project is not one of yours.' });
        return;
      }
    }

    if (parsed.data.companyId !== undefined) {
      if (existing.workType !== TaskWorkType.INTERNAL) {
        res.status(400).json({
          success: false,
          error: 'Client work says its client through its project or month. Only an internal task takes one here.',
        });
        return;
      }
      if (parsed.data.companyId) {
        const company = await prisma.company.findFirst({
          where: { id: parsed.data.companyId, organizationId: orgId },
          select: { id: true },
        });
        if (!company) {
          res.status(400).json({ success: false, error: 'That company is not one of yours.' });
          return;
        }
      }
    }

    // Same pairing rule as create: a task cannot be moved onto a project
    // belonging to a different retainer than the month it is billed in.
    if (parsed.data.retainerProjectId) {
      if (!existing.monthCardId) {
        res.status(400).json({
          success: false,
          error: 'Only a task on a retainer month can belong to a retainer project.',
        });
        return;
      }
      const pairing = await prisma.retainerProject.findFirst({
        where: {
          id: parsed.data.retainerProjectId,
          retainer: { organizationId: orgId, monthCards: { some: { id: existing.monthCardId } } },
        },
        select: { id: true },
      });
      if (!pairing) {
        res.status(400).json({
          success: false,
          error: 'That project and that month belong to different retainers.',
        });
        return;
      }
    }

    if (parsed.data.deliverableId) {
      const refusal = await deliverableRefusal(existing.monthCardId, parsed.data.deliverableId, existing.deliverableId);
      if (refusal) {
        res.status(400).json({ success: false, error: refusal });
        return;
      }
    }

    const nextPeople = people ? [...new Set(people)] : null;

    // The department: chosen, or following the people when they change.
    let nextDepartmentId: string | null | undefined;
    if (nextPeople || parsed.data.departmentId !== undefined) {
      const peopleNow =
        nextPeople ??
        (await prisma.taskAssignee.findMany({ where: { taskId: id }, orderBy: { assignedAt: 'asc' }, select: { userId: true } })).map(
          (a) => a.userId,
        );
      // The lead first, as the rule wants.
      const ordered = nextPeople ?? [existing.assigneeId, ...peopleNow.filter((u) => u !== existing.assigneeId)];
      nextDepartmentId = await resolveTaskDepartment(prisma, orgId, ordered, {
        chosen: parsed.data.departmentId,
        keep: existing.departmentId,
      });
    }

    // Somebody taken off the task is no longer working on it now.
    if (nextPeople) await clearFocusOff(id, nextPeople);

    const task = await prisma.task.update({
      where: { id },
      data: {
        ...(title !== undefined ? { title: title.trim() } : {}),
        // The lead follows the first name in the list, so the two can never
        // disagree about who is answerable for the task.
        ...(nextPeople ? { assigneeId: nextPeople[0] } : {}),
        ...(assignedById !== undefined ? { assignedById } : {}),
        ...(reviewerId !== undefined ? { reviewerId } : {}),
        ...(taskType !== undefined ? { taskType } : {}),
        ...(dueDate !== undefined ? { dueDate: new Date(dueDate) } : {}),
        ...(dueTime !== undefined ? { dueTime } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(parsed.data.retainerProjectId !== undefined
          ? { retainerProjectId: parsed.data.retainerProjectId }
          : {}),
        ...(parsed.data.internalProjectId !== undefined
          ? { internalProjectId: parsed.data.internalProjectId }
          : {}),
        ...(parsed.data.companyId !== undefined ? { companyId: parsed.data.companyId } : {}),
        ...(nextDepartmentId !== undefined ? { departmentId: nextDepartmentId } : {}),
        ...(parsed.data.deliverableId !== undefined ? { deliverableId: parsed.data.deliverableId } : {}),
        ...(parsed.data.deliverableQty !== undefined ? { deliverableQty: parsed.data.deliverableQty } : {}),
        ...(nextPeople
          ? {
              // Replace rather than merge: the form sends the whole set, and a
              // merge would make removing somebody impossible.
              assignees: {
                deleteMany: { userId: { notIn: nextPeople } },
                upsert: nextPeople.map((userId) => ({
                  where: { taskId_userId: { taskId: id, userId } },
                  create: { userId },
                  update: {},
                })),
              },
            }
          : {}),
      },
    });

    // What actually moved, not what was submitted. An edit form posts every
    // field it holds, so logging the payload would record five changes for a
    // one-word fix and make the trail useless for answering "who moved this".
    const changed: Record<string, { from: string | boolean | null; to: string | boolean | null }> = {};
    if (title !== undefined && task.title !== existing.title) {
      changed.title = { from: existing.title, to: task.title };
    }
    if (nextPeople && task.assigneeId !== existing.assigneeId) {
      changed.assignee = { from: existing.assigneeId, to: task.assigneeId };
    }
    if (task.departmentId !== existing.departmentId) {
      // By name, so the history reads "Department: Design → Video".
      const ids = [existing.departmentId, task.departmentId].filter((d): d is string => Boolean(d));
      const names = new Map(
        (await prisma.department.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((d) => [d.id, d.name]),
      );
      changed.department = {
        from: existing.departmentId ? (names.get(existing.departmentId) ?? null) : null,
        to: task.departmentId ? (names.get(task.departmentId) ?? null) : null,
      };
    }
    if (task.deliverableId !== existing.deliverableId || task.deliverableQty !== existing.deliverableQty) {
      changed.deliverable = {
        from: existing.deliverableId ? `${existing.deliverableQty}` : null,
        to: task.deliverableId ? `${task.deliverableQty}` : null,
      };
    }
    if (reviewerId !== undefined && task.reviewerId !== existing.reviewerId) {
      changed.reviewer = { from: existing.reviewerId, to: task.reviewerId };
    }
    if (assignedById !== undefined && task.assignedById !== existing.assignedById) {
      changed.assignedBy = { from: existing.assignedById, to: task.assignedById };
    }
    if (taskType !== undefined && task.taskType !== existing.taskType) {
      changed.taskType = { from: existing.taskType, to: task.taskType };
    }
    if (dueTime !== undefined && task.dueTime !== existing.dueTime) {
      changed.dueTime = { from: existing.dueTime, to: task.dueTime };
    }
    if (dueDate !== undefined && task.dueDate.getTime() !== existing.dueDate.getTime()) {
      changed.dueDate = {
        from: existing.dueDate.toISOString().slice(0, 10),
        to: task.dueDate.toISOString().slice(0, 10),
      };
    }
    if (priority !== undefined && task.priority !== existing.priority) {
      changed.priority = { from: existing.priority, to: task.priority };
    }
    if (notes !== undefined && task.notes !== existing.notes) {
      changed.notes = { from: Boolean(existing.notes), to: Boolean(task.notes) };
    }

    /*
     * The repeat. Anyone who can edit the task can change or stop it.
     *
     *   · a value on a task with no live repeat starts one;
     *   · a different value changes the rule — future copies use it, and the
     *     day of the task's current due date;
     *   · null stops it, saying who. Copies already made are never touched.
     *
     * The same value again changes nothing: the stored day is kept, so a copy
     * that was moved off a holiday does not move every copy after it.
     */
    if (repeat !== undefined) {
      const current = existing.repeatId
        ? await prisma.taskRepeat.findUnique({ where: { id: existing.repeatId } })
        : null;
      const live = current && !current.stoppedAt ? current : null;
      const dueDay = dayOf(task.dueDate);
      if (repeat === null && live) {
        const me = await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { name: true } });
        await prisma.taskRepeat.update({
          where: { id: live.id },
          data: { stoppedAt: new Date(), stoppedReason: `Stopped by ${me?.name ?? 'someone'}` },
        });
        changed.repeat = { from: live.frequency, to: null };
      } else if (repeat && !live) {
        const series = await prisma.taskRepeat.create({
          data: { organizationId: orgId, ...ruleFromDueDate(repeat, dueDay), createdById: req.user!.userId },
        });
        await prisma.task.update({ where: { id }, data: { repeatId: series.id } });
        changed.repeat = { from: null, to: repeat };
      } else if (repeat && live && live.frequency !== repeat) {
        await prisma.taskRepeat.update({ where: { id: live.id }, data: ruleFromDueDate(repeat, dueDay) });
        changed.repeat = { from: live.frequency, to: repeat };
      }
    }

    if (Object.keys(changed).length > 0) {
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Task',
          entityId: task.id,
          actorId: req.user!.userId,
          verb: 'task_edited',
          payload: { title: task.title, changed },
        },
      });
    }
    await pushTaskEdited(req.user!, task, assigneesBefore, changed.dueDate ? String(changed.dueDate.to) : null);

    res.json({ success: true, task });
  } catch (error) {
    // Another copy of the same repeat already falls on that day.
    if ((error as { code?: string }).code === 'P2002') {
      res.status(409).json({ success: false, error: 'Another copy of this repeating task is already due that day. Pick a different day.' });
      return;
    }
    // A retainer month's task must sit under one of its projects.
    if (String((error as { message?: string }).message ?? '').includes('tasks_month_card_needs_project')) {
      res.status(400).json({ success: false, error: 'A task on a retainer month has to be under one of its projects.' });
      return;
    }
    next(error);
  }
});

// ── 3c. Delete a Task ───────────────────────────────────────────────────────
//
// Final, from where anybody using Flowzen stands: there is no restore for a
// task. It is a line of work, not a record anybody needs back, and a "Recently
// deleted" list kept surfacing other people's deleted tasks on My Work. The
// confirm dialog is the guard against a slip.
//
// The row itself stays — `deletedAt` is stamped and every read filters it out
// — because the activity log names the task by its title and says who deleted
// it, and a log that points at nothing reads as a hole.
//
// The guard is the project route's idea applied to a task. One nobody finished
// carries no history — it is a typo or a duplicate and should simply go. A
// FINISHED one is history: `computeTaskTypeMedians` reads it to work out how
// long this kind of work usually takes, the allocation cron counts it towards
// who did what this month, and My Work lists it under "done". Removing one
// silently rewrites figures that have already been reported, so it is refused
// and Cancel is offered instead.
//
// Who: whoever created it, whoever it is assigned to, or anybody with
// `work.all` — a Head or Management. Anyone else gets a 403 rather than a 404,
// because the task plainly exists and pretending otherwise is not security.

const canRemove = (req: AuthRequest, task: { createdById: string; assigneeId: string; assignees?: { userId: string }[] }) =>
  task.createdById === req.user!.userId ||
  task.assigneeId === req.user!.userId ||
  // Everybody on it, not only the lead — the second person saw Delete and got a 403.
  (task.assignees ?? []).some((a) => a.userId === req.user!.userId) ||
  (req.user!.permissions ?? []).includes('work.all');

tasksRouter.delete('/:id', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    // Somebody else's task outside a Head's departments is "not found" to them.
    const task = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
      include: { assignees: { select: { userId: true } } },
    });
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    if (!canRemove(req, task)) {
      res.status(403).json({
        success: false,
        error: 'Only the person who created this task, the person it is assigned to, or a Head can delete it',
      });
      return;
    }

    if (task.completedAt || task.status === TaskStatus.DONE || task.status === TaskStatus.CANCELLED) {
      res.status(400).json({
        success: false,
        error:
          'This task has been finished, and how long it took counts towards the timings this team is measured on. Deleting it would change figures already reported.',
      });
      return;
    }

    await prisma.task.update({ where: { id }, data: { deletedAt: new Date() } });
    await clearFocusOn(id);

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Task',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'task_deleted',
        payload: { title: task.title, assigneeId: task.assigneeId },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/*
 * Undo, for the few seconds after a delete.
 *
 * The drawer's comment promised a delete "undoable from the toast", and there
 * was nothing behind it — a slip on the wrong row lost the task. The toast
 * now offers Undo for a few seconds, and this puts the row back. Same people
 * as deleting it; the activity log says who restored it.
 */
tasksRouter.post('/:id/restore', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const task = await prisma.task.findFirst({
      // `deletedAt` at the top: lib/prisma.ts hides deleted rows unless the
      // query names `deletedAt` there, and the access filter wraps everything
      // it is given in an AND — so the deleted task was hidden from its own restore.
      where: { ...(await taskChangeableWhere(req.user!, { id, organizationId: orgId })), deletedAt: { not: null } },
    });
    if (!task) {
      res.status(404).json({ success: false, error: 'Deleted task not found' });
      return;
    }
    if (!canRemove(req, task)) {
      res.status(403).json({
        success: false,
        error: 'Only the person who created this task, the person it is assigned to, or a Head can bring it back',
      });
      return;
    }

    await prisma.task.update({ where: { id }, data: { deletedAt: null } });
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Task',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'task_restored',
        payload: { title: task.title, assigneeId: task.assigneeId },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// ── Working on now ──────────────────────────────────────────────────────────
//
// A person says which of their own open tasks they are on (Team plan 1). One
// at a time — choosing another replaces it — and only they can set it: a Head
// does not say what somebody else is doing. A task still To do moves to In
// progress, because saying you are on it is starting it.
//
// Nothing about it is timed or logged. The status change it makes is logged
// like any other. Clearing it is `DELETE /api/me/focus`.

tasksRouter.post('/:id/focus', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const me = req.user!.userId;
    const id = String(req.params.id);

    // Out of reach is "not found", as on every route that changes a task.
    const task = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
      select: { id: true, title: true, status: true, assignees: { select: { userId: true } } },
    });
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    if (!task.assignees.some((a) => a.userId === me)) {
      res.status(403).json({ success: false, error: 'Only the people on a task can say they are working on it.' });
      return;
    }
    const refused = focusRefusal(task);
    if (refused) {
      res.status(400).json({ success: false, error: refused });
      return;
    }

    const started = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: me }, data: { focusTaskId: id } });
      if (task.status !== TaskStatus.TODO) return false;
      // Conditional, so a status somebody else set a moment ago is not undone.
      const moved = await tx.task.updateMany({
        where: { id, status: TaskStatus.TODO },
        data: { status: TaskStatus.IN_PROGRESS },
      });
      return moved.count > 0;
    });

    if (started) {
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Task',
          entityId: id,
          actorId: me,
          verb: 'task_status_changed',
          payload: { from: TaskStatus.TODO, to: TaskStatus.IN_PROGRESS },
        },
      });
    }

    res.json({
      success: true,
      focus: { id: task.id, title: task.title, status: started ? TaskStatus.IN_PROGRESS : task.status },
    });
  } catch (error) {
    next(error);
  }
});

// ── 4. Change Task Status ───────────────────────────────────────────────────
//
// DONE and CANCELLED both stop the clock (§11.4: completedAt stops it) —
// neither is "still open" work, and moving out of either back to an active
// status is a reopen, incrementing reopenCount, the same way marking work
// done early and reopening it always has. This used to accept any raw
// string with no validation at all.

const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'ON_HOLD', 'DONE', 'CANCELLED'] as const;
const FINISHED_STATUSES: string[] = ['DONE', 'CANCELLED'];

tasksRouter.patch('/:id/status', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const { status } = req.body;

    if (typeof status !== 'string' || !TASK_STATUSES.includes(status as (typeof TASK_STATUSES)[number])) {
      res.status(400).json({ success: false, error: 'Invalid task status' });
      return;
    }

    // Somebody else's task outside a Head's departments is "not found" to them.
    const task = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
    });
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }

    let completedAt: Date | null = task.completedAt;
    let reopenCount = task.reopenCount;
    const wasFinished = FINISHED_STATUSES.includes(task.status);
    const isFinished = FINISHED_STATUSES.includes(status);

    if (isFinished && !wasFinished) {
      completedAt = new Date();
    } else if (!isFinished && wasFinished) {
      completedAt = null;
      reopenCount += 1;
    }

    /*
     * Leaving On hold closes the wait here, in the same write — the minutes
     * waited go into `waitingTotalMinutes`, exactly as /resume does.
     *
     * Every screen used to take a task off hold in two requests: /resume
     * (which moves it to In progress), then this route for where it was
     * really going. When the second failed, or the screen's copy of the task
     * was out of date, the task was left In progress — a task somebody had
     * just marked Done showed as In progress.
     */
    const leavingHold = task.status === TaskStatus.ON_HOLD && status !== 'ON_HOLD';
    // Working minutes, not wall-clock: the total is taken off a working-time clock.
    const waitedMinutes = leavingHold ? heldMinutesOn(await loadWorkCalendar(orgId), task.waitingSince, new Date()) : 0;

    const updated = await prisma.task.update({
      where: { id },
      data: {
        status: status as TaskStatus,
        completedAt,
        reopenCount,
        ...(leavingHold
          ? { waitingOn: null, waitingSince: null, waitingTotalMinutes: task.waitingTotalMinutes + waitedMinutes }
          : {}),
      },
    });
    // Done, cancelled or on hold: nobody is working on it now any more.
    if (ENDS_FOCUS.includes(status as TaskStatus)) await clearFocusOn(id);
    // A follow-up done is the client contacted: their open deals record the
    // touch, so the stalled-deal rule does not chase them again tomorrow.
    if (status === TaskStatus.DONE && !wasFinished) await recordFollowUpDone(task, req.user!.userId);
    // Finished: the person who gave it hears (Notifications Plan 1). Every
    // finish comes through here — the drawer, My Work, Zen and the public API.
    if (status === TaskStatus.DONE && !wasFinished && completedAt) await pushTaskFinished(req.user!, task, completedAt);

    const verb = isFinished && !wasFinished ? (status === 'DONE' ? 'task_completed' : 'task_cancelled') : !isFinished && wasFinished ? 'task_reopened' : 'task_status_changed';
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Task',
        entityId: id,
        actorId: req.user!.userId,
        verb,
        payload: { from: task.status, to: status },
      },
    });

    res.json({ success: true, task: updated });
  } catch (error) {
    next(error);
  }
});

// ── 5. Pause Clock on Hold (Waiting On) ─────────────────────────────────────

/*
 * What it is waiting on — or nothing (QA19 fixes plan, F06).
 *
 * Every screen sent CLIENT, hard-coded, so an internal task with no client
 * read "waiting on the client". The question is asked now: the client (only
 * for a task that has one), someone else, or left out — null — for a task that
 * is just on hold. The clock pauses the same either way.
 */
const waitSchema = z.object({
  waitingOn: z.nativeEnum(WaitingOn).nullable().optional(),
});

tasksRouter.post('/:id/wait', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = waitSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    // Unlike its siblings this update went straight to prisma.task.update by
    // bare id, with no check that the task belongs to the caller's org — a
    // tenant-isolation gap the other four task mutations don't have.
    // Somebody else's task outside a Head's departments is "not found" to them.
    const existing = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    const waitingOn = parsed.data.waitingOn ?? null;
    if (waitingOn === WaitingOn.CLIENT && !taskHasClient(existing)) {
      res.status(400).json({
        success: false,
        error: 'This task has no client to wait on. Put it on hold waiting on someone else, or just on hold.',
      });
      return;
    }

    // A finished task put on hold is reopened, as the status route reopens one:
    // it is open work again, so it loses its completed date and counts a reopen.
    const reopening = existing.status === TaskStatus.DONE || existing.status === TaskStatus.CANCELLED;
    const updated = await prisma.task.update({
      where: { id },
      data: {
        status: TaskStatus.ON_HOLD,
        waitingOn,
        waitingSince: new Date(),
        ...(reopening ? { completedAt: null, reopenCount: existing.reopenCount + 1 } : {}),
      },
    });
    // On hold is waiting, not working.
    await clearFocusOn(id);

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Task',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'task_waiting',
        payload: { waitingOn },
      },
    });

    res.json({ success: true, task: updated });
  } catch (error) {
    next(error);
  }
});

// ── 6. Resume Clock from Hold ───────────────────────────────────────────────

tasksRouter.post('/:id/resume', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    // Somebody else's task outside a Head's departments is "not found" to them.
    const task = await prisma.task.findFirst({
      where: await taskChangeableWhere(req.user!, { id, organizationId: orgId, deletedAt: null }),
    });
    if (!task) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    /*
     * Only a task on hold can be resumed. This accepted any status, so a
     * screen holding an out-of-date "On hold" copy of a task somebody had
     * since finished moved the Done (or Cancelled) task back to In progress —
     * with its completed date still set and no reopen counted.
     */
    if (task.status !== TaskStatus.ON_HOLD) {
      const now = task.status === TaskStatus.DONE ? 'done' : task.status === TaskStatus.CANCELLED ? 'cancelled' : null;
      res.status(409).json({
        success: false,
        error: now ? `This task is ${now}. It isn't on hold any more. Refresh to see it as it is now.` : "This task isn't on hold.",
      });
      return;
    }

    // Working minutes, not wall-clock: `waitingTotalMinutes` is taken off a
    // working-time clock, so a weekend on hold must not take 48 hours off it.
    const additionalMinutes = heldMinutesOn(await loadWorkCalendar(orgId), task.waitingSince, new Date());

    const updated = await prisma.task.update({
      where: { id },
      data: {
        status: TaskStatus.IN_PROGRESS,
        waitingOn: null,
        waitingSince: null,
        waitingTotalMinutes: task.waitingTotalMinutes + additionalMinutes,
      },
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Task',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'task_resumed',
        payload: { waitedMinutes: additionalMinutes },
      },
    });

    res.json({ success: true, task: updated });
  } catch (error) {
    next(error);
  }
});

// ── 7. One Task ─────────────────────────────────────────────────────────────

/**
 * GET /api/tasks/:id — one task, in the shape a My Work row has.
 *
 * What /my-work?task=… opens when the task is not on the reader's own list:
 * the bell, the brief and Zen all link a task that way, and a Head follows
 * those links to somebody else's work. The approval drawer used to answer
 * them; with approval gone this is what does. Only for whoever may read the
 * task (services/taskAccess.ts) — anybody else is told "not found".
 *
 * Declared last, so `/my`, `/all` and `/targets` are never read as an id.
 */
tasksRouter.get('/:id', requirePermission('work.own'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const t = await prisma.task.findFirst({
      where: await taskReadableWhere(req.user!, { id: String(req.params.id), organizationId: orgId, deletedAt: null }),
      include: {
        monthCard: { select: { month: true, retainerId: true, retainer: { select: { company: { select: { name: true } } } } } },
        project: { select: { name: true, company: { select: { name: true } } } },
        internalProject: { select: { id: true, name: true } },
        company: { select: { name: true } },
        ...TASK_PEOPLE,
      },
    });
    if (!t) {
      res.status(404).json({ success: false, error: 'Task not found' });
      return;
    }
    const calendar = await loadWorkCalendar(orgId);
    const workingHours = taskWorkingTime(calendar, t);
    const [task] = await withRepeatNext(orgId, [
      {
        id: t.id,
        title: t.title,
        workType: t.workType,
        workId: t.workId,
        status: t.status,
        priority: t.priority,
        waitingOn: waitingOnShown(t),
        hasClient: taskHasClient(t),
        waitingSince: t.waitingSince,
        waitingTotalMinutes: t.waitingTotalMinutes,
        dueDate: t.dueDate,
        dueTime: t.dueTime,
        assignedAt: t.assignedAt,
        completedAt: t.completedAt,
        reopenCount: t.reopenCount,
        notes: t.notes,
        taskType: t.taskType,
        assignee: personOut(t.assignee),
        assignees: t.assignees.map((a) => personOut(a.user)),
        assignedBy: t.assignedBy,
        creator: t.creator,
        reviewer: t.reviewer,
        // Which department it is for (Departments Plan 5).
        department: t.department,
        // The retainer deliverable it counts towards, and how many (retainer health plan).
        deliverableId: t.deliverableId,
        deliverableQty: t.deliverableQty,
        monthCardId: t.monthCardId,
        clientName: t.monthCard?.retainer.company.name || t.project?.company.name || t.company?.name || 'Internal',
        monthCardMonth: t.monthCard?.month ?? null,
        projectName: t.project?.name ?? t.internalProject?.name ?? null,
        internalProjectId: t.internalProjectId,
        internalProjectName: t.internalProject?.name ?? null,
        // What the drawer's edit form moves it between: the retainer's pieces of
        // work, and (on an internal task) the client it is about.
        retainerId: t.monthCard?.retainerId ?? null,
        retainerProjectId: t.retainerProjectId,
        companyId: t.companyId,
        workingHoursText: workingHours.formatted,
        workingMinutes: workingHours.totalMinutes,
        typeMedianMinutes: null,
        typeMedianText: null,
        repeat: t.repeat,
      },
    ]);
    res.json({ success: true, task });
  } catch (error) {
    next(error);
  }
});
