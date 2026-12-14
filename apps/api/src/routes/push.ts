import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireManagement, type AuthRequest } from '../middleware/auth.js';
import { pushHealth } from '../services/pushHealth.js';
import { logger } from '../utils/logger.js';
import { currentKeyTag, preferencesOf, pushConfigured, queuePush, vapidPublicKey } from '../services/push.js';
import { closeTurnOnAgain } from '../services/pushDevices.js';
import { runPushWorker } from '../workers/push.cron.js';
import { isPushServiceUrl } from '../utils/pushHosts.js';

/**
 * Profile → Phone notifications.
 *
 * Everything here is about the caller's own devices and the caller's own
 * switches. Nobody sees or removes anybody else's, and there is no route that
 * sends a push to anybody but yourself — the rest are queued by the places
 * things happen (services/push.ts).
 */
export const pushRouter = Router();

pushRouter.use(authenticate);

/** One person, one browser: the same browser subscribing again replaces its row. */
const MAX_DEVICES = 10;

/** On, from where this person stands: the server has the keys and an admin switched it on. */
async function enabledFor(organizationId: string): Promise<boolean> {
  if (!pushConfigured()) return false;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { pushEnabled: true } });
  return Boolean(org?.pushEnabled);
}

const OFF = 'Phone notifications are switched off for your organisation.';

/** "iPhone · Safari", from the user agent. Only ever a label for the person's own list. */
export function deviceLabel(ua: string | undefined): string {
  const s = ua ?? '';
  const device = /iPhone/.test(s)
    ? 'iPhone'
    : /iPad/.test(s)
      ? 'iPad'
      : /Android/.test(s)
        ? /Mobile/.test(s)
          ? 'Android phone'
          : 'Android tablet'
        : /Macintosh|Mac OS X/.test(s)
          ? 'Mac'
          : /Windows/.test(s)
            ? 'Windows PC'
            : /Linux/.test(s)
              ? 'Linux PC'
              : 'Device';
  const browser = /EdgA?\//.test(s)
    ? 'Edge'
    : /SamsungBrowser\//.test(s)
      ? 'Samsung Internet'
      : /Firefox\/|FxiOS\//.test(s)
        ? 'Firefox'
        : /CriOS\/|Chrome\//.test(s)
          ? 'Chrome'
          : /Safari\//.test(s)
            ? 'Safari'
            : 'Browser';
  return `${device} · ${browser}`;
}

/** GET /api/push/config — whether to offer the card, and the key the browser subscribes with. */
pushRouter.get('/config', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const enabled = await enabledFor(req.user!.organizationId);
    res.json({ success: true, enabled, publicKey: enabled ? vapidPublicKey() : null });
  } catch (error) {
    next(error);
  }
});

const subscribeSchema = z.object({
  endpoint: z
    .string()
    .max(2048)
    .url()
    .refine(isPushServiceUrl, 'That is not a push address'),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
});

/**
 * GET /api/push/health — Setup → Notifications (Notifications Plan 1): the
 * keys, who has a device, and the last seven days of pushes. Management only.
 * Never a key, an endpoint or a push's text.
 */
pushRouter.get('/health', requireManagement('Phone notification health is for management only.'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, health: await pushHealth(req.user!.organizationId) });
  } catch (error) {
    next(error);
  }
});

/** POST /api/push/subscribe — this browser, for the caller. */
pushRouter.post('/subscribe', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = subscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const { organizationId, userId } = req.user!;
    if (!(await enabledFor(organizationId))) {
      res.status(403).json({ success: false, error: OFF });
      return;
    }
    const { endpoint, keys } = parsed.data;
    const label = deviceLabel(req.headers['user-agent']);

    // Upsert by endpoint: a shared browser that a second person turns on now
    // belongs to them, which is who is holding it.
    // Signed up with the key the browser was just given: the current one.
    const keyTag = currentKeyTag();
    const device = await prisma.pushSubscription.upsert({
      where: { endpoint },
      create: { organizationId, userId, endpoint, p256dh: keys.p256dh, auth: keys.auth, deviceLabel: label, keyTag },
      update: { organizationId, userId, p256dh: keys.p256dh, auth: keys.auth, deviceLabel: label, failedCount: 0, keyTag },
      select: { id: true, deviceLabel: true, createdAt: true, lastUsedAt: true, endpoint: true },
    });

    // A person does not have more than a handful of devices; the oldest go.
    const all = await prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (all.length > MAX_DEVICES) {
      await prisma.pushSubscription.deleteMany({ where: { id: { in: all.slice(MAX_DEVICES).map((d) => d.id) } } });
    }
    // On again: "Turn phone notifications on again" has done its job.
    await closeTurnOnAgain(userId);

    res.status(201).json({ success: true, device });
  } catch (error) {
    next(error);
  }
});

/** GET /api/push/subscriptions — the caller's devices. */
pushRouter.get('/subscriptions', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const devices = await prisma.pushSubscription.findMany({
      where: { userId: req.user!.userId, organizationId: req.user!.organizationId },
      orderBy: { createdAt: 'desc' },
      // The endpoint, so the page can say which row is the browser it is in.
      select: { id: true, deviceLabel: true, createdAt: true, lastUsedAt: true, endpoint: true },
    });
    res.json({ success: true, devices });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/push/sign-out-device { endpoint } — this browser, as its person
 * signs out. Without it a shared office machine kept receiving the last
 * person's phone notifications after they had signed out.
 */
pushRouter.post('/sign-out-device', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (endpoint) await prisma.pushSubscription.deleteMany({ where: { endpoint, userId: req.user!.userId } });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/push/subscriptions/:id — one of the caller's own devices. */
pushRouter.delete('/subscriptions/:id', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const gone = await prisma.pushSubscription.deleteMany({
      where: { id: String(req.params.id), userId: req.user!.userId },
    });
    if (gone.count === 0) {
      res.status(404).json({ success: false, error: 'That device is not on your list.' });
      return;
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/** GET /api/push/preferences — the three kinds; the defaults until changed. */
pushRouter.get('/preferences', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const row = await prisma.notificationPreference.findUnique({ where: { userId: req.user!.userId } });
    res.json({ success: true, preferences: preferencesOf(row) });
  } catch (error) {
    next(error);
  }
});

const preferencesSchema = z
  .object({
    pushCalendar: z.boolean().optional(),
    pushTasks: z.boolean().optional(),
    pushBell: z.boolean().optional(),
    // Notifications Plan 1, Part C.
    pushYourDay: z.boolean().optional(),
    pushDueSoon: z.boolean().optional(),
    pushFinished: z.boolean().optional(),
    pushImportant: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });

/** PUT /api/push/preferences — any of the switches. */
pushRouter.put('/preferences', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = preferencesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const userId = req.user!.userId;
    const row = await prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, ...parsed.data },
      update: parsed.data,
    });
    res.json({ success: true, preferences: preferencesOf(row) });
  } catch (error) {
    next(error);
  }
});

const testLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `push-test:${(req as AuthRequest).user?.userId ?? 'anon'}`,
  message: { success: false, error: 'That is a few tests already. Try again in a few minutes.' },
});

/** POST /api/push/test — a test to every one of the caller's devices, now. */
pushRouter.post('/test', testLimiter, async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { organizationId, userId } = req.user!;
    if (!(await enabledFor(organizationId))) {
      res.status(403).json({ success: false, error: OFF });
      return;
    }
    const devices = await prisma.pushSubscription.count({ where: { userId } });
    if (devices === 0) {
      res.status(400).json({ success: false, error: 'Turn phone notifications on first.' });
      return;
    }
    const queued = await queuePush(
      { organizationId, userId },
      'TEST',
      `test:${Date.now()}`,
      'Flowzen test',
      'Phone notifications work on this device. Tap to open Flowzen.',
      '/profile',
      { immediate: true },
    );
    // Straight away rather than on the next minute's tick: the person is
    // holding the phone, waiting for it.
    if (queued) runPushWorker().catch((e) => logger.error(`Push test send failed: ${e}`));
    res.json({ success: true, devices });
  } catch (error) {
    next(error);
  }
});
