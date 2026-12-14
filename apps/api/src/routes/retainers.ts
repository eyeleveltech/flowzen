import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { moneyClock, orgMonth } from '../utils/moneyDates.js';
import { allocationCost, monthCardProfit } from '../services/profitability.js';
import { deliverablesForCards, snapshotDeliverables } from '../services/deliverables.js';
import { personOut } from '../services/taskPeople.js';
import { changeableTaskIds } from '../services/taskAccess.js';
import { todayIn } from '../utils/workCalendar.js';
import { maskInvoiceFigures, maskPaymentFigures } from '../utils/invoiceFigures.js';
import { authenticate, requirePermission, type AuthRequest, hasPermission } from '../middleware/auth.js';
import { rollActiveRetainers } from '../workers/monthCard.cron.js';
import { CompanyStatus, Prisma, RetainerBilling, RetainerStatus, RetainerProjectStatus } from '@prisma/client';
import { monthKey } from '../utils/retainerMonths.js';
import { TASK_PEOPLE, withPeople } from './tasks.js';
import { withRepeatNext } from '../services/taskRepeat.js';
import { parsePagination } from '../utils/query.js';
import { toCsv } from '../utils/csv.js';
import { sendCsv } from '../utils/csvResponse.js';
import { changesBetween } from '../utils/activityDiff.js';
import { codeWord } from '../utils/codeWords.js';

export const retainersRouter = Router();

retainersRouter.use(authenticate);

// People cost and a month's profit: services/profitability.ts, shared with
// the Founder page — a month card's cost is Cost rows AND the people
// allocated to it, usually the larger share of what a retainer costs.

// ── 0. Profit by client, one month ──────────────────────────────────────────
//
// Money screen's "did we make money on that job" table — brief §1's success
// criteria, literally. Retainers only: a one-time project has no monthly
// revenue recognition schedule in this model, so mixing it into a month's
// P&L would be a made-up number, not a derived one.

/**
 * The months, of these, that a proforma still stands against.
 *
 * A month the client has been asked to pay for is not an empty month, even
 * with no task or cost on it yet — an in-advance proforma goes out on the 1st,
 * before any work. Removing the card would leave the document pointing at
 * nothing and the client holding a bill for a month that no longer exists.
 */
async function monthsWithProforma(cardIds: string[]): Promise<Set<string>> {
  if (cardIds.length === 0) return new Set();
  const rows = await prisma.proforma.findMany({
    where: { sourceType: 'MONTH_CARD', sourceId: { in: cardIds }, status: { in: ['UNPAID', 'PAID'] } },
    select: { sourceId: true },
  });
  return new Set(rows.map((r) => r.sourceId));
}

retainersRouter.get('/profitability', requirePermission('money.figures'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const month = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month)
      ? req.query.month
      : orgMonth((await moneyClock(orgId)).timezone);

    const monthCards = await prisma.monthCard.findMany({
      where: { month, retainer: { organizationId: orgId } },
      include: {
        retainer: { include: { company: { select: { id: true, name: true } } } },
        costs: { where: { deletedAt: null }, select: { amount: true } },
        allocations: { include: { user: { select: { monthlyCost: true } } } },
      },
    });

    /*
     * Costed: something has been put against the month — a cost, or people
     * time with a salary behind it. A month with neither is not 100% profit;
     * its profit is unknown, and the whole fee was being reported as profit.
     */
    const rows = monthCards.map((mc) => ({
      companyId: mc.retainer.company.id,
      companyName: mc.retainer.company.name,
      ...monthCardProfit(mc),
    }));

    // Profit and its margin are summed over the costed months only; the rest
    // are counted separately so the screen can say what is left out.
    const totals = rows.reduce(
      (acc, r) => ({
        revenue: acc.revenue + r.revenue,
        externalCost: acc.externalCost + r.externalCost,
        peopleCost: acc.peopleCost + r.peopleCost,
        profit: acc.profit + (r.costed ? r.profit : 0),
        costedRevenue: acc.costedRevenue + (r.costed ? r.revenue : 0),
        uncostedCount: acc.uncostedCount + (r.costed ? 0 : 1),
        uncostedRevenue: acc.uncostedRevenue + (r.costed ? 0 : r.revenue),
      }),
      { revenue: 0, externalCost: 0, peopleCost: 0, profit: 0, costedRevenue: 0, uncostedCount: 0, uncostedRevenue: 0 },
    );

    /*
     * What this profit cannot see, said above it: people with no monthly cost
     * (their time costs ₹0 here) and a time split nobody has confirmed (people
     * cost is then shared out on the proposed split, or not at all).
     */
    const [team, noCost, splitRows, splitConfirmed] = await Promise.all([
      prisma.user.count({ where: { organizationId: orgId, active: true } }),
      prisma.user.count({ where: { organizationId: orgId, active: true, monthlyCost: { lte: 0 } } }),
      prisma.peopleAllocation.count({ where: { month, user: { organizationId: orgId } } }),
      prisma.peopleAllocation.count({ where: { month, user: { organizationId: orgId }, confirmedAt: { not: null } } }),
    ]);
    const warnings: string[] = [];
    if (team > 0 && noCost === team) {
      warnings.push("No one's monthly cost is entered, so people cost is ₹0 and every profit here is too high. Enter each person's monthly cost on Team.");
    } else if (noCost > 0) {
      warnings.push(`${noCost} of ${team} people have no monthly cost entered, so their time costs nothing here. Enter it on Team.`);
    }
    if (splitRows === 0) {
      warnings.push('No time split for this month, so no people cost is shared out to retainers.');
    } else if (splitConfirmed < splitRows) {
      warnings.push(`The time split is not confirmed (${splitConfirmed} of ${splitRows}), so people cost uses the proposed split.`);
    }

    res.json({
      success: true,
      month,
      rows: rows.sort((a, b) => Number(b.costed) - Number(a.costed) || b.profit - a.profit),
      totals: {
        ...totals,
        marginPercent: totals.costedRevenue > 0 ? Math.round((totals.profit / totals.costedRevenue) * 1000) / 10 : 0,
      },
      warnings,
    });
  } catch (error) {
    next(error);
  }
});

// ── 1. List Retainers ───────────────────────────────────────────────────────

retainersRouter.get('/', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    /** Today as `yyyy-mm-dd`, for the late comparison below. */
    const todayKey = new Date().toISOString().slice(0, 10);
    const { status } = req.query;
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    const where: any = { organizationId: orgId };
    if (status && typeof status === 'string' && ['ACTIVE', 'STOPPED'].includes(status.toUpperCase())) {
      where.status = status.toUpperCase() as RetainerStatus;
    }

    const [retainers, total] = await Promise.all([
      prisma.retainer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          company: { select: { id: true, name: true, vertical: true, city: true } },
          owner: { select: { id: true, name: true, email: true } },
          monthCards: {
            orderBy: { month: 'desc' },
            take: 3,
            include: {
              invoice: { select: { id: true, number: true, status: true } },
              tasks: { where: { deletedAt: null }, select: { status: true, dueDate: true } },
            },
          },
          /*
           * What the client is actually buying, by name.
           *
           * The list's only column about the work was "1 of 5 tasks done" for
           * the current month — a number that says nothing about what the
           * retainer IS. A retainer is a Diwali campaign and an always-on
           * stream, and that is the thing to show next to the fee.
           *
           * Names and statuses only; the per-task counts belong on the
           * retainer's own screen, and pulling them here would be a task read
           * across every retainer on the page.
           */
          projects: {
            orderBy: [{ status: 'asc' }, { startDate: 'asc' }, { name: 'asc' }],
            select: { id: true, name: true, status: true, endDate: true },
          },
        },
      }),
      prisma.retainer.count({ where }),
    ]);

    const now = new Date();
    const currentMonth = orgMonth((await moneyClock(orgId)).timezone, now);

    const formatted = retainers.map((r) => {
      const activeMonthCard = r.monthCards.find((m) => m.month === currentMonth) || r.monthCards[0] || null;

      let renewalDaysLeft: number | null = null;
      let isExpiringSoon = false;
      if (r.renewalDate) {
        renewalDaysLeft = Math.ceil((new Date(r.renewalDate).getTime() - now.getTime()) / (1000 * 3600 * 24));
        isExpiringSoon = renewalDaysLeft <= 45 && renewalDaysLeft >= 0;
      }

      // `work.all` grants operational visibility into every retainer — it does
      // NOT grant sight of a rupee figure. Only `money.figures` does. A HEAD
      // has work.all without money.figures, so monthlyValue and every
      // MonthCard's revenue must be masked for them here, on the server —
      // the brief's rule is that the client masks for presentation only.
      const maskedMonthCards = r.monthCards.map((m) => ({
        ...m,
        tasks: undefined,
        revenue: canSeeFigures ? m.revenue : null,
      }));
      // "October, 11 of 18 tasks done" on Live work — total excludes cancelled
      // work the same way "open" does everywhere else (tasks.ts/team.ts).
      const monthTasksTotal = activeMonthCard?.tasks.filter((t) => t.status !== 'CANCELLED').length ?? 0;
      const monthTasksDone = activeMonthCard?.tasks.filter((t) => t.status === 'DONE').length ?? 0;
      /*
       * How much of it is already late.
       *
       * The list could say "11 of 18 done" and nothing else, and 11 of 18 reads
       * the same whether the other seven are due next week or were due last
       * Tuesday. Without this the only way to find the client who needs you is
       * to open every client, which is the opposite of what a list is for.
       *
       * Same definition as everywhere else: past its due date and neither done
       * nor cancelled. Compared as `yyyy-mm-dd` strings so a task due today is
       * not late at one minute past midnight.
       */
      const monthTasksLate =
        activeMonthCard?.tasks.filter(
          (t) =>
            t.status !== 'DONE' &&
            t.status !== 'CANCELLED' &&
            t.dueDate.toISOString().slice(0, 10) < todayKey,
        ).length ?? 0;

      const maskedActiveMonthCard = activeMonthCard
        ? { ...activeMonthCard, tasks: undefined, revenue: canSeeFigures ? activeMonthCard.revenue : null }
        : null;

      return {
        id: r.id,
        companyId: r.companyId,
        company: r.company,
        monthlyValue: canSeeFigures ? r.monthlyValue : null,
        // A rate, not a figure, so it is not masked — and a Decimal, so it
        // goes out as the number it is.
        gstPercent: r.gstPercent == null ? null : Number(r.gstPercent),
        billing: r.billing,
        startDate: r.startDate,
        termMonths: r.termMonths,
        renewalDate: r.renewalDate,
        status: r.status,
        owner: r.owner,
        activeMonthCard: maskedActiveMonthCard,
        recentMonthCards: maskedMonthCards,
        // The latest month somebody judged, for Live work's health dot (retainer health plan).
        latestHealth: (() => {
          const judged = r.monthCards.find((m) => m.health);
          return judged ? { month: judged.month, health: judged.health, note: judged.healthNote } : null;
        })(),
        contractUrl: r.contractUrl,
        renewalDaysLeft,
        isExpiringSoon,
        noFixedTermRisk: !r.termMonths && !r.renewalDate,
        monthTasksDone,
        monthTasksTotal,
        monthTasksLate,
        /*
         * The named pieces of work inside it, and how many are still running.
         *
         * `active` rather than the raw length, because a finished campaign is
         * not something the list should keep advertising — but the full set
         * goes out too, so the row can say "3 · 1 done" without a second call.
         */
        projects: r.projects,
        activeProjectCount: r.projects.filter((p) => p.status === 'ACTIVE').length,
      };
    });

    if (wantsCsv) {
      const csv = toCsv(formatted, [
        { label: 'Company', value: (r) => r.company.name },
        { label: 'Monthly value', value: (r) => (r.monthlyValue != null ? Number(r.monthlyValue) : '') },
        { label: 'Start date', value: (r) => r.startDate.toISOString().slice(0, 10) },
        { label: 'Term (months)', value: (r) => r.termMonths ?? '' },
        { label: 'Renewal date', value: (r) => (r.renewalDate ? r.renewalDate.toISOString().slice(0, 10) : '') },
        { label: 'Status', value: (r) => codeWord(r.status) },
        { label: 'Owner', value: (r) => r.owner.name },
        { label: 'No fixed term risk', value: (r) => (r.noFixedTermRisk ? 'Yes' : 'No') },
        { label: 'Projects running', value: (r) => r.activeProjectCount },
        { label: 'Projects', value: (r) => r.projects.map((p) => p.name).join('; ') },
      ]);
      sendCsv(res, `retainers-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    res.json({
      success: true,
      retainers: formatted,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    next(error);
  }
});

// ── 2. Create Retainer ──────────────────────────────────────────────────────

const retainerCreateSchema = z.object({
  companyId: z.string().min(1, 'Company is required'),
  monthlyValue: z.number().positive('Monthly value must be positive'),
  /**
   * The GST rate charged on this. Kept BESIDE the value, never folded into it:
   * the value is revenue, and GST charged to a client is collected for the
   * government. Null is "not said", which is not the same as 0%.
   */
  gstPercent: z.number().min(0, 'GST cannot be negative').max(100, 'GST is a percentage, 100 at most').optional().nullable(),
  /** When each month is billed. In advance unless said otherwise. */
  billing: z.nativeEnum(RetainerBilling).optional(),
  startDate: z.string().min(1, 'Start date is required'),
  termMonths: z.number().optional().nullable(),
  ownerId: z.string().optional(),
  /**
   * What to call the first piece of work, instead of the placeholder.
   *
   * Every retainer gets one project made with it, because a retainer task must
   * name one. It used to be called "Monthly Retainer Work" always -- a name
   * nobody chose, appearing on the client's page before anybody had said what
   * the retainer is for, and impossible to delete because it is the fallback
   * every other project's tasks move into. Asking here means the first thing
   * you see is your own words.
   */
  firstProjectName: z.string().trim().min(1).max(80).optional(),
  /** Set when this retainer is created from a won proposal (§11.1 step 11). */
  sourceProposalId: z.string().optional(),
});

retainersRouter.post('/', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = retainerCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const { companyId, monthlyValue, gstPercent, billing, startDate, termMonths, ownerId, firstProjectName, sourceProposalId } = parsed.data;

    /*
     * ─── The gate, and why it could not be the proposal alone ──────────────
     *
     * The won-proposal check below sits inside `if (sourceProposalId)`, so
     * omitting one field skipped every rule it enforced: a retainer could be
     * opened against a company nobody had sold anything to, and a second one
     * opened beside it the next minute. The client decided whether to be
     * validated.
     *
     * The invariant is about the COMPANY, not the request. A company becomes a
     * CLIENT when a proposal is won, so "not a prospect" is exactly "somebody
     * has bought something", and it holds however the request is shaped.
     *
     * It also settles the tenancy question the same way: this is the first read
     * of `companyId` scoped to the caller's organization, so a company id from
     * another org now 404s here rather than being written into a retainer.
     */
    const company = await prisma.company.findFirst({
      where: { id: companyId, organizationId: orgId },
      select: { id: true, name: true, status: true },
    });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }
    if (company.status === CompanyStatus.PROSPECT) {
      res.status(400).json({
        success: false,
        error: `${company.name} is still a prospect. Win a proposal for them first. That is what turns a prospect into a client.`,
      });
      return;
    }

    // One live retainer per client. Two is not a bigger client, it is the same
    // client billed twice, and every month-end figure counts both.
    const alreadyRunning = await prisma.retainer.findFirst({
      where: { companyId, organizationId: orgId, status: RetainerStatus.ACTIVE },
      select: { id: true, monthlyValue: true },
    });
    if (alreadyRunning) {
      res.status(400).json({
        success: false,
        error: `${company.name} already has an active retainer. End that one before starting another.`,
      });
      return;
    }

    // Same guard as Project.sourceProposalId: only a won proposal for this
    // company can seed a retainer, and only once.
    if (sourceProposalId) {
      const proposal = await prisma.proposal.findFirst({
        where: { id: sourceProposalId, organizationId: orgId, companyId, deletedAt: null },
      });
      if (!proposal) {
        res.status(404).json({ success: false, error: 'Source proposal not found for this company' });
        return;
      }
      if (proposal.outcome !== 'WON') {
        res.status(400).json({ success: false, error: 'Only a won proposal can seed a retainer' });
        return;
      }
      const already = await prisma.retainer.findFirst({ where: { sourceProposalId, organizationId: orgId } });
      if (already) {
        res.status(400).json({ success: false, error: 'A retainer was already created from this proposal' });
        return;
      }
    }

    let renewalDate: Date | null = null;
    if (termMonths && termMonths > 0) {
      const start = new Date(startDate);
      renewalDate = new Date(start.getFullYear(), start.getMonth() + termMonths, start.getDate());
    }

    const retainer = await prisma.retainer.create({
      data: {
        organizationId: orgId,
        companyId,
        monthlyValue,
        gstPercent: gstPercent ?? null,
        ...(billing ? { billing } : {}),
        startDate: new Date(startDate),
        termMonths: termMonths || null,
        renewalDate,
        ownerId: ownerId || req.user!.userId,
        status: RetainerStatus.ACTIVE,
        sourceProposalId: sourceProposalId || null,
      },
    });

    /*
     * Every retainer starts with somewhere to put its work.
     *
     * A retainer task must name a project, so a retainer with none could not
     * hold a task at all — the month roll would fail on the 1st and the create
     * form would have an empty picker. This is the one that catches the
     * monthly baseline; campaigns are added beside it.
     *
     * Named for what it is rather than for work nobody has scoped yet.
     */
    await prisma.retainerProject.create({
      data: {
        retainerId: retainer.id,
        name: firstProjectName || 'Monthly Retainer Work',
        ownerId: ownerId || req.user!.userId,
        isDefault: true,
        description: firstProjectName
          ? null
          : 'The monthly work this retainer is for. Campaigns and one-off pieces sit beside it.',
      },
    });

    /*
     * This month's card — but only if the retainer has actually started.
     *
     * It used to read `new Date()` and open a card for the current month
     * whatever `startDate` said, so a retainer signed today to begin in
     * November was billed for September the moment it was saved, and the
     * revenue showed up in a month it had not earned. The monthly roll
     * (`workers/monthCard.cron.ts`) picks it up on the 1st of the month it
     * really starts.
     */
    const startMonth = monthKey(new Date(startDate));
    const thisMonth = monthKey(new Date());
    if (startMonth <= thisMonth) {
      const card = await prisma.monthCard.create({
        data: {
          retainerId: retainer.id,
          month: thisMonth,
          revenue: monthlyValue,
          status: 'OPEN',
        },
      });
      // Its promise, as every new month gets (nothing yet on a new retainer).
      await snapshotDeliverables(prisma, card.id, retainer.id);

    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Retainer',
        entityId: retainer.id,
        actorId: req.user!.userId,
        verb: 'retainer_created',
        payload: { companyId, monthlyValue, termMonths: termMonths || null },
      },
    });

    res.status(201).json({ success: true, retainer });
  } catch (error) {
    next(error);
  }
});

// ── 2b. Get One Retainer ─────────────────────────────────────────────────────
//
// The Month Card page needs retainer-level context (company, term, renewal,
// owner) even when the month it's been asked for has no card yet — landing
// on the current month by default and letting someone page backward/forward
// from there needs this to exist independently of any one month.

retainersRouter.get('/:id', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    const id = String(req.params.id);

    const retainer = await prisma.retainer.findFirst({
      where: { id, organizationId: orgId },
      include: {
        company: { select: { id: true, name: true, vertical: true, city: true, gstin: true } },
        owner: { select: { id: true, name: true, email: true, department: { select: { name: true } } } },
        // With each month's client health, for the last-six-months dots (retainer health plan).
        monthCards: { orderBy: { month: 'desc' }, select: { id: true, month: true, status: true, health: true, healthNote: true } },
        // What the client is promised each month — the live ones, for the editor.
        deliverables: {
          where: { archivedAt: null },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, perMonth: true, sortOrder: true },
        },
        projects: {
          orderBy: [{ status: 'asc' }, { startDate: 'asc' }, { name: 'asc' }],
          include: {
            owner: { select: { id: true, name: true, designation: true } },
            _count: { select: { tasks: true } },
            // Same summary the list route builds, because this is the response
            // the retainer screen draws its project cards from — and a card
            // that cannot say how its work is going is a card nobody opens.
            tasks: {
              where: { deletedAt: null },
              select: { status: true, dueDate: true, monthCard: { select: { month: true } } },
            },
          },
        },
      },
    });

    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }

    /*
     * And the work that belongs to no project.
     *
     * Not a leftover bucket — it is where every month-card task on this
     * retainer currently sits, so the screen needs to be able to draw it as a
     * card beside the real projects with the same figures on it. Computed here
     * rather than counted on the client, which only ever sees one month and
     * would put a month's number on a card that opens onto all of them.
     */
    const unfiledTasks = await prisma.task.findMany({
      where: {
        deletedAt: null,
        retainerProjectId: null,
        monthCard: { retainerId: retainer.id },
      },
      select: { status: true, dueDate: true, monthCard: { select: { month: true } } },
    });
    const unfiled = summariseProject({ tasks: unfiledTasks });

    res.json({
      success: true,
      retainer: {
        ...retainer,
        owner: personOut(retainer.owner),
        projects: retainer.projects.map(summariseProject),
        unfiled,
        monthlyValue: canSeeFigures ? retainer.monthlyValue : null,
        // A Decimal, sent as the number it is — see the project route.
        gstPercent: retainer.gstPercent == null ? null : Number(retainer.gstPercent),
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── 2b. Projects inside a retainer ──────────────────────────────────────────
//
// A named piece of work — a campaign, a film, an always-on stream — that the
// team's tasks hang under. It holds no money: the retainer is already billed
// monthly through its month cards, and a second value here would be the same
// work counted twice.
//
// Gated on `work.all` rather than `company.write`: naming a campaign is work
// organisation, not a commercial change to the contract. Stopping a retainer
// or changing its monthly value is the thing that needs the heavier switch.

const retainerProjectSchema = z.object({
  name: z.string().trim().min(1, 'Give the project a name').max(120),
  startDate: z.string().min(1).optional().nullable(),
  /** Null is not 'unknown' — it is what ongoing means. */
  endDate: z.string().min(1).optional().nullable(),
  ownerId: z.string().min(1).optional().nullable(),
  status: z.nativeEnum(RetainerProjectStatus).optional(),
  description: z.string().trim().max(2000).optional().nullable(),
});

/** The retainer, confirmed to be this caller's. Every route below starts here. */
async function findRetainer(id: string, organizationId: string) {
  return prisma.retainer.findFirst({ where: { id, organizationId }, select: { id: true } });
}

/** Cancelled work is not outstanding work, and not finished work either. */
const COUNTED = (s: string) => s !== 'CANCELLED';

/**
 * A project row, with how its work is going.
 *
 * The same shape wherever a project is listed, so the card on the retainer and
 * the header inside it cannot disagree about how many tasks are open. `months`
 * is what makes a campaign legible: a Diwali push that runs October into
 * November says so, rather than looking like two unrelated piles.
 */
function summariseProject<
  T extends { tasks: { status: string; dueDate: Date; monthCard: { month: string } | null }[] },
>(p: T) {
  const today = new Date().toISOString().slice(0, 10);
  const counted = p.tasks.filter((t) => COUNTED(t.status));
  const done = counted.filter((t) => t.status === 'DONE').length;
  const late = counted.filter(
    (t) => t.status !== 'DONE' && new Date(t.dueDate).toISOString().slice(0, 10) < today,
  ).length;
  const months = [...new Set(p.tasks.map((t) => t.monthCard?.month).filter(Boolean))].sort() as string[];
  const { tasks: _dropped, ...rest } = p;
  return {
    ...rest,
    taskCounts: {
      total: counted.length,
      done,
      open: counted.length - done,
      late,
      cancelled: p.tasks.length - counted.length,
      // Nought of nought is not 0% done, it is nothing to be a share of.
      donePercent: counted.length > 0 ? Math.round((done / counted.length) * 100) : null,
    },
    months,
  };
}

retainersRouter.get('/:id/projects', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const retainer = await findRetainer(String(req.params.id), orgId);
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    const projects = await prisma.retainerProject.findMany({
      where: { retainerId: retainer.id },
      orderBy: [{ status: 'asc' }, { startDate: 'asc' }, { name: 'asc' }],
      include: {
        owner: { select: { id: true, name: true, designation: true } },
        _count: { select: { tasks: true } },
        /*
         * Enough of each task to say how the project is going.
         *
         * The list is now the way into a retainer's work rather than a caption
         * above it, so a row has to carry more than a name: how much is done,
         * how much is late, and which months it actually touches. Statuses and
         * due dates only — the rows themselves are fetched when you open one.
         */
        tasks: {
          where: { deletedAt: null },
          select: { status: true, dueDate: true, monthCard: { select: { month: true } } },
        },
      },
    });

    res.json({ success: true, projects: projects.map(summariseProject) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/retainers/:id/projects/:projectId/tasks — one project, opened.
 *
 * Across every month it touches, not just the one on screen. That is the whole
 * reason a retainer project exists: a campaign running October into November
 * was some tasks in one month card and some more in the next, with nothing
 * joining them. Filtering this to the selected month would put the work back
 * in the two piles the feature was built to join.
 *
 * `:projectId` may be the literal `none`, which answers with the month's work
 * that belongs to no project. Every task in this database is currently one of
 * those, so a screen that could only reach work through a project would be a
 * screen with nothing on it.
 */
retainersRouter.get(
  '/:id/projects/:projectId/tasks',
  requirePermission('work.all'),
  async (req: AuthRequest, res: Response, next) => {
    try {
      const orgId = req.user!.organizationId;
      const retainer = await findRetainer(String(req.params.id), orgId);
      if (!retainer) {
        res.status(404).json({ success: false, error: 'Retainer not found' });
        return;
      }
      const projectId = String(req.params.projectId);
      const unfiled = projectId === 'none';

      let project = null;
      if (!unfiled) {
        project = await prisma.retainerProject.findFirst({
          where: { id: projectId, retainerId: retainer.id },
          include: {
            owner: { select: { id: true, name: true, designation: true } },
            _count: { select: { tasks: true } },
            tasks: {
              where: { deletedAt: null },
              select: { status: true, dueDate: true, monthCard: { select: { month: true } } },
            },
          },
        });
        if (!project) {
          res.status(404).json({ success: false, error: 'Project not found on this retainer' });
          return;
        }
      }

      const tasks = await prisma.task.findMany({
        where: {
          deletedAt: null,
          // Scoped through the month card's retainer, so "none" cannot reach
          // another client's unfiled work.
          monthCard: { retainerId: retainer.id },
          ...(unfiled ? { retainerProjectId: null } : { retainerProjectId: projectId }),
        },
        include: {
          ...TASK_PEOPLE,
          monthCard: { select: { id: true, month: true, status: true } },
          retainerProject: { select: { id: true, name: true, status: true } },
        },
        orderBy: [{ dueDate: 'asc' }],
      });

      /*
       * Grouped by the month that bills them, newest first.
       *
       * The month is not decoration here — it is which card the task's cost and
       * profit land on, and a closed month is one the screen must not offer to
       * edit. Carrying the status through means the drill-in knows that without
       * a second request per group.
       */
      const byMonth = new Map<string, { month: string; status: string; tasks: unknown[] }>();
      // People flattened, and each repeat's next date (services/taskRepeat).
      const mayChange = await changeableTaskIds(req.user!, tasks.map((t) => t.id));
      const flat = await withRepeatNext(
        orgId,
        // Whether this person's edit will be accepted (a Head: their departments').
        tasks.map((t) => ({ ...withPeople(t), canChange: mayChange.has(t.id) })),
      );
      for (const t of flat) {
        const key = t.monthCard?.month ?? 'unfiled';
        const group = byMonth.get(key) ?? {
          month: key,
          status: t.monthCard?.status ?? 'OPEN',
          tasks: [],
        };
        group.tasks.push(t);
        byMonth.set(key, group);
      }

      res.json({
        success: true,
        project: project ? summariseProject(project) : null,
        months: [...byMonth.values()].sort((a, b) => b.month.localeCompare(a.month)),
        total: tasks.length,
      });
    } catch (error) {
      next(error);
    }
  },
);

retainersRouter.post('/:id/projects', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = retainerProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const retainer = await findRetainer(String(req.params.id), orgId);
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }

    const { name, startDate, endDate, ownerId, description } = parsed.data;
    if (startDate && endDate && new Date(endDate) < new Date(startDate)) {
      res.status(400).json({ success: false, error: 'The end date is before the start date' });
      return;
    }
    if (ownerId && !(await prisma.user.findFirst({ where: { id: ownerId, organizationId: orgId, active: true } }))) {
      res.status(404).json({ success: false, error: 'That owner is not on this team' });
      return;
    }

    const project = await prisma.retainerProject.create({
      data: {
        retainerId: retainer.id,
        name,
        startDate: startDate ? new Date(startDate) : null,
        endDate: endDate ? new Date(endDate) : null,
        ownerId: ownerId || null,
        description: description || null,
      },
      include: { owner: { select: { id: true, name: true, designation: true } }, _count: { select: { tasks: true } } },
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Retainer',
        entityId: retainer.id,
        actorId: req.user!.userId,
        verb: 'retainer_project_created',
        payload: { projectId: project.id, name: project.name },
      },
    });

    res.status(201).json({ success: true, project });
  } catch (error) {
    next(error);
  }
});

retainersRouter.patch('/:id/projects/:projectId', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = retainerProjectSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    // Scoped through the retainer, not matched on the id in the URL alone.
    const existing = await prisma.retainerProject.findFirst({
      where: {
        id: String(req.params.projectId),
        retainerId: String(req.params.id),
        retainer: { organizationId: orgId },
      },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Project not found on this retainer' });
      return;
    }

    const d = parsed.data;
    const start = d.startDate !== undefined ? (d.startDate ? new Date(d.startDate) : null) : existing.startDate;
    const end = d.endDate !== undefined ? (d.endDate ? new Date(d.endDate) : null) : existing.endDate;
    if (start && end && end < start) {
      res.status(400).json({ success: false, error: 'The end date is before the start date' });
      return;
    }
    if (d.ownerId && !(await prisma.user.findFirst({ where: { id: d.ownerId, organizationId: orgId, active: true } }))) {
      res.status(404).json({ success: false, error: 'That owner is not on this team' });
      return;
    }

    const project = await prisma.retainerProject.update({
      where: { id: existing.id },
      data: {
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.startDate !== undefined ? { startDate: start } : {}),
        ...(d.endDate !== undefined ? { endDate: end } : {}),
        ...(d.ownerId !== undefined ? { ownerId: d.ownerId || null } : {}),
        ...(d.status !== undefined ? { status: d.status } : {}),
        ...(d.description !== undefined ? { description: d.description || null } : {}),
      },
      include: { owner: { select: { id: true, name: true, designation: true } }, _count: { select: { tasks: true } } },
    });

    const changed = changesBetween(existing, project, ['name', 'startDate', 'endDate', 'ownerId', 'status', 'description']);
    if (Object.keys(changed).length > 0) {
      await prisma.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Retainer',
          entityId: existing.retainerId,
          actorId: req.user!.userId,
          verb: 'retainer_project_edited',
          payload: { projectId: existing.id, name: project.name, changed } as Prisma.InputJsonValue,
        },
      });
    }

    res.json({ success: true, project });
  } catch (error) {
    next(error);
  }
});

/**
 * Removing a project does not remove the work done under it.
 *
 * Its tasks stay on their month card — which is where the month's cost and
 * profit are counted from — and simply stop being grouped. Deleting the tasks
 * with it would silently change a closed month's figures.
 */
retainersRouter.delete('/:id/projects/:projectId', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const existing = await prisma.retainerProject.findFirst({
      where: {
        id: String(req.params.projectId),
        retainerId: String(req.params.id),
        retainer: { organizationId: orgId },
      },
      include: { _count: { select: { tasks: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Project not found on this retainer' });
      return;
    }

    /*
     * The default is the floor, and a floor cannot be removed.
     *
     * Every retainer task names a project, so deleting the one that catches
     * the monthly baseline would leave the next roll with nowhere to put its
     * work. The database refuses it too.
     */
    if (existing.isDefault) {
      res.status(400).json({
        success: false,
        error: 'This is where the retainer’s monthly work goes, so it cannot be removed. Rename it instead.',
      });
      return;
    }

    /*
     * Its tasks move rather than losing their project.
     *
     * The foreign key is ON DELETE SET NULL, which now breaks the CHECK saying
     * a month-card task names a project — the delete would fail with a
     * constraint error nobody could read. They go to the default, which is
     * what "the campaign is over, the work still happened" actually means.
     */
    const fallback = await prisma.retainerProject.findFirst({
      where: { retainerId: existing.retainerId, isDefault: true },
      select: { id: true, name: true },
    });
    if (!fallback) {
      res.status(409).json({
        success: false,
        error: 'That retainer has no default project to move the work into',
      });
      return;
    }
    await prisma.task.updateMany({
      where: { retainerProjectId: existing.id },
      data: { retainerProjectId: fallback.id },
    });

    await prisma.retainerProject.delete({ where: { id: existing.id } });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Retainer',
        entityId: String(req.params.id),
        actorId: req.user!.userId,
        verb: 'retainer_project_deleted',
        payload: {
          name: existing.name,
          tasksMoved: existing._count.tasks,
          movedTo: fallback.name,
        },
      },
    });

    res.json({ success: true, tasksMoved: existing._count.tasks, movedTo: fallback.name });
  } catch (error) {
    next(error);
  }
});

// ── 3. Get MonthCard Cockpit Detail ─────────────────────────────────────────

retainersRouter.get('/:id/month-cards/:month', requirePermission('work.all'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    const id = String(req.params.id);
    const month = String(req.params.month);

    const monthCard = await prisma.monthCard.findFirst({
      // Scoped through the retainer, not just matched on the id in the URL.
      // Without the organisation here this route answered for ANY retainer id
      // — the whole cockpit (company, tasks, costs, allocations, invoice and
      // its payments) for a month belonging to somebody else's organisation.
      where: { retainerId: id, month, retainer: { organizationId: orgId } },
      include: {
        retainer: {
          include: {
            company: true,
            owner: { select: { id: true, name: true } },
          },
        },
        tasks: {
          where: { deletedAt: null },
          include: {
            assignee: { select: { id: true, name: true, designation: true, department: { select: { name: true } } } },
            creator: { select: { id: true, name: true } },
            reviewer: { select: { id: true, name: true } },
            assignees: {
              orderBy: { assignedAt: 'asc' },
              select: { user: { select: { id: true, name: true, designation: true } } },
            },
            // What this task is FOR, as opposed to which month it is
            // billed in. The month's list groups by it.
            retainerProject: { select: { id: true, name: true, status: true } },
            // The deliverable it counts towards, if any (retainer health plan).
            deliverable: { select: { id: true, name: true } },
          },
          orderBy: { dueDate: 'asc' },
        },
        healthSetBy: { select: { id: true, name: true } },
        costs: {
          where: { deletedAt: null },
          include: { enteredBy: { select: { id: true, name: true } } },
          orderBy: { incurredAt: 'desc' },
        },
        allocations: {
          include: {
            user: { select: { id: true, name: true, designation: true, department: { select: { name: true } }, monthlyCost: true } },
            confirmedBy: { select: { id: true, name: true } },
          },
        },
        invoice: {
          include: { payments: true },
        },
      },
    });

    if (!monthCard) {
      res.status(404).json({ success: false, error: 'MonthCard not found' });
      return;
    }

    /*
     * The proformas raised for this month, newest first, cancelled ones
     * included — the billing strip shows the one that stands, and the history
     * is there for "what did we send them".
     */
    const proformas = await prisma.proforma.findMany({
      where: { organizationId: orgId, sourceType: 'MONTH_CARD', sourceId: monthCard.id },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        number: true,
        status: true,
        amount: true,
        total: true,
        raisedAt: true,
        validTill: true,
        invoiceId: true,
      },
    });

    // Promised vs delivered this month (retainer health plan, decision 4).
    const deliverables = (await deliverablesForCards([monthCard.id])).get(monthCard.id) ?? [];

    // Direct (Cost rows) plus people cost (allocations) — brief §8.
    const directCostsTotal =
      monthCard.costs.reduce((acc, c) => acc + Number(c.amount), 0) + allocationCost(monthCard.allocations);

    /*
     * Whether anybody has said what the month cost.
     *
     * With no cost rows and no allocations the arithmetic gives profit = the
     * whole fee and a 100% margin, and the card showed exactly that — a month
     * nobody had costed read as the best month the studio had ever had. The
     * figure is not wrong so much as not a figure yet, so the screen is told
     * which it is rather than being left to guess from a zero.
     */
    const costBasis: 'recorded' | 'none' =
      monthCard.costs.length + monthCard.allocations.length === 0 ? 'none' : 'recorded';

    // Same server-side mask as the list endpoint: revenue, every cost line,
    // and every invoice/payment amount need money.figures, not just work.all.
    const maskedCosts = monthCard.costs.map((c) => ({ ...c, amount: canSeeFigures ? c.amount : null }));
    // monthlyCost needs setup.admin, same tighter gate team.ts already uses —
    // money.figures alone shows the allocation %, not the salary behind it.
    const canSeeSalaries = hasPermission(req.user!, 'setup.admin');
    const maskedAllocations = monthCard.allocations.map((a) => ({
      ...a,
      user: { ...personOut(a.user), monthlyCost: canSeeSalaries ? a.user.monthlyCost : undefined },
    }));
    // Every figure on the row, not just `amount` — its GST and printed totals are the same money.
    const maskedInvoice = monthCard.invoice
      ? {
          ...maskInvoiceFigures(monthCard.invoice, canSeeFigures),
          payments: monthCard.invoice.payments.map((p) => maskPaymentFigures(p, canSeeFigures)),
        }
      : null;

    res.json({
      success: true,
      monthCard: {
        ...monthCard,
        // Flattened, so the wire carries people rather than join rows — the
        // same shape /tasks hands back.
        tasks: monthCard.tasks.map((t) => ({
          ...t,
          assignee: personOut(t.assignee),
          assignees: t.assignees.map((a) => a.user),
        })),
        revenue: canSeeFigures ? monthCard.revenue : null,
        directCostsTotal: canSeeFigures ? directCostsTotal : null,
        costBasis,
        deliverables,
        costs: maskedCosts,
        invoice: maskedInvoice,
        proformas: proformas.map((pf) => ({
          ...pf,
          amount: canSeeFigures ? pf.amount : null,
          total: canSeeFigures ? pf.total : null,
        })),
        allocations: maskedAllocations,
        retainer: {
          ...monthCard.retainer,
          monthlyValue: canSeeFigures ? monthCard.retainer.monthlyValue : null,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/retainers/:id/month-cards/:month/reopen — put a closed month back
 * into play.
 *
 * The other half of making a closed month actually closed. Refusing every
 * write without offering a way through would only mean the real correction —
 * a cost that genuinely belongs to August — never gets recorded at all, and
 * the number stays wrong for a better-sounding reason.
 *
 * So: deliberate, gated on setup.admin rather than cost.enter, and it leaves a
 * row saying who did it and why. Reopening is the exception; the refusal is
 * the rule.
 */
retainersRouter.post(
  '/:id/month-cards/:month/reopen',
  requirePermission('setup.admin'),
  async (req: AuthRequest, res: Response, next) => {
    try {
      const orgId = req.user!.organizationId;
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
      if (reason.length < 3) {
        res.status(400).json({ success: false, error: 'Say why the month is being reopened' });
        return;
      }

      const card = await prisma.monthCard.findFirst({
        where: {
          retainerId: String(req.params.id),
          month: String(req.params.month),
          retainer: { organizationId: orgId },
        },
        select: { id: true, status: true, month: true },
      });
      if (!card) {
        res.status(404).json({ success: false, error: 'MonthCard not found' });
        return;
      }
      if (card.status !== 'CLOSED') {
        res.status(400).json({ success: false, error: 'That month is already open' });
        return;
      }

      await prisma.monthCard.update({
        where: { id: card.id },
        data: { status: 'OPEN', closedAt: null },
      });

      await prisma.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'MonthCard',
          entityId: card.id,
          actorId: req.user!.userId,
          verb: 'month_card_reopened',
          payload: { month: card.month, reason },
        },
      });

      res.json({ success: true, month: card.month });
    } catch (error) {
      next(error);
    }
  },
);

// ── 4. Trigger Month Roll ───────────────────────────────────────────────────

retainersRouter.post('/roll-month', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const { month } = req.body;
    /*
     * A real month, and not one still to come. Typed as "2026-12" on 12 Nov,
     * it closed every November card — costs on them refused — and opened
     * December's at the full fee.
     */
    if (month !== undefined && month !== null && month !== '') {
      if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        res.status(400).json({ success: false, error: 'Give the month as YYYY-MM.' });
        return;
      }
      const org = await prisma.organization.findUnique({ where: { id: req.user!.organizationId }, select: { timezone: true } });
      const thisMonth = todayIn(org?.timezone || 'Asia/Kolkata', new Date()).slice(0, 7);
      if (month > thisMonth) {
        res.status(400).json({ success: false, error: `${month} has not started yet. The roll opens the month it is now (${thisMonth}).` });
        return;
      }
    }
    // This organisation's months only, in its own timezone.
    const org = await prisma.organization.findUnique({ where: { id: req.user!.organizationId }, select: { timezone: true } });
    const result = await rollActiveRetainers(
      month || todayIn(org?.timezone || 'Asia/Kolkata', new Date()).slice(0, 7),
      req.user!.organizationId,
    );
    res.json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

// ── 5. Stop a Retainer ──────────────────────────────────────────────────────
//
// `RetainerStatus.STOPPED`, `stoppedAt` and `stopReason` have been in the
// schema since the first version and nothing has ever written them, so a
// retainer, once started, ran for ever. That is not a cosmetic gap:
//
//   · the 1st-of-month roll opens a new month card for every ACTIVE retainer,
//     so a departed client kept billing;
//   · MRR sums `monthlyValue` over every ACTIVE retainer, so the figure never
//     came down when somebody left;
//   · the forecast drops a retainer after its `renewalDate`, but three of six
//     have no term at all, so those projected revenue indefinitely.
//
// Every one of those reads `status: 'ACTIVE'` already, which is why this route
// is the whole fix — nothing else has to change to stop counting a client who
// has gone.

const stopSchema = z.object({
  reason: z.string().min(1, 'Say why it is ending. It is the one thing nobody remembers later').max(500),
});

retainersRouter.post('/:id/stop', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = stopSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const retainer = await prisma.retainer.findFirst({
      where: { id, organizationId: orgId },
      include: { company: { select: { name: true } } },
    });
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    if (retainer.status !== RetainerStatus.ACTIVE) {
      res.status(400).json({ success: false, error: 'This retainer has already been stopped' });
      return;
    }

    /*
     * What happens to the month you are part way through.
     *
     * The work of a month that has been worked is owed for, so the card stays
     * and is closed rather than removed — closing it is also what puts it in
     * front of somebody, because MONTH_CARD_NOT_INVOICED flags a closed card
     * with no invoice against it after five days. Ending a client and never
     * billing their last month is exactly the thing worth being told about.
     *
     * A card with nothing on it at all is a different case: the roll opened it
     * on the 1st, nobody has done anything against it, and leaving it behind
     * would bill for a month that never happened.
     */
    const openCards = await prisma.monthCard.findMany({
      where: { retainerId: id, status: 'OPEN' },
      include: { _count: { select: { tasks: true, costs: true } } },
    });

    const billed = await monthsWithProforma(openCards.map((c) => c.id));
    const empty = openCards.filter(
      (c) => c._count.tasks === 0 && c._count.costs === 0 && !c.invoiceId && !billed.has(c.id),
    );
    const worked = openCards.filter((c) => !empty.some((e) => e.id === c.id));

    const stopped = await prisma.$transaction(async (tx) => {
      if (empty.length > 0) {
        await tx.monthCard.deleteMany({ where: { id: { in: empty.map((c) => c.id) } } });
      }
      if (worked.length > 0) {
        await tx.monthCard.updateMany({
          where: { id: { in: worked.map((c) => c.id) } },
          data: { status: 'CLOSED', closedAt: new Date() },
        });
      }

      const updated = await tx.retainer.update({
        where: { id },
        data: {
          status: RetainerStatus.STOPPED,
          stoppedAt: new Date(),
          stopReason: parsed.data.reason.trim(),
        },
      });

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Retainer',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'retainer_stopped',
          payload: {
            companyName: retainer.company.name,
            reason: parsed.data.reason.trim(),
            monthsClosed: worked.map((c) => c.month),
            emptyMonthsRemoved: empty.map((c) => c.month),
          },
        },
      });

      return updated;
    });

    res.json({
      success: true,
      retainer: stopped,
      // So the caller can say what it did rather than "done".
      closedMonths: worked.map((c) => c.month),
      removedMonths: empty.map((c) => c.month),
    });
  } catch (error) {
    next(error);
  }
});

// ── 5b. Resume a stopped Retainer ───────────────────────────────────────────
//
// Stopping was for ever. A client who paused for a quarter and came back had
// to be set up as a brand-new retainer — its projects, rate, owner and history
// left behind on the old one. This puts the same retainer back on.
//
// Its stopped months stay closed: their work and billing are settled, and
// reopening one is the admin's month reopen. This month gets a card if it has
// none, as a new retainer would; the 1st-of-month roll does the rest. The
// company is a client again — it has a live retainer.

retainersRouter.post('/:id/resume', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const retainer = await prisma.retainer.findFirst({
      where: { id, organizationId: orgId },
      include: { company: { select: { id: true, name: true, status: true, archivedAt: true } } },
    });
    if (!retainer) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }
    if (retainer.status !== RetainerStatus.STOPPED) {
      res.status(409).json({ success: false, error: 'This retainer is already running.' });
      return;
    }
    if (retainer.company.archivedAt) {
      res.status(409).json({
        success: false,
        error: `${retainer.company.name} has been removed. Make the company active again first.`,
      });
      return;
    }
    // One live retainer per client, as when starting one.
    const running = await prisma.retainer.findFirst({
      where: { companyId: retainer.companyId, organizationId: orgId, status: RetainerStatus.ACTIVE },
      select: { id: true },
    });
    if (running) {
      res.status(409).json({
        success: false,
        error: `${retainer.company.name} already has an active retainer. End that one before resuming this.`,
      });
      return;
    }

    const thisMonth = monthKey(new Date());
    const started = monthKey(retainer.startDate) <= thisMonth;
    const card = started
      ? await prisma.monthCard.findUnique({ where: { retainerId_month: { retainerId: id, month: thisMonth } } })
      : null;

    const resumed = await prisma.$transaction(async (tx) => {
      const updated = await tx.retainer.update({
        where: { id },
        data: { status: RetainerStatus.ACTIVE, stoppedAt: null, stopReason: null },
      });
      const opened =
        started && !card
          ? await tx.monthCard.create({
              data: { retainerId: id, month: thisMonth, revenue: retainer.monthlyValue, status: 'OPEN' },
            })
          : null;
      // A month opened on resuming keeps the retainer's promise too.
      if (opened) await snapshotDeliverables(tx, opened.id, id);
      const becameClient = retainer.company.status !== CompanyStatus.CLIENT;
      if (becameClient) {
        await tx.company.update({ where: { id: retainer.companyId }, data: { status: CompanyStatus.CLIENT } });
      }
      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Retainer',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'retainer_resumed',
          payload: {
            companyName: retainer.company.name,
            // Why it had stopped, kept with the row that undid it.
            stoppedFor: retainer.stopReason,
            ...(opened ? { monthOpened: thisMonth } : {}),
            ...(becameClient ? { companyStatusFrom: retainer.company.status, companyStatusTo: CompanyStatus.CLIENT } : {}),
          },
        },
      });
      return { updated, opened };
    });

    res.json({
      success: true,
      retainer: resumed.updated,
      // Said back, so the screen can tell somebody this month's card is closed.
      monthOpened: resumed.opened ? thisMonth : null,
      thisMonthClosed: Boolean(card && card.status === 'CLOSED'),
    });
  } catch (error) {
    next(error);
  }
});

// ── 6. Edit a Retainer ──────────────────────────────────────────────────────
//
// A retainer could be started and stopped but never corrected, so a rate
// agreed at ₹50,000 and typed as ₹5,000 was permanent — and it is the number
// MRR, the forecast and every month card are built from.
//
// Two things are deliberately not editable here:
//
//   · `companyId`, for the same reason a proposal cannot be moved — the
//     one-live-retainer-per-client rule and every figure already recorded
//     against this client are built on it. Stop it and start the right one.
//   · `renewalDate`, because it is derived (§8): startDate + termMonths, the
//     same formula the create route uses. Accepting it here would make two
//     writers for one value, and the one that skipped the formula would win.
//
// `status` is not here either — POST /:id/stop is how a retainer ends, and it
// has real work to do (closing or removing the open month card) that a status
// write would skip.

const retainerEditSchema = z
  .object({
    monthlyValue: z.number().positive('Monthly value must be positive').optional(),
    /**
     * The GST rate charged on this. Kept BESIDE the value, never folded into it:
     * the value is revenue, and GST charged to a client is collected for the
     * government. Null is "not said", which is not the same as 0%.
     */
    gstPercent: z.number().min(0, 'GST cannot be negative').max(100, 'GST is a percentage, 100 at most').optional().nullable(),
    billing: z.nativeEnum(RetainerBilling).optional(),
    startDate: z.string().min(1).optional(),
    termMonths: z.number().int().positive().nullable().optional(),
    ownerId: z.string().min(1).optional(),
    /*
     * What a new rate does to the month you are part way through.
     *
     * A month card snapshots `revenue` when it is opened, so a rate change is
     * otherwise invisible until the next roll — and the current month would be
     * invoiced at the old rate with nothing saying so. Defaulting to true
     * treats a re-rate as effective now, which is the usual case; send false
     * when it starts next month. Either way the response says how many cards
     * moved, and a card that is closed or already invoiced is never touched.
     */
    repriceOpenMonth: z.boolean().optional().default(true),
  })
  .refine(
    (v) =>
      v.monthlyValue !== undefined ||
      // A rate on its own is a real edit — the form sends only what changed,
      // so without this, correcting the GST alone was refused as "Nothing to
      // change".
      v.gstPercent !== undefined ||
      v.billing !== undefined ||
      v.startDate !== undefined ||
      v.termMonths !== undefined ||
      v.ownerId !== undefined,
    { message: 'Nothing to change' },
  );

retainersRouter.patch('/:id', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = retainerEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const { monthlyValue, gstPercent, billing, startDate, termMonths, ownerId, repriceOpenMonth } = parsed.data;

    const existing = await prisma.retainer.findFirst({
      where: { id, organizationId: orgId },
      include: { company: { select: { name: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Retainer not found' });
      return;
    }

    // A stopped retainer's months are closed and its figures have settled into
    // MRR history and the forecast. Editing it would move numbers for months
    // that are already reported.
    if (existing.status !== RetainerStatus.ACTIVE) {
      res.status(400).json({
        success: false,
        error: 'This retainer has been stopped. Resume it first to change it.',
      });
      return;
    }

    if (ownerId !== undefined && ownerId !== existing.ownerId) {
      const owner = await prisma.user.findFirst({
        where: { id: ownerId, organizationId: orgId, active: true },
        select: { id: true },
      });
      if (!owner) {
        res.status(404).json({ success: false, error: 'That person is not on the team' });
        return;
      }
    }

    const nextStart = startDate !== undefined ? new Date(startDate) : existing.startDate;
    if (startDate !== undefined && Number.isNaN(nextStart.getTime())) {
      res.status(400).json({ success: false, error: 'Start date is not a real date' });
      return;
    }

    /*
     * Moving the start forward, past months that already have cards.
     *
     * This used to refuse outright the moment any card predated the new start,
     * which left no way out of the commonest mistake there is here: entering a
     * retainer with today's date when it begins next month. Creating it opens
     * this month's card at the full fee, the edit form is then the obvious
     * place to fix the date, and the edit form said no — so the only remaining
     * option was to stop the retainer and build it again.
     *
     * The refusal was aimed at the right thing and drawn in the wrong place.
     * What must not be disowned is a month that has been WORKED. A card the
     * roll opened with nothing against it — no tasks, no costs, no invoice — is
     * the same empty card the stop route already deletes, for the same reason
     * written there: leaving it behind would bill for a month that never
     * happened.
     *
     * So: worked months still refuse, and they say which. Empty ones are
     * removed with the change, inside the same transaction.
     */
    let cardsToDrop: string[] = [];
    if (startDate !== undefined) {
      const before = await prisma.monthCard.findMany({
        where: { retainerId: id, month: { lt: monthKey(nextStart) } },
        orderBy: { month: 'asc' },
        include: { _count: { select: { tasks: true, costs: true, allocations: true } } },
      });

      // A proforma sent for the month is a document the client holds.
      const billed = await monthsWithProforma(before.map((c) => c.id));
      const worked = before.filter(
        (c) =>
          c._count.tasks > 0 || c._count.costs > 0 || c._count.allocations > 0 || c.invoiceId !== null || billed.has(c.id),
      );
      if (worked.length > 0) {
        res.status(400).json({
          success: false,
          error:
            `${worked.map((c) => c.month).join(', ')} ${worked.length === 1 ? 'has' : 'have'} work against ` +
            `${worked.length === 1 ? 'it' : 'them'} (tasks, costs, a proforma or an invoice), so the start date cannot move past ` +
            `${worked.length === 1 ? 'that month' : 'those months'}.`,
        });
        return;
      }

      cardsToDrop = before.map((c) => c.id);
    }

    // Derived, never accepted: same formula as the create route.
    const nextTerm = termMonths !== undefined ? termMonths : existing.termMonths;
    const nextRenewal =
      nextTerm && nextTerm > 0
        ? new Date(nextStart.getFullYear(), nextStart.getMonth() + nextTerm, nextStart.getDate())
        : null;

    const rateChanged = monthlyValue !== undefined && Number(existing.monthlyValue) !== monthlyValue;
    const startChanged = startDate !== undefined && nextStart.getTime() !== existing.startDate.getTime();
    const termChanged = termMonths !== undefined && (termMonths ?? null) !== (existing.termMonths ?? null);
    const ownerChanged = ownerId !== undefined && ownerId !== existing.ownerId;
    // A rate change is a real change — it moves what the client is billed —
    // so it counts toward "something was edited", and a save that resends the
    // same rate still writes nothing.
    const gstChanged =
      gstPercent !== undefined &&
      (gstPercent ?? null) !== (existing.gstPercent == null ? null : Number(existing.gstPercent));

    // Resending what is already there writes nothing — no row, no month-card
    // reprice, and no "edited" line in the client's activity feed for a save
    // that changed no figure.
    const billingChanged = billing !== undefined && billing !== existing.billing;

    if (!rateChanged && !startChanged && !termChanged && !ownerChanged && !gstChanged && !billingChanged) {
      const { company: _company, ...unchanged } = existing;
      res.json({ success: true, retainer: unchanged, repricedCards: 0 });
      return;
    }

    const { retainer, repricedCards } = await prisma.$transaction(async (tx) => {
      const updated = await tx.retainer.update({
        where: { id },
        data: {
          ...(rateChanged ? { monthlyValue } : {}),
          ...(gstChanged ? { gstPercent: gstPercent ?? null } : {}),
          ...(billingChanged ? { billing } : {}),
          ...(startChanged ? { startDate: nextStart } : {}),
          ...(termChanged ? { termMonths } : {}),
          ...(startChanged || termChanged ? { renewalDate: nextRenewal } : {}),
          ...(ownerChanged ? { ownerId } : {}),
        },
      });

      // The empty months the new start date says never began. Nothing is on
      // them — the check above refused if anything was — so this removes the
      // revenue they were counting and nothing else.
      if (cardsToDrop.length > 0) {
        await tx.monthCard.deleteMany({ where: { id: { in: cardsToDrop } } });
      }

      let count = 0;
      if (rateChanged && repriceOpenMonth) {
        // Open and not yet invoiced only. A closed month has been worked and a
        // billed one has gone to the client; both are records, not intentions.
        const result = await tx.monthCard.updateMany({
          where: { retainerId: id, status: 'OPEN', invoiceId: null },
          data: { revenue: monthlyValue },
        });
        count = result.count;
      }

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Retainer',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'retainer_edited',
          payload: {
            companyName: existing.company.name,
            ...(rateChanged
              ? { monthlyValueFrom: Number(existing.monthlyValue), monthlyValueTo: monthlyValue, repricedCards: count }
              : {}),
            ...(startChanged
              ? {
                  startDateFrom: existing.startDate.toISOString().slice(0, 10),
                  startDateTo: nextStart.toISOString().slice(0, 10),
                  // Named, because a month disappearing off a client is exactly
                  // the kind of thing somebody asks about later.
                  ...(cardsToDrop.length > 0 ? { emptyMonthsRemoved: cardsToDrop.length } : {}),
                }
              : {}),
            ...(termChanged ? { termMonthsFrom: existing.termMonths, termMonthsTo: termMonths } : {}),
            ...(ownerChanged ? { ownerFrom: existing.ownerId, ownerTo: ownerId } : {}),
            ...(billingChanged ? { changed: { billing: { from: existing.billing, to: billing } } } : {}),
          },
        },
      });

      return { retainer: updated, repricedCards: count };
    });

    /*
     * A proforma already out at the old fee (Money Plan 2, decision 13).
     *
     * Repricing moved the month's fee, and said nothing about the proforma the
     * client is holding for that month — so it was invoiced, or paid, at a fee
     * that no longer stood. Named here, with the month, so the screen can offer
     * to cancel it and raise the right one. Never changed silently.
     */
    let staleProformas: { id: string; number: string; amount: number; month: string; monthCardId: string }[] = [];
    if (rateChanged) {
      const openCards = await prisma.monthCard.findMany({
        where: { retainerId: id, status: 'OPEN', invoiceId: null },
        select: { id: true, month: true },
      });
      const live = openCards.length
        ? await prisma.proforma.findMany({
            where: {
              organizationId: orgId,
              sourceType: 'MONTH_CARD',
              sourceId: { in: openCards.map((c) => c.id) },
              status: 'UNPAID',
              invoiceId: null,
            },
            select: { id: true, number: true, amount: true, sourceId: true },
          })
        : [];
      staleProformas = live
        .filter((pf) => Math.round(Number(pf.amount) * 100) !== Math.round(Number(monthlyValue) * 100))
        .map((pf) => ({
          id: pf.id,
          number: pf.number,
          amount: Number(pf.amount),
          monthCardId: pf.sourceId,
          month: openCards.find((c) => c.id === pf.sourceId)?.month ?? '',
        }));
    }

    res.json({ success: true, retainer, repricedCards, emptyMonthsRemoved: cardsToDrop.length, staleProformas });
  } catch (error) {
    next(error);
  }
});
