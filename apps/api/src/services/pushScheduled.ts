import { TaskStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../utils/logger.js';
import { taskLink } from '../utils/recordLink.js';
import { addDays, isWorkingDay, loadWorkCalendar, type WorkCalendar } from '../utils/workCalendar.js';
import { localDayAndTime, zonedToUtc } from '../utils/zonedTime.js';
import { pushConfigured, queuePushFor } from './push.js';

/**
 * The pushes that come from the clock rather than from somebody doing
 * something (Notifications Plan 1, Part B), queued from the push worker's
 * minute tick — the one place they are worked out:
 *
 *   · "Your day" — one push at the start of each working day: what is due
 *     today, what is overdue, and the first thing in the calendar. Nothing
 *     when there is nothing to say.
 *   · Due soon — a task with a time gets one push two hours before it, when
 *     that moment is in working hours ("Your day" covers the rest).
 *   · Overdue — a task with a time that passes it still open gets one push.
 *     Date-only tasks get none of their own; "Your day" counts them.
 *
 * Each push's source key carries its day, or the task's due date and time, so
 * it is made once — and moving a task's due date allows a fresh reminder.
 */

/** "Your day" is sent within this long of the working day's start, never later in the day. */
export const YOUR_DAY_WINDOW_MIN = 60;
/** Due soon: this long before a task's time. */
export const DUE_SOON_BEFORE_MIN = 120;
/** Overdue is said within this long of the time passing; older is "Your day"'s business. */
export const OVERDUE_WITHIN_MIN = 12 * 60;

const OPEN = [TaskStatus.TODO, TaskStatus.IN_PROGRESS];

/** "15:00" → "3:00 pm". */
export function timeWords(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

/** Minutes into the day, from "HH:MM". */
const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** Whether a moment falls inside working hours on a working day. */
export function inWorkingHours(calendar: WorkCalendar, timezone: string, at: Date): boolean {
  const { date, time } = localDayAndTime(at, timezone);
  const m = minutesOf(time);
  return isWorkingDay(calendar, date) && m >= calendar.startHour * 60 && m < calendar.endHour * 60;
}

export type DayEvent = { title: string; time: string | null };

/**
 * "4 due today · 2 overdue · 3:00 pm Acme shoot" — or null when there is
 * nothing to say. At most two events by name, then how many more.
 */
export function yourDayLine(d: { dueToday: number; overdue: number; events: DayEvent[] }): string | null {
  const parts: string[] = [];
  if (d.dueToday > 0) parts.push(`${d.dueToday} due today`);
  if (d.overdue > 0) parts.push(`${d.overdue} overdue`);
  for (const ev of d.events.slice(0, 2)) parts.push(ev.time ? `${timeWords(ev.time)} ${ev.title}` : ev.title);
  if (d.events.length > 2) parts.push(`+${d.events.length - 2} more`);
  return parts.length ? parts.join(' · ') : null;
}

const asDay = (day: string) => new Date(`${day}T00:00:00Z`);

/** "Your day" for one organisation, if it is the start of its working day. */
async function queueYourDay(org: { id: string; timezone: string | null }, calendar: WorkCalendar, now: Date): Promise<number> {
  const tz = org.timezone || 'Asia/Kolkata';
  const { date: today, time } = localDayAndTime(now, tz);
  const since = minutesOf(time) - calendar.startHour * 60;
  if (!isWorkingDay(calendar, today) || since < 0 || since >= YOUR_DAY_WINDOW_MIN) return 0;

  const sourceKey = `day:${today}`;
  const people = await prisma.user.findMany({
    where: {
      organizationId: org.id,
      active: true,
      pushSubscriptions: { some: {} },
      // Not twice: anybody whose "Your day" is already queued is done.
      pushOutbox: { none: { sourceKey } },
    },
    select: { id: true },
  });
  if (people.length === 0) return 0;
  const ids = people.map((p) => p.id);

  const mine = (dueDate: object) => ({
    userId: { in: ids },
    task: { organizationId: org.id, deletedAt: null, status: { in: OPEN }, dueDate },
  });
  const dayStart = zonedToUtc(today, '00:00', tz);
  const dayEnd = zonedToUtc(addDays(today, 1), '00:00', tz);
  const [dueToday, overdue, events] = await Promise.all([
    prisma.taskAssignee.groupBy({ by: ['userId'], where: mine(asDay(today)), _count: { _all: true } }),
    prisma.taskAssignee.groupBy({ by: ['userId'], where: mine({ lt: asDay(today) }), _count: { _all: true } }),
    prisma.calendarEventAttendee.findMany({
      where: {
        userId: { in: ids },
        event: { organizationId: org.id, deletedAt: null, startsAt: { lt: dayEnd }, endsAt: { gt: dayStart } },
      },
      select: { userId: true, event: { select: { title: true, startsAt: true, allDay: true } } },
      orderBy: { event: { startsAt: 'asc' } },
    }),
  ]);
  const count = (rows: { userId: string; _count: { _all: number } }[], id: string) => rows.find((r) => r.userId === id)?._count._all ?? 0;

  let queued = 0;
  for (const id of ids) {
    const line = yourDayLine({
      dueToday: count(dueToday, id),
      overdue: count(overdue, id),
      events: events
        .filter((e) => e.userId === id)
        .map((e) => ({ title: e.event.title, time: e.event.allDay ? null : localDayAndTime(e.event.startsAt, tz).time })),
    });
    // Nothing due, nothing late, nothing booked: no push.
    if (!line) continue;
    queued += await queuePushFor(org.id, [id], null, 'YOUR_DAY', sourceKey, 'Your day', line, '/my-work', { now });
  }
  return queued;
}

/** Due soon and overdue, for timed tasks due today (or yesterday, for a late evening). */
async function queueDueTimes(org: { id: string; timezone: string | null }, calendar: WorkCalendar, now: Date): Promise<number> {
  const tz = org.timezone || 'Asia/Kolkata';
  const { date: today } = localDayAndTime(now, tz);
  const tasks = await prisma.task.findMany({
    where: {
      organizationId: org.id,
      deletedAt: null,
      status: { in: OPEN },
      dueTime: { not: null },
      dueDate: { in: [asDay(addDays(today, -1)), asDay(today)] },
    },
    select: { id: true, title: true, dueDate: true, dueTime: true, assignees: { select: { userId: true } } },
  });

  let queued = 0;
  for (const t of tasks) {
    const day = t.dueDate.toISOString().slice(0, 10);
    const dueAt = zonedToUtc(day, t.dueTime!, tz);
    const soonAt = new Date(dueAt.getTime() - DUE_SOON_BEFORE_MIN * 60_000);
    const people = t.assignees.map((a) => a.userId);
    const due = `${day}T${t.dueTime}`;
    const when = day === today ? timeWords(t.dueTime!) : `${timeWords(t.dueTime!)} yesterday`;

    if (now >= soonAt && now < dueAt) {
      // Only when two hours before is in working hours; otherwise "Your day" has it.
      if (inWorkingHours(calendar, tz, soonAt)) {
        queued += await queuePushFor(org.id, people, null, 'DUE_SOON', `due:${t.id}:${due}:soon`, `Due at ${when}`, t.title, taskLink(t.id), { now });
      }
    } else if (now >= dueAt && now.getTime() - dueAt.getTime() < OVERDUE_WITHIN_MIN * 60_000) {
      queued += await queuePushFor(org.id, people, null, 'DUE_SOON', `due:${t.id}:${due}:over`, `Overdue: ${t.title}`, `Was due ${when}`, taskLink(t.id), { now });
    }
  }
  return queued;
}

/** One minute's worth: "Your day" and due times, for every organisation with phone notifications on. */
export async function queueTimedPushes(now = new Date()): Promise<{ yourDay: number; dueTimes: number }> {
  const tally = { yourDay: 0, dueTimes: 0 };
  if (!pushConfigured()) return tally;
  const orgs = await prisma.organization.findMany({ where: { pushEnabled: true }, select: { id: true, timezone: true } });
  for (const org of orgs) {
    try {
      const calendar = await loadWorkCalendar(org.id);
      tally.yourDay += await queueYourDay(org, calendar, now);
      tally.dueTimes += await queueDueTimes(org, calendar, now);
    } catch (e) {
      logger.warn(`Timed pushes not queued for ${org.id}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return tally;
}
