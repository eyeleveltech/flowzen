import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { resolveTaskDepartment } from '../services/departmentMembership.js';
import { personOut } from '../services/taskPeople.js';
import { authenticate, hasPermission, type AuthRequest } from '../middleware/auth.js';
import { parsePagination } from '../utils/query.js';
import { TaskWorkType, TaskStatus, type Prisma } from '@prisma/client';
import { canReadTask, readableTaskIds } from '../services/taskAccess.js';
import { FOLLOW_UP_TASK_TYPE } from '../services/followUpTask.js';
import {
  ACTIVITY_READ_PERMISSION as READ_PERMISSION,
  canReadActivityType,
  stripMoney,
} from '../utils/activityAccess.js';

/**
 * The audit trail — who did what, and when.
 *
 * ─── What this used to be ───────────────────────────────────────────────────
 *
 * Organisation-scoped and otherwise WIDE OPEN. Any signed-in person could ask
 * for the whole feed, and 29 of 82 rows on a real database carried a rupee
 * figure in their payload: invoice amounts, cost amounts with vendor and
 * category, retainer monthly values, project quoted values, proposal won
 * values. A designer with nothing but `work.own` — correctly refused /costs,
 * /forecast, /companies and retainer profitability — could read all of it from
 * here in one request.
 *
 * Every `money.figures` gate in the product was bypassable through this one
 * endpoint. A gate that one unguarded route walks around is not a gate.
 *
 * ─── The two rules now ──────────────────────────────────────────────────────
 *
 * 1. WHICH ROWS. Each entity type names the permission its own screen needs,
 *    exactly as `search.ts` does. You can read the history of a thing if you
 *    could have opened the thing.
 *
 * 2. WHAT IS IN THEM. Money keys are stripped from the payload without
 *    `money.figures`, even for somebody allowed to see the row. Being able to
 *    open a project is not the same as being allowed to read what it is worth,
 *    and the feed must not become the back door for the second question.
 *
 * 3. A TASK'S HISTORY (security fixes plan, H1). Tasks had no permission of
 *    their own here, so anybody signed in read every task's history — titles,
 *    review links, and approvers' feedback on other people's work — while the
 *    task itself answered "You can't see this task." Now a task's history goes
 *    only to the people who may read the task (services/taskAccess.ts), and
 *    any other task is "not found".
 *
 * 4. NO EMAILS. Each row names who did it; an actor's email address is never
 *    in the feed. People's details have their own screen and their own gate.
 */

export const activitiesRouter = Router();

activitiesRouter.use(authenticate);

/**
 * GET /api/activities — one entity's history, or the feed you are allowed.
 *
 * `entityType` + `entityId` is how every real caller uses this: the timeline on
 * a project, a client, a deal. An unfiltered request is answered with only the
 * entity types the caller could have opened anyway.
 */
activitiesRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const { entityType, entityId } = req.query;

    /**
     * One thing's whole history, or a page of the general feed.
     *
     * These are different questions and were sharing a limit of 20. A named
     * entity's history is naturally bounded — a busy project accumulates a few
     * dozen events over its life — and it is read as a TIMELINE, so cutting it
     * at twenty drops the beginning of the story with nothing on screen saying
     * so and no control to ask for the rest. The unfiltered feed is a firehose
     * with no natural end and keeps the small page.
     */
    const scoped = typeof entityId === 'string' && entityId.length > 0;
    const { page, limit, skip, take } = parsePagination(
      req.query,
      scoped ? { defaultLimit: 200, maxLimit: 500 } : { defaultLimit: 20, maxLimit: 100 },
    );

    const where: Prisma.ActivityWhereInput = { organizationId: orgId };

    if (typeof entityType === 'string' && entityType) {
      if (!canReadActivityType(req, entityType)) {
        res.status(403).json({
          success: false,
          error: 'Insufficient permissions',
          detail: `Reading ${entityType} history requires the '${READ_PERMISSION[entityType] ?? 'unknown'}' permission switch.`,
        });
        return;
      }
      where.entityType = entityType;
      if (entityType === 'Task') {
        if (typeof entityId === 'string' && entityId) {
          // A task this person cannot read is "not found", as on every task route.
          if (!(await canReadTask(req.user!, entityId))) {
            res.status(404).json({ success: false, error: 'Task not found' });
            return;
          }
          where.entityId = entityId;
        } else {
          const ids = await readableTaskIds(req.user!);
          if (ids) where.entityId = { in: ids };
        }
      } else if (typeof entityId === 'string' && entityId) {
        where.entityId = entityId;
      }
    } else {
      // No entity named: answer with the types this person could open anyway,
      // rather than everything in the organisation — and of the tasks, only
      // the ones they may read.
      const allowed = Object.keys(READ_PERMISSION).filter((t) => canReadActivityType(req, t));
      if (allowed.length === 0) {
        res.json({ success: true, data: [], activities: [], meta: { page, limit, total: 0, totalPages: 1 } });
        return;
      }
      const ids = allowed.includes('Task') ? await readableTaskIds(req.user!) : null;
      if (ids) {
        where.OR = [
          { entityType: { in: allowed.filter((t) => t !== 'Task') } },
          { entityType: 'Task', entityId: { in: ids } },
        ];
      } else {
        where.entityType = { in: allowed };
      }
    }

    const [activities, total] = await Promise.all([
      prisma.activity.findMany({
        where,
        orderBy: { at: 'desc' },
        skip,
        take,
        include: {
          // Name only: an email address is never part of the feed.
          actor: { select: { id: true, name: true, department: { select: { name: true } } } },
        },
      }),
      prisma.activity.count({ where }),
    ]);

    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    // The actor's department by name, from its record (Departments Plan 4).
    const withActor = activities.map((a) => ({ ...a, actor: personOut(a.actor) }));
    const data = canSeeFigures
      ? withActor
      : withActor.map((a) => ({ ...a, payload: stripMoney(a.payload) }));

    res.json({
      success: true,
      data,
      activities: data,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (e) {
    next(e);
  }
});

/**
 * What a person may write here: a touch they had with somebody, and nothing
 * else.
 *
 * `verb` was free text and `payload` any object, so anybody signed in could
 * write `proposal_lost` with `{ lostFromStage: "WON" }` — which "Reopen" reads
 * back to decide the stage a deal returns to — or a `payment_recorded` with
 * figures in it, and the timeline showed it as what the app had done. Every
 * other verb is written by the route that did the thing.
 */
export const LOGGABLE_VERBS = ['call_logged', 'meeting_logged', 'email_logged', 'whatsapp_logged', 'note_logged'] as const;

const logSchema = z.object({
  entityType: z.string().min(1),
  entityId: z.string().min(1),
  verb: z.enum(LOGGABLE_VERBS, {
    errorMap: () => ({ message: 'Only a call, meeting, email, WhatsApp or note can be logged here.' }),
  }),
  // The Log dialog's fields. Anything else is dropped rather than stored.
  payload: z
    .object({
      message: z.string().max(500).optional(),
      body: z.string().max(10_000).nullable().optional(),
      direction: z.enum(['IN', 'OUT']).nullable().optional(),
      occurredAt: z.string().max(40).optional(),
      followUpDate: z.string().max(40).optional(),
    })
    .optional(),
});

/**
 * Which table an entity type lives in, so a logged row can be proved to point
 * at something real inside the caller's own organisation.
 *
 * Without this the audit trail was writable fiction: `entityId:
 * "does-not-exist-at-all"` came back 201. An audit log anybody can put
 * arbitrary rows into is not evidence of anything.
 */
const ENTITY_EXISTS: Record<string, (id: string, orgId: string) => Promise<boolean>> = {
  Company: (id, orgId) =>
    prisma.company.findFirst({ where: { id, organizationId: orgId }, select: { id: true } }).then(Boolean),
  Proposal: (id, orgId) =>
    prisma.proposal.findFirst({ where: { id, organizationId: orgId, deletedAt: null }, select: { id: true } }).then(Boolean),
  Project: (id, orgId) =>
    prisma.project.findFirst({ where: { id, organizationId: orgId }, select: { id: true } }).then(Boolean),
  Task: (id, orgId) =>
    prisma.task.findFirst({ where: { id, organizationId: orgId, deletedAt: null }, select: { id: true } }).then(Boolean),
  Retainer: (id, orgId) =>
    prisma.retainer.findFirst({ where: { id, organizationId: orgId }, select: { id: true } }).then(Boolean),
  MonthCard: (id, orgId) =>
    prisma.monthCard
      .findFirst({ where: { id, retainer: { organizationId: orgId } }, select: { id: true } })
      .then(Boolean),
  Asset: (id, orgId) =>
    prisma.asset.findFirst({ where: { id, organizationId: orgId }, select: { id: true } }).then(Boolean),
};

/**
 * POST /api/activities — record that something happened.
 *
 * Deliberately open to any signed-in person for the entity types they can
 * read: logging that you spoke to a client is the single most common thing
 * anybody does, and gating it behind a role is how a CRM stops describing
 * reality. What is NOT open is inventing rows — the entity has to exist, in
 * this organisation, and be one this person could have opened.
 */
activitiesRouter.post('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = logSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const { entityType, entityId, verb, payload } = parsed.data;

    const exists = ENTITY_EXISTS[entityType];
    if (!exists) {
      res.status(400).json({
        success: false,
        error: `Nothing can be logged against a ${entityType}.`,
      });
      return;
    }

    if (!canReadActivityType(req, entityType)) {
      res.status(403).json({
        success: false,
        error: 'Insufficient permissions',
        detail: `Logging against a ${entityType} requires the '${READ_PERMISSION[entityType] ?? 'unknown'}' permission switch.`,
      });
      return;
    }

    if (!(await exists(entityId, orgId))) {
      res.status(404).json({ success: false, error: `That ${entityType.toLowerCase()} does not exist.` });
      return;
    }

    const activity = await prisma.activity.create({
      data: {
        organizationId: orgId,
        actorId: userId,
        entityType,
        entityId,
        verb,
        payload: (payload as any) || {},
      },
    });

    // Brief §11.1 step 5: logging a meeting raises the next step itself,
    // rather than leaving it to whoever remembers to come back and create one.
    let followUpTask: { id: string } | null = null;
    const followUpDate = (payload as any)?.followUpDate;
    if (verb === 'meeting_logged' && entityType === 'Company' && followUpDate) {
      const company = await prisma.company.findFirst({ where: { id: entityId, organizationId: orgId } });
      if (company) {
        followUpTask = await prisma.task.create({
          data: {
            organizationId: orgId,
            title: `Follow up: ${company.name}`,
            workType: TaskWorkType.INTERNAL,
            taskType: FOLLOW_UP_TASK_TYPE,
            companyId: company.id,
            assigneeId: company.ownerId ?? userId,
            createdById: userId,
            dueDate: new Date(followUpDate),
            assignedAt: new Date(),
            status: TaskStatus.TODO,
            notes: (payload as any)?.message ? `From meeting: ${(payload as any).message}` : null,
            // The join is what My Work and a person's load read now, so a task
            // created without a row here belongs to nobody.
            assignees: { create: { userId: company.ownerId ?? userId } },
            // The owner's main department (Departments Plan 5).
            departmentId: await resolveTaskDepartment(prisma, orgId, [company.ownerId ?? userId]),
          },
        });
      }
    }

    res.status(201).json({ success: true, activity, followUpTask });
  } catch (e) {
    next(e);
  }
});
