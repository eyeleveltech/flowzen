import { createHash } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { logger } from '../utils/logger.js';
import { resolvePermissions, type UserSession } from '../middleware/auth.js';
import { alertClausesFor } from '../routes/notifications.js';
import { EXTERNAL_RULES } from './alertRules.js';
import { linkForUser, taskLink } from '../utils/recordLink.js';
import { addDays, isWorkingDay, loadWorkCalendar, nextWorkingDay, type WorkCalendar } from '../utils/workCalendar.js';
import { localDayAndTime, zonedToUtc } from '../utils/zonedTime.js';

/**
 * Phone notifications (Web Push) — deciding who is told, and when.
 *
 * Nothing here sends. A push is a row in `PushOutbox`; workers/push.cron.ts
 * sends what is due every minute. So a push service that is slow, down or
 * answering errors can never hold up a request, and never undo the thing the
 * push is about.
 *
 * Every helper below is called from the place the thing already happens (the
 * calendar's booking mails, the task routes, the scanner), as one line. Each one swallows its own errors: telling people
 * is best effort, and the save it follows has already committed.
 *
 * The rules, in the order `queuePushFor` applies them:
 *
 *   · the server has VAPID keys, and the organisation's switch is on;
 *   · never the person who caused it — booking yourself tells nobody;
 *   · the person is active, has at least one device, and wants this kind;
 *   · outside working hours it waits for the next working morning's start;
 *   · `(userId, sourceKey)` is unique, so one event is one push however many
 *     times, or by however many paths, it is queued.
 */

export type PushKind =
  | 'CALENDAR'
  | 'TASKS'
  | 'BELL'
  | 'SUMMARY'
  | 'TEST'
  // Notifications Plan 1, Part B.
  | 'YOUR_DAY'
  | 'DUE_SOON'
  | 'FINISHED'
  | 'IMPORTANT';

/** Which preference switch each kind answers to. A summary or a test answers to none. */
export const PREF_FIELD = {
  CALENDAR: 'pushCalendar',
  TASKS: 'pushTasks',
  BELL: 'pushBell',
  YOUR_DAY: 'pushYourDay',
  DUE_SOON: 'pushDueSoon',
  FINISHED: 'pushFinished',
  IMPORTANT: 'pushImportant',
} as const;

export type PushPreferences = {
  pushCalendar: boolean;
  pushTasks: boolean;
  pushBell: boolean;
  pushYourDay: boolean;
  pushDueSoon: boolean;
  pushFinished: boolean;
  pushImportant: boolean;
};

/** The switches, in the order Profile lists them. */
export const PREFERENCE_KEYS = [
  'pushYourDay',
  'pushTasks',
  'pushDueSoon',
  'pushFinished',
  'pushCalendar',
  'pushImportant',
  'pushBell',
] as const satisfies readonly (keyof PushPreferences)[];

/** The schema's own defaults, for a person who has never changed them (no row). */
export const DEFAULT_PREFERENCES: PushPreferences = {
  pushCalendar: true,
  pushTasks: true,
  pushBell: false,
  pushYourDay: true,
  pushDueSoon: true,
  pushFinished: true,
  // Only ever sent to Management, for whom it is on until switched off.
  pushImportant: true,
};

/** Just the switches, from a stored row or the defaults. */
export const preferencesOf = (row: Partial<PushPreferences> | null | undefined): PushPreferences =>
  Object.fromEntries(PREFERENCE_KEYS.map((k) => [k, row?.[k] ?? DEFAULT_PREFERENCES[k]])) as PushPreferences;

// ── The keys (Notifications Plan 1, Part A) ──────────────────────────────────

const env = (name: string) => (process.env[name] ?? '').trim().replace(/^["']|["']$/g, '').trim();
const PUBLIC_KEY = /^B[A-Za-z0-9_-]{86}$/;
const PRIVATE_KEY = /^[A-Za-z0-9_-]{43}$/;
const SUBJECT = /^(mailto:[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+|https:\/\/[^\s<>]+)$/;

/**
 * What is wrong with the three VAPID values, in words an admin can act on —
 * naming the variable, never printing a value. Null when all three are right.
 *
 * The shapes are what `web-push generate-vapid-keys` prints: a public key of
 * 87 base64url characters starting with B, a private key of 43. The subject
 * is `mailto:` and an address with no space or < > (Apple refuses
 * "mailto: <a@b.com>" with BadJwtToken), or an https:// address. Values pasted
 * into the wrong lines are said so, because that is the likeliest mistake.
 */
export function pushKeysProblem(): string | null {
  const pub = env('VAPID_PUBLIC_KEY');
  const priv = env('VAPID_PRIVATE_KEY');
  const subject = env('VAPID_SUBJECT');
  if (!pub && !priv && !subject) {
    return 'Phone notifications are not set up: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are empty.';
  }
  const problems: string[] = [];
  if (!PUBLIC_KEY.test(pub)) {
    problems.push(
      !pub
        ? 'VAPID_PUBLIC_KEY is empty.'
        : 'VAPID_PUBLIC_KEY must be the public key: 87 characters starting with B.',
    );
  }
  if (!PRIVATE_KEY.test(priv)) {
    problems.push(
      !priv
        ? 'VAPID_PRIVATE_KEY is empty.'
        : PUBLIC_KEY.test(priv)
          ? 'VAPID_PRIVATE_KEY holds a public key. The values look like they are in the wrong lines.'
          : 'VAPID_PRIVATE_KEY must be the private key: 43 characters.',
    );
  }
  if (!SUBJECT.test(subject)) {
    problems.push(
      !subject
        ? 'VAPID_SUBJECT is empty. It must look like mailto:you@company.com.'
        : 'VAPID_SUBJECT must look like mailto:you@company.com (no space after "mailto:", no < >) or an https:// address.',
    );
  }
  return problems.length ? problems.join(' ') : null;
}

/** Whether the keys were never set at all, rather than set wrongly. */
export const pushKeysMissing = (): boolean =>
  !env('VAPID_PUBLIC_KEY') && !env('VAPID_PRIVATE_KEY') && !env('VAPID_SUBJECT');

/** All three keys are set, and each has the right shape. Without them, nothing here runs. */
export const pushConfigured = (): boolean => pushKeysProblem() === null;

export const vapidPublicKey = (): string | null => (pushConfigured() ? env('VAPID_PUBLIC_KEY') : null);
export const vapidPrivateKey = (): string => env('VAPID_PRIVATE_KEY');
export const vapidSubject = (): string => env('VAPID_SUBJECT');

/**
 * Which key a device was made with: the first 12 hex characters of a SHA-256
 * of the public key. Kept on each device, so one made with an older key can be
 * found and removed when the keys change.
 */
export const keyTagOf = (publicKey: string): string => createHash('sha256').update(publicKey).digest('hex').slice(0, 12);

/** The current key's tag, or null without working keys. */
export const currentKeyTag = (): string | null => {
  const key = vapidPublicKey();
  return key ? keyTagOf(key) : null;
};

let keysLogged = false;
/** Once per process: the boot log says which value is wrong, never the value. */
export function logPushKeysProblemOnce(): void {
  if (keysLogged) return;
  keysLogged = true;
  const problem = pushKeysProblem();
  // Never set at all is a choice (phone notifications are optional), not a fault.
  if (problem && !pushKeysMissing()) logger.error(`Phone notifications are off: ${problem}`);
}

/** Where a summary, or a push with nowhere better to go, opens: the bell, on My Work. */
export const BELL_URL = '/my-work?bell=1';

// ── What a lock screen may show ──────────────────────────────────────────────

const CURRENCY = /₹|\bRs\.?\s?\d|\bINR\b|\brupees?\b|\blakhs?\b|\bcrores?\b/i;
/** 1,90,000 or 190,000 — a grouped figure is money far more often than not. */
const GROUPED_FIGURE = /\b\d{1,3}(?:,\d{2,3})+\b/;

/**
 * The text without its money.
 *
 * A phone shows a notification to whoever is holding it, locked or not. A
 * sentence carrying a figure is dropped whole rather than having the figure
 * cut out of it ("At this rate it finishes at ." reads as a bug); if every
 * sentence carried one, the figures themselves go.
 */
export function withoutMoney(text: string): string {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !CURRENCY.test(s) && !GROUPED_FIGURE.test(s));
  const out = kept.length
    ? kept.join(' ')
    : text
        .replace(/₹\s?[\d,]+(?:\.\d+)?/g, '')
        .replace(/\b(?:Rs\.?|INR)\s?[\d,]+(?:\.\d+)?/gi, '')
        .replace(/\b\d{1,3}(?:,\d{2,3})+(?:\.\d+)?\b/g, '');
  return out.replace(/\s+/g, ' ').trim();
}

/** Short: a title and one line. */
export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Only a path inside Flowzen. Anything else opens My Work. */
export function internalUrl(url: string | null | undefined): string {
  if (!url || !url.startsWith('/') || url.startsWith('//') || url.includes('\\')) return '/my-work';
  return url;
}

/** "Fri 10 Oct", for a due date stored as a calendar day. */
export const dayWords = (day: Date | string): string => {
  const iso = typeof day === 'string' ? day.slice(0, 10) : day.toISOString().slice(0, 10);
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
};

// ── When ─────────────────────────────────────────────────────────────────────

const hhmm = (hour: number) => `${String(Math.min(Math.max(hour, 0), 23)).padStart(2, '0')}:00`;

/**
 * When a push made now may be sent: now, inside working hours on a working
 * day; otherwise the start of the next working morning. A holiday is not a
 * working day, so Diwali's pushes arrive the morning after.
 */
export function pushDueAt(calendar: WorkCalendar, timezone: string, now: Date): Date {
  const { date, time } = localDayAndTime(now, timezone);
  const [h, m] = time.split(':').map(Number);
  const minutes = h * 60 + m;
  if (isWorkingDay(calendar, date)) {
    if (minutes >= calendar.startHour * 60 && minutes < calendar.endHour * 60) return now;
    if (minutes < calendar.startHour * 60) return zonedToUtc(date, hhmm(calendar.startHour), timezone);
  }
  return zonedToUtc(nextWorkingDay(calendar, addDays(date, 1)), hhmm(calendar.startHour), timezone);
}

// ── Queuing ──────────────────────────────────────────────────────────────────

export interface PushTarget {
  organizationId: string;
  userId: string;
  /** Whoever caused it. Never told about their own doing. */
  actorId?: string | null;
}

export interface QueueOptions {
  /** Skip working hours — a test the person just asked for. */
  immediate?: boolean;
  now?: Date;
  /**
   * Send at this local time on this day (or now, if that has passed), whether
   * or not it is a working day. For "Today: …" — held to working hours, a
   * Sunday shoot's reminder arrived on Monday, after the shoot.
   */
  onDay?: { day: string; time: string };
}

/**
 * Queue one push for each of these people who should get it. Returns how many
 * rows were written — 0 for every reason not to, including a duplicate.
 */
export async function queuePushFor(
  organizationId: string,
  userIds: string[],
  actorId: string | null,
  kind: PushKind,
  sourceKey: string,
  title: string,
  body: string,
  url: string,
  opts: QueueOptions = {},
): Promise<number> {
  try {
    if (!pushConfigured()) return 0;
    const ids = [...new Set(userIds)].filter((id) => id && id !== actorId);
    if (ids.length === 0) return 0;

    const org = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { pushEnabled: true, timezone: true },
    });
    if (!org?.pushEnabled) return 0;

    const people = await prisma.user.findMany({
      where: { id: { in: ids }, organizationId, active: true, pushSubscriptions: { some: {} } },
      select: { id: true, notificationPreference: true },
    });
    const field = kind in PREF_FIELD ? PREF_FIELD[kind as keyof typeof PREF_FIELD] : null;
    const wanted = people.filter((p) => !field || preferencesOf(p.notificationPreference)[field]);
    if (wanted.length === 0) return 0;

    const now = opts.now ?? new Date();
    const zone = org.timezone || 'Asia/Kolkata';
    const at = opts.onDay ? zonedToUtc(opts.onDay.day, opts.onDay.time, zone) : null;
    const dueAt = opts.immediate
      ? now
      : at
        ? (at > now ? at : now)
        : pushDueAt(await loadWorkCalendar(organizationId), zone, now);

    const written = await prisma.pushOutbox.createMany({
      data: wanted.map((p) => ({
        organizationId,
        userId: p.id,
        kind,
        sourceKey: clip(sourceKey, 200),
        title: clip(withoutMoney(title), 70) || 'Flowzen',
        body: clip(withoutMoney(body), 140),
        url: internalUrl(url),
        dueAt,
      })),
      skipDuplicates: true,
    });
    return written.count;
  } catch (e) {
    logger.warn(`Push not queued (${kind} ${sourceKey}): ${e instanceof Error ? e.message : e}`);
    return 0;
  }
}

/** One person. */
export const queuePush = (
  user: PushTarget,
  kind: PushKind,
  sourceKey: string,
  title: string,
  body: string,
  url: string,
  opts: QueueOptions = {},
): Promise<number> =>
  queuePushFor(user.organizationId, [user.userId], user.actorId ?? null, kind, sourceKey, title, body, url, opts);

// ── The moments, one helper each ─────────────────────────────────────────────

type Actor = Pick<UserSession, 'userId' | 'organizationId' | 'name'>;

/**
 * The calendar's booking mails — booked, removed, moved, cancelled — as a
 * push. The mail's subject is the title; the rest of its sentence, the line.
 * The people are already "not the person who did it".
 */
export function pushCalendarChange(
  organizationId: string,
  userIds: string[],
  eventId: string,
  subject: string,
  sentence: string,
  url: string,
): Promise<number> {
  const rest = sentence.startsWith(subject)
    ? sentence
        .slice(subject.length)
        .replace(/^[\s,]+/, '')
        .replace(/^\((.*)\)\.?$/, '$1')
    : sentence;
  const line = rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : sentence;
  return queuePushFor(organizationId, userIds, null, 'CALENDAR', `event:${eventId}:${Date.now()}`, subject, line, url);
}

/** The morning-of reminder, once per event per day, to the people on it. */
export async function pushEventToday(
  organizationId: string,
  ev: { id: string; title: string },
  today: string,
  message: string,
  url: string,
): Promise<void> {
  try {
    const on = await prisma.calendarEventAttendee.findMany({ where: { eventId: ev.id }, select: { userId: true } });
    const line = message.replace(` · ${ev.title}`, '');
    await queuePushFor(
      organizationId,
      on.map((a) => a.userId),
      null,
      'CALENDAR',
      `event:${ev.id}:today:${today}`,
      `Today: ${ev.title}`,
      line,
      url,
      // 07:00 on the day, before an early shoot — not the next working morning.
      { onDay: { day: today, time: '07:00' } },
    );
  } catch (e) {
    logger.warn(`Today push not queued for ${ev.id}: ${e instanceof Error ? e.message : e}`);
  }
}

/** A new task: everybody on it except whoever made it. */
export function pushTaskAssigned(
  actor: Actor,
  task: { id: string; title: string; dueDate: Date },
  people: string[],
): Promise<number> {
  return queuePushFor(
    actor.organizationId,
    people,
    actor.userId,
    'TASKS',
    `task:${task.id}:assigned`,
    'New task for you',
    `${task.title} · due ${dayWords(task.dueDate)} · from ${actor.name}`,
    taskLink(task.id),
  );
}

/**
 * An edit: people newly put on the task, and — if the due date moved — the
 * people already on it. `before` is null when the edit did not touch the
 * people. Somebody both added and moved hears once, as added.
 */
export async function pushTaskEdited(
  actor: Actor,
  task: { id: string; title: string; dueDate: Date },
  before: string[] | null,
  newDue: string | null,
): Promise<void> {
  try {
    if (!before && !newDue) return;
    const after = (await prisma.taskAssignee.findMany({ where: { taskId: task.id }, select: { userId: true } })).map(
      (a) => a.userId,
    );
    const added = before ? after.filter((id) => !before.includes(id)) : [];
    const stamp = Date.now();
    if (added.length) {
      await queuePushFor(
        actor.organizationId,
        added,
        actor.userId,
        'TASKS',
        `task:${task.id}:assigned:${stamp}`,
        'New task for you',
        `${task.title} · due ${dayWords(task.dueDate)} · from ${actor.name}`,
        taskLink(task.id),
      );
    }
    if (newDue) {
      await queuePushFor(
        actor.organizationId,
        after.filter((id) => !added.includes(id)),
        actor.userId,
        'TASKS',
        `task:${task.id}:due:${stamp}`,
        `Due date moved: ${task.title}`,
        `Now due ${dayWords(newDue)} · changed by ${actor.name}`,
        taskLink(task.id),
      );
    }
  } catch (e) {
    logger.warn(`Task push not queued for ${task.id}: ${e instanceof Error ? e.message : e}`);
  }
}

/**
 * A task finished: the person who gave it hears (Notifications Plan 1, Part B)
 * — whoever handed it over, or else whoever typed it in. Never the person who
 * finished it (that is `actorId`), and not for work the system made: the
 * scanner's proposal follow-ups, or a repeat's later copies.
 */
export async function pushTaskFinished(
  actor: Actor,
  task: {
    id: string;
    title: string;
    assignedById: string | null;
    createdById: string;
    workId: string | null;
    notes: string | null;
    repeatId: string | null;
    createdAt: Date;
  },
  completedAt: Date,
): Promise<number> {
  try {
    if (task.workId?.startsWith('proposal_followup:') || task.notes?.startsWith('proposal_followup:')) return 0;
    if (task.repeatId) {
      // A copy is any task in the series made after the first one.
      const earlier = await prisma.task.count({ where: { repeatId: task.repeatId, createdAt: { lt: task.createdAt } } });
      if (earlier > 0) return 0;
    }
    const giver = task.assignedById ?? task.createdById;
    return await queuePushFor(
      actor.organizationId,
      [giver],
      actor.userId,
      'FINISHED',
      `task:${task.id}:done:${completedAt.toISOString()}`,
      'Task finished',
      `${actor.name} finished ${task.title}`,
      taskLink(task.id),
    );
  } catch (e) {
    logger.warn(`Finished push not queued for ${task.id}: ${e instanceof Error ? e.message : e}`);
    return 0;
  }
}

// ── Everything in my bell ────────────────────────────────────────────────────

/** A lock-screen title per rule — what kind of thing, never a figure. */
export const RULE_TITLE: Record<string, string> = {
  TASK_OVERDUE: 'Task overdue',
  TASK_AGING: 'Task taking a while',
  TASK_WAITING_HOLD: 'Waiting on the client',
  MEMBER_OVERALLOCATED: 'Over-committed',
  PROJECT_BEHIND_SCHEDULE: 'Project behind schedule',
  PROJECT_OVER_ESTIMATE: 'Project cost to watch',
  RETAINER_EXPIRING: 'Retainer renewing',
  RETAINER_NO_CONTRACT: 'Retainer with no signed term',
  INVOICE_OVERDUE: 'Invoice overdue',
  INVOICE_AGING_60: 'Invoice 60+ days overdue',
  MONTH_CARD_NOT_INVOICED: 'Month not invoiced',
  RETAINER_PROFORMA_NOT_RAISED: 'Proforma not raised',
  PROPOSAL_STALLED: 'Proposal stalled',
  VERBAL_NO_ADVANCE: 'Verbal yes, no advance',
  PROFORMA_EXPIRED: 'Proforma expired',
  PROFORMA_UNPAID: 'Proforma unpaid',
  CLIENT_QUIET: 'Client gone quiet',
  ALLOCATIONS_UNCONFIRMED: 'Time split not confirmed',
  ASSET_OVERDUE: 'Gear overdue',
  ASSET_HELD_BY_INACTIVE_USER: 'Gear with a former member',
  ASSET_REPAIR_STALE: 'Gear stuck at repair',
  ASSET_WARRANTY_EXPIRING: 'Warranty ending',
  INTERNAL_PROJECT_OVERDUE: 'Internal project past its date',
  CLIENT_HEALTH_RED: 'Client health is Red',
  CLIENT_HEALTH_NOT_SET: 'How is the client this month?',
  FEEDBACK_NEW: 'New feedback',
  FEEDBACK_LOOKED_AT: 'Your note was looked at',
  PUSH_TURN_ON_AGAIN: 'Turn phone notifications on again',
  ASSET_REQUESTS_OPEN: 'Asset requests waiting',
  ASSET_REQUEST_ANSWERED: 'Your kit request was answered',
  ASSET_STOCK_CHECK: 'Check the kit you hold',
  SMALL_ITEMS_LOW: 'Small items running low',
  WEBHOOK_PAUSED: 'A webhook paused itself',
  USAGE_REVIEW: 'Usage review ready',
};

/**
 * New bell alerts, for each person with "Everything in my bell" on — exactly
 * the alerts their bell would show them (`alertClausesFor`), less the
 * calendar ones, which have a kind of their own.
 *
 * And the important ones for Management (Notifications Plan 1, Part B): a new
 * HIGH alert goes to each Management member with "Important alerts" on — on
 * until they switch it off — whether or not they want everything. One alert
 * is one push either way: both use the alert's own source key.
 */
export async function pushNewAlerts(organizationId: string, alertIds: string[]): Promise<void> {
  try {
    if (alertIds.length === 0 || !pushConfigured()) return;
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { pushEnabled: true } });
    if (!org?.pushEnabled) return;

    const people = await prisma.user.findMany({
      where: {
        organizationId,
        active: true,
        pushSubscriptions: { some: {} },
        OR: [{ notificationPreference: { is: { pushBell: true } } }, { preset: 'MANAGEMENT' }],
      },
      select: { id: true, email: true, name: true, preset: true, permissions: true, notificationPreference: true },
    });

    for (const p of people) {
      const session: UserSession = {
        userId: p.id,
        organizationId,
        email: p.email,
        name: p.name,
        preset: p.preset,
        permissions: resolvePermissions(p.preset, p.permissions),
        active: true,
      };
      const prefs = preferencesOf(p.notificationPreference);
      const wantsAll = prefs.pushBell;
      const wantsImportant = p.preset === 'MANAGEMENT' && prefs.pushImportant;
      if (!wantsAll && !wantsImportant) continue;
      const clauses = await alertClausesFor(session);
      if (clauses.length === 0) continue;
      const alerts = await prisma.alert.findMany({
        where: {
          id: { in: alertIds },
          organizationId,
          rule: { notIn: EXTERNAL_RULES },
          OR: clauses,
          ...(wantsAll ? {} : { severity: 'HIGH' }),
        },
        select: { id: true, rule: true, message: true, entityType: true, entityId: true, severity: true },
      });
      for (const a of alerts) {
        // Important first: with both on, the push answers to the important switch.
        if (wantsImportant && a.severity === 'HIGH') {
          await queuePushFor(
            organizationId,
            [p.id],
            null,
            'IMPORTANT',
            `alert:${a.id}`,
            RULE_TITLE[a.rule] ?? 'Important',
            a.message,
            linkForUser(a.entityType, a.entityId, session) ?? BELL_URL,
          );
          continue;
        }
        if (!wantsAll) continue;
        await queuePushFor(
          organizationId,
          [p.id],
          null,
          'BELL',
          `alert:${a.id}`,
          RULE_TITLE[a.rule] ?? 'Flowzen',
          a.message,
          linkForUser(a.entityType, a.entityId, session) ?? BELL_URL,
        );
      }
    }
  } catch (e) {
    logger.warn(`Bell pushes not queued for ${organizationId}: ${e instanceof Error ? e.message : e}`);
  }
}
