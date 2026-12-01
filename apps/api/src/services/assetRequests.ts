import { AlertSeverity, type AssetCategory, type AssetRequest } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { emitToOrganization, emitToUser } from '../liveStream.js';
import { forgetAlertClauses } from './alertClauseCache.js';
import { ASSET_REPLY_RULE, ASSET_REQUESTS_RULE } from './alertRules.js';
import { moneyClock, orgToday } from '../utils/moneyDates.js';
import { zonedToUtc } from '../utils/zonedTime.js';
import { addDays, isWorkingDay, loadWorkCalendar, type WorkCalendar } from '../utils/workCalendar.js';

/**
 * People report the company kit they hold (assets self-service plan).
 *
 *   · NEW_KIT      "I have this" — waits here, off the register and the money
 *                  figures, until somebody with `asset.manage` links it to an
 *                  asset or adds it as new.
 *   · PROBLEM      damaged / not working, with a note.
 *   · RETURN       "I've returned this" — the kit stays with them until the
 *                  manager confirms it is back (the existing return).
 *   · NOT_WITH_ME  the stock check's "not with me".
 *
 * Bells:
 *   · ASSET_REQUESTS_OPEN     the managers' one "4 asset requests waiting" per
 *                             organisation, kept in step here (EXTERNAL_RULES).
 *   · ASSET_REQUEST_ANSWERED  the person's: refused, return confirmed, not
 *                             received (EXTERNAL_RULES; closed after two weeks).
 *   · ASSET_STOCK_CHECK       the person's "check the kit you hold", raised by
 *                             the scanner from `stockCheckAlerts` below.
 */

export const MAX_OPEN_PER_PERSON = 20;
export const NAME_MAX = 120;
export const NOTE_MAX = 1000;
/** Done and refused requests stay on the lists this long. */
export const KEEP_DONE_DAYS = 90;
/** How long a person's "answered" bell stays before it tidies itself away. */
const REPLY_KEEP_DAYS = 14;

export const PROBLEMS = ['DAMAGED', 'NOT_WORKING'] as const;
export const PROBLEM_WORDS: Record<(typeof PROBLEMS)[number], string> = { DAMAGED: 'Damaged', NOT_WORKING: 'Not working' };

// ── The managers' bell ───────────────────────────────────────────────────────

/** Brings the one "N asset requests waiting" alert in line with what is open now. */
export async function refreshAssetRequestsAlert(organizationId: string): Promise<void> {
  const [waiting, open] = await Promise.all([
    prisma.assetRequest.count({ where: { organizationId, status: 'OPEN' } }),
    prisma.alert.findFirst({
      where: { organizationId, rule: ASSET_REQUESTS_RULE, resolvedAt: null },
      orderBy: { raisedAt: 'desc' },
      select: { id: true, message: true },
    }),
  ]);
  if (waiting === 0) {
    if (open) await prisma.alert.updateMany({ where: { organizationId, rule: ASSET_REQUESTS_RULE, resolvedAt: null }, data: { resolvedAt: new Date() } });
    return;
  }
  const message = `${waiting} asset ${waiting === 1 ? 'request' : 'requests'} waiting`;
  if (open) {
    if (open.message !== message) {
      // A fresh count is news again: it comes back unread.
      await prisma.alert.update({ where: { id: open.id }, data: { message, raisedAt: new Date() } });
      await prisma.alertRead.deleteMany({ where: { alertId: open.id } });
    }
  } else {
    await prisma.alert.create({
      data: { organizationId, rule: ASSET_REQUESTS_RULE, severity: AlertSeverity.LOW, entityType: 'AssetRequest', entityId: organizationId, message },
    });
  }
  forgetAlertClauses(organizationId);
  emitToOrganization(organizationId, 'notification:new', null);
}

// ── The person's bells ───────────────────────────────────────────────────────

/** One bell to the person who asked: refused, or their return answered. */
export async function tellRequester(organizationId: string, userId: string, message: string): Promise<void> {
  await prisma.alert.create({
    data: {
      organizationId,
      rule: ASSET_REPLY_RULE,
      severity: AlertSeverity.LOW,
      // About the person themselves, as the feedback "looked at" bell is.
      entityType: 'AssetRequestReply',
      entityId: userId,
      message: message.length > 400 ? `${message.slice(0, 397)}…` : message,
    },
  });
  forgetAlertClauses(organizationId);
  emitToUser(userId, 'notification:new', null);
}

/** "Answered" bells older than two weeks are closed (the daily clean-up). */
export async function closeOldAssetReplies(now = new Date()): Promise<number> {
  const { count } = await prisma.alert.updateMany({
    where: { rule: ASSET_REPLY_RULE, resolvedAt: null, raisedAt: { lt: new Date(now.getTime() - REPLY_KEEP_DAYS * 86_400_000) } },
    data: { resolvedAt: now },
  });
  return count;
}

/** What a request is about, in words: "MacBook Pro 14" or "EL/LAP/004 — MacBook Pro". */
export const requestSubject = (r: Pick<AssetRequest, 'name'> & { asset?: { tag: string; name: string } | null }) =>
  r.asset ? `${r.asset.tag} · ${r.asset.name}` : (r.name ?? 'the kit');

// ── The stock check ──────────────────────────────────────────────────────────

/** A month as a count since year 0, so "every 3 months" lands on Jan, Apr, Jul, Oct. */
const monthIndex = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return y * 12 + (m - 1);
};
const monthOfIndex = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;

/** The first working day of a month, by the studio's calendar. */
export function firstWorkingDay(month: string, calendar: WorkCalendar): string {
  let day = `${month}-01`;
  for (let i = 0; i < 31 && !isWorkingDay(calendar, day); i++) day = addDays(day, 1);
  return day;
}

/**
 * The day the current stock check started, or null when checks are off.
 *
 * Every `months` months — the months whose index divides by it, so every 3
 * months is January, April, July and October — on that month's first working
 * day. Before this month's first working day, it is still the last one's.
 */
export function stockCheckStart(today: string, months: number, calendar: WorkCalendar): string | null {
  if (!months || months <= 0) return null;
  let i = monthIndex(today.slice(0, 7));
  i -= ((i % months) + months) % months;
  let start = firstWorkingDay(monthOfIndex(i), calendar);
  if (start > today) start = firstWorkingDay(monthOfIndex(i - months), calendar);
  return start;
}

export type StockCheck = { startDay: string; startAt: Date; months: number };

/** The open stock check for an organisation now, or null when they are off. */
export async function currentStockCheck(organizationId: string, now = new Date()): Promise<StockCheck | null> {
  const [org, calendar, { timezone }] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { assetCheckMonths: true } }),
    loadWorkCalendar(organizationId),
    moneyClock(organizationId),
  ]);
  const months = org?.assetCheckMonths ?? 0;
  const startDay = stockCheckStart(orgToday(timezone, now), months, calendar);
  if (!startDay) return null;
  return { startDay, startAt: zonedToUtc(startDay, '00:00', timezone), months };
}

/**
 * The kit still to tick in this check: held since before it started, not
 * confirmed since, and not already reported "not with me" and waiting.
 * Kit handed over after the check began is not asked about — it was just given.
 */
export async function stockCheckPending(organizationId: string, check: StockCheck, userId?: string) {
  return prisma.asset.findMany({
    where: {
      organizationId,
      deletedAt: null,
      ...(userId ? { currentHolderId: userId } : { currentHolderId: { not: null } }),
      movements: { some: { returnedAt: null, kind: 'CUSTODY', outAt: { lt: check.startAt } } },
      OR: [{ lastConfirmedAt: null }, { lastConfirmedAt: { lt: check.startAt } }],
      requests: { none: { kind: 'NOT_WITH_ME', status: 'OPEN' } },
    },
    select: { id: true, tag: true, name: true, currentHolderId: true },
  });
}

/**
 * The scanner's stock-check bells: one per person with kit still to tick,
 * "Check the kit you hold — 3 items". The scanner's resolve pass closes a
 * person's bell once nothing is left to tick (and Still with me closes it
 * straight away). People who hold nothing get none.
 */
export async function stockCheckAlerts(organizationId: string, now = new Date()) {
  const check = await currentStockCheck(organizationId, now);
  if (!check) return [];
  const pending = await stockCheckPending(organizationId, check);
  const byPerson = new Map<string, number>();
  for (const a of pending) byPerson.set(a.currentHolderId!, (byPerson.get(a.currentHolderId!) ?? 0) + 1);
  return [...byPerson].map(([userId, n]) => ({
    rule: 'ASSET_STOCK_CHECK',
    severity: AlertSeverity.LOW,
    entityType: 'AssetCheck',
    entityId: userId,
    message: `Check the kit you hold (${n} ${n === 1 ? 'item' : 'items'})`,
  }));
}

/** Close a person's stock-check bell the moment nothing is left to tick. */
export async function closeStockCheckIfDone(organizationId: string, userId: string, check: StockCheck): Promise<void> {
  const left = await stockCheckPending(organizationId, check, userId);
  if (left.length > 0) return;
  await prisma.alert.updateMany({
    where: { organizationId, rule: 'ASSET_STOCK_CHECK', entityType: 'AssetCheck', entityId: userId, resolvedAt: null },
    data: { resolvedAt: new Date() },
  });
  forgetAlertClauses(organizationId);
  emitToUser(userId, 'notification:new', null);
}

// ── Matches for a new-kit report ─────────────────────────────────────────────

/**
 * Register assets this report might already be: the same serial number first,
 * then the same category with the same make or model. At most five.
 */
export async function matchesFor(
  organizationId: string,
  r: { category: AssetCategory | null; make: string | null; model: string | null; serialNumber: string | null },
) {
  const select = {
    id: true,
    tag: true,
    name: true,
    make: true,
    model: true,
    serialNumber: true,
    status: true,
    currentHolder: { select: { id: true, name: true } },
  } as const;
  const out: { reason: 'serial' | 'similar'; asset: Awaited<ReturnType<typeof prisma.asset.findMany<{ select: typeof select }>>>[number] }[] = [];
  const serial = r.serialNumber?.trim();
  if (serial) {
    const bySerial = await prisma.asset.findMany({
      where: { organizationId, deletedAt: null, serialNumber: { equals: serial, mode: 'insensitive' } },
      select,
      take: 5,
    });
    out.push(...bySerial.map((asset) => ({ reason: 'serial' as const, asset })));
  }
  const words = [r.make?.trim(), r.model?.trim()].filter((w): w is string => Boolean(w));
  if (r.category && words.length && out.length < 5) {
    const similar = await prisma.asset.findMany({
      where: {
        organizationId,
        deletedAt: null,
        category: r.category,
        status: { notIn: ['RETIRED', 'SOLD', 'LOST'] },
        id: { notIn: out.map((m) => m.asset.id) },
        OR: words.flatMap((w) => [{ make: { equals: w, mode: 'insensitive' as const } }, { model: { contains: w, mode: 'insensitive' as const } }]),
      },
      select,
      take: 5 - out.length,
    });
    out.push(...similar.map((asset) => ({ reason: 'similar' as const, asset })));
  }
  return out;
}
