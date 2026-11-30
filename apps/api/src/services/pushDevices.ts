import { AlertSeverity } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../utils/logger.js';
import { emitToUser } from '../liveStream.js';
import { PUSH_TURN_ON_AGAIN_RULE } from './alertRules.js';
import { currentKeyTag } from './push.js';

/**
 * Devices signed up with a key the server no longer has (Notifications Plan 1,
 * Part A).
 *
 * When the VAPID keys change, every device signed up with the old ones stops
 * working: the push service refuses the server's new signature. A browser
 * that already allowed notifications signs itself up again with the new key
 * the next time the app opens (lib/pushRefresh.ts), with no click. One that
 * cannot is removed here, and its owner gets one bell saying to turn phone
 * notifications on again — closed when they do.
 */

const MESSAGE = 'Turn phone notifications on again — Profile → Phone notifications.';

/** One open bell per person, however many of their devices went. */
export async function askToTurnOnAgain(organizationId: string, userId: string): Promise<void> {
  const open = await prisma.alert.findFirst({
    where: { rule: PUSH_TURN_ON_AGAIN_RULE, entityType: 'PushDevices', entityId: userId, resolvedAt: null },
    select: { id: true },
  });
  if (open) return;
  await prisma.alert.create({
    data: {
      organizationId,
      rule: PUSH_TURN_ON_AGAIN_RULE,
      severity: AlertSeverity.LOW,
      // About the person themselves, as the feedback reply bell is.
      entityType: 'PushDevices',
      entityId: userId,
      message: MESSAGE,
    },
  });
  emitToUser(userId, 'notification:new', null);
}

/** They turned notifications on again: the bell has done its job. */
export async function closeTurnOnAgain(userId: string): Promise<void> {
  await prisma.alert.updateMany({
    where: { rule: PUSH_TURN_ON_AGAIN_RULE, entityType: 'PushDevices', entityId: userId, resolvedAt: null },
    data: { resolvedAt: new Date() },
  });
}

/**
 * A device the push service refused for good — gone (404/410), or no longer
 * accepting this server's key (401/403). Deleted; with a key refusal, its
 * owner is asked to turn notifications on again.
 */
export async function removeRefusedDevice(device: { id: string }, status: number): Promise<void> {
  const row = await prisma.pushSubscription.findUnique({ where: { id: device.id }, select: { organizationId: true, userId: true } });
  await prisma.pushSubscription.deleteMany({ where: { id: device.id } });
  if (row && (status === 401 || status === 403)) await askToTurnOnAgain(row.organizationId, row.userId);
}

/**
 * At boot: devices signed up with a different key than the server has now are
 * removed, and each owner gets one bell. Devices with no key tag (from before
 * one was kept) are left alone: their next send either works — and they get
 * the current tag — or is refused with 401/403 and they go then.
 */
export async function removeDevicesWithOldKey(): Promise<{ removed: number; people: number }> {
  const tag = currentKeyTag();
  if (!tag) return { removed: 0, people: 0 };
  const stale = await prisma.pushSubscription.findMany({
    where: { keyTag: { not: null }, NOT: { keyTag: tag } },
    select: { id: true, organizationId: true, userId: true },
  });
  if (stale.length === 0) return { removed: 0, people: 0 };
  await prisma.pushSubscription.deleteMany({ where: { id: { in: stale.map((d) => d.id) } } });
  const owners = new Map(stale.map((d) => [d.userId, d.organizationId]));
  for (const [userId, organizationId] of owners) await askToTurnOnAgain(organizationId, userId);
  logger.info(`Phone notifications: removed ${stale.length} device(s) signed up with an old key; ${owners.size} people asked to turn them on again.`);
  return { removed: stale.length, people: owners.size };
}
