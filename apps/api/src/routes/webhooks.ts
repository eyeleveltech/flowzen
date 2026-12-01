import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { WebhookFormat, type Webhook } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requireManagement, type AuthRequest } from '../middleware/auth.js';
import { encryptSecret } from '../utils/crypto.js';
import {
  DELIVERY_KEEP_DAYS,
  EVENT_KEYS,
  MAX_WEBHOOKS,
  WEBHOOK_EVENTS,
  deliver,
  newWebhookSecret,
  webhookUrlProblem,
  type WebhookPayload,
} from '../services/webhooks.js';

/**
 * Settings → API → Webhooks (API Plan 3, Part D). Management only, every route.
 *
 * A webhook is a URL, the events it is sent, and a format: JSON for Zapier,
 * Make or n8n, or a Slack message (which Google Chat takes too). Its signing
 * secret is shown once, when it is made. The worker (workers/webhooks.cron.ts)
 * does the sending; these routes set it up, try it, pause it and show its log.
 */

export const webhooksRouter = Router();
webhooksRouter.use(authenticate, requireManagement('Webhooks send what happens in Flowzen to other apps, so only Management sets them up.'));

const name = z.string().trim().min(1, 'Give it a name.').max(80, 'Keep the name under 80 characters.');
const url = z.string().trim().min(1, 'Paste the address to send to.').max(2000, 'That address is too long.');
const events = z.array(z.enum(EVENT_KEYS)).min(1, 'Tick at least one event.');

const view = (h: Webhook & { createdBy: { id: string; name: string } }, stats?: { sent: number; failed: number; last: { status: string; at: Date } | null }) => ({
  id: h.id,
  name: h.name,
  url: h.url,
  format: h.format,
  events: h.events,
  active: h.active,
  pausedAt: h.pausedAt,
  failStreak: h.failStreak,
  createdBy: h.createdBy,
  createdAt: h.createdAt,
  ...(stats ?? {}),
});

const log = (req: AuthRequest, entityId: string, verb: string, payload: Record<string, unknown>) =>
  prisma.activity.create({
    data: { organizationId: req.user!.organizationId, actorId: req.user!.userId, entityType: 'Webhook', entityId, verb, payload: payload as object },
  });

const findHook = (req: AuthRequest) =>
  prisma.webhook.findFirst({
    where: { id: String(req.params.id), organizationId: req.user!.organizationId },
    include: { createdBy: { select: { id: true, name: true } } },
  });

/** GET /api/webhooks — every webhook, with the last 30 days' sends, and the events to choose from. */
webhooksRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const since = new Date(Date.now() - DELIVERY_KEEP_DAYS * 86_400_000);
    const [hooks, counts, org] = await Promise.all([
      prisma.webhook.findMany({
        where: { organizationId: orgId },
        orderBy: { createdAt: 'asc' },
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      prisma.webhookDelivery.groupBy({
        by: ['webhookId', 'status'],
        where: { webhook: { organizationId: orgId }, createdAt: { gte: since } },
        _count: { _all: true },
      }),
      prisma.organization.findUnique({ where: { id: orgId }, select: { apiEnabled: true } }),
    ]);
    const lasts = await Promise.all(
      hooks.map((h) =>
        prisma.webhookDelivery.findFirst({
          where: { webhookId: h.id, status: { not: 'PENDING' } },
          orderBy: { createdAt: 'desc' },
          select: { status: true, createdAt: true },
        }),
      ),
    );
    const count = (id: string, status: string) => counts.find((c) => c.webhookId === id && c.status === status)?._count._all ?? 0;
    res.json({
      success: true,
      webhooks: hooks.map((h, i) =>
        view(h, { sent: count(h.id, 'SENT'), failed: count(h.id, 'FAILED'), last: lasts[i] ? { status: lasts[i]!.status, at: lasts[i]!.createdAt } : null }),
      ),
      events: WEBHOOK_EVENTS,
      max: MAX_WEBHOOKS,
      apiEnabled: Boolean(org?.apiEnabled),
    });
  } catch (e) {
    next(e);
  }
});

/** POST /api/webhooks — a new one. The answer carries its signing secret, this once. */
webhooksRouter.post('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ name, url, format: z.nativeEnum(WebhookFormat), events }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const problem = await webhookUrlProblem(parsed.data.url);
    if (problem) {
      res.status(400).json({ success: false, error: problem, code: 'BAD_URL' });
      return;
    }
    if ((await prisma.webhook.count({ where: { organizationId: orgId } })) >= MAX_WEBHOOKS) {
      res.status(409).json({ success: false, error: `At most ${MAX_WEBHOOKS} webhooks. Delete one you no longer use first.`, code: 'TOO_MANY' });
      return;
    }
    const secret = newWebhookSecret();
    const created = await prisma.webhook.create({
      data: {
        organizationId: orgId,
        name: parsed.data.name,
        url: parsed.data.url.trim(),
        format: parsed.data.format,
        events: [...new Set(parsed.data.events)],
        secretEnc: encryptSecret(secret),
        createdById: req.user!.userId,
      },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    await log(req, created.id, 'webhook_created', { name: created.name, events: created.events, format: created.format });
    res.status(201).json({ success: true, webhook: view(created), secret });
  } catch (e) {
    next(e);
  }
});

/** PATCH /api/webhooks/:id — rename, change the address, events or format; `active` pauses or resumes. */
webhooksRouter.patch('/:id', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({ name: name.optional(), url: url.optional(), format: z.nativeEnum(WebhookFormat).optional(), events: events.optional(), active: z.boolean().optional() })
      .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Nothing to change.' })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const hook = await findHook(req);
    if (!hook) {
      res.status(404).json({ success: false, error: 'That webhook is not here any more.' });
      return;
    }
    const d = parsed.data;
    if (d.url !== undefined) {
      const problem = await webhookUrlProblem(d.url);
      if (problem) {
        res.status(400).json({ success: false, error: problem, code: 'BAD_URL' });
        return;
      }
    }
    const updated = await prisma.webhook.update({
      where: { id: hook.id },
      data: {
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.url !== undefined ? { url: d.url.trim() } : {}),
        ...(d.format !== undefined ? { format: d.format } : {}),
        ...(d.events !== undefined ? { events: [...new Set(d.events)] } : {}),
        // Resuming starts the count again; pausing by hand records when.
        ...(d.active === true ? { active: true, pausedAt: null, failStreak: 0 } : {}),
        ...(d.active === false ? { active: false, pausedAt: new Date() } : {}),
      },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    if (d.active === true) {
      // Its "paused itself" bell has done its job.
      await prisma.alert.updateMany({
        where: { organizationId: hook.organizationId, rule: 'WEBHOOK_PAUSED', entityType: 'WebhookPaused', entityId: hook.createdById, resolvedAt: null },
        data: { resolvedAt: new Date() },
      });
    }
    await log(req, hook.id, d.active === false ? 'webhook_paused' : d.active === true ? 'webhook_resumed' : 'webhook_edited', {
      name: updated.name,
      fields: Object.keys(d),
    });
    res.json({ success: true, webhook: view(updated) });
  } catch (e) {
    next(e);
  }
});

/** DELETE /api/webhooks/:id — it stops, and its log goes with it. */
webhooksRouter.delete('/:id', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const hook = await findHook(req);
    if (!hook) {
      res.status(404).json({ success: false, error: 'That webhook is not here any more.' });
      return;
    }
    await prisma.webhook.delete({ where: { id: hook.id } });
    await log(req, hook.id, 'webhook_deleted', { name: hook.name });
    res.json({ success: true });
  } catch (e) {
    next(e);
  }
});

/** POST /api/webhooks/:id/test — send a test event now, and say what came back. Never pauses it. */
webhooksRouter.post('/:id/test', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const hook = await findHook(req);
    if (!hook) {
      res.status(404).json({ success: false, error: 'That webhook is not here any more.' });
      return;
    }
    const org = await prisma.organization.findUnique({ where: { id: hook.organizationId }, select: { name: true } });
    const now = new Date();
    const sourceId = `test_${now.getTime()}`;
    const payload: WebhookPayload = {
      id: `evt_${sourceId}`,
      event: 'test',
      occurredAt: now.toISOString(),
      organization: org?.name ?? '',
      summary: `Test from Flowzen: “${hook.name}” is connected.`,
      data: { webhook: { id: hook.id, name: hook.name } },
      link: null,
    };
    const delivery = await prisma.webhookDelivery.create({
      data: { webhookId: hook.id, event: 'test', sourceType: 'Test', sourceId, payload: payload as never },
    });
    const result = await deliver({ id: delivery.id, event: 'test', payload: payload as never, tries: 0 }, hook, { counts: false, now });
    const okay = result.status !== null && result.status >= 200 && result.status < 300;
    res.json({ success: true, ok: okay, statusCode: result.status, error: okay ? null : (result.error ?? `It answered ${result.status}.`) });
  } catch (e) {
    next(e);
  }
});

/** GET /api/webhooks/:id/deliveries — the last 30 days: when, which event, what came back, how many tries. */
webhooksRouter.get('/:id/deliveries', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const hook = await findHook(req);
    if (!hook) {
      res.status(404).json({ success: false, error: 'That webhook is not here any more.' });
      return;
    }
    const rows = await prisma.webhookDelivery.findMany({
      where: { webhookId: hook.id, createdAt: { gte: new Date(Date.now() - DELIVERY_KEEP_DAYS * 86_400_000) } },
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: { id: true, event: true, status: true, tries: true, lastStatusCode: true, lastError: true, createdAt: true, sentAt: true, nextTryAt: true },
    });
    res.json({ success: true, deliveries: rows });
  } catch (e) {
    next(e);
  }
});
