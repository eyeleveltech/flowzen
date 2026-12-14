import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { snapshotDeliverables } from '../services/deliverables.js';
import { authenticate, type AuthRequest, hasPermission, requirePermission } from '../middleware/auth.js';
import { issueWithRetry } from '../utils/documentNumber.js';
import { InvoiceStatus, MilestoneStatus, MonthCardStatus, RetainerBilling, TaskWorkType } from '@prisma/client';
import type { Prisma } from '@prisma/client';
import { parsePagination } from '../utils/query.js';
import { maskInvoiceFigures } from '../utils/invoiceFigures.js';
import { asStoredDay, moneyClock, orgToday } from '../utils/moneyDates.js';
import { daysPastDue, invoiceState } from '../utils/invoiceState.js';
import { rupeesFromPaise, sumPaise, toPaise } from '../utils/paise.js';
import { toCsv } from '../utils/csv.js';
import { sendCsv } from '../utils/csvResponse.js';
import { generateDocumentPdf } from '../services/documentPdf.js';
import { buildDocumentSnapshot } from '../services/documentModel.js';
import {
  documentEmailDefaults,
  documentEmailSchema,
  sendDocumentEmail,
} from '../services/documentEmail.js';
import {
  documentFieldsSchema,
  lineItemSchema,
  cleanCustomFields,
  ORG_DOCUMENT_SELECT,
} from '../utils/documentSchemas.js';
import { codeWord } from '../utils/codeWords.js';
import { hasStartedBy } from '../utils/retainerMonths.js';
import { defaultProjectId } from '../services/retainerProjects.js';

export const invoicesRouter = Router();

invoicesRouter.use(authenticate);

/**
 * GET /api/invoices — List all tax invoices
 *
 * Gated on money.status, not just authenticate: this list is exactly what
 * §9 describes that permission as granting — "See paid or unpaid, never an
 * amount" — and a plain EMPLOYEE holds neither money.status nor
 * money.figures. Without this gate any authenticated user could enumerate
 * every client's invoices and payment status org-wide.
 */
invoicesRouter.get('/', requirePermission('money.status'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    const { status, companyId, search } = req.query;
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    // Today where the studio is: what makes an invoice overdue (decision 6).
    const today = orgToday((await moneyClock(orgId)).timezone);
    const todayStored = asStoredDay(today);

    const where: any = { organizationId: orgId };
    /*
     * OVERDUE is not a stored status — a RAISED invoice becomes overdue by the
     * calendar — so filtering on the column returned nothing. The filters
     * mean what the badges show: OVERDUE is open and past due, RAISED is open
     * and not yet due, OPEN is either.
     */
    if (status === 'OVERDUE') {
      where.status = { in: [InvoiceStatus.RAISED, InvoiceStatus.OVERDUE] };
      where.dueAt = { lt: todayStored };
    } else if (status === 'RAISED') {
      where.status = { in: [InvoiceStatus.RAISED, InvoiceStatus.OVERDUE] };
      where.dueAt = { gte: todayStored };
    } else if (status === 'OPEN') {
      where.status = { in: [InvoiceStatus.RAISED, InvoiceStatus.OVERDUE] };
    } else if (status && typeof status === 'string' && Object.values(InvoiceStatus).includes(status as InvoiceStatus)) {
      where.status = status as InvoiceStatus;
    }
    if (companyId && typeof companyId === 'string') {
      where.companyId = companyId;
    }
    if (search && typeof search === 'string') {
      where.OR = [
        { number: { contains: search, mode: 'insensitive' } },
        { company: { name: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        orderBy: { raisedAt: 'desc' },
        skip,
        take,
        include: {
          company: { select: { id: true, name: true, website: true } },
          payments: { select: { id: true, amount: true, receivedAt: true, mode: true, reference: true } },
          project: { select: { id: true, name: true } },
        },
      }),
      prisma.invoice.count({ where }),
    ]);

    const data = invoices.map((inv) => {
      const totalPaid = sumPaise(inv.payments) / 100;
      const invoiceAmount = Number(inv.amount);
      const balanceDue = Math.max(0, toPaise(inv.amount) - sumPaise(inv.payments)) / 100;
      const { state, isOverdue, partPaid } = invoiceState(inv, today);
      const agingDays = isOverdue ? daysPastDue(inv.dueAt, today) : 0;

      return {
        id: inv.id,
        number: inv.number,
        company: inv.company,
        project: inv.project,
        workType: inv.workType,
        workId: inv.workId,
        raisedAt: inv.raisedAt,
        dueAt: inv.dueAt,
        status: isOverdue && inv.status === 'RAISED' ? 'OVERDUE' : inv.status,
        /** What the badge says: RAISED, PART_PAID, OVERDUE, PAID or CANCELLED. */
        state,
        /** Open with some money in. A status, not a figure, so not masked. */
        partPaid,
        /*
         * Computed since this route was written and never sent, while the web's
         * `Invoice` interface declared it — so the type compiled, the value was
         * `undefined` at runtime, and every `i.isOverdue` on the Money screen
         * quietly read false. That is why the Overdue tile showed 0 next to
         * rows plainly marked OVERDUE: the rows read the derived `status` above,
         * the tile read this.
         */
        isOverdue,
        paidAt: inv.paidAt,
        proformaId: inv.proformaId,
        /*
         * Whether this invoice has a printable document yet (CR-02).
         *
         * A flag rather than the document itself: the register needs to know
         * which rows can offer a PDF, and shipping every buyer block and line
         * item to answer that would put the whole of every document into a
         * table that shows none of it. `subtotal` is the marker because it is
         * written by, and only by, the document save.
         */
        hasDocument: inv.subtotal !== null,
        amount: canSeeFigures ? invoiceAmount : null,
        /** The GST inside `amount`, when it was recorded. */
        gstAmount: canSeeFigures && inv.gstAmount !== null ? Number(inv.gstAmount) : null,
        totalPaid: canSeeFigures ? totalPaid : null,
        balanceDue: canSeeFigures ? balanceDue : null,
        agingDays,
        paymentsCount: inv.payments.length,
      };
    });

    if (wantsCsv) {
      const csv = toCsv(data, [
        { label: 'Number', value: (i) => i.number },
        { label: 'Company', value: (i) => i.company.name },
        { label: 'Status', value: (i) => codeWord(i.status) },
        { label: 'Amount', value: (i) => i.amount ?? '' },
        { label: 'GST', value: (i) => i.gstAmount ?? '' },
        { label: 'Total paid', value: (i) => i.totalPaid ?? '' },
        { label: 'Balance due', value: (i) => i.balanceDue ?? '' },
        { label: 'Raised', value: (i) => i.raisedAt.toISOString().slice(0, 10) },
        { label: 'Due', value: (i) => i.dueAt.toISOString().slice(0, 10) },
        { label: 'Aging days', value: (i) => i.agingDays },
      ]);
      sendCsv(res, `invoices-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    res.json({
      success: true,
      data,
      invoices: data,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/invoices/awaiting — retainer months with no invoice against them.
 *
 * ─── Why this screen needed a list it did not have ──────────────────────────
 *
 * Raising the invoices is one person's job, and that person is ACCOUNTS, who
 * holds `money.figures` and not `work.all`. So she could raise an invoice —
 * the form works, it asks for a company and what to bill against — and she had
 * no way to see WHICH months were waiting for one: /live-work, /retainers/:id
 * and /projects/:id are all behind `work.all` and bounce her to My Work.
 *
 * The alert that would have told her, MONTH_CARD_NOT_INVOICED, reaches her
 * correctly on `money.status` and then links to /live-work, which she cannot
 * open. From the next month roll that alert starts firing in earnest: five of
 * the six cards for the current month carry no invoice.
 *
 * So the list belongs on the screen where the billing is actually done.
 *
 * ─── What counts as waiting ─────────────────────────────────────────────────
 *
 * Every month card with no invoice, not only the ones already overdue, split
 * by whether it can be billed yet. A month that has ended — or a card closed
 * early because the retainer was stopped part way through — is owed for now.
 * One still running is the forward view, and showing it is what makes this a
 * work list rather than a rebuke.
 */
/**
 * GET /api/invoices/retainer-billing?month=2026-10 — every retainer's month,
 * and where its billing has got to.
 *
 * One row per retainer month: the month asked for, plus any earlier month
 * that is still not paid — a month does not stop being owed because the
 * calendar moved on. Each row says which of the three steps is next:
 *
 *   PROFORMA  nothing has been asked for yet
 *   INVOICE   the proforma is out; the tax invoice comes once it is paid
 *   PAYMENT   invoiced; waiting for the money
 *   DONE      paid
 *   NOT_YET   billed after the month, and the month is still running
 *   NO_FEE    the month carries no fee — work before a retainer starts —
 *             so there is nothing to bill. Shown on the retainer's own page,
 *             never on the board.
 *
 * Money.figures, like every other screen that shows a client's fee.
 */
invoicesRouter.get('/retainer-billing', requirePermission('money.figures'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    // The studio's month, not the server's (decision 8).
    const today = orgToday((await moneyClock(orgId)).timezone);
    const thisMonth = today.slice(0, 7);
    // From the 25th, next month's proforma can go out early for a retainer billed in advance.
    const early = earlyMonth(today);
    const asked = typeof req.query.month === 'string' ? req.query.month : '';
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : thisMonth;
    /*
     * One retainer, every month — the retainer page's Billing tab. The same
     * rows and steps as the board, so the two can never disagree about where a
     * month has got to.
     */
    const retainerId = typeof req.query.retainerId === 'string' && req.query.retainerId ? req.query.retainerId : null;

    const cards = await prisma.monthCard.findMany({
      where: retainerId
        ? { retainer: { organizationId: orgId, id: retainerId } }
        : {
            retainer: { organizationId: orgId },
            // A month with no fee has nothing to bill, so it is not on the board.
            revenue: { gt: 0 },
            OR: [
              { month },
              // Next month, opened early for its proforma: shown on this month's board.
              ...(early && month === thisMonth ? [{ month: early, retainer: { billing: RetainerBilling.IN_ADVANCE } }] : []),
              {
                month: { lt: month },
                OR: [{ invoiceId: null }, { invoice: { is: { status: { notIn: [InvoiceStatus.PAID, InvoiceStatus.CANCELLED] } } } }],
              },
            ],
          },
      include: {
        retainer: {
          select: {
            id: true,
            billing: true,
            gstPercent: true,
            status: true,
            company: { select: { id: true, name: true } },
          },
        },
        invoice: {
          select: {
            id: true,
            number: true,
            status: true,
            amount: true,
            gstAmount: true,
            raisedAt: true,
            dueAt: true,
            payments: { select: { amount: true } },
          },
        },
      },
      orderBy: [{ month: 'asc' }],
      take: 500,
    });

    // The proformas behind them, newest first — the latest one that has not
    // been cancelled is the one that stands.
    const proformas = cards.length
      ? await prisma.proforma.findMany({
          where: {
            organizationId: orgId,
            sourceType: 'MONTH_CARD',
            sourceId: { in: cards.map((c) => c.id) },
            status: { not: 'CANCELLED' },
          },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            number: true,
            status: true,
            amount: true,
            total: true,
            roundOff: true,
            raisedAt: true,
            validTill: true,
            sourceId: true,
            invoiceId: true,
          },
        })
      : [];
    const proformaFor = new Map<string, (typeof proformas)[number]>();
    for (const pf of proformas) if (!proformaFor.has(pf.sourceId)) proformaFor.set(pf.sourceId, pf);

    const rows = cards
      .map((c) => {
        const pf = proformaFor.get(c.id) ?? null;
        const inv = c.invoice;
        const paid = inv ? inv.payments.reduce((a, p) => a + Number(p.amount), 0) : 0;
        const advance = c.retainer.billing === RetainerBilling.IN_ADVANCE;
        const running = c.month >= thisMonth && c.status === MonthCardStatus.OPEN;
        const liveProforma = pf && (pf.status === 'UNPAID' || pf.status === 'PAID');

        const step = inv
          ? inv.status === InvoiceStatus.PAID
            ? 'DONE'
            : 'PAYMENT'
          : liveProforma
            ? 'INVOICE'
            : Number(c.revenue) <= 0
              ? 'NO_FEE'
              : !advance && running
                ? 'NOT_YET'
                : 'PROFORMA';

        return {
          monthCardId: c.id,
          month: c.month,
          // On the board: before the month asked for. For one retainer: a
          // month that has passed and is still not paid.
          earlier: retainerId ? c.month < thisMonth && step !== 'DONE' && step !== 'NOT_YET' : c.month < month,
          // A month that has not started yet, billed early (from the 25th).
          ahead: c.month > thisMonth,
          retainerId: c.retainer.id,
          retainerStopped: c.retainer.status === 'STOPPED',
          companyId: c.retainer.company.id,
          companyName: c.retainer.company.name,
          billing: c.retainer.billing,
          fee: Number(c.revenue),
          gstPercent: c.retainer.gstPercent == null ? null : Number(c.retainer.gstPercent),
          proforma: pf
            ? {
                id: pf.id,
                number: pf.number,
                status: pf.status,
                amount: Number(pf.amount),
                total: pf.total == null ? Number(pf.amount) : Number(pf.total),
                // Total minus amount is the GST plus the rounding to a whole
                // rupee; the GST alone is what an invoice records.
                gst: pf.total == null ? 0 : Math.round((Number(pf.total) - Number(pf.amount) - Number(pf.roundOff ?? 0)) * 100) / 100,
                raisedAt: pf.raisedAt,
                validTill: pf.validTill,
              }
            : null,
          invoice: inv
            ? {
                id: inv.id,
                number: inv.number,
                status: inv.status,
                amount: Number(inv.amount),
                gstAmount: inv.gstAmount === null ? null : Number(inv.gstAmount),
                raisedAt: inv.raisedAt,
                dueAt: inv.dueAt,
                paid,
              }
            : null,
          step,
        };
      })
      .sort((a, b) =>
        a.month === b.month
          ? a.companyName.localeCompare(b.companyName)
          : // One retainer's history reads newest first; the board, oldest owed first.
            (a.month < b.month ? -1 : 1) * (retainerId ? -1 : 1),
      );

    /*
     * Next month, early (from the 25th): each in-advance retainer that will be
     * running then and has no card for it yet. Raising its proforma opens the
     * month first (POST /retainer-billing/early), so nothing else sees the
     * month before somebody actually bills it.
     */
    const canRaiseEarly =
      early && (retainerId || month === thisMonth)
        ? (
            await prisma.retainer.findMany({
              where: {
                organizationId: orgId,
                ...(retainerId ? { id: retainerId } : {}),
                status: 'ACTIVE',
                billing: RetainerBilling.IN_ADVANCE,
                monthlyValue: { gt: 0 },
                monthCards: { none: { month: early } },
              },
              orderBy: { company: { name: 'asc' } },
              select: {
                id: true,
                startDate: true,
                monthlyValue: true,
                gstPercent: true,
                company: { select: { id: true, name: true } },
              },
            })
          )
            .filter((r) => hasStartedBy(r.startDate, early))
            .map((r) => ({
              retainerId: r.id,
              month: early,
              companyId: r.company.id,
              companyName: r.company.name,
              fee: Number(r.monthlyValue),
              gstPercent: r.gstPercent == null ? null : Number(r.gstPercent),
            }))
        : [];

    const count = (step: string) => rows.filter((r) => r.step === step).length;
    res.json({
      success: true,
      month,
      thisMonth,
      rows,
      /** Next month's in-advance retainers whose proforma can go out early (from the 25th). */
      canRaiseEarly,
      summary: {
        toRaise: count('PROFORMA'),
        awaitingInvoice: count('INVOICE'),
        awaitingPayment: count('PAYMENT'),
        done: count('DONE'),
        notYet: count('NOT_YET'),
        /*
         * What is still to come in — as two figures, never one (Money Plan 2,
         * decision 4). An invoice's balance includes GST; a month not yet
         * invoiced is only its fee, before GST. Adding them made a number that
         * was neither.
         */
        owedOnInvoices: rows.reduce(
          (a, r) => a + (r.step === 'PAYMENT' && r.invoice ? Math.max(0, r.invoice.amount - r.invoice.paid) : 0),
          0,
        ),
        feesNotInvoiced: rows.reduce((a, r) => a + ((r.step === 'PROFORMA' || r.step === 'INVOICE') && !r.invoice ? r.fee : 0), 0),
      },
    });
  } catch (e) {
    next(e);
  }
});

/** From this day of the month, next month's proforma can be raised early. */
export const EARLY_PROFORMA_FROM_DAY = 25;

/** Next month ("2026-12") on or after the 25th of this one ("2026-11-30"); null before. */
export function earlyMonth(today: string): string | null {
  if (Number(today.slice(8, 10)) < EARLY_PROFORMA_FROM_DAY) return null;
  const [y, m] = today.slice(0, 7).split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/**
 * POST /api/invoices/retainer-billing/early { retainerId }: open next month's
 * card early, so its proforma can go out before the 1st.
 *
 * Only from the 25th, only for a retainer billed in advance, running, with a
 * fee, and started by then. The card is the same one the 1st-of-month roll
 * would open (the roll then finds it there and leaves it alone), so the month
 * is billed, costed and closed exactly as any other. Asking twice returns the
 * card already there.
 */
invoicesRouter.post('/retainer-billing/early', requirePermission('money.figures'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ retainerId: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: 'Which retainer?' });
      return;
    }
    const orgId = req.user!.organizationId;
    const today = orgToday((await moneyClock(orgId)).timezone);
    const month = earlyMonth(today);
    if (!month) {
      res.status(400).json({
        success: false,
        error: `Next month's proforma can be raised early from the ${EARLY_PROFORMA_FROM_DAY}th.`,
      });
      return;
    }
    const retainer = await prisma.retainer.findFirst({
      where: { id: parsed.data.retainerId, organizationId: orgId },
      select: {
        id: true,
        ownerId: true,
        status: true,
        billing: true,
        startDate: true,
        monthlyValue: true,
        company: { select: { name: true } },
      },
    });
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    const refusal =
      retainer.status !== 'ACTIVE'
        ? 'This retainer is not running, so there is no next month to bill.'
        : retainer.billing !== RetainerBilling.IN_ADVANCE
          ? 'This retainer is billed after the month. Its proforma goes out once the month is over.'
          : Number(retainer.monthlyValue) <= 0
            ? 'This retainer has no monthly fee to bill.'
            : !hasStartedBy(retainer.startDate, month)
              ? 'This retainer has not started by then.'
              : null;
    if (refusal) {
      res.status(400).json({ success: false, error: refusal });
      return;
    }

    const find = () =>
      prisma.monthCard.findUnique({
        where: { retainerId_month: { retainerId: retainer.id, month } },
        select: { id: true },
      });
    let monthCardId = (await find())?.id ?? null;
    if (!monthCardId) {
      try {
        const card = await prisma.monthCard.create({
          data: { retainerId: retainer.id, month, revenue: retainer.monthlyValue, status: 'OPEN' },
          select: { id: true },
        });
        monthCardId = card.id;
        // Its promise, as the roll would have copied it on the 1st.
        await snapshotDeliverables(prisma, card.id, retainer.id);
        await prisma.activity.create({
          data: {
            organizationId: orgId,
            entityType: 'MonthCard',
            entityId: card.id,
            actorId: req.user!.userId,
            verb: 'month_card_opened_early',
            payload: { retainerId: retainer.id, month, companyName: retainer.company.name },
          },
        });
        // Its default project, as the roll gives every new month.
        await defaultProjectId(retainer);
      } catch (e) {
        // Opened by somebody else, or by the roll, a moment ago: use that one.
        if ((e as { code?: string }).code !== 'P2002') throw e;
        monthCardId = (await find())!.id;
      }
    }
    res.json({ success: true, monthCardId, month });
  } catch (e) {
    next(e);
  }
});

invoicesRouter.get('/awaiting', requirePermission('money.figures'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;

    const thisMonth = orgToday((await moneyClock(orgId)).timezone).slice(0, 7);

    // A month with no fee — work before a retainer starts — is never awaiting an invoice.
    const base = { retainer: { organizationId: orgId }, invoiceId: null, revenue: { gt: 0 } };

    /**
     * "Owed now", as a query rather than a predicate over the rows we happened
     * to fetch. A month that has ended, or a card closed early because the
     * retainer was stopped part way through.
     */
    const isDue = {
      OR: [
        { status: MonthCardStatus.CLOSED },
        { month: { lt: thisMonth } },
        // Billed in advance: this month is owed from the 1st.
        { month: thisMonth, retainer: { billing: RetainerBilling.IN_ADVANCE } },
      ],
    };

    const cards = await prisma.monthCard.findMany({
      where: base,
      include: { retainer: { include: { company: { select: { id: true, name: true } } } } },
      // Oldest first. This used to be `desc` under the same cap below, so the
      // rows dropped were the OLDEST — the most overdue, which is the entire
      // reason somebody opens this screen.
      orderBy: { month: 'asc' },
      take: 100,
    });

    const rows = cards.map((c) => ({
      id: c.id,
      month: c.month,
      companyId: c.retainer.company.id,
      companyName: c.retainer.company.name,
      revenue: Number(c.revenue),
      status: c.status,
      closedAt: c.closedAt,
      // The month is over, or somebody closed the card early by ending the
      // retainer. Either way the work is done and the money is owed.
      due:
        c.status === 'CLOSED' ||
        c.month < thisMonth ||
        (c.month === thisMonth && c.retainer.billing === RetainerBilling.IN_ADVANCE),
      retainerStopped: c.retainer.status === 'STOPPED',
    }));

    /**
     * Counted in the DATABASE, over every uninvoiced card — not summed from
     * `rows`, which is capped at 100 for display. Deriving the total from the
     * page is the bug that makes a money figure quietly wrong: it can only ever
     * understate, and it understates by exactly the oldest unpaid months.
     */
    const [dueAgg, upcomingCount] = await Promise.all([
      prisma.monthCard.aggregate({
        where: { ...base, ...isDue },
        _count: true,
        _sum: { revenue: true },
      }),
      prisma.monthCard.count({ where: { ...base, NOT: isDue } }),
    ]);

    res.json({
      success: true,
      rows,
      // `rows` is a page; these are the whole set.
      truncated: rows.length === 100,
      dueCount: dueAgg._count ?? 0,
      dueTotal: Number(dueAgg._sum?.revenue ?? 0),
      upcomingCount,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/invoices/:id — Single invoice detail
 *
 * `money.status`, like the list: this route had no gate at all, and it spreads
 * the proforma, the month card and the project behind the invoice — so any
 * signed-in employee could read a proforma's total and a month's revenue by
 * id. Every figure, nested ones included, is masked without `money.figures`.
 */
invoicesRouter.get('/:id', requirePermission('money.status'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');

    const invoice = await prisma.invoice.findFirst({
      where: { id, organizationId: orgId },
      include: {
        company: true,
        payments: { orderBy: { receivedAt: 'desc' } },
        project: true,
        proforma: true,
        monthCard: true,
        lineItems: { orderBy: { serialNo: 'asc' } },
      },
    });

    if (!invoice) {
      res.status(404).json({ success: false, error: 'Invoice not found' });
      return;
    }

    const totalPaid = sumPaise(invoice.payments) / 100;
    const invoiceAmount = Number(invoice.amount);
    const balanceDue = Math.max(0, toPaise(invoice.amount) - sumPaise(invoice.payments)) / 100;

    /*
     * CR-02 added a subtotal, a tax breakdown, a total and a table of priced
     * line items to this row, and this route spreads the row. Every one of
     * those is a money figure, so every one of them is masked the same way
     * the amount above it always has been — null when withheld, never zero,
     * because a zero is a claim and an absence is not.
     *
     * The line items go further and are withheld entirely: a row that keeps
     * its description and loses its price is still the shape of the deal.
     */
    const money = (value: unknown) => (canSeeFigures ? Number(value) : null);

    const data = {
      ...invoice,
      // What the invoice hangs off carries figures of its own: a proforma's
      // totals, a month's revenue, a project's quote and estimate.
      proforma: invoice.proforma ? maskInvoiceFigures(invoice.proforma, canSeeFigures) : null,
      monthCard: invoice.monthCard
        ? { ...invoice.monthCard, revenue: canSeeFigures ? invoice.monthCard.revenue : null }
        : null,
      project: invoice.project
        ? {
            ...invoice.project,
            quotedValue: canSeeFigures ? invoice.project.quotedValue : null,
            estimatedCost: canSeeFigures ? invoice.project.estimatedCost : null,
          }
        : null,
      amount: canSeeFigures ? invoiceAmount : null,
      gstAmount: invoice.gstAmount === null ? null : money(invoice.gstAmount),
      totalPaid: canSeeFigures ? totalPaid : null,
      balanceDue: canSeeFigures ? balanceDue : null,
      subtotal: invoice.subtotal === null ? null : money(invoice.subtotal),
      cgstAmount: invoice.cgstAmount === null ? null : money(invoice.cgstAmount),
      sgstAmount: invoice.sgstAmount === null ? null : money(invoice.sgstAmount),
      igstAmount: invoice.igstAmount === null ? null : money(invoice.igstAmount),
      roundOff: invoice.roundOff === null ? null : money(invoice.roundOff),
      total: invoice.total === null ? null : money(invoice.total),
      amountInWords: canSeeFigures ? invoice.amountInWords : null,
      lineItems: canSeeFigures
        ? invoice.lineItems.map((li) => ({
            ...li,
            units: Number(li.units),
            unitCost: Number(li.unitCost),
            amount: Number(li.amount),
          }))
        : [],
      /** Whether there is a document to print, which is not itself a figure. */
      hasDocument: invoice.subtotal !== null,
      payments: invoice.payments.map((p) => ({
        ...p,
        amount: canSeeFigures ? Number(p.amount) : null,
        gstAmount: p.gstAmount === null ? null : money(p.gstAmount),
      })),
    };

    // Under `data` only. The web client unwraps `data` when it is present, so
    // a second copy under `invoice` is a key no caller can ever reach — and a
    // typed client that claims to return it hands back undefined at runtime.
    res.json({ success: true, data });
  } catch (e) {
    next(e);
  }
});

// 'RETAINER' is what a caller means; the Prisma enum has no such value — a
// retainer's work is stored as MONTH_CARD, same transform costs.ts and
// allocations.ts already apply. Passing the raw string through, as this
// schema did, fails prisma.invoice.create() with "Invalid value for
// argument workType" every time — dormant only because nothing ever called
// this endpoint with workType: 'RETAINER' before now.
const workTypeSchema = z.enum(['MONTH_CARD', 'RETAINER', 'PROJECT']).transform((val) => {
  if (val === 'RETAINER') return TaskWorkType.MONTH_CARD;
  return val as TaskWorkType;
});

/** A date as text: empty means "use the default", anything else has to read as a date. */
const dateText = z.string().refine((v) => v === '' || !Number.isNaN(new Date(v).getTime()), 'That is not a date.');

export const createInvoiceSchema = z.object({
  companyId: z.string().min(1),
  /** The payable total — GST included when there is any. Payments settle against it. */
  amount: z.number().positive(),
  /**
   * The GST inside `amount`, as on the Tally invoice. Left out or null: not
   * recorded. Zero: no GST charged.
   */
  gstAmount: z.number().min(0).nullable().optional(),
  raisedAt: dateText.optional(),
  dueAt: dateText.optional(),
  workType: workTypeSchema.optional().nullable(),
  workId: z.string().optional().nullable(),
  projectId: z.string().optional().nullable(),
  proformaId: z.string().optional().nullable(),
  /** False: the person unticked "Link proforma" — do not link the standing one. */
  linkProforma: z.boolean().optional(),
  monthCardId: z.string().optional().nullable(),
  /**
   * The billing milestone this invoice settles.
   *
   * Sent when the invoice was raised in Tally against a milestone with no
   * Flowzen proforma behind it — which is the normal case here, Tally being
   * the book of record. When a proforma IS behind it, the milestone is taken
   * from the proforma instead and this can be left out.
   */
  milestoneId: z.string().optional().nullable(),
  customNumber: z.string().optional(),
});

/**
 * POST /api/invoices — Issue sequential tax invoice
 */
invoicesRouter.post(
  '/',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = createInvoiceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }

      const orgId = req.user!.organizationId;
      const {
        companyId,
        amount,
        gstAmount,
        raisedAt,
        dueAt,
        workType,
        workId,
        projectId,
        milestoneId,
        customNumber,
      } = parsed.data;
      let { monthCardId, proformaId } = parsed.data;

      // The GST is part of the total, so it is always less than it.
      if (gstAmount != null && gstAmount >= amount) {
        res.status(400).json({ success: false, error: 'The GST has to be less than the invoice total.' });
        return;
      }

      // Verify company belongs to org
      const company = await prisma.company.findFirst({
        where: { id: companyId, organizationId: orgId },
      });
      if (!company) {
        res.status(404).json({ success: false, error: 'Company not found' });
        return;
      }

      /*
       * `companyId` above and `monthCardId` below were checked; these two were
       * written down exactly as they arrived, so an invoice in this
       * organization could point at another one's project or proforma. Same
       * omission `costs.ts` had. The row itself was never mis-tenanted — every
       * read filters on `organizationId` — but a screen that joins through the
       * link renders the other tenant's names.
       */
      if (projectId) {
        const project = await prisma.project.findFirst({
          where: { id: projectId, organizationId: orgId, companyId, deletedAt: null },
          select: { id: true, isSample: true },
        });
        if (!project) {
          res.status(404).json({ success: false, error: 'Project not found for this company' });
          return;
        }
        /*
         * Nothing is charged for a sample.
         *
         * An invoice against one is either a mistake or the moment somebody
         * decided to charge after all — and the second wants the project moved
         * off sample work deliberately and on the record, rather than as a
         * side effect of billing it.
         */
        if (project.isSample) {
          res.status(400).json({ success: false, error: 'Sample work is not billed, so there is nothing to raise against it. Move it off sample work first if it is being charged for.' });
          return;
        }
      }
      if (proformaId) {
        const proforma = await prisma.proforma.findFirst({
          where: { id: proformaId, organizationId: orgId, companyId },
          select: { id: true, number: true, status: true, invoiceId: true, sourceType: true, sourceId: true },
        });
        if (!proforma) {
          res.status(404).json({ success: false, error: 'Proforma not found for this company' });
          return;
        }
        // One invoice per proforma — a second is a duplicate, not a correction.
        if (proforma.invoiceId) {
          res.status(400).json({ success: false, error: `Proforma ${proforma.number} already has its invoice.` });
          return;
        }
        if (proforma.status === 'CANCELLED') {
          res.status(400).json({ success: false, error: `Proforma ${proforma.number} was cancelled, so there is nothing to invoice.` });
          return;
        }
        /*
         * A retainer month's proforma carries its month, so the invoice raised
         * from it does too — the same inheritance a milestone gets below. Named
         * outright and different is a mistake worth stopping.
         */
        if (proforma.sourceType === 'MONTH_CARD') {
          if (monthCardId && monthCardId !== proforma.sourceId) {
            res.status(400).json({ success: false, error: 'That proforma bills a different month.' });
            return;
          }
          monthCardId = proforma.sourceId;
        }
      }

      // Unlike workId/projectId/proformaId, a month card doesn't hold a
      // foreign key TO its invoice — MonthCard.invoiceId points the other
      // way (it's the unique FK). Validate it up front so the invoice isn't
      // created only to fail linking it afterward.
      let monthCard: { id: string; invoiceId: string | null } | null = null;
      if (monthCardId) {
        monthCard = await prisma.monthCard.findFirst({
          where: { id: monthCardId, retainer: { organizationId: orgId, companyId } },
          select: { id: true, invoiceId: true },
        });
        if (!monthCard) {
          res.status(404).json({ success: false, error: 'Month card not found for this company' });
          return;
        }
        if (monthCard.invoiceId) {
          res.status(400).json({ success: false, error: 'This month already has an invoice entered' });
          return;
        }
      }

      /*
       * Which milestone this invoice settles.
       *
       * Named outright, or inherited from the proforma it was raised against.
       * Either way it is what makes the milestone's status a FACT: raising the
       * invoice moves it to Invoiced, and the payment that settles the invoice
       * moves it to Paid. Before this the last two rungs of the ladder could
       * only be typed, because an invoice had nowhere to say what it was for.
       */
      let settlesMilestoneId: string | null = milestoneId || null;
      if (!settlesMilestoneId && proformaId) {
        const pf = await prisma.proforma.findFirst({
          where: { id: proformaId, organizationId: orgId },
          select: { milestoneId: true },
        });
        settlesMilestoneId = pf?.milestoneId ?? null;
      }
      if (settlesMilestoneId) {
        const ms = await prisma.milestone.findFirst({
          where: {
            id: settlesMilestoneId,
            project: { organizationId: orgId, companyId, deletedAt: null },
          },
          select: { id: true, label: true, status: true, projectId: true, invoices: { select: { id: true, status: true } } },
        });
        if (!ms) {
          res.status(404).json({ success: false, error: 'That milestone is not on a project of this client.' });
          return;
        }
        // One live invoice per milestone. A second one is either a duplicate or
        // a correction, and both want the first cancelled rather than doubled.
        const live = ms.invoices.filter((i) => i.status !== 'CANCELLED');
        if (live.length > 0) {
          res.status(400).json({
            success: false,
            error: `${ms.label} already has an invoice against it. Cancel that one first if this is a correction.`,
          });
          return;
        }
      }

      /*
       * No orphaned proformas (Money Plan 2, decision 10). An invoice for a
       * milestone or a retainer month settles the proforma standing against
       * it, whichever form recorded it — the project page's "Record invoice"
       * named only the milestone, so its proforma stayed "unpaid" for ever
       * beside the invoice that paid it.
       */
      if (!proformaId && parsed.data.linkProforma !== false && (settlesMilestoneId || monthCardId)) {
        const standing = await prisma.proforma.findFirst({
          where: {
            organizationId: orgId,
            companyId,
            invoiceId: null,
            status: { in: ['UNPAID', 'PAID', 'EXPIRED'] },
            ...(settlesMilestoneId ? { milestoneId: settlesMilestoneId } : { sourceType: 'MONTH_CARD', sourceId: monthCardId! }),
          },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        if (standing) proformaId = standing.id;
      }

      // Left blank: today where the studio is, as a calendar day (decision 8).
      const raisedDate = raisedAt ? new Date(raisedAt) : asStoredDay(orgToday((await moneyClock(orgId)).timezone));
      const dueDate = dueAt ? new Date(dueAt) : new Date(raisedDate.getTime() + 15 * 24 * 3600 * 1000); // 15 days credit
      // A word where a date goes was a 500 from the database; a due date
      // before the invoice made it overdue the day it was raised.
      if (Number.isNaN(raisedDate.getTime()) || Number.isNaN(dueDate.getTime())) {
        res.status(400).json({ success: false, error: 'That is not a date.' });
        return;
      }
      if (dueDate < raisedDate) {
        res.status(400).json({ success: false, error: "The due date can't be before the invoice date." });
        return;
      }

      // A number typed in by hand (an invoice raised in Tally first) is used as
      // given and cannot be retried — if it collides, that is a real conflict
      // the person has to resolve, not a race to lose politely.
      const typed = customNumber?.trim();

      const issue = async (invoiceNumber: string) =>
        prisma.$transaction(async (tx) => {
          /*
           * One invoice per milestone, checked again under a lock (decision 10).
           * The look-up above runs before the transaction, so two people
           * recording the same milestone's invoice at the same moment both
           * passed it. Holding the milestone row makes the second one wait,
           * then see the first.
           */
          if (settlesMilestoneId) {
            await tx.$queryRaw`SELECT id FROM "milestones" WHERE id = ${settlesMilestoneId} FOR UPDATE`;
            const twin = await tx.invoice.findFirst({
              where: { milestoneId: settlesMilestoneId, status: { not: InvoiceStatus.CANCELLED } },
              select: { number: true },
            });
            if (twin) {
              throw new MoneyRefusal(
                `That milestone already has invoice ${twin.number} against it. Cancel that one first if this is a correction.`,
              );
            }
          }
          const created = await tx.invoice.create({
            data: {
              organizationId: orgId,
              number: invoiceNumber,
              companyId,
              amount,
              ...(gstAmount != null ? { gstAmount, gstApplicable: gstAmount > 0 } : {}),
              raisedAt: raisedDate,
              dueAt: dueDate,
              workType: (workType ?? (monthCardId ? TaskWorkType.MONTH_CARD : undefined)) as TaskWorkType | undefined,
              workId: workId || undefined,
              projectId: projectId || undefined,
              proformaId: proformaId || undefined,
              milestoneId: settlesMilestoneId || undefined,
              status: InvoiceStatus.RAISED,
            },
            include: { company: true },
          });

          if (monthCard) {
            await tx.monthCard.update({ where: { id: monthCard.id }, data: { invoiceId: created.id } });
          }

          // The proforma learns its invoice. It only ever pointed the other way,
          // so the register's Invoice column stayed empty for every one converted.
          if (proformaId) {
            await tx.proforma.update({ where: { id: proformaId }, data: { invoiceId: created.id } });
          }

          // Derived, not typed: the milestone is Invoiced BECAUSE this exists.
          if (settlesMilestoneId) {
            await tx.milestone.update({
              where: { id: settlesMilestoneId },
              data: { status: MilestoneStatus.INVOICED },
            });
          }

          return created;
        });

      let invoice;
      try {
        // Numbered in the financial year of its own date (decision 8).
        invoice = typed ? await issue(typed) : await issueWithRetry(orgId, 'INVOICE', issue, 5, raisedDate);
      } catch (e) {
        if (e instanceof MoneyRefusal) {
          res.status(400).json({ success: false, error: e.message });
          return;
        }
        if (typed && (e as { code?: string }).code === 'P2002') {
          res.status(409).json({
            success: false,
            error: `Invoice number ${typed} is already used. A cancelled invoice keeps its number. Use the number Tally gave this one.`,
          });
          return;
        }
        throw e;
      }

      // Log activity
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: invoice.id,
          verb: 'created',
          payload: { number: invoice.number, amount, ...(gstAmount != null ? { gstAmount } : {}), companyName: company.name },
        },
      });

      res.status(201).json({ success: true, data: invoice, invoice });
    } catch (e) {
      next(e);
    }
  },
);

export const paymentSchema = z.object({
  /** What was received — GST included when there is any. */
  amount: z.number().positive(),
  /** The GST inside `amount`. Left out or null: not recorded. */
  gstAmount: z.number().min(0).nullable().optional(),
  receivedAt: z.string().optional(),
  mode: z.enum(['NEFT', 'RTGS', 'UPI', 'CHEQUE', 'BANK_TRANSFER', 'CASH']),
  reference: z.string().optional().nullable(),
});

/**
 * POST /api/invoices/:id/payments — Record payment collection
 */
invoicesRouter.post(
  '/:id/payments',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      const orgId = req.user!.organizationId;

      const parsed = paymentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const paymentGst = parsed.data.gstAmount;
      // The GST is part of what was received, so it is always less than it.
      if (paymentGst != null && paymentGst >= parsed.data.amount) {
        res.status(400).json({ success: false, error: 'The GST has to be less than the amount received.' });
        return;
      }

      const invoice = await prisma.invoice.findFirst({
        where: { id, organizationId: orgId },
        select: { id: true, number: true, status: true, company: { select: { name: true } } },
      });

      if (!invoice) {
        res.status(404).json({ success: false, error: 'Invoice not found' });
        return;
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        res.status(400).json({ success: false, error: 'This invoice is cancelled.' });
        return;
      }

      const receivedDate = parsed.data.receivedAt
        ? new Date(parsed.data.receivedAt)
        : asStoredDay(orgToday((await moneyClock(req.user!.organizationId)).timezone));
      if (Number.isNaN(receivedDate.getTime())) {
        res.status(400).json({ success: false, error: 'That is not a date.' });
        return;
      }
      const paymentPaise = toPaise(parsed.data.amount);

      /*
       * One transaction, with the invoice row locked for its length.
       *
       * The insert, the settlement and the milestone and proforma that follow
       * it were four separate writes: a failure part way left a payment with
       * no settlement, and two payments arriving together each read the
       * balance before the other existed — so two halves that together paid
       * the bill left it unpaid, or both passed an overpayment check. Now the
       * second waits for the first, then sees it.
       */
      let outcome;
      try {
        outcome = await prisma.$transaction(async (tx) => {
          await lockInvoice(tx, id);
          const fresh = await tx.invoice.findUnique({
            where: { id },
            select: { amount: true, status: true, payments: { select: { amount: true } } },
          });
          if (!fresh || fresh.status === InvoiceStatus.CANCELLED) throw new MoneyRefusal('This invoice is cancelled.');
          const owedPaise = toPaise(fresh.amount) - sumPaise(fresh.payments);
          if (paymentPaise > owedPaise) {
            // Advances come in a later plan; until then, nothing over the balance.
            throw new MoneyRefusal(
              owedPaise > 0 ? `That's more than the ${rupeesFromPaise(owedPaise)} still owed.` : 'This invoice is already fully paid.',
            );
          }
          const payment = await tx.payment.create({
            data: {
              invoiceId: id,
              amount: parsed.data.amount,
              ...(paymentGst != null ? { gstAmount: paymentGst } : {}),
              receivedAt: receivedDate,
              mode: parsed.data.mode,
              reference: parsed.data.reference || undefined,
            },
          });
          // The invoice, its milestone and its proforma follow the money.
          const settlement = await resettle(tx, id);
          const updatedInvoice = await tx.invoice.findUnique({ where: { id }, include: { payments: true, company: true } });
          return { payment, settlement, updatedInvoice };
        });
      } catch (e) {
        if (e instanceof MoneyRefusal) {
          res.status(400).json({ success: false, error: e.message });
          return;
        }
        throw e;
      }
      const { payment, settlement, updatedInvoice } = outcome;
      const isFullySettled = settlement.settled;

      // Log payment activity — "fully paid" exactly once, on the payment that settled it.
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: id,
          verb: settlement.becamePaid ? 'fully_paid' : 'payment_received',
          payload: {
            paymentAmount: parsed.data.amount,
            ...(paymentGst != null ? { paymentGst } : {}),
            totalPaid: settlement.receivedPaise / 100,
            invoiceNumber: invoice.number,
            companyName: invoice.company.name,
            mode: parsed.data.mode,
          },
        },
      });

      res.status(201).json({
        success: true,
        payment,
        invoice: updatedInvoice,
        isFullySettled,
      });
    } catch (e) {
      next(e);
    }
  },
);

// ── Correcting, and going back a stage ───────────────────────────────────────
//
// Every step forward on an invoice could be taken and none could be taken
// back. A typo in the amount, a payment recorded twice or against the wrong
// invoice, an invoice entered against the wrong month: each stayed for ever,
// and the milestone screen told people to "cancel that one first" with no way
// to. These four routes are the way back. Each works out what follows from
// the money (paid or not, the milestone, the proforma) rather than taking a
// status from a click.

/**
 * An invoice's status brought into line with its payments, and the milestone
 * and proforma behind it with the invoice: the forward rules of
 * POST /:id/payments, run in both directions.
 */
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export type Settlement = {
  /** Received in total now, in paise. */
  receivedPaise: number;
  /** Covers the invoice now. */
  settled: boolean;
  /** This change is the one that settled it — so "fully paid" is said once. */
  becamePaid: boolean;
  /** This change unsettled it: owed again. */
  becameOwed: boolean;
};

async function resettle(tx: Tx, invoiceId: string): Promise<Settlement> {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      id: true,
      organizationId: true,
      number: true,
      amount: true,
      status: true,
      milestoneId: true,
      proformaId: true,
      payments: { select: { amount: true, receivedAt: true } },
    },
  });
  const none = { receivedPaise: 0, settled: false, becamePaid: false, becameOwed: false };
  // The proforma follows its invoice; each move is on the record (Money Plan 2, decision 14).
  const logProforma = async (proformaId: string, from: string, to: string, because: string) =>
    tx.activity.create({
      data: {
        organizationId: inv!.organizationId,
        entityType: 'Proforma',
        entityId: proformaId,
        actorId: null,
        verb: 'proforma_status_changed',
        payload: { from, to, because },
      },
    });
  if (!inv || inv.status === InvoiceStatus.CANCELLED) return none;
  // Whole paise: a float sum can fall a fraction short of a bill paid to the paisa.
  const receivedPaise = sumPaise(inv.payments);
  const settled = receivedPaise > 0 && receivedPaise >= toPaise(inv.amount);
  const wasPaid = inv.status === InvoiceStatus.PAID;

  if (settled) {
    // The day the last of the money arrived, whichever payment that was.
    const paidAt = inv.payments.reduce((d, p) => (p.receivedAt > d ? p.receivedAt : d), inv.payments[0].receivedAt);
    await tx.invoice.update({ where: { id: inv.id }, data: { status: InvoiceStatus.PAID, paidAt } });
    if (!wasPaid) {
      if (inv.milestoneId) {
        await tx.milestone.update({ where: { id: inv.milestoneId }, data: { status: MilestoneStatus.PAID } });
      }
      if (inv.proformaId) {
        const was = await tx.proforma.findUnique({ where: { id: inv.proformaId }, select: { status: true } });
        if (was && was.status !== 'CANCELLED' && was.status !== 'PAID') {
          await tx.proforma.update({ where: { id: inv.proformaId }, data: { status: 'PAID' } });
          await logProforma(inv.proformaId, was.status, 'PAID', `Invoice ${inv.number} was paid`);
        }
      }
    }
    return { receivedPaise, settled, becamePaid: !wasPaid, becameOwed: false };
  }
  if (wasPaid) {
    // No longer settled: back to owed, and everything that followed it too.
    await tx.invoice.update({ where: { id: inv.id }, data: { status: InvoiceStatus.RAISED, paidAt: null } });
    if (inv.milestoneId) {
      await tx.milestone.updateMany({
        where: { id: inv.milestoneId, status: MilestoneStatus.PAID },
        data: { status: MilestoneStatus.INVOICED },
      });
    }
    if (inv.proformaId) {
      const back = await tx.proforma.updateMany({ where: { id: inv.proformaId, status: 'PAID' }, data: { status: 'UNPAID' } });
      if (back.count > 0) await logProforma(inv.proformaId, 'PAID', 'UNPAID', `Invoice ${inv.number} is owed again`);
    }
    return { receivedPaise, settled, becamePaid: false, becameOwed: true };
  }
  return { receivedPaise, settled, becamePaid: false, becameOwed: false };
}

/**
 * Hold the invoice row until this transaction ends, so a second payment (or
 * correction) against the same invoice waits for this one and then reads its
 * result, instead of both reading the balance before either was written.
 */
async function lockInvoice(tx: Tx, invoiceId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "invoices" WHERE id = ${invoiceId} FOR UPDATE`;
}

/** A refusal found inside a transaction: rolls it back, and becomes a 400 with this message. */
class MoneyRefusal extends Error {}

/**
 * A paid invoice is locked. Its number, dates and document are what the
 * client was sent and what they paid against; only `setup.admin` may change
 * them, and only by saying why — the reason goes on the record with the edit.
 * Null when the change may go ahead.
 */
function paidLockRefusal(
  req: AuthRequest,
  status: InvoiceStatus,
  reason: string | undefined,
): { status: number; error: string } | null {
  if (status !== InvoiceStatus.PAID) return null;
  if (!hasPermission(req.user!, 'setup.admin')) {
    return { status: 403, error: 'This invoice is paid, so it is locked. Ask an admin if it needs to change.' };
  }
  if (!reason || reason.trim().length < 3) {
    return { status: 400, error: 'This invoice is paid. Say why it needs to change. The reason is kept with the edit.' };
  }
  return null;
}

const dayOf = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

export const editInvoiceSchema = z
  .object({
    /** The number Tally gave it. */
    number: z.string().trim().min(1, 'The invoice number is required').max(60).optional(),
    /** The payable total, GST included. */
    amount: z.number().positive().optional(),
    /** The GST inside `amount`. Null: not recorded. */
    gstAmount: z.number().min(0).nullable().optional(),
    raisedAt: z.string().min(1).optional(),
    dueAt: z.string().min(1).optional(),
    /** Required, from an admin, to change a paid invoice. */
    reason: z.string().trim().max(500).optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'reason'), { message: 'Nothing to change' });

/**
 * PATCH /api/invoices/:id — correct what was entered: the number, the amount
 * and its GST, the dates.
 *
 * Not below what has already been received (that would read as overpaid —
 * change the payment instead), and not the amount of an invoice with a printed
 * document, whose amount is worked out from its lines (Edit document).
 */
invoicesRouter.patch(
  '/:id',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = editInvoiceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const orgId = req.user!.organizationId;
      const id = String(req.params.id);
      const invoice = await prisma.invoice.findFirst({
        where: { id, organizationId: orgId },
        include: { payments: { select: { amount: true } } },
      });
      if (!invoice) {
        res.status(404).json({ success: false, error: 'Invoice not found' });
        return;
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        res.status(400).json({ success: false, error: 'This invoice is cancelled. Enter a new one rather than changing it.' });
        return;
      }
      const locked = paidLockRefusal(req, invoice.status, parsed.data.reason);
      if (locked) {
        res.status(locked.status).json({ success: false, error: locked.error });
        return;
      }

      const { number, amount, gstAmount, raisedAt, dueAt, reason } = parsed.data;
      const wasAmount = Number(invoice.amount);
      const wasGst = invoice.gstAmount === null ? null : Number(invoice.gstAmount);
      const nextAmount = amount ?? wasAmount;
      const nextGst = gstAmount !== undefined ? gstAmount : wasGst;
      const moneyMoves = nextAmount !== wasAmount || nextGst !== wasGst;

      if (moneyMoves && invoice.subtotal !== null) {
        res.status(400).json({
          success: false,
          error: 'This invoice has a printed document, so its amount comes from the document. Change it with Edit document.',
        });
        return;
      }
      if (nextGst != null && nextGst >= nextAmount) {
        res.status(400).json({ success: false, error: 'The GST has to be less than the invoice total.' });
        return;
      }
      const receivedPaise = sumPaise(invoice.payments);
      if (toPaise(nextAmount) < receivedPaise) {
        res.status(400).json({
          success: false,
          error: `${rupeesFromPaise(receivedPaise)} has already been received against this invoice, so the total can't be less. Change or remove a payment first.`,
        });
        return;
      }
      const nextRaised = raisedAt ? new Date(raisedAt) : invoice.raisedAt;
      const nextDue = dueAt ? new Date(dueAt) : invoice.dueAt;
      if (Number.isNaN(nextRaised.getTime()) || Number.isNaN(nextDue.getTime())) {
        res.status(400).json({ success: false, error: 'That is not a date.' });
        return;
      }
      if (nextDue < nextRaised) {
        res.status(400).json({ success: false, error: "The due date can't be before the invoice date." });
        return;
      }

      let updated;
      try {
        updated = await prisma.$transaction(async (tx) => {
          await tx.invoice.update({
            where: { id },
            data: {
              ...(number !== undefined ? { number } : {}),
              ...(amount !== undefined ? { amount } : {}),
              ...(gstAmount !== undefined ? { gstAmount, gstApplicable: (gstAmount ?? 0) > 0 } : {}),
              raisedAt: nextRaised,
              dueAt: nextDue,
            },
          });
          // A smaller total can settle it; a bigger one can unsettle it.
          await resettle(tx, id);
          return tx.invoice.findUnique({ where: { id } });
        });
      } catch (e) {
        if ((e as { code?: string }).code === 'P2002') {
          res.status(409).json({ success: false, error: `Invoice number ${number} is already used by another invoice.` });
          return;
        }
        throw e;
      }

      const changed: Record<string, { from: unknown; to: unknown }> = {};
      if (number !== undefined && number !== invoice.number) changed.number = { from: invoice.number, to: number };
      if (nextAmount !== wasAmount) changed.amount = { from: wasAmount, to: nextAmount };
      if (nextGst !== wasGst) changed.gstAmount = { from: wasGst, to: nextGst };
      if (dayOf(nextRaised) !== dayOf(invoice.raisedAt)) changed.raisedAt = { from: dayOf(invoice.raisedAt), to: dayOf(nextRaised) };
      if (dayOf(nextDue) !== dayOf(invoice.dueAt)) changed.dueAt = { from: dayOf(invoice.dueAt), to: dayOf(nextDue) };
      if (Object.keys(changed).length) {
        await prisma.activity.create({
          data: {
            organizationId: orgId,
            actorId: req.user!.userId,
            entityType: 'Invoice',
            entityId: id,
            verb: 'invoice_edited',
            payload: {
              number: updated?.number ?? invoice.number,
              changed,
              // A paid invoice changes only with a reason, and the reason stays with it.
              ...(invoice.status === InvoiceStatus.PAID ? { wasPaid: true, reason: reason!.trim() } : {}),
            } as Prisma.InputJsonValue,
          },
        });
      }

      res.json({ success: true, data: updated });
    } catch (e) {
      next(e);
    }
  },
);

export const paymentEditSchema = z
  .object({
    amount: z.number().positive().optional(),
    gstAmount: z.number().min(0).nullable().optional(),
    receivedAt: z.string().min(1).optional(),
    mode: z.enum(['NEFT', 'RTGS', 'UPI', 'CHEQUE', 'BANK_TRANSFER', 'CASH']).optional(),
    reference: z.string().max(200).nullable().optional(),
    /** Required, from an admin, to change a payment on a paid invoice. */
    reason: z.string().trim().max(500).optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'reason'), { message: 'Nothing to change' });

/** The payment, if it is on this invoice and the invoice is in this organisation. */
const findPayment = (orgId: string, invoiceId: string, paymentId: string) =>
  prisma.payment.findFirst({
    where: { id: paymentId, invoiceId, invoice: { organizationId: orgId } },
    include: { invoice: { select: { id: true, number: true, status: true, company: { select: { name: true } } } } },
  });

/**
 * PATCH /api/invoices/:id/payments/:paymentId — correct a payment: the amount
 * and its GST, the date, how it came in, the reference. The invoice follows:
 * settled if it now covers the total, owed again if it no longer does.
 */
invoicesRouter.patch(
  '/:id/payments/:paymentId',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = paymentEditSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const orgId = req.user!.organizationId;
      const id = String(req.params.id);
      const payment = await findPayment(orgId, id, String(req.params.paymentId));
      if (!payment) {
        res.status(404).json({ success: false, error: 'That payment is not on this invoice.' });
        return;
      }
      if (payment.invoice.status === InvoiceStatus.CANCELLED) {
        res.status(400).json({ success: false, error: 'This invoice is cancelled.' });
        return;
      }
      /*
       * A paid invoice is locked, and that lock covers its payments: changing
       * or removing one is the surest way to unsettle it (resettle() puts it
       * back to owed, and its milestone and proforma step back with it). The
       * invoice routes asked for an admin and a reason; these did not.
       */
      const locked = paidLockRefusal(req, payment.invoice.status, parsed.data.reason);
      if (locked) {
        res.status(locked.status).json({ success: false, error: locked.error });
        return;
      }
      const { amount, gstAmount, receivedAt, mode, reference, reason } = parsed.data;
      const nextAmount = amount ?? Number(payment.amount);
      const nextGst = gstAmount !== undefined ? gstAmount : payment.gstAmount === null ? null : Number(payment.gstAmount);
      if (nextGst != null && nextGst >= nextAmount) {
        res.status(400).json({ success: false, error: 'The GST has to be less than the amount received.' });
        return;
      }
      const nextReceived = receivedAt ? new Date(receivedAt) : payment.receivedAt;
      if (Number.isNaN(nextReceived.getTime())) {
        res.status(400).json({ success: false, error: 'That is not a date.' });
        return;
      }

      let updated;
      try {
        updated = await prisma.$transaction(async (tx) => {
        await lockInvoice(tx, id);
        const fresh = await tx.invoice.findUnique({
          where: { id },
          select: { amount: true, payments: { select: { id: true, amount: true } } },
        });
        const othersPaise = sumPaise((fresh?.payments ?? []).filter((x) => x.id !== payment.id));
        const roomPaise = toPaise(fresh?.amount ?? 0) - othersPaise;
        if (toPaise(nextAmount) > roomPaise) {
          throw new MoneyRefusal(`That's more than the ${rupeesFromPaise(Math.max(0, roomPaise))} still owed.`);
        }
        const p = await tx.payment.update({
          where: { id: payment.id },
          data: {
            ...(amount !== undefined ? { amount } : {}),
            ...(gstAmount !== undefined ? { gstAmount } : {}),
            receivedAt: nextReceived,
            ...(mode !== undefined ? { mode } : {}),
            ...(reference !== undefined ? { reference: reference?.trim() || null } : {}),
          },
        });
        await resettle(tx, id);
        return p;
        });
      } catch (e) {
        if (e instanceof MoneyRefusal) {
          res.status(400).json({ success: false, error: e.message });
          return;
        }
        throw e;
      }

      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: id,
          verb: 'payment_edited',
          payload: {
            invoiceNumber: payment.invoice.number,
            companyName: payment.invoice.company.name,
            amountWas: Number(payment.amount),
            amountNow: nextAmount,
            ...(nextGst != null ? { gstNow: nextGst } : {}),
            ...(payment.invoice.status === InvoiceStatus.PAID ? { wasPaid: true, reason: reason!.trim() } : {}),
          },
        },
      });
      const invoice = await prisma.invoice.findUnique({ where: { id }, select: { id: true, status: true, paidAt: true } });
      res.json({ success: true, payment: updated, invoice });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * DELETE /api/invoices/:id/payments/:paymentId — a payment recorded by
 * mistake. If it was what settled the invoice, the invoice is owed again, and
 * its milestone and proforma step back with it.
 */
invoicesRouter.delete(
  '/:id/payments/:paymentId',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const orgId = req.user!.organizationId;
      const id = String(req.params.id);
      const payment = await findPayment(orgId, id, String(req.params.paymentId));
      if (!payment) {
        res.status(404).json({ success: false, error: 'That payment is not on this invoice.' });
        return;
      }
      // The paid lock covers payments too (see the PATCH above).
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : undefined;
      const locked = paidLockRefusal(req, payment.invoice.status, reason);
      if (locked) {
        res.status(locked.status).json({ success: false, error: locked.error });
        return;
      }
      await prisma.$transaction(async (tx) => {
        await lockInvoice(tx, id);
        await tx.payment.delete({ where: { id: payment.id } });
        await resettle(tx, id);
      });
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: id,
          verb: 'payment_removed',
          payload: {
            invoiceNumber: payment.invoice.number,
            companyName: payment.invoice.company.name,
            amount: Number(payment.amount),
            receivedAt: dayOf(payment.receivedAt),
            mode: payment.mode,
            ...(payment.invoice.status === InvoiceStatus.PAID ? { wasPaid: true, reason } : {}),
          },
        },
      });
      const invoice = await prisma.invoice.findUnique({ where: { id }, select: { id: true, status: true, paidAt: true } });
      res.json({ success: true, invoice });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * POST /api/invoices/:id/cancel — the invoice should not be here at all (the
 * wrong month, the wrong client, cancelled in Tally). It stays on the record
 * as Cancelled, and everything it moved forward steps back:
 *
 *   · the retainer month is free for an invoice again;
 *   · the proforma it settled is live again, so the right invoice can be
 *     entered against it;
 *   · the milestone goes back to Proforma raised, or to Pending.
 *
 * Refused while money is recorded against it — remove the payments first, so
 * nothing received is ever hidden inside a cancelled invoice. The number stays
 * with the cancelled invoice, as it does in Tally.
 */
invoicesRouter.post(
  '/:id/cancel',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const orgId = req.user!.organizationId;
      const id = String(req.params.id);
      const invoice = await prisma.invoice.findFirst({
        where: { id, organizationId: orgId },
        include: { payments: { select: { id: true } }, company: { select: { name: true } } },
      });
      if (!invoice) {
        res.status(404).json({ success: false, error: 'Invoice not found' });
        return;
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        res.status(400).json({ success: false, error: 'This invoice is already cancelled.' });
        return;
      }
      if (invoice.payments.length > 0) {
        res.status(400).json({
          success: false,
          error: `Money is recorded against this invoice. Remove its ${invoice.payments.length === 1 ? 'payment' : `${invoice.payments.length} payments`} first, then cancel it.`,
        });
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.invoice.update({
          where: { id },
          // The proforma link is a unique key: it has to come off, or the
          // right invoice could never be entered against that proforma.
          data: { status: InvoiceStatus.CANCELLED, paidAt: null, proformaId: null },
        });
        await tx.monthCard.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
        await tx.proforma.updateMany({ where: { invoiceId: id }, data: { invoiceId: null } });
        if (invoice.milestoneId) {
          const liveProformas = await tx.proforma.count({
            where: { milestoneId: invoice.milestoneId, status: { not: 'CANCELLED' } },
          });
          await tx.milestone.update({
            where: { id: invoice.milestoneId },
            data: { status: liveProformas > 0 ? MilestoneStatus.PROFORMA_RAISED : MilestoneStatus.PENDING },
          });
        }
      });

      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: id,
          verb: 'invoice_cancelled',
          payload: { number: invoice.number, amount: Number(invoice.amount), companyName: invoice.company.name, statusWas: invoice.status },
        },
      });
      res.json({ success: true, invoice: { id, status: InvoiceStatus.CANCELLED } });
    } catch (e) {
      next(e);
    }
  },
);

/*
 * PATCH /api/invoices/:id/status used to sit here and set any status at all:
 * PAID with no payment recorded, CANCELLED without unlinking the month,
 * proforma or milestone. Nothing called it. Paid now happens only by
 * recording payments, and cancelled only through POST /:id/cancel.
 */

// ── The printed document (CR-02) ────────────────────────────────────────────
//
// An invoice used to be twelve columns: a number, a company, an amount, two
// dates and a status. That is enough to chase a payment and not nearly enough
// to print a tax invoice — there was no buyer block, no line items, no tax
// breakdown and no terms, and no `invoicePdf` anywhere in the codebase.
//
// The document is attached in a second step rather than at creation, because
// that is the actual sequence: Tally issues the number, the number is recorded
// here against the month or project it bills, and the printable document is
// prepared from it. `POST /invoices` is untouched, so every existing screen
// that records a Tally invoice keeps working exactly as it did.

const invoiceDocumentSchema = z.object({
  billingName: z.string().trim().min(1, 'The buyer name is required'),
  billingContactName: z.string().trim().optional().nullable(),
  billingAddress: z.string().trim().optional().nullable(),
  gstin: z.string().trim().optional().nullable(),
  gstApplicable: z.boolean().default(true),
  gstRatePercent: z.number().min(0).max(28).default(18),
  poNumber: z.string().trim().optional().nullable(),
  poDate: z.coerce.date().optional().nullable(),
  terms: z.string().optional().nullable(),
  ...documentFieldsSchema,
  lineItems: z.array(lineItemSchema).min(1, 'A document needs at least one line item').max(200),
  /** Required, from an admin, to rewrite a paid invoice's document. */
  reason: z.string().trim().max(500).optional(),
});

/**
 * PUT /api/invoices/:id/document — attach or replace the printable document.
 *
 * Replaces rather than patches, for the same reason the proforma edit does:
 * a total that is patched independently of the lines it sums is a total that
 * can end up disagreeing with them.
 */
invoicesRouter.put(
  '/:id/document',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = invoiceDocumentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }

      const orgId = req.user!.organizationId;
      const id = String(req.params.id);

      const invoice = await prisma.invoice.findFirst({
        where: { id, organizationId: orgId },
        include: {
          company: { select: { billingAddress: true, gstin: true, stateName: true, stateCode: true } },
          payments: { select: { amount: true } },
        },
      });
      if (!invoice) {
        res.status(404).json({ success: false, error: 'Invoice not found' });
        return;
      }
      if (invoice.status === InvoiceStatus.CANCELLED) {
        res.status(400).json({
          success: false,
          error: 'This invoice is cancelled. Raise a new one rather than rewriting it.',
        });
        return;
      }
      const locked = paidLockRefusal(req, invoice.status, parsed.data.reason);
      if (locked) {
        res.status(locked.status).json({ success: false, error: locked.error });
        return;
      }

      const org = await prisma.organization.findUnique({ where: { id: orgId }, select: ORG_DOCUMENT_SELECT });
      if (!org) {
        res.status(404).json({ success: false, error: 'Organisation not found' });
        return;
      }

      const snapshot = buildDocumentSnapshot({
        org,
        lineItems: parsed.data.lineItems,
        gstApplicable: parsed.data.gstApplicable,
        gstRatePercent: parsed.data.gstRatePercent,
        buyer: {
          name: parsed.data.billingName,
          contactName: parsed.data.billingContactName,
          address: parsed.data.billingAddress || invoice.company.billingAddress,
          gstin: parsed.data.gstin || invoice.company.gstin,
          stateName: parsed.data.billingStateName ?? invoice.company.stateName,
          stateCode: parsed.data.billingStateCode ?? invoice.company.stateCode,
        },
        placeOfSupply: parsed.data.placeOfSupply,
        customFields: cleanCustomFields(parsed.data.customFields),
      });

      // An invoice's `amount` is the payable total — it is what payments are
      // settled against — so the document's total becomes the amount. It is not
      // allowed to fall below money already received: that would leave the
      // invoice reading as overpaid, and it means either the document or the
      // receipt is wrong, which is a person's problem, not a rounding one.
      const receivedPaise = sumPaise(invoice.payments);
      if (toPaise(snapshot.total) < receivedPaise) {
        res.status(400).json({
          success: false,
          error: `This document totals ${rupeesFromPaise(toPaise(snapshot.total))}, which is less than the ${rupeesFromPaise(receivedPaise)} already received against this invoice.`,
        });
        return;
      }

      /*
       * Whether it is settled follows the new total, not the old one.
       *
       * `amount` is what payments are measured against, so raising it on a
       * PAID invoice left the row saying PAID while money was owed — and a
       * PAID invoice is excluded from outstanding and from overdue, so that
       * balance would never have appeared anywhere again. Only CANCELLED was
       * refused before this; everything else was rewritable in silence.
       */
      const updated = await prisma.$transaction(async (tx) => {
        await tx.documentLineItem.deleteMany({ where: { invoiceId: id } });
        await tx.invoice.update({
          where: { id },
          data: {
            amount: snapshot.total,
            gstAmount: parsed.data.gstApplicable
              ? Math.round((snapshot.cgstAmount + snapshot.sgstAmount + snapshot.igstAmount) * 100) / 100
              : 0,
            gstApplicable: parsed.data.gstApplicable,
            gstRatePercent: parsed.data.gstRatePercent,
            poNumber: parsed.data.poNumber || null,
            poDate: parsed.data.poDate ?? null,
            terms: parsed.data.terms || null,
            notes: parsed.data.notes || null,
            billingName: snapshot.billingName,
            billingContactName: snapshot.billingContactName,
            billingAddress: snapshot.billingAddress,
            gstin: snapshot.gstin,
            billingStateName: snapshot.billingStateName,
            billingStateCode: snapshot.billingStateCode,
            placeOfSupplyState: snapshot.placeOfSupplyState,
            placeOfSupplyCode: snapshot.placeOfSupplyCode,
            supplyType: snapshot.supplyType,
            sellerSnapshot: snapshot.sellerSnapshot,
            customFields: snapshot.customFields,
            subtotal: snapshot.subtotal,
            cgstAmount: snapshot.cgstAmount,
            sgstAmount: snapshot.sgstAmount,
            igstAmount: snapshot.igstAmount,
            roundOff: snapshot.roundOff,
            total: snapshot.total,
            amountInWords: snapshot.amountInWords,
            lineItems: { create: snapshot.lines },
          },
        });
        /*
         * Whether it is settled follows the new total, not the old one — worked
         * out from the payments, like every other change of status: a higher
         * total makes a paid invoice owed again, a lower one can settle it, and
         * the milestone and proforma follow either way.
         */
        await resettle(tx, id);
        return tx.invoice.findUnique({ where: { id }, include: { lineItems: { orderBy: { serialNo: 'asc' } } } });
      });

      await prisma.activity.create({
        data: {
          organizationId: orgId,
          actorId: req.user!.userId,
          entityType: 'Invoice',
          entityId: id,
          verb: 'invoice_document_saved',
          payload: {
            number: invoice.number,
            amountWas: Number(invoice.amount),
            amountNow: snapshot.total,
            lines: snapshot.lines.length,
            ...(updated && updated.status !== invoice.status
              ? { statusWas: invoice.status, statusNow: updated.status }
              : {}),
            // A paid invoice's document is rewritten only with a reason, and the reason stays with it.
            ...(invoice.status === InvoiceStatus.PAID ? { wasPaid: true, reason: parsed.data.reason!.trim() } : {}),
          },
        },
      });

      res.json({ success: true, data: updated });
    } catch (e) {
      next(e);
    }
  },
);

/**
 * GET /api/invoices/:id/pdf — the printed tax invoice.
 *
 * money.figures, not money.status: the page states the amount, the tax and the
 * bank account, none of which someone holding only "paid or unpaid" may see.
 */
invoicesRouter.get(
  '/:id/pdf',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const orgId = req.user!.organizationId;
      const id = String(req.params.id);

      const invoice = await prisma.invoice.findFirst({
        where: { id, organizationId: orgId },
        select: { number: true },
      });
      if (!invoice) {
        res.status(404).json({ success: false, error: 'Invoice not found' });
        return;
      }

      const pdf = await generateDocumentPdf('INVOICE', id, orgId);

      res.setHeader('Content-Type', 'application/pdf');
      // A Tally number is typed by hand and routinely contains slashes. Anything
      // a filesystem or a Content-Disposition header would choke on becomes a
      // dash, rather than only the two characters the proforma route replaces.
      const safeName = invoice.number.replace(/[^A-Za-z0-9._-]+/g, '-');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
      res.send(pdf);
    } catch (e) {
      next(e);
    }
  },
);

/**
 * GET /api/invoices/:id/email — what the send form should open with.
 * POST /api/invoices/:id/email — send it, with the PDF attached (CR-02 §10).
 *
 * money.figures for both: the covering note states the total, and the
 * attachment states everything else.
 */
invoicesRouter.get(
  '/:id/email',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const defaults = await documentEmailDefaults('INVOICE', String(req.params.id), req.user!.organizationId);
      res.json({ success: true, ...defaults });
    } catch (e) {
      next(e);
    }
  },
);

invoicesRouter.post(
  '/:id/email',
  requirePermission('money.figures'),
  async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
      const parsed = documentEmailSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.issues[0].message });
        return;
      }
      const sent = await sendDocumentEmail(
        'INVOICE',
        String(req.params.id),
        req.user!.organizationId,
        req.user!.userId,
        parsed.data,
      );
      res.json({ success: true, ...sent });
    } catch (e) {
      // A missing mail server is a setup problem with a fix the sender can act
      // on, not a 500 that reads as the app being broken.
      if (e instanceof Error && /mail server/i.test(e.message)) {
        res.status(400).json({ success: false, error: `${e.message} Set one up in Settings > Email.` });
        return;
      }
      next(e);
    }
  },
);
