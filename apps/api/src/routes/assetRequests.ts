import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { AssetCategory, AssetCondition, AssetMaintenanceKind, type AssetRequestKind } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, requirePermission, type AuthRequest } from '../middleware/auth.js';
import { MovementConflict, openMovementFor } from '../services/assetMovement.js';
import { runScannerTick } from '../workers/scanner.cron.js';
import {
  AssetActionError,
  assetCreateSchema,
  assignAsset,
  createAsset,
  logAsset,
  openMaintenance,
  returnAssetIn,
  transferAsset,
} from '../services/assetActions.js';
import {
  KEEP_DONE_DAYS,
  MAX_OPEN_PER_PERSON,
  NAME_MAX,
  NOTE_MAX,
  PROBLEMS,
  PROBLEM_WORDS,
  closeStockCheckIfDone,
  currentStockCheck,
  matchesFor,
  refreshAssetRequestsAlert,
  requestSubject,
  stockCheckPending,
  tellRequester,
} from '../services/assetRequests.js';
import { smallItemsHeldBy } from '../services/stockItems.js';

/**
 * People report the company kit they hold (assets self-service plan).
 *
 * Two audiences, and the server holds the line between them:
 *
 *   · anyone signed in, about THEMSELVES only — their kit, their requests,
 *     "still with me". A request about an asset needs that asset to be with
 *     them now; a NEW_KIT report is theirs alone until it is answered.
 *   · `asset.manage` — every open request, and the answers: link or add a
 *     new-kit report, refuse it, or close a problem / return / not-with-me.
 *
 * Every answer goes through services/assetActions — the register's own create,
 * assign, transfer, return and repair — so custody has one writer.
 *
 * Mounted at /api/assets BEFORE the register's router, so "mine" and
 * "requests" are never read as an asset id.
 */

export const assetRequestsRouter = Router();
assetRequestsRouter.use(authenticate);

const text = (max: number) => z.string().trim().max(max, `Keep it under ${max} characters`);
const optionalText = (max: number) =>
  text(max)
    .optional()
    .nullable()
    .transform((v) => v || null);
const link = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^https?:\/\//i.test(v), 'A photo link starts with https://')
  .optional()
  .nullable()
  .transform((v) => v || null);

const requestInclude = {
  user: { select: { id: true, name: true } },
  handledBy: { select: { id: true, name: true } },
  asset: { select: { id: true, tag: true, name: true, status: true, currentHolder: { select: { id: true, name: true } } } },
} as const;

/** The kit a person holds now, by the register's holder pointer (kept in step by assetMovement). */
const heldBy = (organizationId: string, userId: string, assetId: string) =>
  prisma.asset.findFirst({ where: { id: assetId, organizationId, deletedAt: null, currentHolderId: userId }, select: { id: true, tag: true, name: true } });

function sendError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof AssetActionError) {
    res.status(err.status).json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
    return;
  }
  if (err instanceof MovementConflict) {
    const status = err.code === 'ASSET_NOT_FOUND' || err.code === 'HOLDER_NOT_FOUND' ? 404 : 409;
    res.status(status).json({ success: false, error: err.message, code: err.code });
    return;
  }
  next(err);
}

const since = () => new Date(Date.now() - KEEP_DONE_DAYS * 86_400_000);

// ── Me ───────────────────────────────────────────────────────────────────────

/** GET /api/assets/mine — the kit I hold, the stock check, and my requests. */
assetRequestsRouter.get('/mine', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const check = await currentStockCheck(orgId);
    const [held, pending, requests, smallItems] = await Promise.all([
      prisma.asset.findMany({
        where: { organizationId: orgId, deletedAt: null, currentHolderId: userId },
        orderBy: { tag: 'asc' },
        select: {
          id: true,
          tag: true,
          name: true,
          category: true,
          make: true,
          model: true,
          serialNumber: true,
          status: true,
          condition: true,
          photoUrl: true,
          lastConfirmedAt: true,
          movements: { where: { returnedAt: null }, take: 1, select: { kind: true, outAt: true, dueAt: true } },
          requests: { where: { status: 'OPEN', userId }, select: { id: true, kind: true } },
        },
      }),
      check ? stockCheckPending(orgId, check, userId) : Promise.resolve([]),
      prisma.assetRequest.findMany({
        where: { organizationId: orgId, userId, OR: [{ status: 'OPEN' }, { handledAt: { gte: since() } }] },
        orderBy: { createdAt: 'desc' },
        include: requestInclude,
      }),
      // Small items they took and have not put back (small items and scan plan).
      smallItemsHeldBy(orgId, userId),
    ]);
    const toTick = new Set(pending.map((a) => a.id));
    res.json({
      success: true,
      held: held.map(({ movements, requests: open, ...a }) => ({
        ...a,
        since: movements[0]?.outAt ?? null,
        kind: movements[0]?.kind ?? null,
        dueAt: movements[0]?.dueAt ?? null,
        needsCheck: toTick.has(a.id),
        openRequests: open.map((r) => r.kind),
      })),
      check: check ? { open: true, startDay: check.startDay, months: check.months, pending: toTick.size } : { open: false, pending: 0 },
      requests,
      smallItems,
      limits: { maxOpen: MAX_OPEN_PER_PERSON, name: NAME_MAX, note: NOTE_MAX },
    });
  } catch (e) {
    next(e);
  }
});

const newRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('NEW_KIT'),
    name: text(NAME_MAX).min(1, 'What is it called?'),
    category: z.nativeEnum(AssetCategory, { errorMap: () => ({ message: 'Pick a category' }) }),
    make: optionalText(NAME_MAX),
    model: optionalText(NAME_MAX),
    serialNumber: optionalText(NAME_MAX),
    condition: z.nativeEnum(AssetCondition).optional().nullable(),
    photoUrl: link,
    note: optionalText(NOTE_MAX),
  }),
  z.object({
    kind: z.literal('PROBLEM'),
    assetId: z.string().min(1),
    problem: z.enum(PROBLEMS, { errorMap: () => ({ message: 'Damaged or not working?' }) }),
    note: text(NOTE_MAX).min(1, 'Say what is wrong'),
  }),
  z.object({ kind: z.literal('RETURN'), assetId: z.string().min(1), note: optionalText(NOTE_MAX) }),
  z.object({ kind: z.literal('NOT_WITH_ME'), assetId: z.string().min(1), note: text(NOTE_MAX).min(1, 'Say where it is, if you know') }),
]);

const VERB: Record<AssetRequestKind, string> = {
  NEW_KIT: 'asset.kit_reported',
  PROBLEM: 'asset.problem_reported',
  RETURN: 'asset.return_reported',
  NOT_WITH_ME: 'asset.not_with_me',
};

/** POST /api/assets/requests — report kit, a problem, a hand-back or "not with me". */
assetRequestsRouter.post('/requests', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = newRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const d = parsed.data;

    const open = await prisma.assetRequest.count({ where: { organizationId: orgId, userId, status: 'OPEN' } });
    if (open >= MAX_OPEN_PER_PERSON) {
      res.status(429).json({ success: false, error: `You have ${open} requests waiting. Wait for some to be answered first.` });
      return;
    }

    let assetId: string | null = null;
    if (d.kind !== 'NEW_KIT') {
      const asset = await heldBy(orgId, userId, d.assetId);
      if (!asset) {
        res.status(403).json({ success: false, error: 'You can only report on kit you hold now.' });
        return;
      }
      const twin = await prisma.assetRequest.findFirst({ where: { organizationId: orgId, assetId: asset.id, userId, kind: d.kind, status: 'OPEN' } });
      if (twin) {
        res.status(409).json({ success: false, error: `You have already told the asset manager about ${asset.tag}. It is waiting.` });
        return;
      }
      assetId = asset.id;
    }

    const created = await prisma.assetRequest.create({
      data: {
        organizationId: orgId,
        kind: d.kind,
        userId,
        assetId,
        note: d.note ?? null,
        ...(d.kind === 'NEW_KIT'
          ? {
              name: d.name,
              category: d.category,
              make: d.make,
              model: d.model,
              serialNumber: d.serialNumber,
              condition: d.condition ?? null,
              photoUrl: d.photoUrl,
            }
          : {}),
        ...(d.kind === 'PROBLEM' ? { problem: d.problem } : {}),
      },
      include: requestInclude,
    });

    // A new-kit report has no asset yet: it is logged on the person.
    if (assetId) await logAsset(orgId, userId, assetId, VERB[d.kind], { requestId: created.id, note: created.note });
    else
      await prisma.activity.create({
        data: { organizationId: orgId, actorId: userId, entityType: 'User', entityId: userId, verb: VERB[d.kind], payload: { requestId: created.id, name: created.name } },
      });

    // "Not with me" answers the stock check for that item.
    if (d.kind === 'NOT_WITH_ME') {
      const check = await currentStockCheck(orgId);
      if (check) await closeStockCheckIfDone(orgId, userId, check);
    }
    await refreshAssetRequestsAlert(orgId);
    res.status(201).json({ success: true, data: created });
  } catch (e) {
    next(e);
  }
});

/** POST /api/assets/:id/still-with-me — the stock check's tick. The holder only, while a check is open. */
assetRequestsRouter.post('/:id/still-with-me', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const userId = req.user!.userId;
    const asset = await heldBy(orgId, userId, String(req.params.id));
    if (!asset) {
      res.status(403).json({ success: false, error: 'You can only confirm kit you hold now.' });
      return;
    }
    const check = await currentStockCheck(orgId);
    if (!check) {
      res.status(409).json({ success: false, error: 'There is no stock check running.' });
      return;
    }
    const at = new Date();
    await prisma.asset.update({ where: { id: asset.id }, data: { lastConfirmedAt: at, lastConfirmedById: userId } });
    await logAsset(orgId, userId, asset.id, 'asset.still_with_me', { tag: asset.tag, check: check.startDay });
    await closeStockCheckIfDone(orgId, userId, check);
    res.json({ success: true, lastConfirmedAt: at });
  } catch (e) {
    next(e);
  }
});

// ── The asset manager ────────────────────────────────────────────────────────

/** GET /api/assets/requests?status=OPEN|ALL — open first, oldest first; done ones for 90 days. */
assetRequestsRouter.get('/requests', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.organizationId;
    const all = req.query.status === 'ALL';
    const rows = await prisma.assetRequest.findMany({
      where: { organizationId: orgId, ...(all ? { OR: [{ status: 'OPEN' }, { handledAt: { gte: since() } }] } : { status: 'OPEN' }) },
      orderBy: { createdAt: 'asc' },
      include: requestInclude,
    });
    const data = await Promise.all(
      rows.map(async (r) => ({ ...r, matches: r.kind === 'NEW_KIT' && r.status === 'OPEN' ? await matchesFor(orgId, r) : [] })),
    );
    // Open first (oldest first), then the answered ones, newest answer first.
    data.sort((a, b) =>
      a.status === 'OPEN' && b.status === 'OPEN'
        ? +a.createdAt - +b.createdAt
        : a.status === 'OPEN'
          ? -1
          : b.status === 'OPEN'
            ? 1
            : +(b.handledAt ?? 0) - +(a.handledAt ?? 0),
    );
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { assetCheckMonths: true } });
    res.json({ success: true, data, open: rows.filter((r) => r.status === 'OPEN').length, checkMonths: org?.assetCheckMonths ?? 0 });
  } catch (e) {
    next(e);
  }
});

/** The open request, in this organisation, or a 404/409 answered for the caller. */
async function openRequest(orgId: string, id: string, res: Response) {
  const r = await prisma.assetRequest.findFirst({ where: { id, organizationId: orgId }, include: requestInclude });
  if (!r) {
    res.status(404).json({ success: false, error: 'No such request.' });
    return null;
  }
  if (r.status !== 'OPEN') {
    res.status(409).json({ success: false, error: 'That request has already been answered.' });
    return null;
  }
  return r;
}

const acceptSchema = z.union([
  z.object({ linkAssetId: z.string().min(1), reply: optionalText(NOTE_MAX) }),
  z.object({ create: assetCreateSchema, reply: optionalText(NOTE_MAX) }),
]);

/**
 * POST /api/assets/requests/:id/accept — a new-kit report is real company kit:
 * link it to the asset already on the register, or add it as new. Either way
 * it ends with that asset held by the person, through the normal hand-over.
 */
assetRequestsRouter.post('/requests/:id/accept', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = acceptSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const actorId = req.user!.userId;
    const r = await openRequest(orgId, String(req.params.id), res);
    if (!r) return;
    if (r.kind !== 'NEW_KIT') {
      res.status(400).json({ success: false, error: 'Only a new-kit report is accepted. Close the others with Done.' });
      return;
    }

    let assetId: string;
    let how: 'linked' | 'added';
    const warnings: string[] = [];
    if ('linkAssetId' in parsed.data) {
      const asset = await prisma.asset.findFirst({ where: { id: parsed.data.linkAssetId, organizationId: orgId, deletedAt: null } });
      if (!asset) {
        res.status(404).json({ success: false, error: 'That asset is not on the register.' });
        return;
      }
      assetId = asset.id;
      how = 'linked';
      if (asset.currentHolderId !== r.userId) {
        // With somebody else: hand it straight across. In the cupboard: assign it.
        const out = await openMovementFor(asset.id);
        if (out) await transferAsset({ organizationId: orgId, actorId, assetId: asset.id, userId: r.userId, notes: `Reported by ${r.user.name}` });
        else await assignAsset({ organizationId: orgId, actorId, assetId: asset.id, userId: r.userId, notes: `Reported by ${r.user.name}` });
      }
    } else {
      const { created, warnings: w } = await createAsset(orgId, actorId, parsed.data.create);
      warnings.push(...w);
      assetId = created.id;
      how = 'added';
      await assignAsset({ organizationId: orgId, actorId, assetId, userId: r.userId, notes: `Reported by ${r.user.name}` });
    }

    const done = await prisma.assetRequest.update({
      where: { id: r.id },
      data: { status: 'DONE', assetId, reply: parsed.data.reply ?? null, handledById: actorId, handledAt: new Date() },
      include: requestInclude,
    });
    await logAsset(orgId, actorId, assetId, 'asset.request_accepted', { requestId: r.id, how, from: r.userId });
    await refreshAssetRequestsAlert(orgId);
    res.json({ success: true, data: done, warnings });
  } catch (e) {
    sendError(e, res, next);
  }
});

const refuseSchema = z.object({ reply: text(NOTE_MAX).min(3, 'Say why, in a few words') });

/**
 * POST /api/assets/requests/:id/refuse — "That's your own laptop", or a hand-back
 * that never arrived ("Not received"). The person gets one bell with the reason.
 */
assetRequestsRouter.post('/requests/:id/refuse', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = refuseSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const actorId = req.user!.userId;
    const r = await openRequest(orgId, String(req.params.id), res);
    if (!r) return;
    if (r.kind !== 'NEW_KIT' && r.kind !== 'RETURN') {
      res.status(400).json({ success: false, error: 'Close a problem or a "not with me" with Done and a note.' });
      return;
    }
    const done = await prisma.assetRequest.update({
      where: { id: r.id },
      data: { status: 'REFUSED', reply: parsed.data.reply, handledById: actorId, handledAt: new Date() },
      include: requestInclude,
    });
    if (r.assetId) await logAsset(orgId, actorId, r.assetId, 'asset.return_not_received', { requestId: r.id, reply: parsed.data.reply });
    else
      await prisma.activity.create({
        data: { organizationId: orgId, actorId, entityType: 'User', entityId: r.userId, verb: 'asset.kit_refused', payload: { requestId: r.id, name: r.name, reply: parsed.data.reply } },
      });
    await tellRequester(
      orgId,
      r.userId,
      r.kind === 'NEW_KIT'
        ? `Your kit report "${r.name}" was not added: ${parsed.data.reply}`
        : `${requestSubject(r)} was not received back: ${parsed.data.reply}. It is still with you.`,
    );
    await refreshAssetRequestsAlert(orgId);
    res.json({ success: true, data: done });
  } catch (e) {
    next(e);
  }
});

const doneSchema = z.object({
  reply: optionalText(NOTE_MAX),
  /** RETURN, or a PROBLEM sent for repair: the condition it came back in. */
  conditionIn: z.nativeEnum(AssetCondition).optional(),
  /** PROBLEM: open a repair (it is checked in first, then sent). */
  openRepair: z.boolean().optional(),
  vendor: optionalText(NAME_MAX),
});

/**
 * POST /api/assets/requests/:id/done — close a problem, a hand-back or a "not
 * with me". A hand-back runs the register's own return; a problem can open a
 * repair (checked in first, as the register requires) or be marked "No
 * action needed".
 */
assetRequestsRouter.post('/requests/:id/done', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = doneSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    const actorId = req.user!.userId;
    const d = parsed.data;
    const r = await openRequest(orgId, String(req.params.id), res);
    if (!r) return;
    if (r.kind === 'NEW_KIT') {
      res.status(400).json({ success: false, error: 'A new-kit report is linked, added or refused. It cannot be closed.' });
      return;
    }
    const assetId = r.assetId!;
    let outcome = d.reply ? 'noted' : 'no action needed';

    if (r.kind === 'RETURN') {
      const asset = await prisma.asset.findFirst({ where: { id: assetId, organizationId: orgId }, select: { currentHolderId: true } });
      if (asset?.currentHolderId !== r.userId) {
        res.status(409).json({ success: false, error: `${requestSubject(r)} is no longer with ${r.user.name}. Refuse this one with a note instead.` });
        return;
      }
      await returnAssetIn({ organizationId: orgId, actorId, assetId, conditionIn: d.conditionIn ?? AssetCondition.GOOD, notes: d.reply ?? r.note });
      outcome = 'received';
    }
    if (r.kind === 'PROBLEM' && d.openRepair) {
      // The register sends nothing for repair while it is out: check it in, then send it.
      if (await openMovementFor(assetId)) {
        await returnAssetIn({ organizationId: orgId, actorId, assetId, conditionIn: d.conditionIn ?? AssetCondition.DAMAGED, notes: r.note });
      }
      await openMaintenance(orgId, actorId, assetId, {
        kind: AssetMaintenanceKind.REPAIR,
        vendor: d.vendor,
        notes: [r.problem ? PROBLEM_WORDS[r.problem as keyof typeof PROBLEM_WORDS] : null, r.note, d.reply].filter(Boolean).join(' — '),
      });
      outcome = 'repair opened';
    }

    const done = await prisma.assetRequest.update({
      where: { id: r.id },
      data: { status: 'DONE', reply: d.reply ?? (r.kind === 'PROBLEM' && !d.openRepair ? 'No action needed' : null), handledById: actorId, handledAt: new Date() },
      include: requestInclude,
    });
    await logAsset(orgId, actorId, assetId, 'asset.request_done', { requestId: r.id, kind: r.kind, outcome });
    if (r.kind === 'RETURN') {
      await tellRequester(orgId, r.userId, `${requestSubject(r)} is back. Thanks.${d.reply ? ` ${d.reply}` : ''}`);
    }
    await refreshAssetRequestsAlert(orgId);
    res.json({ success: true, data: done });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** GET/PATCH /api/assets/check-settings — how often the stock check runs. Management or asset.manage. */
assetRequestsRouter.get('/check-settings', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const org = await prisma.organization.findUnique({ where: { id: req.user!.organizationId }, select: { assetCheckMonths: true } });
    const check = await currentStockCheck(req.user!.organizationId);
    res.json({ success: true, months: org?.assetCheckMonths ?? 0, current: check ? { startDay: check.startDay } : null });
  } catch (e) {
    next(e);
  }
});

assetRequestsRouter.patch('/check-settings', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ months: z.number().int().min(0, '0 turns it off').max(24, 'At most every 24 months') }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }
    const orgId = req.user!.organizationId;
    await prisma.organization.update({ where: { id: orgId }, data: { assetCheckMonths: parsed.data.months } });
    await prisma.activity.create({
      data: { organizationId: orgId, actorId: req.user!.userId, entityType: 'Organization', entityId: orgId, verb: 'asset.check_settings', payload: { months: parsed.data.months } },
    });
    // Turning it off (or on) settles the bells now, not at the next hourly scan.
    void runScannerTick('Asset check settings');
    res.json({ success: true, months: parsed.data.months });
  } catch (e) {
    next(e);
  }
});
