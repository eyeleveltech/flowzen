import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { ClientHealth } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requirePermission, type AuthRequest } from '../middleware/auth.js';
import { logger } from '../utils/logger.js';
import { moneyClock, orgToday } from '../utils/moneyDates.js';
import { runScannerTick } from '../workers/scanner.cron.js';

/**
 * Retainers: what the client is promised and how they are (retainer health
 * plan). Mounted under /api/retainers beside the retainer routes.
 *
 *   · the retainer's deliverables (work.all) — new ones are copied onto this
 *     month and later open months; changing a count leaves months alone;
 *   · a month's own promised count, and ± adjustments with a reason (work.all);
 *   · a month's client health — Green / Amber / Red and a note (work.all);
 *   · the contract link (company.write, like the rest of the retainer's terms).
 *
 * Every change is in the activity log. Nothing here makes a task.
 */

export const retainerHealthRouter = Router();
retainerHealthRouter.use(authenticate);

const MAX_DELIVERABLES = 20;

const log = (orgId: string, actorId: string, entityType: string, entityId: string, verb: string, payload: Record<string, unknown>) =>
  prisma.activity.create({ data: { organizationId: orgId, entityType, entityId, actorId, verb, payload: payload as never } });

const findRetainer = (orgId: string, id: string) =>
  prisma.retainer.findFirst({ where: { id, organizationId: orgId }, select: { id: true, company: { select: { name: true } } } });

const findCard = (orgId: string, retainerId: string, month: string) =>
  prisma.monthCard.findFirst({
    where: { retainerId, month, retainer: { organizationId: orgId } },
    select: { id: true, month: true, status: true, health: true, healthNote: true, retainer: { select: { company: { select: { name: true } } } } },
  });

/**
 * GET /api/retainers/deliverables-for?monthCardId=…|retainerProjectId=… — the
 * deliverables a task on that month (or retainer project) can count towards.
 * For the task form and drawer, so anybody who writes tasks may ask.
 */
retainerHealthRouter.get('/deliverables-for', requirePermission('work.own'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const monthCardId = typeof req.query.monthCardId === 'string' ? req.query.monthCardId : '';
    const retainerProjectId = typeof req.query.retainerProjectId === 'string' ? req.query.retainerProjectId : '';
    const retainer = monthCardId
      ? (await prisma.monthCard.findFirst({ where: { id: monthCardId, retainer: { organizationId: orgId } }, select: { retainerId: true } }))?.retainerId
      : retainerProjectId
        ? (await prisma.retainerProject.findFirst({ where: { id: retainerProjectId, retainer: { organizationId: orgId } }, select: { retainerId: true } }))?.retainerId
        : undefined;
    if (!retainer) {
      res.json({ success: true, deliverables: [] });
      return;
    }
    const deliverables = await prisma.retainerDeliverable.findMany({
      where: { retainerId: retainer, archivedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, perMonth: true },
    });
    res.json({ success: true, deliverables });
  } catch (e) {
    next(e);
  }
});

/** GET /api/retainers/:id/deliverables — the promise, archived ones included. */
retainerHealthRouter.get('/:id/deliverables', requirePermission('work.all'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const retainer = await findRetainer(req.user!.organizationId, String(req.params.id));
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    const deliverables = await prisma.retainerDeliverable.findMany({
      where: { retainerId: retainer.id },
      orderBy: [{ archivedAt: { sort: 'desc', nulls: 'first' } }, { sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, perMonth: true, sortOrder: true, archivedAt: true },
    });
    res.json({ success: true, deliverables });
  } catch (e) {
    next(e);
  }
});

const deliverablesSchema = z.object({
  deliverables: z
    .array(
      z.object({
        id: z.string().min(1).optional(),
        name: z.string().trim().min(1, 'Each deliverable needs a name.').max(60, 'Keep names under 60 characters.'),
        perMonth: z.number().int().min(0, 'A count cannot be below 0.').max(999),
      }),
    )
    .max(MAX_DELIVERABLES, `At most ${MAX_DELIVERABLES} deliverables.`),
});

/**
 * PUT /api/retainers/:id/deliverables { deliverables: [{ id?, name, perMonth }] }
 * — the whole list, in order. One left out is archived (its months keep it);
 * one listed again comes back. A new one is promised from this month on: it
 * is copied onto this month's card and any later open one. Changing a count
 * changes the months still to open, never one already open (decision 2).
 */
retainerHealthRouter.put('/:id/deliverables', requirePermission('work.all'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = deliverablesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const retainer = await findRetainer(orgId, String(req.params.id));
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    const names = parsed.data.deliverables.map((d) => d.name.toLowerCase());
    if (new Set(names).size !== names.length) {
      res.status(400).json({ success: false, error: 'Two deliverables have the same name.' });
      return;
    }
    const before = await prisma.retainerDeliverable.findMany({ where: { retainerId: retainer.id } });
    const known = new Map(before.map((d) => [d.id, d]));
    if (parsed.data.deliverables.some((d) => d.id && !known.has(d.id))) {
      res.status(400).json({ success: false, error: 'One of those deliverables is not on this retainer.' });
      return;
    }

    const thisMonth = orgToday((await moneyClock(orgId)).timezone).slice(0, 7);
    const created = await prisma.$transaction(async (tx) => {
      const fresh: { id: string; perMonth: number }[] = [];
      for (const [i, d] of parsed.data.deliverables.entries()) {
        if (d.id) {
          await tx.retainerDeliverable.update({ where: { id: d.id }, data: { name: d.name, perMonth: d.perMonth, sortOrder: i, archivedAt: null } });
        } else {
          const row = await tx.retainerDeliverable.create({ data: { retainerId: retainer.id, name: d.name, perMonth: d.perMonth, sortOrder: i } });
          fresh.push({ id: row.id, perMonth: row.perMonth });
        }
      }
      // Everything on the list stays — including the ones just made.
      const kept = new Set([...parsed.data.deliverables.map((d) => d.id).filter(Boolean), ...fresh.map((f) => f.id)]);
      await tx.retainerDeliverable.updateMany({
        where: { retainerId: retainer.id, archivedAt: null, id: { notIn: [...kept] as string[] } },
        data: { archivedAt: new Date() },
      });
      // A new deliverable is promised from this month on.
      if (fresh.length) {
        const cards = await tx.monthCard.findMany({
          where: { retainerId: retainer.id, status: 'OPEN', month: { gte: thisMonth } },
          select: { id: true },
        });
        await tx.monthCardDeliverable.createMany({
          data: cards.flatMap((c) => fresh.map((f) => ({ monthCardId: c.id, deliverableId: f.id, promised: f.perMonth }))),
          skipDuplicates: true,
        });
      }
      return fresh.length;
    });

    const summary = (list: { name: string; perMonth: number }[]) => list.map((d) => `${d.name} ${d.perMonth}`).join(', ') || 'none';
    await log(orgId, req.user!.userId, 'Retainer', retainer.id, 'retainer_deliverables_changed', {
      companyName: retainer.company.name,
      from: summary(before.filter((d) => !d.archivedAt)),
      to: summary(parsed.data.deliverables),
    });
    const deliverables = await prisma.retainerDeliverable.findMany({
      where: { retainerId: retainer.id },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, perMonth: true, sortOrder: true, archivedAt: true },
    });
    res.json({ success: true, deliverables, added: created });
  } catch (e) {
    next(e);
  }
});

const findDeliverable = (retainerId: string, deliverableId: string) =>
  prisma.retainerDeliverable.findFirst({ where: { id: deliverableId, retainerId }, select: { id: true, name: true } });

/** PATCH /api/retainers/:id/month-cards/:month/deliverables/:deliverableId { promised } — this month's own count. */
retainerHealthRouter.patch(
  '/:id/month-cards/:month/deliverables/:deliverableId',
  requirePermission('work.all'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = z.object({ promised: z.number().int().min(0).max(999) }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: 'A count from 0 to 999.' });
        return;
      }
      const orgId = req.user!.organizationId;
      const card = await findCard(orgId, String(req.params.id), String(req.params.month));
      const deliverable = card ? await findDeliverable(String(req.params.id), String(req.params.deliverableId)) : null;
      if (!card || !deliverable) {
        res.status(404).json({ success: false, error: 'Not found' });
        return;
      }
      const was = await prisma.monthCardDeliverable.findUnique({
        where: { monthCardId_deliverableId: { monthCardId: card.id, deliverableId: deliverable.id } },
        select: { promised: true },
      });
      await prisma.monthCardDeliverable.upsert({
        where: { monthCardId_deliverableId: { monthCardId: card.id, deliverableId: deliverable.id } },
        create: { monthCardId: card.id, deliverableId: deliverable.id, promised: parsed.data.promised },
        update: { promised: parsed.data.promised },
      });
      await log(orgId, req.user!.userId, 'MonthCard', card.id, 'month_deliverable_promise_changed', {
        month: card.month,
        companyName: card.retainer.company.name,
        deliverable: deliverable.name,
        from: was?.promised ?? null,
        to: parsed.data.promised,
      });
      res.json({ success: true });
    } catch (e) {
      next(e);
    }
  },
);

/** POST /api/retainers/:id/month-cards/:month/deliverables/:deliverableId/adjustments { delta, reason } — work done outside Flowzen. */
retainerHealthRouter.post(
  '/:id/month-cards/:month/deliverables/:deliverableId/adjustments',
  requirePermission('work.all'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = z
        .object({
          delta: z.number().int().min(-999).max(999).refine((v) => v !== 0, 'An adjustment of 0 changes nothing.'),
          reason: z.string().trim().min(3, 'Say why — it is on the record.').max(200),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const orgId = req.user!.organizationId;
      const card = await findCard(orgId, String(req.params.id), String(req.params.month));
      const deliverable = card ? await findDeliverable(String(req.params.id), String(req.params.deliverableId)) : null;
      if (!card || !deliverable) {
        res.status(404).json({ success: false, error: 'Not found' });
        return;
      }
      const adjustment = await prisma.deliverableAdjustment.create({
        data: { monthCardId: card.id, deliverableId: deliverable.id, delta: parsed.data.delta, reason: parsed.data.reason, createdById: req.user!.userId },
      });
      await log(orgId, req.user!.userId, 'MonthCard', card.id, 'month_deliverable_adjusted', {
        month: card.month,
        companyName: card.retainer.company.name,
        deliverable: deliverable.name,
        delta: parsed.data.delta,
        reason: parsed.data.reason,
      });
      res.status(201).json({ success: true, adjustment });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * PATCH /api/retainers/:id/month-cards/:month/health { health, note? } — how the
 * client is this month (decision 5): GREEN, AMBER, RED, or null to clear it.
 * Records who and when. A scan follows straight away, so a Red month's alert
 * (CLIENT_HEALTH_RED, raised by the scanner) appears — and a Green one's
 * clears — without waiting for the hour.
 */
retainerHealthRouter.patch('/:id/month-cards/:month/health', requirePermission('work.all'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        health: z.nativeEnum(ClientHealth).nullable(),
        note: z.string().trim().max(140, 'Keep the note to one line.').nullable().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const card = await findCard(orgId, String(req.params.id), String(req.params.month));
    if (!card) {
      res.status(404).json({ success: false, error: 'MonthCard not found' });
      return;
    }
    const health = parsed.data.health;
    const note = health ? (parsed.data.note === undefined ? card.healthNote : parsed.data.note || null) : null;
    const updated = await prisma.monthCard.update({
      where: { id: card.id },
      data: {
        health,
        healthNote: note,
        healthSetById: health ? req.user!.userId : null,
        healthSetAt: health ? new Date() : null,
      },
      select: { health: true, healthNote: true, healthSetAt: true, healthSetBy: { select: { id: true, name: true } } },
    });
    await log(orgId, req.user!.userId, 'MonthCard', card.id, 'month_health_set', {
      month: card.month,
      companyName: card.retainer.company.name,
      from: card.health,
      to: health,
      note,
    });
    if (card.health !== health) runScannerTick('Client health changed').catch((e) => logger.warn(`Scan after health change failed: ${e}`));
    res.json({ success: true, ...updated });
  } catch (e) {
    next(e);
  }
});

/** PATCH /api/retainers/:id/contract { contractUrl } — the signed contract, as a link (a Drive URL), or null. */
retainerHealthRouter.patch('/:id/contract', requirePermission('company.write'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        contractUrl: z
          .string()
          .trim()
          .max(1000)
          .nullable()
          .transform((v) => (v ? v : null))
          .refine((v) => v === null || /^https:\/\/\S+$/i.test(v), 'Paste the contract’s link — it starts with https://.'),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const retainer = await findRetainer(orgId, String(req.params.id));
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    const updated = await prisma.retainer.update({ where: { id: retainer.id }, data: { contractUrl: parsed.data.contractUrl }, select: { contractUrl: true } });
    await log(orgId, req.user!.userId, 'Retainer', retainer.id, 'retainer_contract_link_set', {
      companyName: retainer.company.name,
      set: Boolean(updated.contractUrl),
    });
    res.json({ success: true, contractUrl: updated.contractUrl });
  } catch (e) {
    next(e);
  }
});
