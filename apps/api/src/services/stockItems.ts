import { AlertSeverity, Prisma, StockKind, StockMoveKind } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/**
 * Small items, counted not stickered (small items and scan plan).
 *
 * An SD card is not worth a tag, a price and a depreciation schedule, so it
 * never got entered at all. Here a TYPE is one row — "SD card 64GB" — with how
 * many are in the cupboard (`onHand`) and, for things that come back, who holds
 * how many (`StockHolding`). Every change is one transaction that moves the
 * count, the holding and writes the logged StockMove together.
 *
 * Going below zero is guarded by a CONDITIONAL update (`onHand >= qty`, or the
 * holding's `qty >= n`), not a read-then-write: two people tapping "I took 1"
 * on the last card at the same moment both reach the UPDATE, Postgres makes the
 * second wait for the first's row lock and then re-checks the WHERE, and it
 * matches nothing. One works, one is refused, the count never reads -1.
 */

export const QTY_MAX = 50;
export const COUNT_MAX = 9999;
export const NAME_MAX = 120;
export const NOTE_MAX = 1000;
export const MOVES_SHOWN = 100;
export const LOW_STOCK_RULE = 'SMALL_ITEMS_LOW';

export class StockError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'StockError';
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
/** Who is recording it, in which org. */
export type StockCtx = { organizationId: string; byId: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function checkQty(qty: number) {
  if (!Number.isInteger(qty) || qty < 1 || qty > QTY_MAX) throw new StockError(`Between 1 and ${QTY_MAX} at a time`, 400, 'BAD_QTY');
}

async function liveItem(tx: Tx, organizationId: string, id: string) {
  const item = await tx.stockItem.findFirst({ where: { id, organizationId, archivedAt: null } });
  if (!item) throw new StockError('This small item is not in Flowzen any more', 404, 'NOT_FOUND');
  return item;
}

async function heldQty(tx: Tx, stockItemId: string, userId: string) {
  const h = await tx.stockHolding.findUnique({ where: { stockItemId_userId: { stockItemId, userId } }, select: { qty: true } });
  return h?.qty ?? 0;
}

/** Lower what a person holds, refusing more than they have. Drops the row at 0. */
async function lowerHolding(tx: Tx, stockItemId: string, userId: string, qty: number, self: boolean) {
  const lowered = await tx.stockHolding.updateMany({
    where: { stockItemId, userId, qty: { gte: qty } },
    data: { qty: { decrement: qty } },
  });
  if (lowered.count === 0) {
    const has = await heldQty(tx, stockItemId, userId);
    throw new StockError(
      has === 0 ? (self ? 'You do not have any of these' : 'They do not have any of these') : `${self ? 'You have' : 'They have'} only ${has}`,
      409,
      'NOT_HELD',
    );
  }
  await tx.stockHolding.deleteMany({ where: { stockItemId, userId, qty: { lte: 0 } } });
}

const move = (tx: Tx, ctx: StockCtx, stockItemId: string, kind: StockMoveKind, qty: number, userId: string | null, note?: string | null) =>
  tx.stockMove.create({ data: { organizationId: ctx.organizationId, stockItemId, kind, qty, userId, byId: ctx.byId, note: note?.trim() || null } });

/**
 * "I took 2" (or, by an asset manager, "Ravi took 2"). Out of the cupboard;
 * for a RETURNS type it is now theirs to hold, for USED_UP it is simply gone.
 */
export async function takeStock(ctx: StockCtx, itemId: string, userId: string, qty: number, note?: string | null) {
  checkQty(qty);
  return prisma.$transaction(async (tx) => {
    const item = await liveItem(tx, ctx.organizationId, itemId);
    const taken = await tx.stockItem.updateMany({
      where: { id: item.id, organizationId: ctx.organizationId, onHand: { gte: qty } },
      data: { onHand: { decrement: qty } },
    });
    if (taken.count === 0) {
      const now = await tx.stockItem.findUnique({ where: { id: item.id }, select: { onHand: true } });
      const left = now?.onHand ?? 0;
      throw new StockError(left === 0 ? 'None left in the cupboard' : `Only ${left} in the cupboard`, 409, 'NOT_ENOUGH');
    }
    if (item.kind === StockKind.RETURNS) {
      await tx.stockHolding.upsert({
        where: { stockItemId_userId: { stockItemId: item.id, userId } },
        create: { stockItemId: item.id, userId, qty },
        update: { qty: { increment: qty } },
      });
    }
    await move(tx, ctx, item.id, item.kind === StockKind.RETURNS ? StockMoveKind.TAKE : StockMoveKind.USED, qty, userId, note);
    return item;
  });
}

/** "I put 2 back" — only for things that come back, never more than they hold. */
export async function putBackStock(ctx: StockCtx, itemId: string, userId: string, qty: number, note?: string | null) {
  checkQty(qty);
  return prisma.$transaction(async (tx) => {
    const item = await liveItem(tx, ctx.organizationId, itemId);
    if (item.kind !== StockKind.RETURNS) throw new StockError('This gets used up, so there is nothing to put back', 409, 'USED_UP');
    await lowerHolding(tx, item.id, userId, qty, userId === ctx.byId);
    await tx.stockItem.update({ where: { id: item.id }, data: { onHand: { increment: qty } } });
    await move(tx, ctx, item.id, StockMoveKind.PUT_BACK, qty, userId, note);
    return item;
  });
}

/** "Ravi lost 1": lowers what he holds; it does not go back to the cupboard. */
export async function loseStock(ctx: StockCtx, itemId: string, userId: string, qty: number, note?: string | null) {
  checkQty(qty);
  return prisma.$transaction(async (tx) => {
    const item = await liveItem(tx, ctx.organizationId, itemId);
    if (item.kind !== StockKind.RETURNS) throw new StockError('This gets used up, so nobody holds it', 409, 'USED_UP');
    await lowerHolding(tx, item.id, userId, qty, userId === ctx.byId);
    await move(tx, ctx, item.id, StockMoveKind.LOST, qty, userId, note);
    return item;
  });
}

/** "Bought 10". */
export async function addStock(ctx: StockCtx, itemId: string, qty: number, note?: string | null) {
  checkQty(qty);
  return prisma.$transaction(async (tx) => {
    const item = await liveItem(tx, ctx.organizationId, itemId);
    await tx.stockItem.update({ where: { id: item.id }, data: { onHand: { increment: qty } } });
    await move(tx, ctx, item.id, StockMoveKind.ADD, qty, null, note);
    return item;
  });
}

/** "Counted the cupboard: 12" — sets it outright, with a reason. The move keeps the new count; the note says what it was. */
export async function fixCount(ctx: StockCtx, itemId: string, onHand: number, note: string) {
  if (!Number.isInteger(onHand) || onHand < 0 || onHand > COUNT_MAX) throw new StockError(`Between 0 and ${COUNT_MAX}`, 400, 'BAD_QTY');
  if (!note?.trim()) throw new StockError('Say why the count changed', 400, 'NOTE_REQUIRED');
  return prisma.$transaction(async (tx) => {
    const item = await liveItem(tx, ctx.organizationId, itemId);
    await tx.stockItem.update({ where: { id: item.id }, data: { onHand } });
    await move(tx, ctx, item.id, StockMoveKind.COUNT_FIX, onHand, null, `Was ${item.onHand}. ${note.trim()}`);
    return item;
  });
}

// ── Reading ──────────────────────────────────────────────────────────────────

export const holdingsInclude = {
  holdings: { orderBy: { qty: 'desc' }, select: { qty: true, user: { select: { id: true, name: true } } } },
} as const satisfies Prisma.StockItemInclude;

export const isLow = (i: { onHand: number; warnBelow: number | null }) => i.warnBelow != null && i.onHand < i.warnBelow;

/** The small items a person holds now: My kit, and the offboarding check. */
export async function smallItemsHeldBy(organizationId: string, userId: string) {
  const rows = await prisma.stockHolding.findMany({
    where: { userId, qty: { gt: 0 }, stockItem: { organizationId } },
    select: { qty: true, stockItem: { select: { id: true, name: true, kind: true, category: true, location: true } } },
    orderBy: { stockItem: { name: 'asc' } },
  });
  return rows.map((r) => ({ id: r.stockItem.id, name: r.stockItem.name, kind: r.stockItem.kind, category: r.stockItem.category, location: r.stockItem.location, qty: r.qty }));
}

// ── The low-stock bell ───────────────────────────────────────────────────────

/**
 * One LOW bell per org for the asset managers: "2 small items running low:
 * SD card 64GB (3 left), AA cells (4 left)". Evaluated by the scanner, so its
 * resolve pass closes it once stock is added.
 */
export async function lowStockAlerts(organizationId: string) {
  const items = await prisma.stockItem.findMany({
    where: { organizationId, archivedAt: null, warnBelow: { not: null } },
    select: { name: true, onHand: true, warnBelow: true },
    orderBy: { name: 'asc' },
  });
  const low = items.filter(isLow);
  if (low.length === 0) return [];
  const SHOWN = 5;
  const named = low.slice(0, SHOWN).map((i) => `${i.name} (${i.onHand} left)`).join(', ');
  const more = low.length > SHOWN ? `, and ${low.length - SHOWN} more` : '';
  return [
    {
      rule: LOW_STOCK_RULE,
      severity: AlertSeverity.LOW,
      entityType: 'StockItems',
      entityId: organizationId,
      message: `${plural(low.length, 'small item')} running low: ${named}${more}`,
    },
  ];
}
