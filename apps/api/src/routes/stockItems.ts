import { Router, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { AssetCategory, StockKind } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { authenticate, hasPermission, requirePermission, type AuthRequest } from '../middleware/auth.js';
import {
  COUNT_MAX,
  MOVES_SHOWN,
  NAME_MAX,
  NOTE_MAX,
  QTY_MAX,
  StockError,
  addStock,
  fixCount,
  holdingsInclude,
  isLow,
  loseStock,
  putBackStock,
  takeStock,
  type StockCtx,
} from '../services/stockItems.js';

/**
 * Small items, counted not stickered (small items and scan plan).
 *
 *   · anyone signed in — the list, one item's page, and "I took n" / "I put n
 *     back" for THEMSELVES. The crew needs "who has the spare batteries?".
 *   · `asset.manage` — new types, edits and archiving, "Bought 10", fixing the
 *     count, and recording for somebody else (took / put back / lost).
 *
 * The counting lives in services/stockItems.ts; these routes only check who
 * may ask. Mounted at /api/assets/small BEFORE the register's router, whose
 * `GET /:id` would otherwise read "small" as an asset id.
 */

export const stockItemsRouter = Router();
stockItemsRouter.use(authenticate);

const qty = z.number({ invalid_type_error: 'How many?' }).int('A whole number').min(1, 'At least 1').max(QTY_MAX, `At most ${QTY_MAX} at a time`);
const note = z.string().trim().max(NOTE_MAX, `Keep it under ${NOTE_MAX} characters`).optional().nullable();
const link = z
  .string()
  .trim()
  .max(500)
  .refine((v) => v === '' || /^https?:\/\//i.test(v), 'A photo link starts with https://')
  .optional()
  .nullable()
  .transform((v) => v || null);
const optionalText = (max: number) =>
  z.string().trim().max(max, `Keep it under ${max} characters`).optional().nullable().transform((v) => v || null);
const warnBelow = z.number().int().min(1, 'At least 1, or leave it empty').max(COUNT_MAX).optional().nullable();

function sendError(err: unknown, res: Response, next: NextFunction): void {
  if (err instanceof StockError) {
    res.status(err.status).json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
    return;
  }
  next(err);
}

function bad(res: Response, issues: z.ZodIssue[]) {
  res.status(400).json({ success: false, error: issues[0].message });
}

const ctxOf = (req: AuthRequest): StockCtx => ({ organizationId: req.user!.organizationId, byId: req.user!.userId });

const present = (i: {
  id: string;
  name: string;
  category: AssetCategory;
  kind: StockKind;
  location: string | null;
  photoUrl: string | null;
  notes: string | null;
  onHand: number;
  warnBelow: number | null;
  archivedAt: Date | null;
  holdings: { qty: number; user: { id: string; name: string } }[];
}) => ({
  id: i.id,
  name: i.name,
  category: i.category,
  kind: i.kind,
  location: i.location,
  photoUrl: i.photoUrl,
  notes: i.notes,
  onHand: i.onHand,
  warnBelow: i.warnBelow,
  low: isLow(i),
  archived: i.archivedAt != null,
  held: i.holdings.reduce((n, h) => n + h.qty, 0),
  holders: i.holdings.map((h) => ({ id: h.user.id, name: h.user.name, qty: h.qty })),
});

async function itemFor(req: AuthRequest, id: string) {
  return prisma.stockItem.findFirst({ where: { id, organizationId: req.user!.organizationId }, include: holdingsInclude });
}

const log = (req: AuthRequest, entityId: string, verb: string, payload: Record<string, unknown>) =>
  prisma.activity.create({
    data: { organizationId: req.user!.organizationId, actorId: req.user!.userId, entityType: 'StockItem', entityId, verb, payload: payload as object },
  });

// ── Anyone signed in ─────────────────────────────────────────────────────────

/** GET /api/assets/small — every small item type with its counts and who holds how many. `?archived=1` for managers. */
stockItemsRouter.get('/', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const canManage = hasPermission(req.user!, 'asset.manage');
    const archived = canManage && req.query.archived === '1';
    const items = await prisma.stockItem.findMany({
      where: { organizationId: req.user!.organizationId, archivedAt: archived ? { not: null } : null },
      include: holdingsInclude,
      orderBy: { name: 'asc' },
    });
    res.json({ success: true, data: items.map(present), canManage, limits: { qty: QTY_MAX, name: NAME_MAX, note: NOTE_MAX } });
  } catch (e) {
    next(e);
  }
});

/** GET /api/assets/small/:id — counts, holders and the last 100 changes. What a scanned sticker opens. */
stockItemsRouter.get('/:id', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const canManage = hasPermission(req.user!, 'asset.manage');
    const item = await itemFor(req, String(req.params.id));
    // Archived is gone for everybody but the people who can bring it back.
    if (!item || (item.archivedAt && !canManage)) {
      res.status(404).json({ success: false, error: 'This sticker isn’t in Flowzen any more', code: 'NOT_FOUND' });
      return;
    }
    const moves = await prisma.stockMove.findMany({
      where: { stockItemId: item.id, organizationId: req.user!.organizationId },
      orderBy: { createdAt: 'desc' },
      take: MOVES_SHOWN,
      select: {
        id: true,
        kind: true,
        qty: true,
        note: true,
        createdAt: true,
        user: { select: { id: true, name: true } },
        by: { select: { id: true, name: true } },
      },
    });
    const mine = item.holdings.find((h) => h.user.id === req.user!.userId)?.qty ?? 0;
    res.json({ success: true, data: { ...present(item), mine, moves }, canManage, limits: { qty: QTY_MAX, note: NOTE_MAX } });
  } catch (e) {
    next(e);
  }
});

const selfSchema = z.object({ qty, note });

/** POST /api/assets/small/:id/take — "I took n". */
stockItemsRouter.post('/:id/take', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = selfSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    await takeStock(ctxOf(req), String(req.params.id), req.user!.userId, parsed.data.qty, parsed.data.note);
    res.json({ success: true, data: present((await itemFor(req, String(req.params.id)))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** POST /api/assets/small/:id/put-back — "I put n back". Only for things that come back. */
stockItemsRouter.post('/:id/put-back', async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = selfSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    await putBackStock(ctxOf(req), String(req.params.id), req.user!.userId, parsed.data.qty, parsed.data.note);
    res.json({ success: true, data: present((await itemFor(req, String(req.params.id)))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

// ── asset.manage ─────────────────────────────────────────────────────────────

const itemFields = {
  name: z.string().trim().min(1, 'What is it called?').max(NAME_MAX, `Keep it under ${NAME_MAX} characters`),
  category: z.nativeEnum(AssetCategory, { errorMap: () => ({ message: 'Pick a category' }) }),
  kind: z.nativeEnum(StockKind, { errorMap: () => ({ message: 'Does it come back, or get used up?' }) }),
  location: optionalText(NAME_MAX),
  photoUrl: link,
  notes: optionalText(NOTE_MAX),
  warnBelow,
};

/** POST /api/assets/small — a new type, optionally with what is in the cupboard already (logged as "Bought"). */
stockItemsRouter.post('/', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({ ...itemFields, onHand: z.number().int().min(0).max(QTY_MAX, `At most ${QTY_MAX} to start; add more after`).optional() })
      .safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    const { onHand, ...d } = parsed.data;
    const created = await prisma.stockItem.create({
      data: { organizationId: req.user!.organizationId, ...d, warnBelow: d.warnBelow ?? null },
    });
    await log(req, created.id, 'stock.created', { name: created.name, kind: created.kind });
    if (onHand) await addStock(ctxOf(req), created.id, onHand, 'Starting count');
    res.status(201).json({ success: true, data: present((await itemFor(req, created.id))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** PATCH /api/assets/small/:id — edit, archive (`archived: true`) or bring back. */
stockItemsRouter.patch('/:id', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        name: itemFields.name.optional(),
        category: itemFields.category.optional(),
        kind: itemFields.kind.optional(),
        location: itemFields.location,
        photoUrl: itemFields.photoUrl,
        notes: itemFields.notes,
        warnBelow,
        archived: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    const item = await itemFor(req, String(req.params.id));
    if (!item) {
      res.status(404).json({ success: false, error: 'This small item is not in Flowzen any more', code: 'NOT_FOUND' });
      return;
    }
    const d = parsed.data;
    // Somebody still has some: archiving (or making it "gets used up") would
    // strand what they hold, and the offboarding check would never clear.
    if (item.holdings.length > 0 && (d.archived === true || d.kind === StockKind.USED_UP)) {
      const who = item.holdings.map((h) => `${h.user.name} ${h.qty}`).join(', ');
      res.status(409).json({ success: false, error: `Still with people (${who}). Put them back or mark them lost first`, code: 'STILL_HELD' });
      return;
    }
    const data = {
      ...(d.name !== undefined ? { name: d.name } : {}),
      ...(d.category !== undefined ? { category: d.category } : {}),
      ...(d.kind !== undefined ? { kind: d.kind } : {}),
      ...('location' in req.body ? { location: d.location } : {}),
      ...('photoUrl' in req.body ? { photoUrl: d.photoUrl } : {}),
      ...('notes' in req.body ? { notes: d.notes } : {}),
      ...('warnBelow' in req.body ? { warnBelow: d.warnBelow ?? null } : {}),
      ...(d.archived !== undefined ? { archivedAt: d.archived ? new Date() : null } : {}),
    };
    await prisma.stockItem.update({ where: { id: item.id }, data });
    await log(req, item.id, d.archived === true ? 'stock.archived' : d.archived === false ? 'stock.restored' : 'stock.edited', {
      fields: Object.keys(data),
    });
    res.json({ success: true, data: present((await itemFor(req, item.id))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** POST /api/assets/small/:id/add — "Bought 10". */
stockItemsRouter.post('/:id/add', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = selfSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    await addStock(ctxOf(req), String(req.params.id), parsed.data.qty, parsed.data.note);
    res.json({ success: true, data: present((await itemFor(req, String(req.params.id)))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** POST /api/assets/small/:id/count — "Counted the cupboard: 12", with a reason. */
stockItemsRouter.post('/:id/count', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({
        onHand: z.number().int('A whole number').min(0, 'Not below 0').max(COUNT_MAX),
        note: z.string().trim().min(1, 'Say why the count changed').max(NOTE_MAX),
      })
      .safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    await fixCount(ctxOf(req), String(req.params.id), parsed.data.onHand, parsed.data.note);
    res.json({ success: true, data: present((await itemFor(req, String(req.params.id)))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});

/** POST /api/assets/small/:id/record — "Ravi took 2", "Ravi put 2 back", "Ravi lost 1". */
stockItemsRouter.post('/:id/record', requirePermission('asset.manage'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = z
      .object({ userId: z.string().min(1, 'Who?'), kind: z.enum(['TAKE', 'PUT_BACK', 'LOST']), qty, note })
      .safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error.issues);
    const d = parsed.data;
    // Taking needs a current team member; putting back or losing can clear somebody already switched off.
    const person = await prisma.user.findFirst({
      where: { id: d.userId, organizationId: req.user!.organizationId, ...(d.kind === 'TAKE' ? { active: true } : {}) },
      select: { id: true },
    });
    if (!person) {
      res.status(404).json({ success: false, error: 'That person is not on the team', code: 'HOLDER_NOT_FOUND' });
      return;
    }
    const ctx = ctxOf(req);
    if (d.kind === 'TAKE') await takeStock(ctx, String(req.params.id), d.userId, d.qty, d.note);
    else if (d.kind === 'PUT_BACK') await putBackStock(ctx, String(req.params.id), d.userId, d.qty, d.note);
    else await loseStock(ctx, String(req.params.id), d.userId, d.qty, d.note);
    res.json({ success: true, data: present((await itemFor(req, String(req.params.id)))!) });
  } catch (e) {
    sendError(e, res, next);
  }
});
