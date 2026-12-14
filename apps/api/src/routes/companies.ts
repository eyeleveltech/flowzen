import { Router, type NextFunction, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { resolveTaskDepartment } from '../services/departmentMembership.js';
import { personOut } from '../services/taskPeople.js';
import { maskInvoiceFigures, maskPaymentFigures } from '../utils/invoiceFigures.js';
import { moneyClock, orgToday } from '../utils/moneyDates.js';
import { invoiceState } from '../utils/invoiceState.js';
import { changesBetween } from '../utils/activityDiff.js';
import { canReadActivityType, stripMoney } from '../utils/activityAccess.js';
import { canSeeDealValues, maskDealValues } from '../utils/dealValues.js';
import { emitToOrganization } from '../sse.js';
import { authenticate, requireManagement, requirePermission, type AuthRequest, hasPermission } from '../middleware/auth.js';
import { CompanyStatus, PersonRole, Prisma, TaskWorkType, TaskStatus } from '@prisma/client';
import { DEFAULT_INDUSTRY, DEFAULT_LEAD_SOURCE } from '@flowzen/shared';
import { checkForDuplicates, checkForImport } from '../services/duplicateCheck.js';
import { FOLLOW_UP_TASK_TYPE } from '../services/followUpTask.js';
import { resolveState } from '../services/documentModel.js';
import { parsePagination } from '../utils/query.js';
import { toCsv, parseCsv } from '../utils/csv.js';
import { matchEnumValue, resolveIndustry, resolveLeadSource, industrySchema, leadSourceSchema } from '../utils/enums.js';
import { sendCsv } from '../utils/csvResponse.js';
import { withRepeatNext } from '../services/taskRepeat.js';
import { codeWord, listWord, COMPANY_STATUS_WORD } from '../utils/codeWords.js';

export const companiesRouter = Router();

// Apply auth to all company routes
companiesRouter.use(authenticate);

// ── 1. List Companies with Tabs & Filters ───────────────────────────────────

companiesRouter.get('/', requirePermission('company.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const { status, vertical, ownerId, search } = req.query;
    const orgId = req.user!.organizationId;
    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    // A CSV export means "everything matching the filter", not one page —
    // the brief's own performance ceiling (300ms at 10,000 rows) is the
    // natural bound to use instead of the normal page size.
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    /**
     * `where` narrows the ROWS. `facetWhere` is the same thing without the
     * status filter, because the tab counts sit above the rows and have to
     * describe what each tab WOULD show — a count taken from the filtered rows
     * says every other tab is empty.
     */
    /*
     * Archived companies are gone from every list and every count.
     *
     * `archivedAt` has been on the model since the beginning and search already
     * filtered on it, but nothing set it — so this filter is what makes removing
     * a company mean anything. The duplicate checks further down deliberately do
     * NOT filter: an archived row keeps its name, and the unique index still
     * applies, so a check that ignored them would pass and the insert would fail.
     */
    const where: any = { organizationId: orgId, archivedAt: null };
    const facetWhere: any = { organizationId: orgId, archivedAt: null };

    if (status && typeof status === 'string' && ['PROSPECT', 'CLIENT', 'PAST'].includes(status.toUpperCase())) {
      where.status = status.toUpperCase() as CompanyStatus;
    }

    if (vertical && typeof vertical === 'string') {
      where.vertical = vertical;
      facetWhere.vertical = vertical;
    }

    if (ownerId && typeof ownerId === 'string') {
      where.ownerId = ownerId;
      facetWhere.ownerId = ownerId;
    }

    if (search && typeof search === 'string' && search.trim()) {
      where.name = { contains: search.trim(), mode: 'insensitive' };
      facetWhere.name = { contains: search.trim(), mode: 'insensitive' };
    }

    const [companies, total] = await Promise.all([
      prisma.company.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take,
        include: {
          owner: { select: { id: true, name: true, email: true } },
          people: { where: { active: true } },
          retainers: {
            where: { status: 'ACTIVE' },
            select: { id: true, monthlyValue: true, startDate: true, renewalDate: true, status: true },
          },
          projects: {
            // Live AND not thrown away. Status alone let a deleted project go
            // on counting as live work against the client in the list.
            where: { status: 'LIVE', deletedAt: null },
            select: { id: true, name: true, quotedValue: true, status: true },
          },
          proposals: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'desc' },
            take: 1,
            include: {
              versions: { orderBy: { n: 'desc' }, take: 1 },
            },
          },
        },
      }),
      prisma.company.count({ where }),
    ]);

    const formatted = companies.map((c) => {
      let attentionSentence: string | null = null;

      if (c.status === 'PROSPECT') {
        const latestProp = c.proposals[0];
        if (latestProp) {
          const v = latestProp.versions[0];
          attentionSentence = `Proposal ${v ? `v${v.n}` : ''} in ${latestProp.stage.toLowerCase().replace('_', ' ')}`;
        } else {
          attentionSentence = 'Newly added prospect; no proposal sent yet.';
        }
      } else if (c.status === 'CLIENT') {
        const activeRet = c.retainers[0];
        if (activeRet && activeRet.renewalDate) {
          const daysToRenewal = Math.ceil((new Date(activeRet.renewalDate).getTime() - Date.now()) / (1000 * 3600 * 24));
          if (daysToRenewal <= 45) {
            attentionSentence = `Retainer renewal approaching in ${daysToRenewal} days.`;
          } else if (canSeeFigures) {
            attentionSentence = `Active retainer (₹${Number(activeRet.monthlyValue).toLocaleString('en-IN')}/mo).`;
          } else {
            attentionSentence = 'Active retainer.';
          }
        } else if (c.projects.length > 0) {
          // It counted projects and then said "milestone", and never agreed
          // with its own number: two projects read "2 live project milestone".
          attentionSentence =
            c.projects.length === 1 ? '1 live project.' : `${c.projects.length} live projects.`;
        }
      } else if (c.status === 'PAST') {
        attentionSentence = c.lostReason ? `Concluded: ${c.lostReason}` : 'Past relationship.';
      }

      const activeRetainer = c.retainers[0]
        ? { ...c.retainers[0], monthlyValue: canSeeFigures ? c.retainers[0].monthlyValue : null }
        : null;

      return {
        id: c.id,
        name: c.name,
        vertical: c.vertical,
        source: c.source,
        city: c.city,
        website: c.website,
        gstin: c.gstin,
        status: c.status,
        owner: c.owner,
        peopleCount: c.people.length,
        primaryContact: c.people[0] || null,
        activeRetainer,
        liveProjectsCount: c.projects.length,
        attentionSentence,
        updatedAt: c.updatedAt,
      };
    });

    if (wantsCsv) {
      const csv = toCsv(formatted, [
        { label: 'Name', value: (c) => c.name },
        { label: 'Industry', value: (c) => listWord(c.vertical) },
        { label: 'Source', value: (c) => listWord(c.source) },
        { label: 'City', value: (c) => c.city },
        { label: 'Status', value: (c) => codeWord(c.status, COMPANY_STATUS_WORD) },
        { label: 'Owner', value: (c) => c.owner?.name },
        { label: 'People', value: (c) => c.peopleCount },
        { label: 'Active retainer/mo', value: (c) => (c.activeRetainer?.monthlyValue != null ? Number(c.activeRetainer.monthlyValue) : '') },
        { label: 'Live projects', value: (c) => c.liveProjectsCount },
        { label: 'Attention', value: (c) => c.attentionSentence ?? '' },
        { label: 'Updated', value: (c) => c.updatedAt.toISOString().slice(0, 10) },
      ]);
      sendCsv(res, `companies-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    /**
     * The two things on this screen that must NOT move when a tab is clicked.
     *
     * ── What this is fixing ─────────────────────────────────────────────────
     *
     * Every figure on /companies was computed in the browser from the rows
     * this endpoint had just returned — and this endpoint filters. So opening
     * the Client tab left the page holding only clients, and it then reported
     * "Prospect 0", "Past 0", "All 10" and a Prospects tile of 0, on an
     * organisation with 8 prospects. The tabs said they were empty and were
     * still the only way to see the records they claimed not to have.
     *
     * The Contracted Monthly tile was the dangerous one: it fell to ₹0, which
     * is a WRONG NUMBER rather than an absent one — the same mistake the page
     * already guards against for a caller who may not see figures.
     *
     * ── The two shapes ──────────────────────────────────────────────────────
     *
     * `counts` are FACETS. They follow the search (searching narrows what each
     * tab would show) and ignore the status filter (that is the thing being
     * chosen). They label the tabs.
     *
     * `summary` is the state of the business — every client, every prospect,
     * the whole contracted monthly — and follows nothing at all. It is the top
     * strip, and the top strip does not change because somebody is looking at
     * one tab.
     */
    const [facets, orgTotals, retainerTotals, outreachCount] = await Promise.all([
      prisma.company.groupBy({ by: ['status'], where: facetWhere, _count: true }),
      prisma.company.groupBy({ by: ['status'], where: { organizationId: orgId, archivedAt: null }, _count: true }),
      prisma.retainer.aggregate({
        where: { organizationId: orgId, status: 'ACTIVE' },
        _sum: { monthlyValue: true },
        _count: true,
      }),
      // Only the ones NOT yet promoted. An entry that has become a company is
      // in this list, not kept out of it — which is what the tile's own note
      // says — and /outreach hides promoted rows for exactly that reason. The
      // unfiltered count made the two screens disagree, 7 against 5.
      // Removed leads are not in the outreach list, so they are not in its count.
      prisma.outreachEntry.count({ where: { organizationId: orgId, promotedCompanyId: null, deletedAt: null } }),
    ]);

    const tally = (rows: { status: CompanyStatus; _count: number }[]) => {
      const out = { CLIENT: 0, PROSPECT: 0, PAST: 0, ALL: 0 };
      for (const r of rows) {
        out[r.status] = r._count;
        out.ALL += r._count;
      }
      return out;
    };

    const counts = tally(facets as any);
    const org = tally(orgTotals as any);

    // Compute attention sentences and format response
    res.json({
      success: true,
      companies: formatted,
      counts,
      summary: {
        clients: org.CLIENT,
        prospects: org.PROSPECT,
        past: org.PAST,
        total: org.ALL,
        retainerCount: retainerTotals._count,
        // Null, never 0, without `money.figures` — the absence of permission
        // to know a figure is not the figure being zero.
        contractedMonthly: canSeeFigures ? Number(retainerTotals._sum.monthlyValue ?? 0) : null,
        // Was hardcoded to 380 in the page. There are 7.
        outreachCount,
      },
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    next(error);
  }
});

// ── 2. Get 4-Tab Company Cockpit Detail ─────────────────────────────────────

companiesRouter.get('/:id', requirePermission('company.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const canSeeFinancials = hasPermission(req.user!, 'money.figures');

    const company = await prisma.company.findFirst({
      where: { id, organizationId: orgId },
      include: {
        owner: { select: { id: true, name: true, email: true, department: { select: { name: true } } } },
        // A removed contact (DELETE /:id/people/:personId) leaves the page.
        people: { where: { active: true }, orderBy: { createdAt: 'asc' } },
        proposals: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          include: {
            owner: { select: { id: true, name: true } },
            wonVersion: true,
            versions: { orderBy: { n: 'desc' } },
          },
        },
        proformas: {
          orderBy: { createdAt: 'desc' },
        },
        retainers: {
          orderBy: { createdAt: 'desc' },
          include: {
            monthCards: {
              orderBy: { month: 'desc' },
              include: { invoice: true },
            },
            /*
             * The pieces of work inside the retainer.
             *
             * A retainer task carries two facts — which month it is billed in,
             * and what it is FOR — and only the first was on this payload. So
             * every form that builds its job picker from a company (Assign
             * task, My Work) could offer the month and nothing else, and each
             * task they created fell into the retainer's default project
             * whichever campaign it actually belonged to.
             *
             * Default first, because it is the one most work belongs to.
             */
            projects: {
              where: { status: 'ACTIVE' },
              orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
              select: { id: true, name: true, status: true, isDefault: true },
            },
          },
        },
        projects: {
          // `deletedAt` was not filtered here, so a deleted project kept
          // appearing on the client's Work tab — with its milestones, its
          // invoices and its value — and there was no way to get rid of it.
          // Trash is at Settings; this is the client's record of live work.
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          include: {
            milestones: { orderBy: { order: 'asc' } },
            invoices: true,
          },
        },
        invoices: {
          orderBy: { raisedAt: 'desc' },
          include: { payments: true },
        },
        /*
         * What is outstanding against this client that is not work FOR them.
         *
         * Chasing, mostly — scheduled by hand, written when a meeting is
         * logged, or raised by the scanner when a proposal goes quiet. All
         * three existed already and none of them was visible here.
         *
         * Cancelled ones are dropped; done ones are kept, because "we called
         * them on the 4th" is the answer to "has anybody spoken to them".
         */
        tasks: {
          where: { deletedAt: null, status: { not: 'CANCELLED' } },
          orderBy: [{ status: 'asc' }, { dueDate: 'asc' }],
          take: 20,
          select: {
            id: true,
            title: true,
            status: true,
            dueDate: true,
            dueTime: true,
            completedAt: true,
            notes: true,
            assignee: { select: { id: true, name: true } },
            // The small repeat mark, and the drawer's "Next copy".
            repeat: { select: { id: true, frequency: true, weekday: true, dayOfMonth: true, stoppedAt: true, stoppedReason: true } },
          },
        },
      },
    });

    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    /*
     * The company's history — including what happened to its records.
     *
     * This asked for rows whose `entityId` is the company, and nothing else
     * logs against a company. Winning a deal, adding a version, marking one
     * lost, starting a retainer, raising an invoice: every one of those is
     * written against the proposal, retainer or invoice it happened to, so the
     * Activity tab on a client showed "created" and a rename, while four real
     * events sat in the table invisible. Carlton Wellness: 1 row shown, 4
     * hidden.
     *
     * Each type is included only for somebody allowed to read that type's
     * history elsewhere — the same map `/activities` enforces — so this does
     * not become the back way into the pipeline for an accounts desk that
     * cannot open the board.
     */
    const companyProposals = await prisma.proposal.findMany({
      // Deleted ones too: "X deleted the proposal" is exactly the kind of thing
      // an audit trail exists for, and the include above drops them.
      // `deletedAt: undefined` is how a query opts out of the soft-delete
      // default — see lib/prisma.ts. It is not a no-op.
      where: { organizationId: orgId, companyId: id, deletedAt: undefined },
      select: { id: true },
    });

    /*
     * And the same for projects, for the same reason.
     *
     * The `projects` include is filtered to live work, because that is what the
     * Work tab is. Building the activity scope from it meant a deleted
     * project's whole history went with it — including the "deleted" row that
     * says why it went. The one event somebody would come to this tab looking
     * for was the one it could no longer show.
     */
    const companyProjects = await prisma.project.findMany({
      // Deleted ones too, for the same reason as the proposals above: the row
      // that says why a project went is the one somebody comes here to find.
      where: { organizationId: orgId, companyId: id, deletedAt: undefined },
      select: { id: true },
    });

    /*
     * The lead this company was promoted from, and its history.
     *
     * Every call, note and status change logged while it was a lead sits on
     * the outreach entry, and the outreach list hides an entry once it is
     * promoted — so the moment a lead became a company, everything said to
     * them before that vanished from every screen. The client's page is where
     * somebody picking the account up looks, so that is where it is now.
     */
    const lead = await prisma.outreachEntry.findFirst({
      where: { organizationId: orgId, promotedCompanyId: id },
      select: {
        id: true,
        remarks: true,
        importedAt: true,
        lastTouchedAt: true,
        contactPersonName: true,
        owner: { select: { id: true, name: true } },
      },
    });

    const scopes: { type: string; ids: string[] }[] = [
      { type: 'OutreachEntry', ids: lead ? [lead.id] : [] },
      { type: 'Proposal', ids: companyProposals.map((x) => x.id) },
      { type: 'Proforma', ids: company.proformas.map((x) => x.id) },
      { type: 'Project', ids: companyProjects.map((x) => x.id) },
      { type: 'Retainer', ids: company.retainers.map((x) => x.id) },
      { type: 'MonthCard', ids: company.retainers.flatMap((r) => r.monthCards.map((m) => m.id)) },
      { type: 'Invoice', ids: company.invoices.map((x) => x.id) },
    ];

    const rows = await prisma.activity.findMany({
      where: {
        organizationId: orgId,
        OR: [
          { entityId: id },
          ...scopes
            .filter((s) => s.ids.length > 0 && canReadActivityType(req, s.type))
            .map((s) => ({ entityType: s.type, entityId: { in: s.ids } })),
        ],
      },
      orderBy: { at: 'desc' },
      // Higher than the old 25 because the trail now spans the whole client
      // rather than the company row alone.
      take: 60,
      include: { actor: { select: { id: true, name: true } } },
    });

    /*
     * And the figures come out for anybody without `money.figures`.
     *
     * The old query returned payloads untouched to anyone holding
     * `company.read` — which BD holds — and a won proposal's payload carries
     * its value. `/activities` has stripped these since it was written; this
     * endpoint never did, and now that it returns invoice and proposal history
     * it would be the wider hole of the two.
     */
    const activities = canSeeFinancials
      ? rows
      : rows.map((a) => ({ ...a, payload: stripMoney(a.payload) }));

    // Strip sensitive financials if user lacks money.figures. This used to
    // stop at invoices/payments — retainer.monthlyValue, project.quotedValue/
    // estimatedCost, proforma.amount and milestone.amount all spread through
    // `...company` unmasked, which is the same leak already closed on
    // /retainers and /projects: company.read (which BD holds, without
    // money.figures) is operational visibility, not a right to see a figure.
    // Every figure on an invoice row, not just `amount` — its GST and printed
    // totals are the same money in other words.
    // The badge, worked out here as on /money — same rule, same clock (decision 6).
    const today = orgToday((await moneyClock(orgId)).timezone);
    const sanitizedInvoices = company.invoices.map((inv) => ({
      ...maskInvoiceFigures(inv, canSeeFinancials),
      ...invoiceState(inv, today),
      payments: inv.payments.map((p) => maskPaymentFigures(p, canSeeFinancials)),
    }));

    const sanitizedRetainers = company.retainers.map((r) => ({
      ...r,
      monthlyValue: canSeeFinancials ? r.monthlyValue : null,
      monthCards: r.monthCards.map((m) => ({
        ...m,
        revenue: canSeeFinancials ? m.revenue : null,
        invoice: m.invoice ? maskInvoiceFigures(m.invoice, canSeeFinancials) : null,
      })),
    }));

    const sanitizedProjects = company.projects.map((p) => ({
      ...p,
      quotedValue: canSeeFinancials ? p.quotedValue : null,
      estimatedCost: canSeeFinancials ? p.estimatedCost : null,
      milestones: p.milestones.map((m) => ({ ...m, amount: canSeeFinancials ? m.amount : null })),
      invoices: p.invoices.map((inv) => maskInvoiceFigures(inv, canSeeFinancials)),
    }));

    // Every figure, not only `amount`: subtotal, the GST lines, the total and
    // the amount in words all said the same number.
    const sanitizedProformas = company.proformas.map((pf) => maskInvoiceFigures(pf, canSeeFinancials));

    res.json({
      success: true,
      company: {
        ...company,
        owner: personOut(company.owner),
        tasks: await withRepeatNext(orgId, company.tasks),
        invoices: sanitizedInvoices,
        retainers: sanitizedRetainers,
        projects: sanitizedProjects,
        proformas: sanitizedProformas,
        // What each deal is worth: Management's (utils/dealValues.ts).
        proposals: company.proposals.map((p) => maskDealValues(p, canSeeDealValues(req.user!))),
        activities,
        lead,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── 2. Check Duplicate ────────────────────────────────────────────────────────

companiesRouter.post('/check-duplicate', requirePermission('company.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const { name, email, phone } = req.body;
    if (typeof name !== 'string') {
      res.status(400).json({ error: 'Name is required' });
      return;
    }

    const orgId = req.user!.organizationId;

    // We only need the primary contact's email/phone to check against.
    // However, the `ExistingCompany` type expects `email` and `phone` at the top level.
    const existing = await prisma.company.findMany({
      where: { organizationId: orgId },
      select: { 
        id: true, 
        name: true,
        // Every contact, not the first: a client's second contact's email on a
        // "new" company is still the same client.
        people: { select: { email: true, phone: true } },
      }
    });

    const mappedExisting = existing.flatMap((c) =>
        (c.people.length ? c.people : [{ email: null, phone: null }]).map((pp) => ({
          id: c.id,
          name: c.name,
          email: pp.email || null,
          phone: pp.phone || null,
        })),
      );

    const verdict = checkForDuplicates({ name, email, phone }, mappedExisting);
    // `canForce` is part of the contract the client reads — a near-name clash
    // can be overridden, an exact phone or email cannot. Create says the same.
    res.json({ ...verdict, canForce: verdict.action === 'WARN' });
  } catch (error) {
    next(error);
  }
});

// ── 2b. Bulk import from a CSV ──────────────────────────────────────────────
//
// The "Import companies" button and its whole dry-run preview have been in the
// app for months with nothing behind them — `checkForImport` was written for
// exactly this and never called from anywhere, so every "Check the file" 404'd.
//
// The rule is duplicateCheck.ts's, softened for a file (§3.12): an exact email
// or phone match is never imported, however hard you press; a merely SIMILAR
// name is flagged and the person can wave it through with `force`. Nothing is
// written on a dry run.

interface CompanyImportRow {
  row: number;
  name: string;
  action: 'CREATED' | 'SKIPPED' | 'WOULD_CREATE' | 'INVALID';
  reason?: string;
  companyId?: string;
  matches?: { id: string; name: string; reason: string }[];
}

/** A spreadsheet writes "acme.in"; the column wants a URL. */
const asUrl = (raw: string | undefined): string | null => {
  const v = raw?.trim();
  if (!v) return null;
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
};

/**
 * What the importer reads, as one list.
 *
 * The rules used to exist only as `row.x || row.y` expressions scattered
 * through the loop below, which meant the screen had to describe them from
 * memory — and a column the importer quietly ignores looks identical to one it
 * read, because a silent fallback is not an error. So the template, the on-screen
 * rules and the parser all come from here.
 *
 * `accepts` is every spelling the parser answers to; the first is the one the
 * template uses. Headers are matched with punctuation and case stripped, so
 * "Company Name", "company_name" and "COMPANY NAME" are the same column.
 */
export const IMPORT_COLUMNS = [
  { accepts: ['name', 'company', 'companyname'], required: true,
    note: 'The only column that must have a value. A row without one is reported as invalid.' },
  { accepts: ['status'], required: false,
    note: 'Prospect (default), Client for somebody you already work with, or Past client. A Client or Past client row is recorded as a migration, never as a won deal.' },
  { accepts: ['city'], required: false,
    note: 'Defaults to Chennai if left blank, so fill it in rather than letting it.' },
  { accepts: ['industry', 'vertical'], required: false,
    note: 'One of the industries on the lead form, written out: Technology & SaaS, Healthcare & Wellness, Real Estate & Infrastructure, E-commerce & D2C… Short words work too (SaaS, D2C, hotel, clinic, fintech). Anything unrecognised becomes Corporate & B2B.' },
  { accepts: ['source'], required: false,
    note: 'One of the lead form\'s sources: Cold Outreach (default), Referrals, Website / Inbound, Outsource, Networking & Events, LinkedIn, Social Media, Paid Ads, Google / SEO, Justdial, Email Marketing, Existing Clients, Founder / Personal Network or Word of Mouth. Short words work too (referral, inbound, partner).' },
  { accepts: ['contactname', 'contact'], required: false,
    note: 'The person at the company. With an email or phone, this becomes their first contact.' },
  { accepts: ['email'], required: false,
    note: 'An email that already exists on another company means the same customer. That row is never imported, whatever you tick.' },
  { accepts: ['phone', 'mobile', 'contactnumber'], required: false,
    note: 'Same rule as email: an exact match is never imported.' },
  { accepts: ['website'], required: false, note: 'With or without https://. It is added if missing.' },
  { accepts: ['gstin', 'gst'], required: false,
    note: 'Its first two digits set the place of supply, so an imported client is billable without retyping the state.' },
  { accepts: ['address'], required: false,
    note: 'Joined with city, state and pincode into the billing address.' },
  { accepts: ['state'], required: false, note: 'Part of the billing address.' },
  { accepts: ['pincode', 'zip'], required: false, note: 'Part of the billing address.' },
] as const;

/**
 * The same rules, for the screen to show before somebody picks a file.
 *
 * The modal used to carry its own hand-written list of columns, which had
 * already drifted — it promised `country` and `zip` and said nothing about
 * `status`. A list the server does not own is a list that describes the
 * importer as it was when somebody last remembered to edit it.
 */
companiesRouter.get(
  '/import/rules',
  requirePermission('company.write'),
  (_req: AuthRequest, res: Response) => {
    res.json({
      success: true,
      rules: IMPORT_COLUMNS.map((c) => ({
        column: c.accepts[0],
        also: c.accepts.slice(1),
        required: c.required,
        note: c.note,
      })),
    });
  },
);

/**
 * A file to start from, and the rules written down next to the columns.
 *
 * Offered because the alternative is guessing: the importer accepts thirteen
 * columns under twenty-odd spellings and silently defaults three of them, and
 * none of that is discoverable from an empty file picker.
 */
companiesRouter.get(
  '/import/template',
  requirePermission('company.write'),
  (_req: AuthRequest, res: Response) => {
    const headers = IMPORT_COLUMNS.map((c) => c.accepts[0]);
    const example = [
      'Acme Interiors', 'Prospect', 'Chennai', 'Real Estate & Infrastructure', 'Referrals',
      'Priya Raman', 'priya@acmeinteriors.in', '9876543210',
      'acmeinteriors.in', '33AAAAA0000A1Z5', 'No. 4, Anna Salai', 'Tamil Nadu', '600002',
    ];
    const second = [
      'Bright Foods', 'Client', 'Coimbatore', 'E-commerce & D2C', 'Outsource',
      'Suresh Kumar', '', '', '', '', '', 'Tamil Nadu', '',
    ];

    /*
     * The rules ride along as commented rows rather than a second sheet or a
     * separate page, so they cannot be separated from the file they describe.
     * `parseCsv` skips a leading block of `#` lines, so re-uploading this
     * template unchanged imports the two example rows and nothing else.
     */
    const rules = [
      '# Flowzen company import template',
      '# Fill in one row per COMPANY, not per project or retainer.',
      '# Delete these # lines and the two example rows before importing.',
      '#',
      ...IMPORT_COLUMNS.map((c) => {
        const also = c.accepts.slice(1);
        return `# ${c.accepts[0]}${c.required ? ' (required)' : ''}: ${c.note}${
          also.length ? ` Also accepts: ${also.join(', ')}.` : ''
        }`;
      }),
      '#',
      '# Retainers, project values, fees and dates are NOT imported. Add those in the app.',
      '# Run a dry run first. It reports every row before anything is written.',
    ];

    /*
     * Written by hand rather than through `toCsv`, which takes column
     * descriptors over a row type and prepends a UTF-8 BOM — and the BOM has to
     * be the first bytes of the file, not buried after the rules, or Excel
     * reads the em dashes as mojibake.
     */
    const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const body = [headers, example, second].map((r) => r.map(cell).join(',')).join('\r\n');

    sendCsv(res, 'flowzen-company-import-template', `﻿${rules.join('\r\n')}\r\n${body}\r\n`);
  },
);

companiesRouter.post('/import', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const { csv, dryRun, force, ownerId } = req.body as {
      csv?: string; dryRun?: boolean; force?: boolean; ownerId?: string;
    };

    if (!csv || typeof csv !== 'string' || !csv.trim()) {
      res.status(400).json({ success: false, error: 'No file content received' });
      return;
    }

    const rows = parseCsv(csv);

    // The whole org's companies, each with its first contact — that pair is
    // what checkForImport compares against.
    const existingRaw = await prisma.company.findMany({
      where: { organizationId: orgId },
      select: {
        id: true,
        name: true,
        people: { select: { email: true, phone: true }, take: 1 },
      },
    });
    const existing = existingRaw.map((c) => ({
      id: c.id,
      name: c.name,
      email: c.people[0]?.email ?? null,
      phone: c.people[0]?.phone ?? null,
    }));

    /*
     * The names the database will not accept twice.
     *
     * `@@unique([organizationId, name])` means an exact repeat is impossible,
     * and the duplicate check below does not know that: it reports a repeated
     * name as a SIMILAR name, which `force` is allowed to wave through. Forcing
     * one then threw P2002 inside the transaction — an opaque 500, and because
     * it is one transaction, every other row in the file was rolled back with
     * it. Somebody re-importing a file to pick up a few new companies lost the
     * lot and was told "Something went wrong".
     *
     * Compared on the raw name rather than the normalised one, because the
     * index is on the raw string: "Acme Ltd" and "Acme" normalise alike but are
     * two perfectly legal rows, and force should still allow that.
     */
    const takenNames = new Set(existingRaw.map((c) => c.name));

    const results: CompanyImportRow[] = [];
    const toCreate: {
      rowIndex: number;
      name: string;
      vertical: string;
      source: string;
      city: string;
      website: string | null;
      gstin: string | null;
      billingAddress: string | null;
      status: CompanyStatus;
      contact: { name: string; email: string | null; phone: string | null } | null;
    }[] = [];

    rows.forEach((row, index) => {
      // The header is row 1, so the first data row is 2 — the number the
      // person is looking at in their spreadsheet.
      const rowNum = index + 2;
      const name = (row.name || row.companyname || row.company || '').trim();

      if (!name) {
        results.push({ row: rowNum, name: '', action: 'INVALID', reason: 'Missing a name' });
        return;
      }

      const email = (row.email || '').trim() || null;
      const phone = (row.phone || row.mobile || row.contactnumber || '').trim() || null;

      const { flagged, matches } = checkForImport({ name, email, phone }, existing);
      if (flagged) {
        const hard = matches.filter((m) => m.reason !== 'name');
        // An email or phone that already exists is the same customer, and no
        // checkbox overrides that. A similar name only might be.
        if (hard.length > 0) {
          results.push({
            row: rowNum,
            name,
            action: 'SKIPPED',
            reason: `Matches an existing ${hard[0].reason} on "${hard[0].name}"`,
            matches: hard,
          });
          return;
        }
        if (!force) {
          // The modal keys its "add these anyway" checkbox off this wording.
          results.push({
            row: rowNum,
            name,
            action: 'SKIPPED',
            reason: `A company with a similar name already exists: "${matches[0].name}"`,
            matches,
          });
          return;
        }
      }

      // An exact repeat is refused whatever `force` says, because the database
      // refuses it too — and finding that out inside the transaction costs
      // everybody else's rows.
      if (takenNames.has(name)) {
        results.push({
          row: rowNum,
          name,
          action: 'SKIPPED',
          reason: 'A company with exactly this name already exists',
        });
        return;
      }
      takenNames.add(name);

      // Unknown industries fall back rather than failing the row, matching what
      // the single Add Company form does with the same field.
      const vertical = resolveIndustry(row.industry || row.vertical);
      const source = resolveLeadSource(row.source);
      /*
       * Whether they are already a client, which the importer used to have no
       * way to say.
       *
       * Every row came in as a PROSPECT, so the first thing anybody importing a
       * real book of business had to do was open all of them and change it by
       * hand — and on the day you start using this, most of your companies ARE
       * clients. The Add Company form has had this since the beginning
       * (`status`, plus the "we already work with them" tick); the file did not.
       */
      const status =
        matchEnumValue(row.status, Object.values(CompanyStatus), {
          pastclient: CompanyStatus.PAST,
          formerclient: CompanyStatus.PAST,
        }) ?? CompanyStatus.PROSPECT;

      const billingAddress =
        [row.address, row.city, row.state, row.zip || row.pincode, row.country]
          .map((v) => v?.trim())
          .filter(Boolean)
          .join(', ') || null;

      toCreate.push({
        rowIndex: results.length,
        name,
        vertical,
        source,
        city: (row.city || '').trim() || 'Chennai',
        website: asUrl(row.website),
        gstin: (row.gst || row.gstin || '').trim() || null,
        billingAddress,
        status,
        // A name, an email or a phone is enough to be worth keeping as the
        // company's first contact — without one there is nobody to record.
        contact:
          email || phone || row.contactname
            ? { name: (row.contactname || row.contact || name).trim(), email, phone }
            : null,
      });

      results.push({ row: rowNum, name, action: dryRun ? 'WOULD_CREATE' : 'CREATED' });

      // Later rows are checked against earlier ones too, so one file cannot
      // introduce the duplicate it was meant to prevent.
      existing.push({ id: `pending:${rowNum}`, name, email, phone });
    });

    let created = 0;
    if (!dryRun && toCreate.length > 0) {
      await prisma.$transaction(async (tx) => {
        for (const r of toCreate) {
          const company = await tx.company.create({
            data: {
              organizationId: orgId,
              name: r.name,
              vertical: r.vertical,
              source: r.source,
              city: r.city,
              website: r.website,
              gstin: r.gstin,
              billingAddress: r.billingAddress,
              // The importer has no state column, but a GSTIN carries one in
              // its first two digits — so an imported client that will later be
              // billed starts with the right place of supply rather than none.
              stateName: resolveState({ gstin: r.gstin }).name,
              stateCode: resolveState({ gstin: r.gstin }).code,
              ownerId: ownerId || req.user!.userId,
              status: r.status,
              ...(r.contact
                ? {
                    people: {
                      create: {
                        name: r.contact.name,
                        email: r.contact.email,
                        phone: r.contact.phone,
                        role: PersonRole.CONTACT,
                      },
                    },
                  }
                : {}),
            },
          });
          /*
           * A record of where these came from, which an import used to leave no
           * trace of at all.
           *
           * Twenty-two companies appearing in one second with nothing in the
           * activity log is indistinguishable from twenty-two somebody typed,
           * and the distinction matters most for the ones that arrive already a
           * CLIENT: §3 makes status derived — a company is a client because a
           * proposal was WON — so a client that predates Flowzen is a
           * migration, not a win, and the pipeline figures must never read it
           * as one. That is the same reasoning as the Add Company form's
           * `existingClient` tick, and the same verb.
           */
          await tx.activity.create({
            data: {
              organizationId: orgId,
              entityType: 'Company',
              entityId: company.id,
              actorId: req.user!.userId,
              verb: r.status === CompanyStatus.PROSPECT ? 'company_created' : 'company_migrated',
              payload: {
                name: company.name,
                vertical: company.vertical,
                status: company.status,
                imported: true,
                ...(r.status === CompanyStatus.PROSPECT ? {} : { existingClient: true }),
              },
            },
          });

          results[r.rowIndex].companyId = company.id;
          created += 1;
        }
      });
    }

    res.json({
      success: true,
      dryRun: !!dryRun,
      total: rows.length,
      created,
      wouldCreate: toCreate.length,
      skipped: results.filter((r) => r.action === 'SKIPPED').length,
      invalid: results.filter((r) => r.action === 'INVALID').length,
      results,
    });
  } catch (error) {
    next(error);
  }
});

// ── 3. Create Company ───────────────────────────────────────────────────────

const companyCreateSchema = z.object({
  name: z.string().min(1, 'Company name is required'),
  vertical: industrySchema.optional().default(DEFAULT_INDUSTRY),
  source: leadSourceSchema.optional().default(DEFAULT_LEAD_SOURCE),
  sourceId: z.string().optional().nullable(),
  city: z.string().optional().nullable().default('Chennai'),
  phone: z.string().optional().nullable(),
  followUpDate: z.string().optional().nullable(),
  contact: z.object({
    name: z.string(),
    phone: z.string().optional().nullable(),
    /*
     * The address a proforma is sent to.
     *
     * `Person.email` has always existed and this form never asked, so a client
     * added here had a name and a phone and no way to be emailed. Raising a
     * proforma then offered an empty recipient list -- documentEmail builds it
     * from the company's people -- and somebody had to go back and add the
     * contact a second time before anything could go out.
     */
    email: z.string().email('That does not look like an email address').optional().or(z.literal('')),
  }).optional(),
  force: z.boolean().optional(),
  website: z.string().url().optional().or(z.literal('')),
  gstin: z.string().optional().or(z.literal('')),
  billingAddress: z.string().optional().or(z.literal('')),
  /**
   * CR-02 §3. Either half is enough — the code alone, or the state name —
   * and whichever arrives, both are resolved and stored so the two can never
   * disagree on a document. This is the field that decides CGST+SGST vs IGST,
   * which used to be read off the GSTIN and so silently defaulted a client
   * without one to the seller's own state.
   */
  stateName: z.string().optional().or(z.literal('')),
  stateCode: z.string().max(2).optional().or(z.literal('')),
  ownerId: z.string().optional(),
  status: z.nativeEnum(CompanyStatus).default(CompanyStatus.PROSPECT),
  /**
   * "We already work with them" — a migration, not a win.
   *
   * §3 makes a company's status derived: it becomes a CLIENT because a
   * proposal was won, which is what stops "clients" existing who never bought
   * anything. That rule is right for new business and has no answer for the
   * day you start using this, when every client you have predates the system —
   * and without one, recording a two-year-old retainer meant inventing a
   * proposal, dating it, and winning it, which puts fiction in the win rate.
   *
   * So this is the exception, named. It only changes which activity verb is
   * written, so a migrated client is distinguishable from a won one forever
   * after; the status itself rides on `status` above.
   */
  existingClient: z.boolean().optional(),
});

companiesRouter.post('/', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = companyCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const {
      name, vertical, source, sourceId, city, website, gstin, billingAddress, stateName, stateCode, ownerId, status,
      phone, followUpDate, contact, force, existingClient
    } = parsed.data;

    const ownerUserId = ownerId || req.user!.userId;

    /**
     * Where they came from.
     *
     * The form posts `sourceId`, because /config publishes the list as
     * `{ id, name }` — and the ids ARE the CompanySource values. Nothing read
     * it, so every company added through the form was stored as OUTREACH
     * whatever the person picked. `source` stays accepted for API callers that
     * send the enum directly; the form's value wins when both arrive.
     */
    const resolvedSource = (sourceId && resolveLeadSource(sourceId)) || source;

    // Whichever half of the state arrived, both are stored — and a GSTIN on
    // its own is enough, since its first two digits are the state code.
    const resolvedState = resolveState({ code: stateCode, name: stateName, gstin });

    /**
     * The same verdict the live check returns, applied at the point of writing.
     *
     * Before this, create ran one exact-name lookup and replied with a bare
     * sentence. The client expects a DuplicateVerdict — `{ action, matches }`
     * — so it could not read the refusal, could not show what was clashed
     * with, and `force` (destructured and then never used) could not let a
     * warned name through. A near-name clash is a WARNING somebody can
     * override; a matching phone is the same company and cannot be.
     */
    const others = await prisma.company.findMany({
      where: { organizationId: orgId },
      select: { id: true, name: true, people: { select: { email: true, phone: true } } },
    });

    const verdict = checkForDuplicates(
      // The contact's email too — it was never checked on create.
      { name, email: contact?.email ?? null, phone: phone ?? contact?.phone ?? null },
      others.flatMap((c) =>
        (c.people.length ? c.people : [{ email: null, phone: null }]).map((pp) => ({
          id: c.id,
          name: c.name,
          email: pp.email || null,
          phone: pp.phone || null,
        })),
      ),
    );

    if (verdict.action === 'BLOCK' || (verdict.action === 'WARN' && !force)) {
      // Under `data`, because that is where the client's ApiError reads a
      // structured body from. Spread at the top level it arrived as undefined
      // and the modal fell through to its generic error line.
      res.status(409).json({
        success: false,
        error: 'This looks like a company you already have.',
        data: { ...verdict, canForce: verdict.action === 'WARN' },
      });
      return;
    }

    // The unique constraint is on (organizationId, name), so an exact repeat
    // cannot be forced past no matter what the verdict said.
    const existing = await prisma.company.findUnique({
      where: { organizationId_name: { organizationId: orgId, name: name.trim() } },
    });

    if (existing) {
      res.status(409).json({
        success: false,
        error: `A company named '${name.trim()}' already exists.`,
        data: {
          action: 'BLOCK',
          canForce: false,
          matches: [{ id: existing.id, name: existing.name, reason: 'name', matchedOn: existing.name }],
        },
      });
      return;
    }

    // Use a transaction to create company, person (if any), and initial deal
    const result = await prisma.$transaction(async (tx) => {
      const company = await tx.company.create({
        data: {
          organizationId: orgId,
          name: name.trim(),
          vertical,
          source: resolvedSource,
          city: city?.trim() || 'Chennai',
          website: website || null,
          gstin: gstin ? gstin.trim() : null,
          billingAddress: billingAddress ? billingAddress.trim() : null,
          stateName: resolvedState.name,
          stateCode: resolvedState.code,
          ownerId: ownerUserId,
          status,
        },
      });

      /**
       * The phone number, kept.
       *
       * Contact details live on Person in this model, and a Person was only
       * written when a contact NAME was typed — so a phone given on its own
       * (the common case: somebody reads you a number) was accepted by the
       * validator, destructured, and dropped. It is also what duplicate
       * detection matches on, so losing it silently weakened that too.
       */
      const contactName = contact?.name?.trim();
      const contactPhone = contact?.phone || phone || null;
      const contactEmail = contact?.email?.trim() || null;
      // Any one of the three is a contact worth keeping. Guarding on name and
      // phone alone would drop an email given on its own, which is the same
      // way the phone itself used to be lost.
      if (contactName || contactPhone || contactEmail) {
        await tx.person.create({
          data: {
            companyId: company.id,
            name: contactName || name.trim(),
            phone: contactPhone,
            email: contactEmail,
            role: PersonRole.CONTACT,
          },
        });
      }

      /*
       * Adding a company no longer opens a proposal.
       *
       * It used to open one unconditionally, in a TALKING stage, so that the
       * company "went on the board". What went on the board was a proposal
       * with no version -- no value, no scope, nothing quoted -- carrying the
       * client's name. It could not be advanced either: the stage route
       * refuses a manual change and the board rejects any card dropped on
       * Proposal sent, so the one move it needed was the one it could not
       * make. Quoting the client called POST /proposals, which writes a
       * SECOND row, and the first stayed behind as a permanent empty card.
       *
       * The pipeline is a list of proposals. A company is not a proposal, and
       * it appears there when somebody actually sends a number.
       */

      /**
       * "Follow up on" — the reason the lead ever gets called again.
       *
       * Accepted and thrown away before this: there is no followUpDate column
       * anywhere in the schema, so the field the form calls "the one field that
       * stops a lead being forgotten" guaranteed exactly that. A follow-up is a
       * TASK here — that is how a logged meeting already raises its next step,
       * and tasks are what My Work and the alerts actually read.
       */
      let followUpTaskId: string | null = null;
      if (followUpDate) {
        const followUp = await tx.task.create({
          data: {
            organizationId: orgId,
            title: `Follow up: ${company.name}`,
            workType: TaskWorkType.INTERNAL,
            taskType: FOLLOW_UP_TASK_TYPE,
            // Linked, not just named. Before this the client lived in the
            // title and nowhere else, so their own page could not show what
            // was outstanding against them.
            companyId: company.id,
            assigneeId: ownerUserId,
            createdById: req.user!.userId,
            assignedById: req.user!.userId,
            dueDate: new Date(followUpDate),
            assignedAt: new Date(),
            status: TaskStatus.TODO,
            // A task with no join row belongs to nobody — My Work and a
            // person's load both read this, not `assigneeId`.
            assignees: { create: { userId: ownerUserId } },
            // The owner's main department (Departments Plan 5).
            departmentId: await resolveTaskDepartment(tx, orgId, [ownerUserId]),
          },
        });
        followUpTaskId = followUp.id;
      }

      return { company, followUpTaskId };
    });

    // Record audit activity
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: result.company.id,
        actorId: req.user!.userId,
        // A client brought in from before Flowzen is not a deal anybody won,
        // and the pipeline figures must never read it as one.
        verb: existingClient ? 'company_migrated' : 'company_created',
        payload: {
          name: result.company.name,
          vertical: result.company.vertical,
          status: result.company.status,
          ...(existingClient ? { existingClient: true } : {}),
        },
      },
    });

    emitToOrganization(orgId, 'lead:updated', { companyId: result.company.id });

    res.status(201).json({
      success: true,
      data: { ...result.company, followUpTaskId: result.followUpTaskId },
    });
  } catch (error) {
    next(error);
  }
});

// ── 4. Update Company Details ───────────────────────────────────────────────

const companyUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  vertical: industrySchema.optional(),
  source: leadSourceSchema.optional(),
  city: z.string().optional(),
  website: z.string().optional().nullable(),
  gstin: z.string().optional().nullable(),
  billingAddress: z.string().optional().nullable(),
  stateName: z.string().optional().nullable(),
  stateCode: z.string().max(2).optional().nullable(),
  ownerId: z.string().optional().nullable(),
  /*
   * Only "past" is set by hand (the remove dialog). A client is one because a
   * deal was won, and a past company comes back through /reactivate, which
   * works out which it is. This took any status, so a lead could be made a
   * client with no deal behind it.
   */
  status: z
    .nativeEnum(CompanyStatus)
    .refine((s) => s === CompanyStatus.PAST, 'A company becomes a client by winning a deal, and a past one comes back with Make active again.')
    .optional(),
  lostReason: z.string().optional().nullable(),
  /*
   * "Follow up on" from the command palette. There is no such column, so it
   * was dropped and the palette said it was saved. It is a task, as on create.
   */
  followUpDate: z
    .string()
    .refine((v) => !Number.isNaN(new Date(v).getTime()), 'That is not a date.')
    .optional()
    .nullable(),
});

companiesRouter.patch('/:id', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = companyUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const company = await prisma.company.findFirst({ where: { id, organizationId: orgId } });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    // Sent as a name, a code, or neither — stored as both, or as neither.
    // Storing only what was typed is how a company ends up with the state
    // "Karnataka" and the code 33.
    const stateTouched = parsed.data.stateName !== undefined || parsed.data.stateCode !== undefined;

    /*
     * `!== undefined`, not `??`.
     *
     * An explicit null is somebody CLEARING the state. `??` read that as "not
     * supplied" and put the old value straight back, so a state set wrongly
     * could never be removed — and it went on deciding CGST+SGST against IGST
     * on every document for that client.
     */
    const nextCode = parsed.data.stateCode !== undefined ? parsed.data.stateCode : company.stateCode;
    const nextName = parsed.data.stateName !== undefined ? parsed.data.stateName : company.stateName;

    /*
     * Emptying either half clears the state, unless the other half arrives with
     * a real value in the same request.
     *
     * The form has ONE state control and it sends the code, so clearing it
     * arrives as `{ stateCode: null }` with no name at all. Keeping the stored
     * name and resolving from it would put the code straight back — the same
     * bug as the `??` above, one step further along.
     */
    const emptied =
      (parsed.data.stateCode !== undefined && !parsed.data.stateCode) ||
      (parsed.data.stateName !== undefined && !parsed.data.stateName);
    const supplied = Boolean(parsed.data.stateCode) || Boolean(parsed.data.stateName);

    const resolvedState = !stateTouched
      ? null
      : emptied && !supplied
        ? { code: null, name: null }
        : // The GSTIN is deliberately not consulted. It is a fallback for a
          // company that has never had a state, not a reason to refuse to let
          // go of one.
          resolveState({ code: nextCode, name: nextName });

    const { followUpDate, ...fields } = parsed.data;
    const updated = await prisma.company.update({
      where: { id },
      data: {
        ...fields,
        ...(resolvedState ? { stateName: resolvedState.name, stateCode: resolvedState.code } : {}),
      },
    });

    let followUpTaskId: string | null = null;
    if (followUpDate) {
      const ownerUserId = updated.ownerId ?? req.user!.userId;
      const followUp = await prisma.task.create({
        data: {
          organizationId: orgId,
          title: `Follow up: ${updated.name}`,
          workType: TaskWorkType.INTERNAL,
          taskType: FOLLOW_UP_TASK_TYPE,
          companyId: updated.id,
          assigneeId: ownerUserId,
          createdById: req.user!.userId,
          assignedById: req.user!.userId,
          dueDate: new Date(followUpDate),
          assignedAt: new Date(),
          status: TaskStatus.TODO,
          assignees: { create: { userId: ownerUserId } },
          departmentId: await resolveTaskDepartment(prisma, orgId, [ownerUserId]),
        },
        select: { id: true },
      });
      followUpTaskId = followUp.id;
    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'company_updated',
        payload: {
          name: updated.name,
          changed: changesBetween(company, updated, [
            ...Object.keys(fields),
            ...(resolvedState ? ['stateName', 'stateCode'] : []),
          ]),
        } as Prisma.InputJsonValue,
      },
    });

    emitToOrganization(req.user!.organizationId, 'lead:updated', { companyId: updated.id });

    res.json({ success: true, company: updated, ...(followUpTaskId ? { followUpTaskId } : {}) });
  } catch (error) {
    next(error);
  }
});

// ── Bringing a past client back ─────────────────────────────────────────────

/**
 * POST /api/companies/:id/reactivate — a past client, active again.
 *
 * Past was a one-way door: the remove dialog makes a company past, and so does
 * the scanner after ninety quiet days, but nothing took a person's choice back
 * except winning a deal. It goes back by the scanner's own rule
 * (`restorePastWithOpenDeals`): Client if it has ever had work with us — a won
 * deal, a retainer or a project — otherwise Prospect. So a status is still
 * derived, never picked.
 */
companiesRouter.post('/:id/reactivate', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const company = await prisma.company.findFirst({ where: { id, organizationId: orgId } });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }
    if (company.status !== CompanyStatus.PAST) {
      res.status(409).json({ success: false, error: `${company.name} isn't a past client.` });
      return;
    }

    const [won, retainers, projects] = await Promise.all([
      prisma.proposal.count({ where: { companyId: id, outcome: 'WON' } }),
      prisma.retainer.count({ where: { companyId: id } }),
      prisma.project.count({ where: { companyId: id } }),
    ]);
    const status = won + retainers + projects > 0 ? CompanyStatus.CLIENT : CompanyStatus.PROSPECT;

    const updated = await prisma.company.update({ where: { id }, data: { status } });
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'company_updated',
        payload: { name: updated.name, changed: changesBetween(company, updated, ['status']) } as Prisma.InputJsonValue,
      },
    });
    emitToOrganization(orgId, 'lead:updated', { companyId: id });

    res.json({ success: true, company: updated, status });
  } catch (error) {
    next(error);
  }
});

// ── Archiving a company ─────────────────────────────────────────────────────

/**
 * Take a company off the books, if there is nothing on it.
 *
 * There was no way to remove one at all. A company added by mistake — a typo, a
 * duplicate, a lead that turned out to be somebody else's — stayed for ever.
 * `archivedAt` has existed on the model since the beginning and search already
 * excludes archived rows, but nothing ever set it: half a feature, with the
 * reading half live.
 *
 * ─── Archived, not deleted ──────────────────────────────────────────────────
 *
 * §16: nothing is hard deleted by a user. The row stays, its history stays, and
 * it leaves the lists.
 *
 * ─── What blocks it ─────────────────────────────────────────────────────────
 *
 * Any real work: a retainer, a project, an invoice, a proforma, or a proposal
 * somebody has actually quoted. Those are records with money and dates in them,
 * and a company is the only thing tying them to a client — removing it would
 * leave a retainer nothing can render.
 *
 * A Prospect-stage proposal with NO versions is not work. It is the placeholder
 * created when a lead is promoted, carrying no quote and no value, and blocking
 * on it would make every prospect undeletable — which is the trap the stage
 * before this one fell into. It goes with the company.
 *
 * When something does block, the answer is not to force it through: mark them a
 * PAST client, which keeps every invoice and project intact and takes them out
 * of the active list. The message says so rather than leaving the person to
 * guess.
 */
/**
 * Everything this company holds, counted.
 *
 * The same numbers the remove dialog shows and the permanent delete reports
 * afterwards, read once so the two cannot disagree about what was there.
 */
async function companyHoldings(orgId: string, id: string) {
  const [people, proposals, quoted, proformas, retainers, projects, invoices, paidInvoices, tasks, costs] =
    await Promise.all([
      /*
       * Everything, deleted included.
       *
       * This is read by the remove dialog and by the permanent delete, and
       * both are asking what is THERE — a proposal in the bin is still a row
       * that will be destroyed, and saying "0 proposals" before destroying
       * three would be a lie of exactly the kind this count exists to prevent.
       * `deletedAt: undefined` opts out of the default; see lib/prisma.ts.
       */
      prisma.person.count({ where: { companyId: id } }),
      prisma.proposal.count({ where: { companyId: id, deletedAt: undefined } }),
      // A proposal that has been quoted. The empty Prospect placeholder does
      // not count as work on the company.
      prisma.proposal.count({ where: { companyId: id, deletedAt: null, versions: { some: {} } } }),
      prisma.proforma.count({ where: { companyId: id } }),
      prisma.retainer.count({ where: { companyId: id } }),
      prisma.project.count({ where: { companyId: id, deletedAt: undefined } }),
      prisma.invoice.count({ where: { companyId: id } }),
      prisma.invoice.count({ where: { companyId: id, payments: { some: {} } } }),
      prisma.task.count({
        where: {
          organizationId: orgId,
          deletedAt: undefined,
          OR: [{ project: { companyId: id } }, { monthCard: { retainer: { companyId: id } } }],
        },
      }),
      prisma.cost.count({
        where: {
          organizationId: orgId,
          deletedAt: undefined,
          OR: [{ project: { companyId: id } }, { monthCard: { retainer: { companyId: id } } }],
        },
      }),
    ]);

  return { people, proposals, quoted, proformas, retainers, projects, invoices, paidInvoices, tasks, costs };
}

// ── What a company holds, before deciding what to do with it ────────────────
//
// The remove dialog offers two ways out and they are not the same size, so it
// has to be able to say which one it is talking about: "a past client, keeping
// 3 proposals, a retainer with 6 months and 14 tasks" reads differently from
// the same sentence under "delete for ever".

companiesRouter.get('/:id/holdings', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const company = await prisma.company.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, name: true, status: true },
    });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    res.json({ success: true, company, holdings: await companyHoldings(orgId, id) });
  } catch (error) {
    next(error);
  }
});

// ── Deleting a company for good ─────────────────────────────────────────────
//
// §16 says nothing is hard deleted by a user, and this is the deliberate
// exception: a company entered twice, or typed in by mistake, is not history
// worth keeping and archiving it leaves it in every picker for ever. So it is
// allowed, and made as hard to do by accident as it deserves:
//
//   * `setup.admin` -- removing a company is a different decision from working
//     with one, and `company.write` is held by every BD.
//   * the exact name, typed, checked HERE rather than only in the dialog: the
//     browser is not the gate.
//   * refused outright when an invoice has a payment against it. Money that
//     came in is a statutory record; the rest of this can be re-entered and
//     that cannot. Marking them a past client keeps all of it.
//
// What survives is one activity row on the organisation, because the fact that
// somebody deleted a company is exactly the kind of thing an audit trail is
// for -- and it cannot live on the company, which is gone.

companiesRouter.post('/:id/delete-permanently', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const confirmName = typeof req.body?.confirmName === 'string' ? req.body.confirmName.trim() : '';

    const company = await prisma.company.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, name: true, status: true },
    });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    if (confirmName !== company.name) {
      res.status(400).json({
        success: false,
        error: `Type the company's name exactly -- "${company.name}" -- to delete it and everything on it.`,
        code: 'NAME_MISMATCH',
      });
      return;
    }

    const holdings = await companyHoldings(orgId, id);

    /*
     * Money is never hard-deleted.
     *
     * This refused only invoices with a payment on them, so an unpaid tax
     * invoice -- a document that went to a client, with a number Tally issued
     * -- was destroyed along with its trail, and so was every proforma.
     * Any invoice, payment or proforma, cancelled ones included, is billing
     * history; archiving keeps it.
     */
    if (holdings.invoices > 0 || holdings.proformas > 0) {
      res.status(400).json({
        success: false,
        error: 'This client has billing history. Archive it instead.',
        code: 'HAS_BILLING',
      });
      return;
    }

    await prisma.$transaction(async (tx) => {
      const [projects, retainers, proposals, proformas, invoices, people] = await Promise.all([
        tx.project.findMany({ where: { companyId: id }, select: { id: true } }),
        tx.retainer.findMany({ where: { companyId: id }, select: { id: true } }),
        tx.proposal.findMany({ where: { companyId: id }, select: { id: true } }),
        tx.proforma.findMany({ where: { companyId: id }, select: { id: true } }),
        tx.invoice.findMany({ where: { companyId: id }, select: { id: true } }),
        tx.person.findMany({ where: { companyId: id }, select: { id: true } }),
      ]);

      const projectIds = projects.map((x) => x.id);
      const retainerIds = retainers.map((x) => x.id);
      const monthCards = await tx.monthCard.findMany({
        where: { retainerId: { in: retainerIds } },
        select: { id: true },
      });
      const retainerProjects = await tx.retainerProject.findMany({
        where: { retainerId: { in: retainerIds } },
        select: { id: true },
      });
      const monthCardIds = monthCards.map((x) => x.id);
      const retainerProjectIds = retainerProjects.map((x) => x.id);

      /*
       * Tasks first, by hand, before anything cascades.
       *
       * `retainer_projects` has a BEFORE DELETE trigger that refuses to remove
       * the default project while it still holds work -- which is right when
       * somebody deletes one project, and fatal here, because a cascade gives
       * no order: the projects can go before the tasks hanging off them and the
       * whole delete fails with an error nobody can read. Costs and allocations
       * follow for the same reason -- their links are SET NULL, so left alone
       * they would survive as rows pointing at nothing.
       */
      await tx.peopleAllocation.deleteMany({
        where: { OR: [{ projectId: { in: projectIds } }, { monthCardId: { in: monthCardIds } }] },
      });
      await tx.task.deleteMany({
        where: {
          OR: [
            { projectId: { in: projectIds } },
            { monthCardId: { in: monthCardIds } },
            { retainerProjectId: { in: retainerProjectIds } },
          ],
        },
      });
      await tx.cost.deleteMany({
        where: { OR: [{ projectId: { in: projectIds } }, { monthCardId: { in: monthCardIds } }] },
      });

      // The trail of everything that is about to stop existing.
      await tx.activity.deleteMany({
        where: {
          organizationId: orgId,
          entityId: {
            in: [
              id,
              ...projectIds,
              ...retainerIds,
              ...monthCardIds,
              ...retainerProjectIds,
              ...proposals.map((x) => x.id),
              ...proformas.map((x) => x.id),
              ...invoices.map((x) => x.id),
              ...people.map((x) => x.id),
            ],
          },
        },
      });
      await tx.alert.deleteMany({
        where: {
          organizationId: orgId,
          entityId: { in: [id, ...projectIds, ...retainerIds, ...monthCardIds, ...invoices.map((x) => x.id)] },
        },
      });

      // And the company, which cascades the rest: contacts, proposals and their
      // versions, proformas and their lines, retainers with their months and
      // projects, projects with their milestones, invoices with their lines.
      await tx.company.delete({ where: { id } });

      /*
       * One row, on the organisation.
       *
       * Written last and deliberately not against the company: the company no
       * longer exists, and a row pointing at a dead id is unreadable. Who did
       * it, what it was called and what went with it are the three things
       * somebody will want to know.
       */
      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Organization',
          entityId: orgId,
          actorId: req.user!.userId,
          verb: 'company_deleted_permanently',
          payload: { name: company.name, status: company.status, ...holdings },
        },
      });
    });

    res.json({ success: true, deleted: { name: company.name, ...holdings } });
  } catch (error) {
    next(error);
  }
});

companiesRouter.delete('/:id', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const company = await prisma.company.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, name: true, status: true, archivedAt: true },
    });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }
    if (company.archivedAt) {
      res.status(400).json({ success: false, error: 'That company has already been removed.' });
      return;
    }

    /*
     * One reader, so the two cannot disagree.
     *
     * This route counted five of the same things `companyHoldings` counts, in
     * its own copy — which is exactly how the two came to have different
     * soft-delete semantics: the remove dialog said "keeping 1 project" while
     * the archive refused because of a project nobody could see. A third
     * caller would have made it three copies.
     *
     * `projects` is the one that is NOT taken from holdings, deliberately.
     * Holdings answers "what is there", deleted rows included, because it
     * feeds the permanent delete. This refusal answers "what has to be dealt
     * with first", and a project in the bin is not something anybody can act
     * on — the sentence would send them looking for it.
     */
    const holdings = await companyHoldings(orgId, id);
    const { retainers, invoices, proformas, quoted } = holdings;
    const projects = await prisma.project.count({ where: { companyId: id } });

    const held = [
      [retainers, retainers === 1 ? 'retainer' : 'retainers'],
      [projects, projects === 1 ? 'project' : 'projects'],
      [invoices, invoices === 1 ? 'invoice' : 'invoices'],
      [proformas, proformas === 1 ? 'proforma' : 'proformas'],
      [quoted, quoted === 1 ? 'proposal' : 'proposals'],
    ].filter(([n]) => (n as number) > 0) as [number, string][];

    if (held.length > 0) {
      const list = held.map(([n, word]) => `${n} ${word}`).join(', ');
      res.status(400).json({
        success: false,
        error:
          `${company.name} has ${list}. A company with work on it is not removed. ` +
          `Mark them a past client instead, which keeps all of it and takes them out of the active list.`,
        code: 'HAS_WORK',
        held: Object.fromEntries(held.map(([n, word]) => [word, n])),
      });
      return;
    }

    await prisma.$transaction(async (tx) => {
      /*
       * The placeholder deal, which exists only to put the company on the
       * board — to Trash, not destroyed. "No version sent" is not "empty": a
       * deal can hold proposal documents still being written, and deleting the
       * deal cascaded them away for good. In Trash they can be brought back.
       */
      await tx.proposal.updateMany({
        where: { companyId: id, versions: { none: {} }, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      await tx.company.update({ where: { id }, data: { archivedAt: new Date() } });
      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Company',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'company_archived',
          payload: { name: company.name, status: company.status },
        },
      });
    });

    emitToOrganization(orgId, 'lead:updated', { companyId: id });
    res.json({ success: true, archived: true });
  } catch (error) {
    next(error);
  }
});


// ── 5. Add / Update Contact Person (Person) ─────────────────────────────────

const personSchema = z.object({
  name: z.string().min(1, 'Contact name is required'),
  role: z.nativeEnum(PersonRole).default(PersonRole.CONTACT),
  email: z.string().email().optional().or(z.literal('')),
  phone: z.string().optional().or(z.literal('')),
  linkedin: z.string().optional().or(z.literal('')),
});

companiesRouter.post('/:id/people', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = personSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const company = await prisma.company.findFirst({ where: { id, organizationId: orgId } });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    const person = await prisma.person.create({
      data: {
        companyId: id,
        name: parsed.data.name.trim(),
        role: parsed.data.role,
        email: parsed.data.email || null,
        phone: parsed.data.phone || null,
        linkedin: parsed.data.linkedin || null,
      },
    });

    // Who a company's approver and payer are is exactly the kind of thing that
    // gets quietly changed and then argued about. Creating the company was
    // recorded and adding the person to it was not, so the Audit Trail showed
    // a company appearing with contacts that nobody added.
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'person_added',
        payload: { personId: person.id, name: person.name, role: person.role },
      },
    });

    res.status(201).json({ success: true, person });
  } catch (error) {
    next(error);
  }
});

companiesRouter.patch('/:id/people/:personId', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    /*
     * A cleared box is a cleared field.
     *
     * `personSchema` takes a string or `''` — never null — so a form that sent
     * `email: null` for "we do not have this any more" was refused with
     * "Expected string, received null", which is the schema's words about a
     * fact nobody typed. Nulls are read as blanks here, and blanks are stored
     * as null below: an empty string in the column is neither an address nor
     * the absence of one.
     */
    const body = Object.fromEntries(
      Object.entries(req.body ?? {}).map(([k, v]) => [k, v === null ? '' : v]),
    );
    const parsed = personSchema.partial().safeParse(body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const personId = String(req.params.personId);

    // The company in the URL was being ignored entirely, and so was the
    // organisation: this edited any Person row anywhere by id alone. A cuid is
    // hard to guess but it does not have to be guessed — it comes back in every
    // company payload — and "hard to guess" was never a permission. Prove the
    // contact belongs to a company in the caller's org, the way POST does
    // directly above.
    const person = await prisma.person.findFirst({
      where: { id: personId, companyId: id, company: { organizationId: orgId } },
    });

    if (!person) {
      res.status(404).json({ success: false, error: 'Contact not found' });
      return;
    }

    const updated = await prisma.person.update({
      where: { id: personId },
      data: {
        ...parsed.data,
        ...(parsed.data.email !== undefined ? { email: parsed.data.email || null } : {}),
        ...(parsed.data.phone !== undefined ? { phone: parsed.data.phone || null } : {}),
        ...(parsed.data.linkedin !== undefined ? { linkedin: parsed.data.linkedin || null } : {}),
      },
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'person_updated',
        payload: {
          personId,
          name: updated.name,
          changed: changesBetween(person, updated, Object.keys(parsed.data)),
        } as Prisma.InputJsonValue,
      },
    });

    res.json({ success: true, person: updated });
  } catch (error) {
    next(error);
  }
});

/*
 * Removing a contact — somebody who left the client, or was added by mistake.
 *
 * There was no way to: a contact could be added and edited, never taken off,
 * so a person who left stayed listed (and could still be picked as the payer
 * on a proforma). Soft, with `active` — the row stays for the calendar events
 * and history that name them, and leaves the company's page.
 */
companiesRouter.delete('/:id/people/:personId', requirePermission('company.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const personId = String(req.params.personId);

    const person = await prisma.person.findFirst({
      where: { id: personId, companyId: id, active: true, company: { organizationId: orgId } },
    });
    if (!person) {
      res.status(404).json({ success: false, error: 'Contact not found' });
      return;
    }

    await prisma.person.update({ where: { id: personId }, data: { active: false } });
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Company',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'person_removed',
        payload: { personId, name: person.name, role: person.role },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/companies/:id/credentials/count — how many logins this client has
 * (Credentials plan, decision 7), for the small card on the client's page.
 * Management only, like the logins: nobody else is sent the count.
 */
companiesRouter.get('/:id/credentials/count', requireManagement('Logins are Management’s alone.'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const count = await prisma.credential.count({
      where: { companyId: String(req.params.id), organizationId: req.user!.organizationId, deletedAt: null },
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, count });
  } catch (e) {
    next(e);
  }
});
