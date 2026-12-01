import { Router, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { changesBetween } from '../utils/activityDiff.js';
import { authenticate, requirePermission, type AuthRequest } from '../middleware/auth.js';
import {
  ProposalKind,
  ProposalStage,
  ProposalOutcome,
  CompanyStatus,
  RetainerStatus,
  ProjectStatus,
  Prisma,
} from '@prisma/client';
import { parsePagination } from '../utils/query.js';
import { toCsv } from '../utils/csv.js';
import { sendCsv } from '../utils/csvResponse.js';
import { proposalProbability, STAGE_PROBABILITY_SELECT } from '../utils/stageProbability.js';
import { asStoredDay, dayKey } from '../utils/moneyDates.js';
import { canSeeDealValues, maskDealValues } from '../utils/dealValues.js';
import {
  CHANNEL_LABEL,
  bulkLastContactSchema,
  dealStaleness,
  lastContactRefusal,
  lastContactSchema,
  mergeNextStep,
  nextStepDateRefusal,
  nextStepFields,
  nextStepState,
  stageEnteredAt as dealStageEnteredAt,
  studioToday,
  touchSchema,
} from '../services/salesFollowUp.js';
import { ACTIVE_DEAL_WHERE, activeDealTotals, isActiveDeal } from '../services/activeDeal.js';
import { codeWord, STAGE_WORD } from '../utils/codeWords.js';

export const proposalsRouter = Router();

proposalsRouter.use(authenticate);

// ── 1. Pipeline 6-Stage Kanban Board ────────────────────────────────────────

const PIPELINE_STAGES: ProposalStage[] = [
  /*
   * A lead promoted from outreach, before anything is quoted.
   *
   * Promoting used to create a company and stop, so somebody you had met and
   * were about to quote appeared nowhere on this board — the pipeline began
   * when the proposal was written, which is after the part that needs chasing.
   *
   * It weights at zero: there is no version, so there is no value. Moving it
   * to Proposal Sent means writing the proposal, which is where a figure
   * finally comes from.
   */
  ProposalStage.PROSPECT,
  ProposalStage.PROPOSAL_SENT,
  ProposalStage.IN_NEGOTIATION,
  ProposalStage.PROFORMA_ISSUED,
  ProposalStage.VERBAL_YES,
  ProposalStage.WON,
  /*
   * Lost, after Won.
   *
   * It used to be off the board entirely — the query below kept only deals with
   * no outcome or a WON one, on the reasoning that a lost deal has left the
   * pipeline. True of the funnel, and wrong for the screen: losing is the other
   * way a deal ends, and a board that shows only the wins cannot answer why the
   * rest went. The reason is recorded now, so the column is where you see it.
   *
   * Weighted at zero, like Won is weighted at a hundred: neither is a
   * prediction any more.
   */
  ProposalStage.LOST,
];

proposalsRouter.get('/pipeline', requirePermission('pipeline.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;

    // §14: the stage probabilities are a setting, not a constant. Read once
    // here so the board, the forecast and the web all weight a deal the same.
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { ...STAGE_PROBABILITY_SELECT, dealStaleDays: true },
    });
    // "Going stale" counts from the last touch, against the org's threshold.
    const staleDays = org?.dealStaleDays ?? 25;
    const today = await studioToday(orgId);

    const proposals = await prisma.proposal.findMany({
      where: {
        organizationId: orgId,
        deletedAt: null,
        // §10's board has six columns, the last one Won — so a won deal has to
        // stay on the board, in that column, not vanish the moment it's won.
        // Only Lost/Expired are the real "off the board" outcomes. Written as
        // an explicit OR rather than `notIn`, because `outcome NOT IN (...)`
        // would silently drop every still-open proposal too — SQL's three
        // valued logic makes `NULL NOT IN (...)` neither true nor false.
        // Expired is the one that still leaves: nobody decided anything, the
        // quote simply went stale, and a column of those is a list of admin
        // rather than a stage of the pipeline.
        OR: [{ outcome: null }, { outcome: ProposalOutcome.WON }, { outcome: ProposalOutcome.LOST }],
      },
      include: {
        company: { select: { id: true, name: true, vertical: true, city: true } },
        owner: { select: { id: true, name: true } },
        versions: { orderBy: { n: 'desc' } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    // sourceId is a polymorphic pointer (§7), not a schema relation — Proforma
    // can no longer be `include`d off Proposal, so its own proformas are
    // fetched in one batch query and grouped by sourceId here instead.
    const proformasByProposal = new Map<string, { id: string; number: string; status: string; amount: unknown }[]>();
    /** When this proposal first reached Proforma issued — see stageEnteredAt. */
    const proformaRaisedAt = new Map<string, Date>();
    if (proposals.length > 0) {
      const proformas = await prisma.proforma.findMany({
        where: { sourceType: 'PROPOSAL', sourceId: { in: proposals.map((p) => p.id) } },
        select: { id: true, number: true, status: true, amount: true, sourceId: true, raisedAt: true },
      });
      for (const pf of proformas) {
        const list = proformasByProposal.get(pf.sourceId) ?? [];
        list.push(pf);
        proformasByProposal.set(pf.sourceId, list);
        const seen = proformaRaisedAt.get(pf.sourceId);
        if (!seen || pf.raisedAt < seen) proformaRaisedAt.set(pf.sourceId, pf.raisedAt);
      }
    }

    // Group proposals by stage
    const columns: Record<string, any[]> = {};
    for (const stage of PIPELINE_STAGES) {
      columns[stage] = [];
    }

    /*
     * §8: "Days in stage — now − timestamp of the last stage change."
     *
     * This read `updatedAt`, which is not that. Any write to the row reset it —
     * a probability override, an owner change, a new version — so a deal parked
     * in Proposal sent for thirty days showed as one day old if somebody nudged
     * it yesterday, and the board's "Going stale, over 25 days" counted fewer
     * than were actually stale. That is the one number on this screen whose
     * whole job is to notice neglect.
     *
     * §8 says to take it from Activity. It is taken from the records the stage
     * itself follows instead — the same ones §8 uses to derive `stage` — because
     * they are exact and cannot go missing: a stage change with no activity row
     * (losing a deal wrote none until today) would otherwise read as "never
     * moved". Same answer, one less thing that can be absent.
     */
    // In negotiation is "more than one version", so it began at the latest
    // one; Proposal sent began at the first. Both come off the versions, which
    // are immutable, so neither can drift. Shared with the stalled alert.
    const stageEnteredAt = (p: (typeof proposals)[number]): Date => dealStageEnteredAt(p, proformaRaisedAt.get(p.id));

    /*
     * Whether a won deal has actually been set up as work.
     *
     * Winning marks the deal and makes the company a client; it does NOT create
     * the retainer or the project — that is a separate decision, with a value,
     * a start date and an owner. So a deal can sit in Won with nothing running
     * behind it, and the board had no way to say so. The Won card asks for it
     * now, which is the only place somebody is looking at the moment they win.
     */
    const won = proposals.filter((p) => p.stage === ProposalStage.WON);
    const wonIds = won.map((p) => p.id);
    const workByProposal = new Map<string, { type: 'RETAINER' | 'PROJECT'; id: string; linked: boolean }>();

    if (wonIds.length > 0) {
      const wonCompanyIds = Array.from(new Set(won.map((p) => p.companyId)));

      const [linkedRetainers, linkedProjects, companyRetainers, companyProjects] = await Promise.all([
        prisma.retainer.findMany({
          where: { organizationId: orgId, sourceProposalId: { in: wonIds } },
          select: { id: true, sourceProposalId: true },
        }),
        prisma.project.findMany({
          // A deleted project is not work this deal produced any more, and a
          // Won card pointing at one opens a page that 404s.
          where: { organizationId: orgId, sourceProposalId: { in: wonIds }, deletedAt: null },
          select: { id: true, sourceProposalId: true },
        }),
        /*
         * And the work that exists without saying which deal it came from.
         *
         * `sourceProposalId` is only set by the two "create from this proposal"
         * buttons; the client's Work tab created retainers and projects with no
         * link at all, and the seed never set one — 0 of 6 retainers and 0 of 8
         * projects carry it. Without this second look every won card would ask
         * to set up a retainer that has been running for months, which is a
         * worse lie than saying nothing.
         */
        prisma.retainer.findMany({
          where: { organizationId: orgId, companyId: { in: wonCompanyIds }, status: RetainerStatus.ACTIVE },
          select: { id: true, companyId: true },
        }),
        prisma.project.findMany({
          where: { organizationId: orgId, companyId: { in: wonCompanyIds }, status: ProjectStatus.LIVE, deletedAt: null },
          select: { id: true, companyId: true },
        }),
      ]);

      for (const r of linkedRetainers) if (r.sourceProposalId) workByProposal.set(r.sourceProposalId, { type: 'RETAINER', id: r.id, linked: true });
      for (const pr of linkedProjects) if (pr.sourceProposalId) workByProposal.set(pr.sourceProposalId, { type: 'PROJECT', id: pr.id, linked: true });

      const retainerByCompany = new Map(companyRetainers.map((r) => [r.companyId, r.id]));
      const projectByCompany = new Map(companyProjects.map((pr) => [pr.companyId, pr.id]));

      for (const p of won) {
        if (workByProposal.has(p.id)) continue;
        const guess =
          p.kind === ProposalKind.RETAINER
            ? retainerByCompany.get(p.companyId)
            : projectByCompany.get(p.companyId);
        // `linked: false` — this work exists for the client but does not name
        // this deal as its source, so the board opens it rather than asking for
        // it, and says nothing it cannot stand behind.
        if (guess) {
          workByProposal.set(p.id, {
            type: p.kind === ProposalKind.RETAINER ? 'RETAINER' : 'PROJECT',
            id: guess,
            linked: false,
          });
        }
      }
    }

    // A deal's value is Management's (utils/dealValues.ts): null for anybody else.
    const showValues = canSeeDealValues(req.user!);

    for (const p of proposals) {
      const currentVersion = p.versions[0] || null;
      const daysInStage = Math.max(
        1,
        Math.ceil((Date.now() - stageEnteredAt(p).getTime()) / (1000 * 3600 * 24)),
      );

      const card = {
        id: p.id,
        companyId: p.companyId,
        companyName: p.company.name,
        companyVertical: p.company.vertical,
        kind: p.kind,
        stage: p.stage,
        owner: p.owner,
        versionCount: p.versions.length,
        currentVersionId: currentVersion?.id ?? null,
        currentVersionNumber: currentVersion?.n || 1,
        // Explicitly numeric, unlike most money fields elsewhere in this API —
        // this endpoint's whole purpose is feeding the board's own sums
        // (total/weighted per column, full pipeline), and summing a Decimal's
        // string serialization with `+` concatenates instead of adding.
        quotedValue: !showValues ? null : currentVersion ? Number(currentVersion.value) : 0,
        scopeSummary: currentVersion?.scopeSummary || '',
        probability: proposalProbability(p, org),
        daysInStage,
        proforma: proformasByProposal.get(p.id)?.[0] || null,
        // Null on a won deal means the work has not been set up yet.
        work: workByProposal.get(p.id) ?? null,
        updatedAt: p.updatedAt,
        ...followUpFields(p, staleDays, today, proformaRaisedAt.get(p.id)),
      };

      /*
       * A card with no column is a card nobody sees, so say so rather than
       * quietly filing it.
       *
       * This used to fall back to TALKING, which is how a stage that is not on
       * the board -- LOST, EXPIRED -- would have landed in the first column
       * looking like live work. TALKING is gone, and a silent default in its
       * place would be the same bug with a different column.
       */
      if (columns[p.stage]) {
        columns[p.stage].push(card);
      }
    }

    // Open deals whose last touch is past the threshold — the board's tile.
    const staleCount = Object.values(columns)
      .flat()
      .filter((c) => c.stale).length;

    /*
     * The headline, worked out here by the one active-deal rule (QA19 fixes
     * plan, F01). The board summed it in the browser from "everything but the
     * Won column", which counted the whole Lost column as live: "Live deals"
     * and "Full pipeline" were inflated by every deal already lost.
     */
    const totals = activeDealTotals(
      proposals.map((p) => ({
        outcome: p.outcome,
        stage: p.stage,
        value: p.versions[0] ? Number(p.versions[0].value) : 0,
        probability: proposalProbability(p, org),
      })),
    );
    const headline = {
      activeDeals: totals.count,
      // Null for anybody who cannot see deal values, like every card's value.
      value: showValues ? totals.value : null,
      weighted: showValues ? totals.weighted : null,
    };

    res.json({ success: true, stages: PIPELINE_STAGES, columns, staleDays, staleCount, headline, canSeeValues: showValues });
  } catch (error) {
    next(error);
  }
});

/**
 * What a card says about following up: the next step and its date, whether it
 * is missing or overdue, the last touch, and whether the deal has gone stale.
 */
function followUpFields(
  p: Parameters<typeof dealStaleness>[0] & { nextStep: string | null; nextStepDate: Date | null },
  staleDays: number,
  today: string,
  proformaRaisedAt?: Date,
) {
  const open = p.outcome === null;
  const touch = dealStaleness(p, staleDays, today, proformaRaisedAt);
  const step = nextStepState({ nextStep: p.nextStep, date: p.nextStepDate }, open, today);
  return {
    nextStep: p.nextStep,
    nextStepDate: p.nextStepDate ? dayKey(p.nextStepDate) : null,
    noNextStep: step.missing,
    nextStepOverdue: step.overdue,
    lastTouchedAt: p.lastTouchedAt,
    /** The last touch, or with none recorded, when it entered its stage. */
    lastTouchAt: touch.lastTouchAt,
    daysSinceTouch: touch.daysSinceTouch,
    stale: touch.stale,
  };
}

/**
 * The next step a save leaves on a deal. Optional everywhere since 2026-10-16
 * — a deal without one shows "No next step", nothing refuses it — but a date
 * given must not be past. Returns the refusal, or the columns to write.
 */
export async function nextStepForSave(
  orgId: string,
  existing: { nextStep: string | null; nextStepDate: Date | null },
  sent: { nextStep?: string | null; nextStepDate?: string | null },
): Promise<{ error: string } | { data: { nextStep?: string | null; nextStepDate?: Date | null } }> {
  const today = await studioToday(orgId);
  const pastDate = nextStepDateRefusal(sent.nextStepDate, today);
  if (pastDate) return { error: pastDate };
  const after = mergeNextStep({ nextStep: existing.nextStep, date: existing.nextStepDate }, sent);
  return {
    data: {
      ...(sent.nextStep !== undefined ? { nextStep: after.nextStep } : {}),
      ...(sent.nextStepDate !== undefined ? { nextStepDate: after.date } : {}),
    },
  };
}

// ── 1b. Stage-to-Stage Conversion ───────────────────────────────────────────
//
// `stage` alone can't answer "how far did this get" for a lost deal — losing
// overwrites it to LOST, wiping whatever stage it died at (see routes §7).
// So each step below reads a durable, never-overwritten fact instead:
// versions.length (a revision happened), a linked Proforma row (one was
// issued), outcome === WON — none of which a later loss erases. Each step's
// "in" is scoped to the proposals that reached the step before it, so a rate
// is specifically about that transition, not a share of everything ever sent.

proposalsRouter.get('/funnel', requirePermission('pipeline.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const months = 6;
    const since = new Date();
    since.setMonth(since.getMonth() - months);

    const proposals = await prisma.proposal.findMany({
      where: { organizationId: orgId, deletedAt: null, createdAt: { gte: since } },
      select: { id: true, outcome: true, versions: { select: { id: true } } },
    });

    const proposalIds = proposals.map((p) => p.id);
    const proformaProposalIds = new Set(
      proposalIds.length === 0
        ? []
        : (
            await prisma.proforma.findMany({
              where: { sourceType: 'PROPOSAL', sourceId: { in: proposalIds } },
              select: { sourceId: true },
            })
          ).map((f) => f.sourceId),
    );

    const sent = proposals.length;
    const revised = proposals.filter((p) => p.versions.length >= 2);
    const proformaIssued = revised.filter((p) => proformaProposalIds.has(p.id));
    const won = proformaIssued.filter((p) => p.outcome === ProposalOutcome.WON);

    const step = (label: string, inCount: number, outCount: number) => {
      const rate = inCount > 0 ? Math.round((outCount / inCount) * 1000) / 10 : 0;
      const read =
        inCount === 0 ? 'No data yet' : rate >= 60 ? 'Healthy' : rate >= 35 ? 'Some drop-off' : 'Needs attention';
      return { step: label, in: inCount, movedOn: outCount, rate, read };
    };

    const steps = [
      step('Sent to revised', sent, revised.length),
      step('Revised to proforma issued', revised.length, proformaIssued.length),
      step('Proforma issued to won', proformaIssued.length, won.length),
    ];

    res.json({ success: true, months, steps });
  } catch (error) {
    next(error);
  }
});

// ── 2. List Proposals Register ──────────────────────────────────────────────

proposalsRouter.get('/', requirePermission('pipeline.read'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const { companyId, stage, kind } = req.query;
    const wantsCsv = req.query.format === 'csv';
    const { page, limit, skip, take } = parsePagination(
      req.query,
      wantsCsv ? { defaultLimit: 10000, maxLimit: 10000 } : { defaultLimit: 200, maxLimit: 500 },
    );

    const where: any = { organizationId: orgId, deletedAt: null };
    if (companyId && typeof companyId === 'string') where.companyId = companyId;
    if (stage && typeof stage === 'string') where.stage = stage as ProposalStage;
    if (kind && typeof kind === 'string') where.kind = kind as ProposalKind;

    const [proposalRows, total] = await Promise.all([
      prisma.proposal.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: {
          company: { select: { id: true, name: true, vertical: true } },
          owner: { select: { id: true, name: true } },
          wonVersion: true,
          versions: { orderBy: { n: 'desc' } },
          // The latest proposal document, for the list's "Document" link.
          documents: { select: { id: true, n: true, status: true }, orderBy: { n: 'desc' }, take: 1 },
        },
      }),
      prisma.proposal.count({ where }),
    ]);

    // sourceId is a polymorphic pointer (§7), not a schema relation — see the
    // /pipeline handler above for why. Same batch-and-group here.
    const proformasByProposal = new Map<string, Awaited<ReturnType<typeof prisma.proforma.findMany>>>();
    if (proposalRows.length > 0) {
      const proformas = await prisma.proforma.findMany({
        where: { sourceType: 'PROPOSAL', sourceId: { in: proposalRows.map((p) => p.id) } },
      });
      for (const pf of proformas) {
        const list = proformasByProposal.get(pf.sourceId) ?? [];
        list.push(pf);
        proformasByProposal.set(pf.sourceId, list);
      }
    }
    const showValues = canSeeDealValues(req.user!);
    // `active` is the shared rule (QA19 fixes plan, F01): the list's Active and
    // Closed tabs split on it rather than on the outcome alone.
    const proposals = proposalRows.map((p) =>
      maskDealValues({ ...p, active: isActiveDeal(p), proformas: proformasByProposal.get(p.id) ?? [] }, showValues),
    );

    if (wantsCsv) {
      const csv = toCsv(proposals, [
        { label: 'Company', value: (p) => p.company.name },
        { label: 'Kind', value: (p) => codeWord(p.kind) },
        { label: 'Owner', value: (p) => p.owner.name },
        { label: 'Stage', value: (p) => codeWord(p.stage, STAGE_WORD) },
        { label: 'Outcome', value: (p) => codeWord(p.outcome) },
        { label: 'Latest version value', value: (p) => (showValues && p.versions[0] ? Number(p.versions[0].value) : '') },
        { label: 'Lost reason', value: (p) => p.lostReason ?? '' },
        { label: 'Created', value: (p) => p.createdAt.toISOString().slice(0, 10) },
      ]);
      sendCsv(res, `proposals-${new Date().toISOString().slice(0, 10)}`, csv);
      return;
    }

    /*
     * The tiles, from the whole register rather than the page that came back:
     * the same count and value the Pipeline board's headline shows.
     */
    const activeRows = await prisma.proposal.findMany({
      where: { organizationId: orgId, ...(where.companyId ? { companyId: where.companyId } : {}), ...ACTIVE_DEAL_WHERE },
      select: { versions: { orderBy: { n: 'desc' }, take: 1, select: { value: true } } },
    });
    const active = {
      count: activeRows.length,
      value: showValues ? Math.round(activeRows.reduce((s, p) => s + Number(p.versions[0]?.value ?? 0), 0)) : null,
    };

    res.json({
      success: true,
      proposals,
      active,
      canSeeValues: showValues,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (error) {
    next(error);
  }
});

// ── 3. Create Proposal with initial v1 Version ──────────────────────────────

const proposalCreateSchema = z.object({
  companyId: z.string().min(1, 'Company is required'),
  kind: z.nativeEnum(ProposalKind).default(ProposalKind.RETAINER),
  ownerId: z.string().optional(),
  // Both optional on request — a proposal can be logged before there's a real
  // number or a written scope yet. Falls back to 0 / empty rather than null:
  // ProposalVersion.value and .scopeSummary aren't nullable columns, and a
  // ProposalVersion with no value at all would break every reader downstream
  // that assumes a real number (pipeline totals, weighted value, forecast).
  // ₹0 is already a real, displayed state — Pipeline's "not yet quoted" stat
  // is exactly this.
  initialValue: z.number().min(0, 'Proposal value cannot be negative').optional().default(0),
  scopeSummary: z.string().optional().default(''),
  fileUrl: z.string().url().optional().or(z.literal('')),
  // A new deal is an open deal: it starts with what happens next.
  ...nextStepFields,
});

proposalsRouter.post('/', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = proposalCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const { companyId, kind, ownerId, initialValue, scopeSummary, fileUrl } = parsed.data;

    const company = await prisma.company.findFirst({ where: { id: companyId, organizationId: orgId } });
    if (!company) {
      res.status(404).json({ success: false, error: 'Company not found' });
      return;
    }

    const step = await nextStepForSave(
      orgId,
      { nextStep: null, nextStepDate: null },
      { nextStep: parsed.data.nextStep, nextStepDate: parsed.data.nextStepDate },
    );
    if ('error' in step) {
      res.status(400).json({ success: false, error: step.error });
      return;
    }

    const result = await prisma.$transaction(async (tx) => {
      const proposal = await tx.proposal.create({
        data: {
          organizationId: orgId,
          companyId,
          kind,
          ownerId: ownerId || req.user!.userId,
          stage: ProposalStage.PROPOSAL_SENT,
          ...step.data,
          // Sending the proposal is contact.
          lastTouchedAt: new Date(),
        },
      });

      const version = await tx.proposalVersion.create({
        data: {
          proposalId: proposal.id,
          n: 1,
          value: initialValue,
          scopeSummary: scopeSummary.trim(),
          fileUrl: fileUrl || null,
        },
      });

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: proposal.id,
          actorId: req.user!.userId,
          verb: 'proposal_created',
          payload: { version: 'v1', value: initialValue, companyName: company.name },
        },
      });

      return { proposal, version };
    });

    res.status(201).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
});

// ── 4. Add Immutable Version v(N+1) ─────────────────────────────────────────

const versionCreateSchema = z.object({
  // Same relaxation as v1's own create schema above: optional, falls back to
  // 0 / empty rather than null — a revised version isn't always re-priced
  // right away, and neither column is nullable.
  // Left out, a revised version keeps the value of the one before it (the
  // route fills it in); only a first version falls back to 0.
  value: z.number().min(0, 'Value cannot be negative').optional(),
  scopeSummary: z.string().optional().default(''),
  fileUrl: z.string().url().optional().or(z.literal('')),
  /*
   * Retainer or one-off, settable only while the deal has no versions.
   *
   * A promoted lead reaches the board at Prospect with `kind` defaulted, because
   * outreach has no field for it — the decision is genuinely made when somebody
   * sits down to write the proposal. So the form that writes version one offers
   * it, and this is where it lands. Ignored on a revision: by then a quote has
   * gone out under one heading or the other, and changing it silently rewrites
   * what the client was told they were buying.
   */
  kind: z.nativeEnum(ProposalKind).optional(),
  // A version moves the stage; the deal stays open, so it needs its next step.
  ...nextStepFields,
});

proposalsRouter.post('/:id/versions', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = versionCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const proposal = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: { versions: { orderBy: { n: 'desc' } } },
    });

    if (!proposal) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }

    if (proposal.outcome === ProposalOutcome.WON) {
      res.status(400).json({ success: false, error: 'Cannot add versions to a proposal that is already won.' });
      return;
    }
    // Lost or expired too: a version moved the stage to In negotiation while
    // the outcome stayed Lost, and the deal sat stuck between the two.
    if (proposal.outcome) {
      res.status(400).json({ success: false, error: 'This deal is closed. Reopen it first, or start a new proposal.' });
      return;
    }

    const step = await nextStepForSave(orgId, proposal, parsed.data);
    if ('error' in step) {
      res.status(400).json({ success: false, error: step.error });
      return;
    }

    const highestN = proposal.versions[0]?.n || 0;
    const nextN = highestN + 1;

    const version = await prisma.proposalVersion.create({
      data: {
        proposalId: id,
        n: nextN,
        // Blank means "not re-priced": the last version's value, not ₹0 — a
        // BD (who cannot see values) logging a scope change wiped the deal.
        value: parsed.data.value ?? proposal.versions[0]?.value ?? 0,
        scopeSummary: parsed.data.scopeSummary.trim(),
        fileUrl: parsed.data.fileUrl || null,
      },
    });

    /*
     * Where this version leaves the deal.
     *
     * "In negotiation is more than one version" is the rule this file already
     * states elsewhere, but the update here was unconditional. That was
     * harmless while every proposal was CREATED with version one — this
     * endpoint only ever added a second — and it stopped being harmless when
     * promoted leads arrived at Prospect with no versions at all: writing their
     * first proposal jumped them straight to In negotiation, skipping Proposal
     * sent, which is the stage that version actually represents.
     */
    const stageTo = nextN === 1 ? ProposalStage.PROPOSAL_SENT : ProposalStage.IN_NEGOTIATION;

    await prisma.proposal.update({
      where: { id },
      data: {
        stage: stageTo,
        // Only on the first version — see the schema note above.
        ...(parsed.data.kind && nextN === 1 ? { kind: parsed.data.kind } : {}),
        ...step.data,
        // A version sent is contact.
        lastTouchedAt: new Date(),
      },
    });

    /*
     * What the trail has to be able to answer.
     *
     * "Proposal version added, n: 2, value: 480000" does not say the deal moved
     * from Proposal sent to In negotiation, and it does not say what the number
     * was before it was revised — which is the whole question somebody asks a
     * month later. Both are known right here and were both thrown away.
     *
     * `previousValue` is a money key, so it is stripped from the payload for
     * anybody without `money.figures`, exactly like `value` — see
     * utils/activityAccess.ts.
     */
    const previous = proposal.versions[0];

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'proposal_version_added',
        payload: {
          n: nextN,
          value: parsed.data.value,
          ...(previous ? { previousValue: Number(previous.value) } : {}),
          stageFrom: proposal.stage,
          stageTo,
        },
      },
    });

    res.status(201).json({ success: true, version });
  } catch (error) {
    next(error);
  }
});

// ── 5. Mark Verbal Yes ───────────────────────────────────────────────────────
//
// §3 and §8 of the brief: stage is derived, never typed — a version moves it
// to Proposal sent/In negotiation, a proforma moves it to Proforma issued, an
// outcome moves it to Won/Lost. The ONE manual transition the brief allows is
// flagging a verbal agreement before anything is signed (§8: "Manual flag ->
// Verbal yes"). This endpoint used to accept any stage from the request body,
// which let a caller hand-set WON or LOST without ever creating a won version
// or an outcome — silently corrupting close-rate and pipeline-value math.
// It is now that one flag, and nothing else.

const verbalYesSchema = z.object({ ...nextStepFields });

proposalsRouter.patch('/:id/stage', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const { stage } = req.body;
    const sentStep = verbalYesSchema.safeParse(req.body);
    if (!sentStep.success) {
      res.status(400).json({ success: false, error: sentStep.error.issues[0].message });
      return;
    }
    if (stage !== ProposalStage.VERBAL_YES) {
      res.status(400).json({
        success: false,
        error:
          'Stage is derived from records, not set directly. The only manual flag is marking a proposal as Verbal yes.',
      });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.proposal.findFirst({ where: { id, organizationId: orgId, deletedAt: null } });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }
    if (existing.outcome) {
      res.status(400).json({ success: false, error: 'This proposal is already resolved.' });
      return;
    }
    if (existing.stage !== ProposalStage.PROFORMA_ISSUED) {
      res.status(400).json({
        success: false,
        error: 'Verbal yes can only be flagged once a proforma has been issued.',
      });
      return;
    }

    // What happens next after a verbal yes, if they said.
    const step = await nextStepForSave(orgId, existing, sentStep.data);
    if ('error' in step) {
      res.status(400).json({ success: false, error: step.error });
      return;
    }

    const updated = await prisma.proposal.update({
      where: { id },
      data: { stage: ProposalStage.VERBAL_YES, verbalYesAt: new Date(), ...step.data, lastTouchedAt: new Date() },
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'verbal_yes',
        payload: { stageFrom: existing.stage, stageTo: ProposalStage.VERBAL_YES },
      },
    });

    res.json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
});

// ── 5b. Override Win Probability ────────────────────────────────────────────
//
// Stage still isn't hand-set — this is the one other manual number the brief
// allows: "weighted = current version value x stage probability, with a per
// deal override" (§8, §12). Null clears it back to the stage-derived default.

const probabilitySchema = z.object({
  probabilityOverride: z.number().min(0).max(100).nullable(),
});

proposalsRouter.patch('/:id/probability', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = probabilitySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.proposal.findFirst({ where: { id, organizationId: orgId, deletedAt: null } });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }
    if (existing.outcome) {
      res.status(400).json({ success: false, error: 'This proposal is already resolved.' });
      return;
    }

    const updated = await prisma.proposal.update({
      where: { id },
      data: { probabilityOverride: parsed.data.probabilityOverride },
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'probability_overridden',
        payload: { probabilityOverride: parsed.data.probabilityOverride },
      },
    });

    res.json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
});

// ── 6. Win Proposal ─────────────────────────────────────────────────────────

const winSchema = z.object({
  versionId: z.string().min(1, 'Winning version ID is required'),
});

proposalsRouter.post('/:id/win', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = winSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const { versionId } = parsed.data;

    const proposal = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: { company: true },
    });

    if (!proposal) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }

    /*
     * A deal is settled once. See the note on /lose below — this is the same
     * hole from the other side: winning an already-won proposal would build a
     * SECOND retainer or project from it, and winning a lost one would bring a
     * dead deal back as live work.
     */
    if (proposal.outcome) {
      res.status(400).json({
        success: false,
        error:
          proposal.outcome === ProposalOutcome.WON
            ? 'This deal is already won.'
            : 'This deal was marked lost. Reopen it first, then win it.',
      });
      return;
    }

    const version = await prisma.proposalVersion.findFirst({
      where: { id: versionId, proposalId: id },
    });

    if (!version) {
      res.status(404).json({ success: false, error: 'Winning version not found for this proposal' });
      return;
    }

    // Atomic win transaction: update proposal + graduate company to CLIENT
    const result = await prisma.$transaction(async (tx) => {
      const wonProposal = await tx.proposal.update({
        where: { id },
        data: {
          stage: ProposalStage.WON,
          outcome: ProposalOutcome.WON,
          wonVersionId: version.id,
          wonAt: new Date(),
          lastTouchedAt: new Date(),
        },
      });

      // Graduate Company to CLIENT status
      await tx.company.update({
        where: { id: proposal.companyId },
        data: { status: CompanyStatus.CLIENT },
      });

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'proposal_won',
          payload: {
            version: `v${version.n}`,
            value: version.value,
            companyName: proposal.company.name,
            stageFrom: proposal.stage,
            stageTo: ProposalStage.WON,
          },
        },
      });

      return wonProposal;
    });

    res.json({ success: true, proposal: result });
  } catch (error) {
    next(error);
  }
});

// ── 7. Lose Proposal ────────────────────────────────────────────────────────

const loseSchema = z.object({
  lostReason: z.string().min(1, 'Lost reason is required'),
});

proposalsRouter.post('/:id/lose', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = loseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    // `orgId` was read and then never used — the update went straight to the id.
    // Losing somebody else's deal is a quiet kind of damage: it does not error,
    // it just moves a stranger's proposal to LOST with a reason they never
    // wrote. POST /:id/win, sixty lines above, has always checked this.
    const existing = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      select: {
        id: true,
        stage: true,
        outcome: true,
        companyId: true,
        company: { select: { id: true, name: true, status: true } },
      },
    });

    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }

    if (existing.outcome === ProposalOutcome.LOST) {
      res.status(400).json({ success: false, error: 'This deal is already marked lost.' });
      return;
    }

    /*
     * ─── Losing a deal that was won ─────────────────────────────────────────
     *
     * Nothing checked this, and the board offered the move: dragging a card
     * from Won to Lost was accepted, the outcome flipped — and NOTHING ELSE
     * moved. `wonAt` and `wonVersionId` stayed, the retainer or project the win
     * created stayed live, and the company stayed a CLIENT, which is what
     * somebody noticed. The deal then counted on both sides of the win rate.
     *
     * Winning is not a label on a proposal; it is what BUILT the work. So the
     * question is not "was this won" but "is anything still running because of
     * it":
     *
     *   nothing live   → allowed. A win pressed by mistake, or a client whose
     *                    retainer has already been stopped, and the record
     *                    should say what actually happened.
     *   something live → refused, naming what has to be dealt with first.
     *                    Stopping a retainer closes its months and cancelling a
     *                    project settles its cost — real decisions with their
     *                    own screens, not something a drag does silently.
     */
    const wasWon = existing.outcome === ProposalOutcome.WON;

    if (wasWon) {
      const [liveRetainers, liveProjects] = await Promise.all([
        prisma.retainer.findMany({
          where: { organizationId: orgId, sourceProposalId: id, status: RetainerStatus.ACTIVE },
          select: { id: true },
        }),
        prisma.project.findMany({
          /*
           * Live AND not thrown away.
           *
           * Without the second half this refused to mark a deal lost because
           * of a project sitting in the bin — and the refusal said "cancel it
           * first", which could not be done: a deleted project is not on the
           * client, not on the board, and PATCH refuses it. A deal could
           * become impossible to close.
           */
          where: { organizationId: orgId, sourceProposalId: id, status: ProjectStatus.LIVE, deletedAt: null },
          select: { id: true, name: true },
        }),
      ]);

      if (liveRetainers.length > 0 || liveProjects.length > 0) {
        const todo = [
          liveRetainers.length > 0 ? 'stop the retainer' : null,
          liveProjects.length > 0
            ? `cancel ${liveProjects.length === 1 ? `“${liveProjects[0].name}”` : `${liveProjects.length} live projects`}`
            : null,
        ]
          .filter(Boolean)
          .join(' and ');

        res.status(400).json({
          success: false,
          error: `This deal was won and the work it created is still running, so ${todo} first. Losing it now would leave the work live and ${existing.company.name} a client.`,
        });
        return;
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const proposal = await tx.proposal.update({
        where: { id },
        data: {
          stage: ProposalStage.LOST,
          outcome: ProposalOutcome.LOST,
          lostReason: parsed.data.lostReason.trim(),
          lastTouchedAt: new Date(),
          // The record cannot claim both. A proposal saying it was won on v2
          // AND lost is the state that made this findable in the first place.
          ...(wasWon ? { wonVersionId: null, wonAt: null } : {}),
        },
      });

      /*
       * And what the company is now.
       *
       * Winning is the only thing that makes a client, and nothing ever took it
       * back — so a company whose only won deal had just been marked lost
       * stayed a CLIENT for ever. It is derived here from what is actually
       * live:
       *
       *   still has live work, or another won deal → CLIENT, unchanged
       *   had work, and none of it is running now  → PAST — they were a client
       *   never had any work at all                → PROSPECT — the win was a
       *                                              mis-click, and they are
       *                                              back where they were
       */
      let companyStatusTo: CompanyStatus | null = null;

      if (wasWon) {
        const [activeRetainers, liveProjects, otherWins, everRetainers, everProjects] = await Promise.all([
          tx.retainer.count({ where: { companyId: existing.companyId, status: RetainerStatus.ACTIVE } }),
          // A project in the bin is not live work, and counting it as such
          // left the company a CLIENT with nothing behind it — the exact state
          // the block above exists to prevent.
          tx.project.count({ where: { companyId: existing.companyId, status: ProjectStatus.LIVE, deletedAt: null } }),
          tx.proposal.count({
            where: { companyId: existing.companyId, outcome: ProposalOutcome.WON, deletedAt: null, NOT: { id } },
          }),
          tx.retainer.count({ where: { companyId: existing.companyId } }),
          tx.project.count({ where: { companyId: existing.companyId, deletedAt: null } }),
        ]);

        if (activeRetainers === 0 && liveProjects === 0 && otherWins === 0) {
          companyStatusTo = everRetainers + everProjects > 0 ? CompanyStatus.PAST : CompanyStatus.PROSPECT;
          await tx.company.update({
            where: { id: existing.companyId },
            data: { status: companyStatusTo },
          });
        }
      }

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'proposal_lost',
          payload: {
            companyName: existing.company.name,
            // The stage it died at. Named before `stageFrom` existed, kept
            // because rows already carry it and a test asserts it; the feed
            // reads either.
            lostFromStage: existing.stage,
            stageTo: ProposalOutcome.LOST,
            lostReason: parsed.data.lostReason.trim(),
            ...(wasWon ? { reversedAWin: true } : {}),
            ...(companyStatusTo
              ? { companyStatusFrom: existing.company.status, companyStatusTo }
              : {}),
          },
        },
      });

      return proposal;
    });

    res.json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
});

// ── 7b. Reopen a lost deal ──────────────────────────────────────────────────
//
// "Mark lost" was for ever. A mis-click, or a client who came back a week
// later, left a deal counted as a defeat in the win rate with no way out but a
// new proposal — which loses every version and note on this one.
//
// It goes back to the stage it was lost from, while that was a live stage. A
// deal lost after it was won (its work already stopped) goes back to Verbal
// yes — they did agree once — rather than to Won, which would claim work
// that is not running. One lost before stages were recorded goes back to
// Proposal sent. The reason it was lost stays in Activity, with this.

const LIVE_STAGES: ProposalStage[] = [
  ProposalStage.PROSPECT,
  ProposalStage.PROPOSAL_SENT,
  ProposalStage.IN_NEGOTIATION,
  ProposalStage.PROFORMA_ISSUED,
  ProposalStage.VERBAL_YES,
];

proposalsRouter.post('/:id/reopen', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      select: { id: true, outcome: true, lostReason: true, company: { select: { name: true, archivedAt: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }
    if (existing.outcome !== ProposalOutcome.LOST) {
      res.status(409).json({ success: false, error: 'Only a lost deal can be reopened.' });
      return;
    }
    if (existing.company.archivedAt) {
      res.status(409).json({
        success: false,
        error: `${existing.company.name} has been removed. Make the company active again first.`,
      });
      return;
    }

    const lostRow = await prisma.activity.findFirst({
      where: { organizationId: orgId, entityType: 'Proposal', entityId: id, verb: 'proposal_lost' },
      orderBy: { at: 'desc' },
      select: { payload: true },
    });
    const lostFrom = (lostRow?.payload as { lostFromStage?: string } | null)?.lostFromStage;
    const stageTo = LIVE_STAGES.includes(lostFrom as ProposalStage)
      ? (lostFrom as ProposalStage)
      : lostFrom === ProposalStage.WON
        ? ProposalStage.VERBAL_YES
        : ProposalStage.PROPOSAL_SENT;

    const updated = await prisma.$transaction(async (tx) => {
      const proposal = await tx.proposal.update({
        where: { id },
        data: { outcome: null, stage: stageTo, lostReason: null, lastTouchedAt: new Date() },
      });
      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'proposal_reopened',
          payload: {
            companyName: existing.company.name,
            stageFrom: ProposalStage.LOST,
            stageTo,
            lostReason: existing.lostReason,
          },
        },
      });
      return proposal;
    });

    res.json({ success: true, proposal: updated, stage: stageTo });
  } catch (error) {
    next(error);
  }
});

// ── 8. Edit a Proposal ──────────────────────────────────────────────────────
//
// Everything about it, in one form.
//
// This used to allow the owner and the kind and nothing else — the figure was
// a version, a version was immutable, and a re-price was v(N+1). That is still
// the right way to RE-QUOTE, and "Add version" still does it. But it left no
// way to CORRECT one: ₹50,000 typed as ₹5,00,000, the wrong deck linked, the
// scope pasted from another client. The only route was a new version, which
// then counted the typo as a discount "given away in negotiation".
//
// So the version fields here correct the version in place — the winning one
// if the deal is won, otherwise the latest — and the activity log keeps what
// they were before, which is the trail the immutability was there to protect.
//
// The company moves only while the deal is still open and nothing has gone to
// the client against it. A won deal has already made its company a client and
// built work there; a proforma is a document the first company holds.

const proposalEditSchema = z
  .object({
    ownerId: z.string().min(1).optional(),
    kind: z.nativeEnum(ProposalKind).optional(),
    companyId: z.string().min(1).optional(),
    value: z.number().min(0, 'The value cannot be negative').optional(),
    scopeSummary: z.string().max(5000).optional(),
    fileUrl: z.string().trim().max(2000).nullable().optional(),
    /** Why it was lost — asked once when it was marked lost, and then never shown or correctable. */
    lostReason: z.string().trim().min(1, 'Say why it was lost').max(2000).optional(),
    sentAt: z
      .string()
      .refine((v) => !Number.isNaN(Date.parse(v)), 'That date is not a real date')
      .optional(),
    // An edit leaves an open deal open, so it needs its next step. Editing it
    // is not contact, so the last touch does not move.
    ...nextStepFields,
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Nothing to change',
  });

proposalsRouter.patch('/:id', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = proposalEditSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const { ownerId, kind, companyId, value, scopeSummary, fileUrl, sentAt, nextStep, nextStepDate, lostReason } = parsed.data;

    // Changing a figure means seeing it first.
    if (value !== undefined && !canSeeDealValues(req.user!)) {
      res.status(403).json({ success: false, error: 'Only Management can change what a deal is worth.' });
      return;
    }

    const existing = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: {
        company: { select: { id: true, name: true } },
        versions: { orderBy: { n: 'desc' }, take: 1 },
        wonVersion: true,
      },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }

    // The version being corrected: the one that won, or the one on the table.
    const version = existing.wonVersion ?? existing.versions[0] ?? null;

    if (lostReason !== undefined && existing.outcome !== ProposalOutcome.LOST) {
      res.status(400).json({ success: false, error: 'Only a lost deal has a reason it was lost.' });
      return;
    }
    const lostReasonChanged = lostReason !== undefined && lostReason !== (existing.lostReason ?? '');

    const ownerChanged = ownerId !== undefined && ownerId !== existing.ownerId;
    const kindChanged = kind !== undefined && kind !== existing.kind;
    const companyChanged = companyId !== undefined && companyId !== existing.companyId;

    const nextSentAt = sentAt !== undefined ? new Date(sentAt) : undefined;
    const versionData = {
      ...(value !== undefined && version && Number(version.value) !== value ? { value } : {}),
      ...(scopeSummary !== undefined && version && scopeSummary.trim() !== version.scopeSummary
        ? { scopeSummary: scopeSummary.trim() }
        : {}),
      ...(fileUrl !== undefined && version && (fileUrl || null) !== version.fileUrl ? { fileUrl: fileUrl || null } : {}),
      ...(nextSentAt && version && nextSentAt.toISOString().slice(0, 10) !== version.sentAt.toISOString().slice(0, 10)
        ? { sentAt: nextSentAt }
        : {}),
    };
    const versionChanged = Object.keys(versionData).length > 0;

    const askedForVersion =
      value !== undefined || scopeSummary !== undefined || fileUrl !== undefined || sentAt !== undefined;
    if (askedForVersion && !version) {
      res.status(400).json({
        success: false,
        error: 'Nothing has been quoted on this deal yet. Write the proposal first, then its figures can be corrected.',
      });
      return;
    }

    /*
     * Resending the values a proposal already has must not write the row.
     *
     * `updatedAt` is what the pipeline board reads as "days in this stage" and
     * what the daily brief reads as "no activity in N days" (routes/brief.ts).
     * A save that changed nothing would reset that clock, and a deal nobody
     * has touched in three weeks would come back looking freshly worked —
     * which is the one thing those two numbers exist to prevent.
     */
    const step = await nextStepForSave(orgId, existing, { nextStep, nextStepDate });
    if ('error' in step) {
      res.status(400).json({ success: false, error: step.error });
      return;
    }
    const stepChanged =
      ('nextStep' in step.data && (step.data.nextStep ?? null) !== (existing.nextStep ?? null)) ||
      ('nextStepDate' in step.data &&
        (step.data.nextStepDate ? dayKey(step.data.nextStepDate) : null) !==
          (existing.nextStepDate ? dayKey(existing.nextStepDate) : null));

    if (!ownerChanged && !kindChanged && !companyChanged && !versionChanged && !stepChanged && !lostReasonChanged) {
      const { company: _company, versions: _versions, wonVersion: _won, ...unchanged } = existing;
      res.json({ success: true, proposal: unchanged });
      return;
    }

    // Which kind it is decides what winning builds — a retainer or a project
    // (§11.1 step 11). Once that has happened the answer is on the ground, and
    // changing the label here would describe work that was never done.
    if (kindChanged && existing.outcome !== null) {
      res.status(400).json({
        success: false,
        error: 'This proposal is already closed. The retainer or project was settled when it was won or lost.',
      });
      return;
    }

    let newCompany: { id: string; name: string } | null = null;
    if (companyChanged) {
      if (existing.outcome !== null) {
        res.status(400).json({
          success: false,
          error:
            existing.outcome === 'WON'
              ? 'This deal is won. It made its company a client and built work there, so it stays with that company.'
              : 'This deal is closed, so it stays with the company it was lost with.',
        });
        return;
      }
      const proformas = await prisma.proforma.count({
        where: { sourceType: 'PROPOSAL', sourceId: id, status: { not: 'CANCELLED' } },
      });
      if (proformas > 0) {
        res.status(400).json({
          success: false,
          error: 'A proforma has gone out against this deal, addressed to this company. Cancel it first to move the deal.',
        });
        return;
      }
      newCompany = await prisma.company.findFirst({
        where: { id: companyId, organizationId: orgId },
        select: { id: true, name: true },
      });
      if (!newCompany) {
        res.status(404).json({ success: false, error: 'That company is not in Flowzen' });
        return;
      }
    }

    if (ownerChanged) {
      const owner = await prisma.user.findFirst({
        where: { id: ownerId, organizationId: orgId, active: true },
        select: { id: true },
      });
      if (!owner) {
        res.status(404).json({ success: false, error: 'That person is not on the team' });
        return;
      }
    }

    const updated = await prisma.$transaction(async (tx) => {
      const proposal =
        ownerChanged || kindChanged || companyChanged || stepChanged || lostReasonChanged
          ? await tx.proposal.update({
              where: { id },
              data: {
                ...(lostReasonChanged ? { lostReason } : {}),
                ...(ownerChanged ? { ownerId } : {}),
                ...(kindChanged ? { kind } : {}),
                ...(companyChanged ? { companyId } : {}),
                ...(stepChanged ? step.data : {}),
              },
            })
          : await tx.proposal.findUniqueOrThrow({ where: { id } });

      const correctedVersion =
        versionChanged && version
          ? await tx.proposalVersion.update({ where: { id: version.id }, data: versionData })
          : version;

      const changed = {
        ...changesBetween(existing, proposal, ['ownerId', 'kind', 'nextStep', 'nextStepDate', 'lostReason']),
        ...(companyChanged && newCompany ? { company: { from: existing.company.name, to: newCompany.name } } : {}),
        ...(versionChanged && version && correctedVersion
          ? changesBetween(version, correctedVersion, ['value', 'scopeSummary', 'fileUrl', 'sentAt'])
          : {}),
      };

      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'proposal_edited',
          payload: {
            companyName: newCompany?.name ?? existing.company.name,
            ...(version ? { versionN: version.n } : {}),
            changed,
          } as Prisma.InputJsonValue,
        },
      });

      return proposal;
    });

    res.json({ success: true, proposal: updated });
  } catch (error) {
    next(error);
  }
});

// ── 8b. Log a touch, and set the last contact date ──────────────────────────
//
// A call, a WhatsApp, an email or a meeting with the client is contact, and
// nothing recorded it: "going stale" counted from the last version sent, so a
// deal chased every week still read as untouched. A touch says how, what was
// said, and what happens next — and moves the last touch to now.
//
// "Set last contact date" is for the record as it should have been: deals
// imported with the import date as their history. A date, not in the future,
// written to Activity with what it replaced. Correcting the record does not
// need a next step.

proposalsRouter.post('/:id/touch', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = touchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const existing = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: { company: { select: { name: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }
    if (existing.outcome) {
      res.status(400).json({ success: false, error: 'This deal is closed. A new conversation with them is a new proposal.' });
      return;
    }
    const pastDate = nextStepDateRefusal(parsed.data.nextStepDate, await studioToday(orgId));
    if (pastDate) {
      res.status(400).json({ success: false, error: pastDate });
      return;
    }

    const { channel, note, nextStep, nextStepDate } = parsed.data;
    // Optional: left out, the next step stays as it was; blank, it is cleared.
    const after = mergeNextStep({ nextStep: existing.nextStep, date: existing.nextStepDate }, { nextStep, nextStepDate });
    const proposal = await prisma.$transaction(async (tx) => {
      const updated = await tx.proposal.update({
        where: { id },
        data: {
          lastTouchedAt: new Date(),
          ...(nextStep !== undefined ? { nextStep: after.nextStep } : {}),
          ...(nextStepDate !== undefined ? { nextStepDate: after.date } : {}),
        },
      });
      await tx.activity.create({
        data: {
          organizationId: orgId,
          entityType: 'Proposal',
          entityId: id,
          actorId: req.user!.userId,
          verb: 'touch_logged',
          payload: { companyName: existing.company.name, channel, note, nextStep, nextStepDate },
        },
      });
      return updated;
    });
    res.status(201).json({ success: true, proposal, message: `${CHANNEL_LABEL[channel]} logged.` });
  } catch (error) {
    next(error);
  }
});

proposalsRouter.patch('/:id/last-contact', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = lastContactSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const refusal = lastContactRefusal(parsed.data.lastTouchedAt, await studioToday(orgId));
    if (refusal) {
      res.status(400).json({ success: false, error: refusal });
      return;
    }
    const result = await setDealLastContact(orgId, req.user!.userId, [String(req.params.id)], parsed.data.lastTouchedAt);
    if (result.updated === 0) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }
    res.json({ success: true, updated: result.updated });
  } catch (error) {
    next(error);
  }
});

/** The same, for several deals at once — imported data corrected in one go. */
proposalsRouter.post('/last-contact', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = bulkLastContactSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const refusal = lastContactRefusal(parsed.data.lastTouchedAt, await studioToday(orgId));
    if (refusal) {
      res.status(400).json({ success: false, error: refusal });
      return;
    }
    const result = await setDealLastContact(orgId, req.user!.userId, parsed.data.ids, parsed.data.lastTouchedAt);
    res.json({ success: true, updated: result.updated });
  } catch (error) {
    next(error);
  }
});

/** Sets the last contact date on this org's deals, one Activity row each with what it replaced. */
async function setDealLastContact(orgId: string, actorId: string, ids: string[], date: string): Promise<{ updated: number }> {
  const rows = await prisma.proposal.findMany({
    where: { id: { in: ids }, organizationId: orgId, deletedAt: null },
    select: { id: true, lastTouchedAt: true, company: { select: { name: true } } },
  });
  if (rows.length === 0) return { updated: 0 };
  const at = asStoredDay(date);
  await prisma.$transaction(async (tx) => {
    await tx.proposal.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { lastTouchedAt: at } });
    await tx.activity.createMany({
      data: rows.map((r) => ({
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: r.id,
        actorId,
        verb: 'last_contact_set',
        payload: { companyName: r.company.name, from: r.lastTouchedAt ? dayKey(r.lastTouchedAt) : null, to: date },
      })),
    });
  });
  return { updated: rows.length };
}

// ── 9. Delete a Proposal ────────────────────────────────────────────────────
//
// The case this exists for is the only one it allows: a proposal logged by
// mistake, against the wrong company or twice over, that nothing has happened
// to yet. Everything past that point is refused, because a proposal is read by
// more than the pipeline board:
//
//   · the funnel and the win rate count won and lost proposals, so removing
//     one silently improves or worsens a number nobody edited;
//   · a won proposal graduated its company to CLIENT and seeded the project or
//     retainer through sourceProposalId, which would then point at nothing;
//   · a proforma raised against it is a document that went to a client.
//
// Soft delete, per §16 — the row stays, GET /trash lists it and
// POST /:id/restore puts it back.

proposalsRouter.get('/trash', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    // Same key the register and projects' own /trash use, so a caller reads
    // deleted proposals exactly the way it reads live ones.
    const proposals = await prisma.proposal.findMany({
      where: { organizationId: orgId, deletedAt: { not: null } },
      orderBy: { deletedAt: 'desc' },
      take: 100,
      include: {
        company: { select: { id: true, name: true } },
        owner: { select: { id: true, name: true } },
        versions: { orderBy: { n: 'desc' }, take: 1 },
      },
    });
    const showValues = canSeeDealValues(req.user!);
    res.json({ success: true, proposals: proposals.map((p) => maskDealValues(p, showValues)) });
  } catch (error) {
    next(error);
  }
});

proposalsRouter.delete('/:id', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const proposal = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: null },
      include: { company: { select: { name: true } } },
    });
    if (!proposal) {
      res.status(404).json({ success: false, error: 'Proposal not found' });
      return;
    }

    if (proposal.outcome === ProposalOutcome.LOST) {
      res.status(400).json({
        success: false,
        error: 'This proposal was lost. It stays, because the win rate counts it, and hiding it would not make the number truer.',
      });
      return;
    }

    /*
     * ─── Deleting a deal that was won ───────────────────────────────────────
     *
     * This refused outright, and the refusal was aimed at the right thing: a
     * won proposal is what BUILT the retainer or the project, and deleting the
     * reason work exists leaves the work pointing at nothing.
     *
     * But it was drawn around the wrong case. The commonest won proposal
     * anybody wants gone is one that was never really won — a card dragged
     * into the wrong column, a duplicate entered twice. Nothing was built on
     * it, and the only remedy the system offered was to mark it LOST, which
     * puts a deal that never existed on the losing side of the win rate. That
     * is a worse lie than deleting it.
     *
     * So: a win with work behind it still refuses, and now says which work.
     * A win with nothing behind it can go.
     */
    const wasWon = proposal.outcome === ProposalOutcome.WON;
    if (wasWon) {
      const [retainers, projects] = await Promise.all([
        prisma.retainer.findMany({
          where: { organizationId: orgId, sourceProposalId: id },
          select: { id: true, status: true },
        }),
        prisma.project.findMany({
          where: { organizationId: orgId, sourceProposalId: id, deletedAt: null },
          select: { id: true, name: true },
        }),
      ]);

      if (retainers.length > 0 || projects.length > 0) {
        // Stopped or delivered counts too: the work happened BECAUSE of this,
        // and its history reads back through the deal that sold it.
        const built = [
          retainers.length > 0 ? 'a retainer' : null,
          projects.length > 0
            ? projects.length === 1
              ? `the project “${projects[0].name}”`
              : `${projects.length} projects`
            : null,
        ]
          .filter(Boolean)
          .join(' and ');
        res.status(400).json({
          success: false,
          error: `${built.charAt(0).toUpperCase()}${built.slice(1)} came from this proposal, so it cannot be deleted. Mark it lost instead if the deal fell through.`,
        });
        return;
      }
    }

    const proforma = await prisma.proforma.findFirst({
      where: { organizationId: orgId, sourceType: 'PROPOSAL', sourceId: id },
      select: { number: true },
    });
    if (proforma) {
      res.status(400).json({
        success: false,
        error: `Proforma ${proforma.number} was raised against this proposal. Cancel that first. It is a document the client has.`,
      });
      return;
    }

    /*
     * Deleting the win has to take the client status with it.
     *
     * §3: a company is a CLIENT because a proposal was won. Remove the only
     * won proposal and leave the status alone and you have a client nobody
     * sold anything to — which is exactly the inconsistency the audit found
     * sitting in this database. Same derivation the lose route uses.
     */
    let companyStatusTo: CompanyStatus | null = null;
    await prisma.$transaction(async (tx) => {
      if (wasWon) {
        const [activeRetainers, liveProjects, otherWins, everRetainers, everProjects] = await Promise.all([
          tx.retainer.count({ where: { companyId: proposal.companyId, status: RetainerStatus.ACTIVE } }),
          tx.project.count({ where: { companyId: proposal.companyId, status: ProjectStatus.LIVE, deletedAt: null } }),
          tx.proposal.count({
            where: { companyId: proposal.companyId, outcome: ProposalOutcome.WON, deletedAt: null, NOT: { id } },
          }),
          tx.retainer.count({ where: { companyId: proposal.companyId } }),
          tx.project.count({ where: { companyId: proposal.companyId, deletedAt: null } }),
        ]);

        if (activeRetainers === 0 && liveProjects === 0 && otherWins === 0) {
          companyStatusTo = everRetainers + everProjects > 0 ? CompanyStatus.PAST : CompanyStatus.PROSPECT;
          await tx.company.update({ where: { id: proposal.companyId }, data: { status: companyStatusTo } });
        }
      }

      await tx.proposal.update({ where: { id }, data: { deletedAt: new Date() } });
    });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'proposal_deleted',
        payload: {
          companyName: proposal.company.name,
          stage: proposal.stage,
          // A deleted WIN is a different event from a deleted draft — the win
          // rate moves — so the trail says so rather than leaving somebody to
          // infer it from a stage.
          ...(wasWon ? { reversedAWin: true } : {}),
          ...(companyStatusTo ? { companyStatusFrom: 'CLIENT', companyStatusTo } : {}),
        },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

proposalsRouter.post('/:id/restore', requirePermission('pipeline.write'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.proposal.findFirst({
      where: { id, organizationId: orgId, deletedAt: { not: null } },
      include: { company: { select: { name: true } } },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Deleted proposal not found' });
      return;
    }

    await prisma.proposal.update({ where: { id }, data: { deletedAt: null } });

    /*
     * Deleting the only win moved the company back to Prospect (or Past);
     * restoring it has to move it forward again. It was left a Prospect with a
     * Won deal, and setting up the retainer was refused — "still a prospect,
     * win a proposal first" — for a deal that could not be won twice.
     */
    if (existing.outcome === ProposalOutcome.WON) {
      const company = await prisma.company.findFirst({ where: { id: existing.companyId, organizationId: orgId }, select: { status: true } });
      if (company && company.status !== CompanyStatus.CLIENT) {
        await prisma.company.update({ where: { id: existing.companyId }, data: { status: CompanyStatus.CLIENT } });
        await prisma.activity.create({
          data: {
            organizationId: orgId,
            entityType: 'Company',
            entityId: existing.companyId,
            actorId: req.user!.userId,
            verb: 'company_status_changed',
            payload: { from: company.status, to: CompanyStatus.CLIENT, reason: 'Won proposal restored' },
          },
        });
      }
    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'Proposal',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'proposal_restored',
        payload: { companyName: existing.company.name },
      },
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});
