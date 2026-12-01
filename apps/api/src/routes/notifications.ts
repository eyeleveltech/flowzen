import { Router, type Response, type NextFunction } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, hasPermission, type AuthRequest, type UserSession } from '../middleware/auth.js';
import type { PermissionKey } from '@flowzen/shared';
import { EVENT_RULES } from '../services/alertRules.js';
import { linkForUser } from '../utils/recordLink.js';
import { teamScope } from '../services/teamScope.js';
import { alertClauseCache, alertClauseKey } from '../services/alertClauseCache.js';

/**
 * The bell.
 *
 * ─── What this used to be ───────────────────────────────────────────────────
 *
 * Organisation-scoped and otherwise wide open — the same shape `activities.ts`
 * had before it was fixed, and with the same consequence. Every signed-in
 * person got the same twenty alerts, verified against the live database: the
 * founder, a department head, business development and a designer with nothing
 * but `work.own` all received an identical payload. Among it:
 *
 *   PROJECT_OVER_ESTIMATE  "…has spent past its estimate of 190000."
 *   INVOICE_OVERDUE        client, invoice number, days past due
 *   MEMBER_OVERALLOCATED   who is committed past 100% of their month
 *
 * A designer is refused /money, /forecast and every `money.figures` gate, and
 * could read a project's cost estimate and another person's commitments out of
 * the bell. Every alert rule now names the permission its own SCREEN needs.
 *
 * ─── And read state was shared by the whole company ─────────────────────────
 *
 * `Alert.acknowledgedById` is one column on a row the organisation shares, so
 * the first person to press "Mark all read" cleared the badge for everybody.
 * On the live database 41 of 44 open alerts carried one manager's id — which
 * is why all four roles above reported an unread count of exactly 3. Reading
 * is now per person (`AlertRead`), and acknowledgement stays what it always
 * was: the organisation recording that somebody has taken this on.
 */

export const notificationsRouter = Router();

notificationsRouter.use(authenticate);

/**
 * The permission each alert's own screen requires.
 *
 * `undefined` means everybody — the asset register is open to anyone signed
 * in, so an overdue camera is too. A rule NOT in this map is withheld rather
 * than shown: a new rule should stay quiet until somebody decides who it is
 * for, which is the safe direction to fail.
 */
export const RULE_PERMISSION: Record<string, PermissionKey | readonly PermissionKey[] | undefined> = {
  // Somebody else's overdue task is a fact about the team. Your own is a fact
  // about you — see MINE_REGARDLESS below, which lets these three through to
  // the person the task belongs to whatever their permissions say.
  TASK_OVERDUE: 'work.team',
  TASK_AGING: 'work.team',
  TASK_WAITING_HOLD: 'work.team',
  MEMBER_OVERALLOCATED: 'work.team',

  // The work itself.
  PROJECT_BEHIND_SCHEDULE: 'work.all',
  RETAINER_EXPIRING: 'work.all',
  RETAINER_NO_CONTRACT: 'work.all',
  // A retainer client whose latest month is Red (retainer health plan).
  CLIENT_HEALTH_RED: 'work.all',

  // Names a cost estimate in the message, so it is a figure.
  PROJECT_OVER_ESTIMATE: 'money.figures',

  // Paid / unpaid / overdue is the status gate, not the figures gate.
  INVOICE_OVERDUE: 'money.status',
  INVOICE_AGING_60: 'money.status',
  MONTH_CARD_NOT_INVOICED: 'money.status',
  // Billing the month is Accounts' job, so it reaches them.
  RETAINER_PROFORMA_NOT_RAISED: 'money.status',

  // Selling.
  PROPOSAL_STALLED: 'pipeline.read',
  // Prices are Management's, so a draft waiting to be priced is theirs to hear about.
  PROPOSAL_REVIEW_REQUESTED: 'setup.admin',
  // An API key made or revoked: whoever looks after Settings hears about it.
  API_KEY_CHANGED: 'setup.admin',
  VERBAL_NO_ADVANCE: 'pipeline.read',
  // A proforma is a request for money: whoever sells it, and Accounts who
  // collect it (Money Plan 2, decision 12). Any one of these opens it.
  PROFORMA_EXPIRED: ['pipeline.read', 'money.figures'],
  PROFORMA_UNPAID: ['pipeline.read', 'money.figures'],
  CLIENT_QUIET: 'company.read',

  // The month's cost split, which is the Time split screen's own gate.
  ALLOCATIONS_UNCONFIRMED: 'cost.enter',

  // The register is open to everybody signed in, so its alerts are too — a
  // designer needs to know the lens is late back more than anyone.
  ASSET_OVERDUE: undefined,
  ASSET_HELD_BY_INACTIVE_USER: undefined,
  ASSET_REPAIR_STALE: undefined,
  ASSET_WARRANTY_EXPIRING: undefined,
  // Kit people reported, waiting to be confirmed (assets self-service plan):
  // the asset managers' to answer, unlike the register's other alerts.
  ASSET_REQUESTS_OPEN: 'asset.manage',
  // Small items below their "warn me below" (small items and scan plan): the
  // people who buy more.
  SMALL_ITEMS_LOW: 'asset.manage',
};

/**
 * The rules for Management and nobody else — not a permission, the preset,
 * exactly as `requireManagement()` gates their screen. Subscriptions are
 * what the studio pays for, platform by platform (Subscriptions plan,
 * decisions 1 and 8): a Head granted `setup.admin` runs Settings, not the
 * studio's spending.
 */
export const MANAGEMENT_RULES = [
  'SUBSCRIPTION_RENEWAL_DUE',
  'SUBSCRIPTION_PRICE_UP',
  'SUBSCRIPTION_INVOICE_MISSING',
  // What people find confusing, and the monthly usage review (Ease Plan 3):
  // Setup → Feedback and Usage are Management's screens, so these are too.
  'FEEDBACK_NEW',
  'USAGE_REVIEW',
] as const;

/**
 * Also Management's, but about a PERSON — "Harish opened 25 logins in 10
 * minutes", "Akmal no longer has Management access" (Credentials plan,
 * decision 6). Every other Management member hears it; the person it names
 * does not.
 */
export const MANAGEMENT_PEOPLE_RULES = ['CREDENTIAL_UNUSUAL_ACTIVITY', 'CREDENTIAL_ACCESS_LOST'] as const;

/**
 * The rules that reach you about your OWN work, whatever you may see.
 *
 * Six of fourteen people are EMPLOYEE, holding `work.own` and nothing else, so
 * every task rule above was closed to them and their bell was structurally
 * empty — permanently, by construction. Meanwhile the scanner was raising
 * nineteen TASK_OVERDUE alerts, one of which read "Task ... assigned to Sneha
 * (Designer) is overdue", and showing it to everyone except Sneha.
 *
 * The permission is not wrong: somebody else's overdue task IS a fact about
 * the team. It just never asked the other question — whether the task is
 * yours. These three rules all hang off a Task, so that question has an
 * answer.
 *
 * Deliberately only the task rules. MEMBER_OVERALLOCATED is about how work has
 * been shared out, which is a decision somebody else makes and should hear
 * about first.
 */
export const MINE_REGARDLESS = ['TASK_OVERDUE', 'TASK_AGING', 'TASK_WAITING_HOLD'] as const;

/**
 * The calendar's alerts this person should see: the morning-of reminder and
 * "booked / moved / cancelled", for events they are on.
 *
 * Not a permission: the audience is the event's
 * people. Somebody taken off an event stops seeing its alerts; a cancelled
 * event keeps its people, so its "Cancelled" row still reaches them. Only
 * recent events are looked at — older alerts are resolved by the worker.
 */
export async function eventAlertClauses(orgId: string, userId: string, now = new Date()): Promise<Prisma.AlertWhereInput[]> {
  const since = new Date(now.getTime() - 3 * 86_400_000);
  const rows = await prisma.calendarEventAttendee.findMany({
    where: { userId, event: { organizationId: orgId, endsAt: { gte: since } } },
    select: { eventId: true },
  });
  if (rows.length === 0) return [];
  return [{ rule: { in: EVENT_RULES }, entityType: 'CalendarEvent', entityId: { in: rows.map((r) => r.eventId) } }];
}

/**
 * The rules that reach the OWNER of the thing, and nobody else.
 *
 * Not in RULE_PERMISSION, on purpose: "your internal project is past its
 * target date" is a nudge to the one person answerable for it (Internal work
 * plan, decision 5), not a fact for everybody who can see Live work.
 */
export const OWNER_RULES = ['INTERNAL_PROJECT_OVERDUE'] as const;

/**
 * And the retainer's owner: from the 25th, "how is this client this month?"
 * when nobody has set the month's health (retainer health plan, decision 6).
 */
export const RETAINER_OWNER_RULES = ['CLIENT_HEALTH_NOT_SET'] as const;

/** The owner rules about the internal projects and retainers this person owns. */
export async function ownerAlertClauses(orgId: string, userId: string): Promise<Prisma.AlertWhereInput[]> {
  const [owned, retainers] = await Promise.all([
    prisma.internalProject.findMany({ where: { organizationId: orgId, ownerId: userId }, select: { id: true } }),
    prisma.retainer.findMany({ where: { organizationId: orgId, ownerId: userId }, select: { id: true } }),
  ]);
  return [
    ...(owned.length ? [{ rule: { in: [...OWNER_RULES] }, entityType: 'InternalProject', entityId: { in: owned.map((p) => p.id) } }] : []),
    ...(retainers.length
      ? [{ rule: { in: [...RETAINER_OWNER_RULES] }, entityType: 'Retainer', entityId: { in: retainers.map((r) => r.id) } }]
      : []),
  ];
}

/** Everything reaching a person by who they are rather than what they may see. */
export async function peopleAlertClauses(orgId: string, userId: string): Promise<Prisma.AlertWhereInput[]> {
  const [events, owned] = await Promise.all([eventAlertClauses(orgId, userId), ownerAlertClauses(orgId, userId)]);
  return [...events, ...owned];
}

/**
 * The rules about the team rather than the work. A Head hears them only about
 * the people of the departments they lead (Departments Plan 3).
 */
export const TEAM_RULES = ['TASK_OVERDUE', 'TASK_AGING', 'TASK_WAITING_HOLD', 'MEMBER_OVERALLOCATED'] as const;

/**
 * Every alert a person should be told about, as the OR of a where clause.
 *
 * The bell, "Mark all read", reading one, and the 8am digest all ask this,
 * so what a person is mailed and what their bell shows are one rule:
 *
 *   - the rules their permissions open (RULE_PERMISSION);
 *   - for a Head, the team rules only about their own people — an overdue task
 *     somebody in another department is on is that department's business;
 *   - the task rules about their own tasks, whatever their permissions
 *     (MINE_REGARDLESS);
 *   - today's events they are on, and the internal projects they own.
 *
 * An empty list means there is nothing this person may be told.
 */
export async function alertClausesFor(user: UserSession): Promise<Prisma.AlertWhereInput[]> {
  const orgId = user.organizationId;
  const userId = user.userId;

  const allowedRules = Object.keys(RULE_PERMISSION).filter((rule) => {
    const needed = RULE_PERMISSION[rule];
    if (needed === undefined) return true;
    // A list means any one of them.
    return typeof needed === 'string' ? hasPermission(user, needed) : needed.some((p) => hasPermission(user, p));
  });

  const scope = await teamScope(user);
  const isTeamRule = (rule: string) => (TEAM_RULES as readonly string[]).includes(rule);
  const openRules = [
    ...(scope.all ? allowedRules : allowedRules.filter((r) => !isTeamRule(r))),
    ...(user.preset === 'MANAGEMENT' ? MANAGEMENT_RULES : []),
  ];

  /*
   * A Head's team rules, narrowed to their people (and themselves). Looked up
   * from the open alerts rather than from every task those people were ever
   * on, so the list stays the size of what is actually raised.
   */
  const scoped: Prisma.AlertWhereInput[] = [];
  if (!scope.all) {
    const people = [...scope.peopleIds, userId];
    const taskRules = allowedRules.filter((r) => isTeamRule(r) && r !== 'MEMBER_OVERALLOCATED');
    if (taskRules.length > 0) {
      const raised = await prisma.alert.findMany({
        where: { organizationId: orgId, resolvedAt: null, rule: { in: taskRules }, entityType: 'Task' },
        select: { entityId: true },
      });
      const theirs =
        raised.length === 0
          ? []
          : await prisma.task.findMany({
              where: {
                id: { in: Array.from(new Set(raised.map((a) => a.entityId))) },
                organizationId: orgId,
                assignees: { some: { userId: { in: people } } },
              },
              select: { id: true },
            });
      if (theirs.length > 0) {
        scoped.push({ rule: { in: taskRules }, entityType: 'Task', entityId: { in: theirs.map((t) => t.id) } });
      }
    }
    if (allowedRules.includes('MEMBER_OVERALLOCATED')) {
      scoped.push({ rule: 'MEMBER_OVERALLOCATED', entityType: 'User', entityId: { in: people } });
    }
  }

  /*
   * Everything about a task this person is actually on, so the rules above
   * reach the one person who can do something about them even when the team
   * view is closed to them. Only asked for when the permission has not
   * already let those rules through, so nobody pays for a query they do not
   * need.
   */
  const missingTaskRules = MINE_REGARDLESS.filter((r) => !allowedRules.includes(r));
  const myTaskIds =
    missingTaskRules.length > 0
      ? (
          await prisma.task.findMany({
            where: {
              organizationId: orgId,
              deletedAt: null,
              assignees: { some: { userId } },
              // Open work only (Perf Plan 2): these rules are about tasks still
              // owed, and every task a person ever finished made the list longer.
              status: { notIn: ['DONE', 'CANCELLED'] },
            },
            select: { id: true },
          })
        ).map((t) => t.id)
      : [];
  const mine: Prisma.AlertWhereInput[] =
    myTaskIds.length > 0 ? [{ rule: { in: [...missingTaskRules] }, entityType: 'Task', entityId: { in: myTaskIds } }] : [];

  const people = await peopleAlertClauses(orgId, userId);

  // The logins bells: every Management member but the one they are about.
  const aboutOthers: Prisma.AlertWhereInput[] =
    user.preset === 'MANAGEMENT' ? [{ rule: { in: [...MANAGEMENT_PEOPLE_RULES] }, NOT: { entityType: 'User', entityId: userId } }] : [];

  // "Your note was looked at" (Ease Plan 3): to the person who sent it, whoever they are.
  const myFeedback: Prisma.AlertWhereInput = { rule: 'FEEDBACK_LOOKED_AT', entityType: 'FeedbackReply', entityId: userId };
  // "Turn phone notifications on again" (Notifications Plan 1): to the person whose device it was.
  const myPhone: Prisma.AlertWhereInput = { rule: 'PUSH_TURN_ON_AGAIN', entityType: 'PushDevices', entityId: userId };
  // A webhook they made paused itself (API Plan 3): theirs, and only while they are Management.
  const myWebhooks: Prisma.AlertWhereInput[] =
    user.preset === 'MANAGEMENT' ? [{ rule: 'WEBHOOK_PAUSED', entityType: 'WebhookPaused', entityId: userId }] : [];
  // The kit they hold (assets self-service plan): "check the kit you hold", and their requests answered.
  const myKit: Prisma.AlertWhereInput = {
    rule: { in: ['ASSET_STOCK_CHECK', 'ASSET_REQUEST_ANSWERED'] },
    entityType: { in: ['AssetCheck', 'AssetRequestReply'] },
    entityId: userId,
  };

  return [...(openRules.length > 0 ? [{ rule: { in: openRules } }] : []), ...scoped, ...mine, ...people, ...aboutOthers, myFeedback, myPhone, myKit, ...myWebhooks];
}

/**
 * The same clause set, held a minute per person for the bell's own routes
 * (services/alertClauseCache.ts) and cleared when new alerts are announced.
 * Push and the digest call `alertClausesFor` itself, fresh, as they send.
 */
export const bellClausesFor = (user: UserSession): Promise<Prisma.AlertWhereInput[]> =>
  alertClauseCache.get(alertClauseKey(user), () => alertClausesFor(user));

/**
 * What corner of the business a notification is about.
 *
 * The rows said what had happened and never what KIND of thing it was, so a
 * bell holding forty-four of them read as one undifferentiated column: an
 * overdue invoice, a lens that has not come back and an over-committed month all
 * looked alike until you had read the sentence.
 *
 * Taken from the entity type rather than the rule, because that is the same
 * thing `linkFor` uses to decide where the row opens — so the label a person
 * reads and the screen they land on can never drift apart.
 */
const SOURCE: Record<string, string> = {
  Task: 'Tasks',
  User: 'Team',
  Project: 'Projects',
  Retainer: 'Retainers',
  Company: 'Clients',
  Proposal: 'Pipeline',
  Proforma: 'Pipeline',
  Invoice: 'Money',
  MonthCard: 'Money',
  Asset: 'Assets',
  Organization: 'Time split',
  CalendarEvent: 'Calendar',
  InternalProject: 'Internal work',
  ApiKey: 'Settings',
  SubscriptionPlatform: 'Money',
  Feedback: 'Feedback',
  FeedbackReply: 'Feedback',
  PushDevices: 'Phone',
  UsageReview: 'Usage',
  AssetRequest: 'Assets',
  AssetRequestReply: 'Assets',
  AssetCheck: 'Assets',
  StockItems: 'Assets',
  WebhookPaused: 'Settings',
};

/** Where a row opens: utils/recordLink, shared with the calendar. */
/**
 * The link, but only if this person can follow it (see utils/recordLink).
 *
 * Three rules told somebody about something and then sent them nowhere: a Head
 * and a BD both receive INVOICE_OVERDUE, which lands on /money and needs
 * `money.figures` neither of them has; Accounts receives PROJECT_OVER_ESTIMATE,
 * which lands on a project page behind `work.all`. The rule map decides what a
 * person is TOLD; this decides whether the row is also a way there.
 */
const linkFor = (
  entityType: string,
  entityId: string,
  user: AuthRequest['user'],
  rule?: string,
): string | null => {
  // A proposal waiting for review opens on its own page, where Finalise is.
  if (rule === 'PROPOSAL_REVIEW_REQUESTED') return `/quotations/${entityId}`;
  // API keys live in Settings → API, which is setup.admin's like the rule.
  if (rule === 'API_KEY_CHANGED' || rule === 'WEBHOOK_PAUSED') return '/settings?tab=api';
  // A platform opens on Money → Subscriptions, which only Management reach — like the rule.
  if (entityType === 'SubscriptionPlatform') return `/subscriptions?platform=${entityId}`;
  // The logins bells open the Log, filtered to the person they are about.
  if (rule === 'CREDENTIAL_UNUSUAL_ACTIVITY' || rule === 'CREDENTIAL_ACCESS_LOST') return `/logins?tab=log&user=${entityId}`;
  // Feedback and the usage review open on their Setup tabs, Management's like the rules.
  if (rule === 'FEEDBACK_NEW') return '/settings?tab=feedback';
  if (rule === 'USAGE_REVIEW') return '/settings?tab=usage&view=screens';
  // The sender's "looked at" bell says everything there is; it opens nowhere.
  if (rule === 'FEEDBACK_LOOKED_AT') return null;
  // "Turn phone notifications on again" opens where they are turned on.
  if (rule === 'PUSH_TURN_ON_AGAIN') return '/profile#phone-notifications';
  // Kit requests open on the Assets tabs: the managers' list, or the person's own kit.
  if (rule === 'ASSET_REQUESTS_OPEN') return '/assets?tab=requests';
  if (rule === 'SMALL_ITEMS_LOW') return '/assets?tab=small';
  if (rule === 'ASSET_STOCK_CHECK' || rule === 'ASSET_REQUEST_ANSWERED') return '/assets?tab=mine';
  return linkForUser(entityType, entityId, user);
};

/** How many alerts the bell carries. More than a glance, less than a report. */
const FEED_LIMIT = 50;

/**
 * GET /api/notifications — what this person is allowed to be told.
 */
notificationsRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;

    const clauses = await bellClausesFor(req.user!);
    if (clauses.length === 0) {
      res.json({ success: true, notifications: [], unreadCount: 0, total: 0 });
      return;
    }

    const where: Prisma.AlertWhereInput = { organizationId: orgId, resolvedAt: null, OR: clauses };

    /*
     * Two reads at once (Perf Plan 2, decision 4): the page, with whether I
     * have read each of the alerts on it — not every read I ever made — and
     * the two counts together, from one pass over what I may see.
     */
    const [alerts, everything] = await Promise.all([
      prisma.alert.findMany({
        where,
        // Worst first, then newest. A bell that orders purely by time buries
        // an overdue invoice under six task reminders raised a minute later.
        orderBy: [{ severity: 'asc' }, { createdAt: 'desc' }],
        take: FEED_LIMIT,
        include: { reads: { where: { userId }, select: { id: true } } },
      }),
      prisma.alert.findMany({
        where,
        select: { _count: { select: { reads: { where: { userId } } } } },
      }),
    ]);
    const total = everything.length;

    const notifications = alerts.map((a) => ({
      id: a.id,
      type: a.rule,
      title: a.message,
      message: a.message,
      severity: a.severity,
      /** "Money", "Tasks", "Pipeline" — what this is about, at a glance. */
      source: SOURCE[a.entityType] ?? 'Other',
      // A cancelled event has no drawer to open — the calendar itself.
      link:
        a.entityType === 'CalendarEvent' && a.message.startsWith('Cancelled:')
          ? '/calendar'
          : linkFor(a.entityType, a.entityId, req.user, a.rule),
      read: a.reads.length > 0,
      createdAt: a.createdAt,
    }));

    // Counted across everything this person may see, not across the page just
    // fetched — a badge computed from a slice under-reports the moment there
    // are more unread alerts than the slice holds.
    const unreadCount = everything.filter((a) => a._count.reads === 0).length;

    res.json({ success: true, notifications, unreadCount, total });
  } catch (e) {
    next(e);
  }
});

/**
 * PATCH /api/notifications/read-all — clear MY badge.
 *
 * Declared before `/:id/read` so "read-all" is never captured as an id.
 */
notificationsRouter.patch('/read-all', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;

    // Only what this person can see. Marking an alert read that they were
    // never shown would be a strange thing for a button to do.
    const clauses = await bellClausesFor(req.user!);

    const unread =
      clauses.length === 0
        ? []
        : await prisma.alert.findMany({
            where: { organizationId: orgId, resolvedAt: null, OR: clauses, reads: { none: { userId } } },
            select: { id: true },
          });

    if (unread.length > 0) {
      await prisma.alertRead.createMany({
        data: unread.map((a) => ({ alertId: a.id, userId })),
        skipDuplicates: true,
      });
    }

    res.json({ success: true, marked: unread.length });
  } catch (e) {
    next(e);
  }
});

/** PATCH /api/notifications/:id/read — clear one, for me. */
notificationsRouter.patch('/:id/read', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;

    // Prove it is this organisation's alert before writing a row that points
    // at it, and that this person was allowed to be told about it at all.
    const alert = await prisma.alert.findFirst({
      where: { id: String(id), organizationId: orgId },
      select: { id: true, rule: true },
    });
    if (!alert) {
      res.status(404).json({ success: false, error: 'That notification does not exist.' });
      return;
    }

    // Theirs when it would reach them — the same clauses the bell used. Only
    // the clauses that name this rule can match it; a clause that is the rule
    // and nothing else matches outright, the rest are asked of the database.
    const clauses = (await bellClausesFor(req.user!)).filter((c) => {
      const rule = c.rule as string | { in: string[] };
      return typeof rule === 'string' ? rule === alert.rule : rule.in.includes(alert.rule);
    });
    const readable =
      clauses.some((c) => Object.keys(c).length === 1) ||
      (clauses.length > 0 && (await prisma.alert.count({ where: { id: alert.id, OR: clauses } })) > 0);
    if (!readable) {
      res.status(403).json({ success: false, error: 'Insufficient permissions' });
      return;
    }

    await prisma.alertRead.upsert({
      where: { alertId_userId: { alertId: alert.id, userId } },
      create: { alertId: alert.id, userId },
      update: {},
    });

    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});
