import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { looksLikeSalary, SALARY_NOT_A_COST } from '../utils/salaryCost.js';
import { prisma } from '../lib/prisma.js';
import { authenticate, type AuthRequest, hasPermission, requirePermission } from '../middleware/auth.js';
import { CostType, CostTreatment, TaskWorkType } from '@prisma/client';
import { parsePagination } from '../utils/query.js';
import { toCsv } from '../utils/csv.js';
import { sendCsv } from '../utils/csvResponse.js';
import { monthCardRefusal } from '../utils/monthCardOpen.js';
import { asStoredDay, moneyClock, monthBounds, orgToday } from '../utils/moneyDates.js';
import { codeWord, COST_TYPE_WORD, COST_TREATMENT_WORD } from '../utils/codeWords.js';

export const costsRouter = Router();

costsRouter.use(authenticate);

/**
 * GET /api/costs — List direct and company costs
 *
 * §10 places the cost register under the money.figures-gated Money screen —
 * but someone with cost.enter (HEAD, ACCOUNTS) reasonably needs to browse
 * what they've entered, so that's the other way in. Neither key alone was
 * being checked at all: any authenticated user, including a plain EMPLOYEE,
 * could list every vendor, category and loan treatment in the org (only the
 * rupee amount was masked).
 */
costsRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    const canBrowse = canSeeFigures || hasPermission(req.user!, 'cost.enter');
    if (!canBrowse) {
      res.status(403).json({
        success: false,
        error: 'Insufficient permissions',
        detail: "This action requires the 'money.figures' or 'cost.enter' permission switch.",
      });
      return;
    }
    const { type, monthCardId, projectId, category, month } = req.query;
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    const where: any = { organizationId: orgId, deletedAt: null };
    if (type && typeof type === 'string' && Object.values(CostType).includes(type as CostType)) {
      where.type = type as CostType;
    }
    if (monthCardId && typeof monthCardId === 'string') {
      where.monthCardId = monthCardId;
    }
    if (projectId && typeof projectId === 'string') {
      where.projectId = projectId;
    }
    if (category && typeof category === 'string') {
      where.category = category;
    }
    if (month && typeof month === 'string' && /^\d{4}-\d{2}$/.test(month)) {
      // A calendar month, as stored days compare (the server's clock made the
      // last day fall out of its own month on a server ahead of UTC).
      const { start, end } = monthBounds(month);
      where.incurredAt = { gte: start, lt: end };
    }

    const [costs, total, sum] = await Promise.all([
      prisma.cost.findMany({
        where,
        orderBy: { incurredAt: 'desc' },
        skip,
        take,
        include: {
          enteredBy: { select: { id: true, name: true } },
          monthCard: {
            select: {
              id: true,
              month: true,
              retainer: { select: { id: true, company: { select: { id: true, name: true } } } },
            },
          },
          project: {
            select: {
              id: true,
              name: true,
              company: { select: { id: true, name: true } },
            },
          },
        },
      }),
      prisma.cost.count({ where }),
      // The total of every matching row, not of the page — a screen adding up
      // the page it was sent was wrong past 200 rows (Money Plan 2).
      canSeeFigures ? prisma.cost.aggregate({ where, _sum: { amount: true } }) : null,
    ]);

    const data = costs.map((c) => ({
      id: c.id,
      type: c.type,
      workType: c.workType,
      workId: c.workId,
      category: c.category,
      vendor: c.vendor,
      amount: canSeeFigures ? Number(c.amount) : null,
      // A rate is not a figure — it says nothing about how much was spent, so
      // it is not masked with the money.
      gstPercent: c.gstPercent == null ? null : Number(c.gstPercent),
      incurredAt: c.incurredAt,
      committedNotPaid: c.committedNotPaid,
      paidBy: c.paidBy,
      treatment: c.treatment,
      enteredBy: c.enteredBy,
      recurring: c.recurring,
      recurringSourceId: c.recurringSourceId,
      confirmed: c.confirmed,
      notes: c.notes,
      monthCard: c.monthCard,
      project: c.project,
    }));

    if (wantsCsv) {
      const csv = toCsv(data, [
        { label: 'Type', value: (c) => codeWord(c.type, COST_TYPE_WORD) },
        // The words the screens use: what it was for, and who got it.
        { label: 'Paid towards', value: (c) => c.category },
        { label: 'Paid to', value: (c) => c.vendor },
        { label: 'Amount', value: (c) => c.amount ?? '' },
        { label: 'Incurred', value: (c) => c.incurredAt.toISOString().slice(0, 10) },
        { label: 'Committed, not paid', value: (c) => (c.committedNotPaid ? 'Yes' : 'No') },
        { label: 'Company', value: (c) => c.paidBy },
        { label: 'GST %', value: (c) => (c.gstPercent == null ? '' : Number(c.gstPercent)) },
        { label: 'Treatment', value: (c) => codeWord(c.treatment, COST_TREATMENT_WORD) },
        { label: 'Entered by', value: (c) => c.enteredBy.name },
        { label: 'Recurring', value: (c) => (c.recurring ? 'Yes' : 'No') },
        { label: 'Client', value: (c) => c.monthCard?.retainer.company.name ?? c.project?.company.name ?? '' },
      ]);
      sendCsv(res, `costs-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    res.json({
      success: true,
      data,
      costs: data,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      /** Every matching cost, all pages — what left the account, tax included. Null without money.figures. */
      totalAmount: sum ? Number(sum._sum.amount ?? 0) : null,
    });
  } catch (e) {
    next(e);
  }
});

const workTypeSchema = z.enum(['MONTH_CARD', 'RETAINER', 'PROJECT', 'INTERNAL']).transform((val) => {
  if (val === 'RETAINER') return TaskWorkType.MONTH_CARD;
  return val as TaskWorkType;
});

const createCostSchema = z.object({
  type: z.nativeEnum(CostType).default(CostType.DIRECT),
  workType: workTypeSchema.optional().nullable(),
  workId: z.string().optional().nullable(),
  monthCardId: z.string().optional().nullable(),
  projectId: z.string().optional().nullable(),
  category: z.string().min(1),
  vendor: z.string().min(1),
  amount: z.number().positive(),
  incurredAt: z.string().optional(),
  committedNotPaid: z.boolean().default(false),
  /*
   * Typed, not chosen. Trimmed and defaulted rather than validated against a
   * list -- the list was the problem. See the 20260925120000 migration.
   */
  paidBy: z.string().trim().min(1, 'Say who paid').max(80).default('Company'),
  /**
   * The GST rate on this bill.
   *
   * `amount` is and stays the money that actually left, tax included — every
   * figure in the app reads it. This is what makes the split recoverable
   * afterwards, so "₹11,800" can still be read back as "₹10,000 + 18%".
   *
   * Null means nobody said, which is not the same as 0%.
   */
  gstPercent: z.number().min(0, 'GST cannot be negative').max(100, 'GST is a percentage, 100 at most').optional().nullable(),
  treatment: z.nativeEnum(CostTreatment).default(CostTreatment.COMPANY_EXPENSE),
  recurring: z.boolean().default(false),
  notes: z.string().optional().nullable(),
});

/**
 * GET /api/costs/trash — soft-deleted cost records, and restoring one. §16
 * mandates soft delete but never a way back to it.
 *
 * `cost.enter`, the same key that deletes one. It was setup.admin, so the
 * person who deleted a cost by mistake could not put it back, and the delete
 * dialog's "it can be restored" meant "ask an admin". A closed month is still
 * closed: restoring a cost onto one is refused, as entering one is.
 */
costsRouter.get('/trash', requirePermission('cost.enter'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const costs = await prisma.cost.findMany({
      where: { organizationId: orgId, deletedAt: { not: null } },
      orderBy: { deletedAt: 'desc' },
      include: { enteredBy: { select: { id: true, name: true } } },
    });
    // The same rule as the live list: cost.enter puts a cost back, money.figures
    // sees what it came to. The bin handed every amount to a Head in full.
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    res.json({
      success: true,
      costs: canSeeFigures ? costs : costs.map((c) => ({ ...c, amount: null })),
    });
  } catch (error) {
    next(error);
  }
});

costsRouter.post('/:id/restore', requirePermission('cost.enter'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.cost.findFirst({ where: { id, organizationId: orgId, deletedAt: { not: null } } });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Deleted cost not found' });
      return;
    }

    const closed = await monthCardRefusal(existing.monthCardId, 'Restoring a cost onto it');
    if (closed) {
      res.status(400).json({ success: false, error: closed });
      return;
    }

    await prisma.cost.update({ where: { id }, data: { deletedAt: null } });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        actorId: req.user!.userId,
        entityType: 'Cost',
        entityId: id,
        verb: 'restored',
        payload: { category: existing.category, vendor: existing.vendor },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/**
 * Everything a cost points at has to be in the caller's own organization.
 *
 * `organizationId` was stamped onto the cost from the session and every read
 * filters on it, so the ROW was always confined to one tenant — but the ids it
 * carried were written down exactly as they arrived. A cost in one
 * organization could therefore reference a project in another, and the Money
 * screen renders `cost.project.company.name`, so the other tenant's client
 * name would appear on this one's page.
 *
 * `tasks.ts` has done this for people since multi-assignee landed
 * (`resolvePeople`); costs never got the equivalent for the work it hangs off.
 * Returns an error message, or null when everything checks out.
 */
async function checkWorkLinks(
  orgId: string,
  links: { monthCardId?: string | null; projectId?: string | null },
): Promise<string | null> {
  if (links.projectId) {
    const project = await prisma.project.findFirst({
      where: { id: links.projectId, organizationId: orgId, deletedAt: null },
      select: { id: true },
    });
    if (!project) return 'That project is not one of yours';
  }
  if (links.monthCardId) {
    // A month card carries no organizationId of its own; its retainer does.
    const card = await prisma.monthCard.findFirst({
      where: { id: links.monthCardId, retainer: { organizationId: orgId } },
      select: { id: true },
    });
    if (!card) return 'That month card is not one of yours';
    // And a closed month has already had its profit reported.
    const closed = await monthCardRefusal(links.monthCardId, 'Entering a cost against it');
    if (closed) return closed;
  }
  return null;
}

/**
 * POST /api/costs — Record direct or operational cost
 */
costsRouter.post(
  '/',
  requirePermission('cost.enter'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = createCostSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      if (looksLikeSalary(parsed.data.category)) {
        res.status(400).json({ success: false, error: SALARY_NOT_A_COST, code: 'SALARY_NOT_A_COST' });
        return;
      }

      const orgId = req.user!.organizationId;

      const linkProblem = await checkWorkLinks(orgId, {
        monthCardId: parsed.data.monthCardId,
        projectId: parsed.data.projectId,
      });
      if (linkProblem) {
        res.status(400).json({ success: false, error: linkProblem });
        return;
      }

      // Left blank: today where the studio is, as a calendar day (Money Plan 2, decision 8).
      const incurredDate = parsed.data.incurredAt
        ? new Date(parsed.data.incurredAt)
        : asStoredDay(orgToday((await moneyClock(req.user!.organizationId)).timezone));

      const cost = await prisma.cost.create({
        data: {
          organizationId: orgId,
          type: parsed.data.type,
          workType: parsed.data.workType || undefined,
          workId: parsed.data.workId || undefined,
          monthCardId: parsed.data.monthCardId || undefined,
          projectId: parsed.data.projectId || undefined,
          category: parsed.data.category,
          vendor: parsed.data.vendor,
          amount: parsed.data.amount,
          incurredAt: incurredDate,
          committedNotPaid: parsed.data.committedNotPaid,
          paidBy: parsed.data.paidBy,
          gstPercent: parsed.data.gstPercent ?? null,
          treatment: parsed.data.treatment,
          enteredById: req.user!.userId,
          recurring: parsed.data.recurring,
          notes: parsed.data.notes || undefined,
        },
      });

      // Log activity
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Cost',
          entityId: cost.id,
          verb: 'created',
          payload: {
            category: cost.category,
            vendor: cost.vendor,
            amount: parsed.data.amount,
            type: cost.type,
          },
        },
      });

      res.status(201).json({ success: true, data: cost, cost });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * PATCH /api/costs/:id/confirm — Confirm an auto-rolled recurring cost draft
 *
 * §13: the 00:15-on-the-1st job creates recurring rows "in draft, for
 * confirmation" — this is that confirmation.
 */
costsRouter.patch(
  '/:id/confirm',
  requirePermission('cost.enter'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const orgId = req.user!.organizationId;
      const costId = String(req.params.id);

      const existing = await prisma.cost.findFirst({ where: { id: costId, organizationId: orgId, deletedAt: null } });
      if (!existing) {
        res.status(404).json({ success: false, error: 'Cost record not found' });
        return;
      }

      const cost = await prisma.cost.update({ where: { id: costId }, data: { confirmed: true } });

      if (!existing.confirmed) {
        await prisma.activity.create({
          data: {
            organizationId: orgId,
            entityType: 'Cost',
            entityId: costId,
            actorId: req.user!.userId,
            verb: 'cost_confirmed',
            payload: { vendor: existing.vendor, category: existing.category, amount: Number(existing.amount) },
          },
        });
      }

      res.json({ success: true, cost });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * PATCH /api/costs/:id — Correct a cost record
 *
 * There was no way to fix one. A cost could be entered and confirmed and
 * soft-deleted, but a mistyped amount could only be deleted and re-entered,
 * which loses who entered it and when — so in practice the wrong figure stayed
 * and skewed that month's margin for good.
 *
 * Deliberately narrow: what the entry form collects, and nothing that would
 * move the cost to a different month or a different piece of work. Re-filing a
 * cost somewhere else is deleting it and entering it there, which is what the
 * activity trail should show.
 */
const editCostSchema = z.object({
  category: z.string().min(1).optional(),
  vendor: z.string().min(1).optional(),
  amount: z.number().positive().optional(),
  incurredAt: z.string().optional(),
  committedNotPaid: z.boolean().optional(),
  paidBy: z.string().trim().min(1).max(80).optional(),
  gstPercent: z.number().min(0, 'GST cannot be negative').max(100, 'GST is a percentage, 100 at most').optional().nullable(),
  treatment: z.nativeEnum(CostTreatment).optional(),
  recurring: z.boolean().optional(),
  notes: z.string().optional().nullable(),
});

costsRouter.patch(
  '/:id',
  requirePermission('cost.enter'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = editCostSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const orgId = req.user!.organizationId;
      const costId = String(req.params.id);

      const existing = await prisma.cost.findFirst({
        where: { id: costId, organizationId: orgId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ success: false, error: 'Cost record not found' });
        return;
      }

      const closed = await monthCardRefusal(existing.monthCardId, 'Changing a cost on it');
      if (closed) {
        res.status(400).json({ success: false, error: closed });
        return;
      }

      const d = parsed.data;
      // An existing row keeps whatever category it has (the clean-up report
      // deals with those); it just cannot be turned into a salary.
      if (d.category !== undefined && d.category !== existing.category && looksLikeSalary(d.category)) {
        res.status(400).json({ success: false, error: SALARY_NOT_A_COST, code: 'SALARY_NOT_A_COST' });
        return;
      }
      const cost = await prisma.cost.update({
        where: { id: costId },
        data: {
          ...(d.category !== undefined ? { category: d.category } : {}),
          ...(d.vendor !== undefined ? { vendor: d.vendor } : {}),
          ...(d.amount !== undefined ? { amount: d.amount } : {}),
          ...(d.incurredAt !== undefined ? { incurredAt: new Date(d.incurredAt) } : {}),
          ...(d.committedNotPaid !== undefined ? { committedNotPaid: d.committedNotPaid } : {}),
          ...(d.paidBy !== undefined ? { paidBy: d.paidBy } : {}),
          ...(d.gstPercent !== undefined ? { gstPercent: d.gstPercent } : {}),
          ...(d.treatment !== undefined ? { treatment: d.treatment } : {}),
          ...(d.recurring !== undefined ? { recurring: d.recurring } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
        },
        include: { enteredBy: { select: { id: true, name: true } } },
      });

      // §16: every change to a figure leaves a row. The old amount is the part
      // worth keeping — it is what makes a later "why did August move?" answerable.
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Cost',
          entityId: costId,
          verb: 'cost_updated',
          payload: {
            was: { amount: Number(existing.amount), vendor: existing.vendor, category: existing.category },
            now: { amount: Number(cost.amount), vendor: cost.vendor, category: cost.category },
          },
        },
      });

      res.json({ success: true, cost });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * DELETE /api/costs/:id — Remove a cost record
 *
 * Soft delete — §16: "Soft delete only... nothing is ever hard deleted by a
 * user." A financial record disappearing outright, with every already-run
 * profit figure it fed into left unexplained, is exactly the failure mode
 * that rule exists to prevent.
 */
costsRouter.delete(
  '/:id',
  requirePermission('cost.enter'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const orgId = req.user!.organizationId;

      const costId = String(id);
      const existing = await prisma.cost.findFirst({
        where: { id: costId, organizationId: orgId, deletedAt: null },
      });

      if (!existing) {
        res.status(404).json({ success: false, error: 'Cost record not found' });
        return;
      }

      const closed = await monthCardRefusal(existing.monthCardId, 'Removing a cost from it');
      if (closed) {
        res.status(400).json({ success: false, error: closed });
        return;
      }

      await prisma.cost.update({ where: { id: costId }, data: { deletedAt: new Date() } });

      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Cost',
          entityId: costId,
          verb: 'deleted',
          payload: { category: existing.category, vendor: existing.vendor, amount: Number(existing.amount) },
        },
      });

      res.json({ success: true, message: 'Cost record deleted successfully' });
    } catch (e) {
      next(e);
    }
  },
);
