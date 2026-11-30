import { prisma } from '../lib/prisma.js';
import { pushKeysMissing, pushKeysProblem } from './push.js';

/**
 * Setup → Notifications (Notifications Plan 1, Part A): whether phone
 * notifications work, at a glance — the keys, who has a device, and what the
 * last seven days of pushes came to, with the commonest errors.
 *
 * Nothing here shows a key, an endpoint or a push's text: the errors are cut
 * to their first 80 characters after anything that looks like an address or
 * a key is taken out.
 */

export const HEALTH_DAYS = 7;

/** Reasons the worker finishes a row without it being a failure. */
const NOT_A_FAILURE = new Set(['No devices', 'In a summary', 'Phone notifications are switched off']);

/** A push service's error, safe to show: no addresses, no long tokens, 80 characters. */
export function cleanPushError(raw: string): string {
  return raw
    .replace(/^Gave up:\s*/i, '')
    .replace(/https?:\/\/\S+/gi, '…')
    .replace(/[A-Za-z0-9_-]{24,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

export type PushHealth = {
  keys: { ok: boolean; missing: boolean; problem: string | null };
  /** The organisation's own switch, Settings → Integrations. */
  switchedOn: boolean;
  phones: { devices: number; peopleWithDevice: number; activePeople: number };
  lastDays: {
    days: number;
    queued: number;
    sent: number;
    failed: number;
    waiting: number;
    /** Finished without going as itself: no device, folded into a summary, or switched off. */
    notSent: number;
    topErrors: { message: string; count: number }[];
  };
};

export async function pushHealth(organizationId: string, now = new Date()): Promise<PushHealth> {
  const since = new Date(now.getTime() - HEALTH_DAYS * 86_400_000);
  const [org, devices, owners, activePeople, rows] = await Promise.all([
    prisma.organization.findUnique({ where: { id: organizationId }, select: { pushEnabled: true } }),
    prisma.pushSubscription.count({ where: { organizationId } }),
    prisma.pushSubscription.groupBy({ by: ['userId'], where: { organizationId, user: { active: true } } }),
    prisma.user.count({ where: { organizationId, active: true } }),
    prisma.pushOutbox.findMany({
      where: { organizationId, createdAt: { gte: since } },
      select: { sentAt: true, lastError: true },
    }),
  ]);

  let sent = 0;
  let failed = 0;
  let waiting = 0;
  let notSent = 0;
  const errors = new Map<string, number>();
  for (const r of rows) {
    if (!r.sentAt) {
      waiting++;
      // A row waiting with an error is being tried again: its error counts.
      if (r.lastError) errors.set(cleanPushError(r.lastError), (errors.get(cleanPushError(r.lastError)) ?? 0) + 1);
    } else if (!r.lastError) sent++;
    else if (NOT_A_FAILURE.has(r.lastError)) notSent++;
    else {
      failed++;
      const m = cleanPushError(r.lastError);
      errors.set(m, (errors.get(m) ?? 0) + 1);
    }
  }

  const problem = pushKeysProblem();
  return {
    keys: { ok: problem === null, missing: pushKeysMissing(), problem },
    switchedOn: Boolean(org?.pushEnabled),
    phones: { devices, peopleWithDevice: owners.length, activePeople },
    lastDays: {
      days: HEALTH_DAYS,
      queued: rows.length,
      sent,
      failed,
      waiting,
      notSent,
      topErrors: [...errors.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([message, count]) => ({ message, count })),
    },
  };
}
