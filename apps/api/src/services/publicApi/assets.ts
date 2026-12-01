import type { z } from 'zod';
import { assetsRouter } from '../../routes/assets.js';
import { assetRequestsRouter } from '../../routes/assetRequests.js';
import { stockItemsRouter } from '../../routes/stockItems.js';
import { absoluteLink, ApiError, notFound, type ApiContext, type Page } from './core.js';
import { dispatchOk } from './dispatch.js';
import { validId } from './records.js';
import type {
  AssetOut,
  MyKitOut,
  SmallItemOut,
  assetAssignSchema,
  assetCheckinSchema,
  assetCheckoutSchema,
  assetListQuery,
  assetProblemSchema,
  assetReturnSchema,
  smallItemListQuery,
  smallItemQtySchema,
  smallItemRecordSchema,
} from './schemas.js';

/**
 * Assets and small items through the API (API Plan 3, Part C).
 *
 * Every read and every write goes through the app's own routes, in this
 * process (dispatch.ts): the register strips prices for anybody without
 * money.figures, the self-service routes check the kit is yours, the manager
 * routes check asset.manage, and the small-item routes guard the count. None
 * of that is copied here, so none of it can drift.
 *
 * Never through the API: creating or editing assets, retiring, selling,
 * losing, deleting, importing, fixing a small item's count, answering
 * requests, the stock-check setting. There is no function for them.
 */

type In<S extends z.ZodTypeAny> = z.infer<S>;

const assetPath = (id: string, rest = '') => {
  if (!validId(id)) throw notFound('Asset');
  return `/${encodeURIComponent(id)}${rest}`;
};
const smallPath = (id: string, rest = '') => {
  if (!validId(id)) throw notFound('Small item');
  return `/${encodeURIComponent(id)}${rest}`;
};

/** A date the app's route answered with, in-process: a Date, or already a string. */
const dayOf = (v: unknown): string | null =>
  v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'string' && v ? v.slice(0, 10) : null;
const momentOf = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (v == null ? null : Number(v));

/** The page number, as a cursor: the register pages by number. */
const pageCursor = (page: number) => Buffer.from(`p:${page}`).toString('base64url');
function pageFrom(cursor: string | undefined): number {
  if (!cursor) return 1;
  const m = /^p:(\d{1,6})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!m) throw new ApiError(400, 'invalid_cursor', 'That cursor is not one this API gave out. Start again without it.');
  return Number(m[1]);
}

// ── Reading ──────────────────────────────────────────────────────────────────

/** The register's row as the API shows it. Money only when the register sent it. */
function assetOut(a: any, figures: boolean): AssetOut {
  return {
    id: a.id,
    tag: a.tag,
    name: a.name,
    category: a.category,
    make: a.make ?? null,
    model: a.model ?? null,
    serialNumber: a.serialNumber ?? null,
    status: a.status,
    condition: a.condition,
    bookable: Boolean(a.bookable),
    holder: a.currentHolder ? { id: a.currentHolder.id, name: a.currentHolder.name } : null,
    dueBack: dayOf(a.dueAt ?? a.openMovement?.dueAt),
    overdue: Boolean(a.overdue ?? a.openMovement?.overdue),
    figuresVisible: figures,
    purchasePrice: figures ? num(a.purchasePrice) : null,
    bookValue: figures ? num(a.bookValue) : null,
    link: absoluteLink(`/assets/${a.id}`),
  };
}

export async function listAssets(ctx: ApiContext, q: In<typeof assetListQuery>): Promise<Page<AssetOut>> {
  const page = pageFrom(q.cursor);
  const query: Record<string, string> = { page: String(page), limit: String(q.limit) };
  if (q.status) query.status = q.status;
  if (q.category) query.category = q.category;
  if (q.holderId) query.holderId = q.holderId === 'me' ? ctx.user.userId : q.holderId;
  if (q.q) query.q = q.q;
  const out = await dispatchOk(assetsRouter, ctx.req, { method: 'GET', url: '/', query });
  const figures = Boolean(out.access?.canSeeFigures);
  const total = Number(out.meta?.total ?? 0);
  return {
    data: (out.data as unknown[]).map((a) => assetOut(a, figures)),
    nextCursor: page * q.limit < total ? pageCursor(page + 1) : null,
  };
}

export async function getAsset(ctx: ApiContext, id: string): Promise<AssetOut> {
  const out = await dispatchOk(assetsRouter, ctx.req, { method: 'GET', url: assetPath(id) });
  const a = out.data;
  return {
    ...assetOut(a, Boolean(out.access?.canSeeFigures)),
    bookedFor: (a.reservations ?? []).map((r: any) => ({
      eventId: r.eventId,
      title: r.title,
      when: r.when,
      people: (r.people ?? []).map((p: any) => ({ id: p.id, name: p.name })),
    })),
  };
}

/** The kit, the small items and the requests of the key's creator. */
export async function myKit(ctx: ApiContext): Promise<MyKitOut> {
  const out = await dispatchOk(assetRequestsRouter, ctx.req, { method: 'GET', url: '/mine' });
  return {
    held: (out.held ?? []).map((h: any) => ({
      id: h.id,
      tag: h.tag,
      name: h.name,
      category: h.category,
      status: h.status,
      since: momentOf(h.since),
      dueBack: dayOf(h.dueAt),
      needsCheck: Boolean(h.needsCheck),
      link: absoluteLink(`/assets/${h.id}`),
    })),
    smallItems: (out.smallItems ?? []).map((s: any) => ({ id: s.id, name: s.name, qty: s.qty, link: absoluteLink(`/assets/small/${s.id}`) })),
    requests: (out.requests ?? []).map((r: any) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      about: r.asset ? `${r.asset.tag} · ${r.asset.name}` : (r.name ?? 'Kit'),
      reply: r.reply ?? null,
      createdAt: momentOf(r.createdAt) ?? '',
    })),
    stockCheck: { open: Boolean(out.check?.open), pending: Number(out.check?.pending ?? 0) },
  };
}

function smallOut(i: any): SmallItemOut {
  return {
    id: i.id,
    name: i.name,
    category: i.category,
    kind: i.kind,
    location: i.location ?? null,
    inCupboard: i.onHand,
    warnBelow: i.warnBelow ?? null,
    low: Boolean(i.low),
    withPeople: i.held ?? 0,
    holders: (i.holders ?? []).map((h: any) => ({ id: h.id, name: h.name, qty: h.qty })),
    ...(typeof i.mine === 'number' ? { mine: i.mine } : {}),
    link: absoluteLink(`/assets/small/${i.id}`),
  };
}

export async function listSmallItems(ctx: ApiContext, q: In<typeof smallItemListQuery>): Promise<SmallItemOut[]> {
  const out = await dispatchOk(stockItemsRouter, ctx.req, { method: 'GET', url: '/' });
  const words = q.q?.toLowerCase();
  return (out.data as any[]).filter((i) => !words || String(i.name).toLowerCase().includes(words)).map(smallOut);
}

export async function getSmallItem(ctx: ApiContext, id: string): Promise<SmallItemOut> {
  const out = await dispatchOk(stockItemsRouter, ctx.req, { method: 'GET', url: smallPath(id) });
  return smallOut(out.data);
}

// ── Your own actions ─────────────────────────────────────────────────────────

export async function takeSmallItem(ctx: ApiContext, id: string, body: In<typeof smallItemQtySchema>): Promise<SmallItemOut> {
  await dispatchOk(stockItemsRouter, ctx.req, { method: 'POST', url: smallPath(id, '/take'), body });
  return getSmallItem(ctx, id);
}

export async function putBackSmallItem(ctx: ApiContext, id: string, body: In<typeof smallItemQtySchema>): Promise<SmallItemOut> {
  await dispatchOk(stockItemsRouter, ctx.req, { method: 'POST', url: smallPath(id, '/put-back'), body });
  return getSmallItem(ctx, id);
}

/** A problem with kit you hold: the self-service request, answered by an asset manager. */
export async function reportAssetProblem(ctx: ApiContext, id: string, body: In<typeof assetProblemSchema>): Promise<AssetOut> {
  if (!validId(id)) throw notFound('Asset');
  await dispatchOk(assetRequestsRouter, ctx.req, {
    method: 'POST',
    url: '/requests',
    body: { kind: 'PROBLEM', assetId: id, problem: body.problem, note: body.note },
  });
  return getAsset(ctx, id);
}

/** "I have handed it back": it stays with you until an asset manager confirms it is back. */
export async function handAssetBack(ctx: ApiContext, id: string, body: In<typeof assetReturnSchema>): Promise<AssetOut> {
  if (!validId(id)) throw notFound('Asset');
  await dispatchOk(assetRequestsRouter, ctx.req, {
    method: 'POST',
    url: '/requests',
    body: { kind: 'RETURN', assetId: id, note: body.note ?? null },
  });
  return getAsset(ctx, id);
}

/** The stock check's tick: this kit is still with you. */
export async function stillWithMe(ctx: ApiContext, id: string): Promise<AssetOut> {
  await dispatchOk(assetRequestsRouter, ctx.req, { method: 'POST', url: assetPath(id, '/still-with-me') });
  return getAsset(ctx, id);
}

// ── Asset managers' actions (the app's routes check asset.manage) ────────────

export async function checkOutAsset(ctx: ApiContext, id: string, body: In<typeof assetCheckoutSchema>): Promise<AssetOut> {
  await dispatchOk(assetsRouter, ctx.req, { method: 'POST', url: assetPath(id, '/checkout'), body });
  return getAsset(ctx, id);
}

export async function checkInAsset(ctx: ApiContext, id: string, body: In<typeof assetCheckinSchema>): Promise<AssetOut> {
  await dispatchOk(assetsRouter, ctx.req, { method: 'POST', url: assetPath(id, '/return'), body });
  return getAsset(ctx, id);
}

export async function assignAsset(ctx: ApiContext, id: string, body: In<typeof assetAssignSchema>): Promise<AssetOut> {
  await dispatchOk(assetsRouter, ctx.req, { method: 'POST', url: assetPath(id, '/assign'), body });
  return getAsset(ctx, id);
}

export async function transferAsset(ctx: ApiContext, id: string, body: In<typeof assetAssignSchema>): Promise<AssetOut> {
  await dispatchOk(assetsRouter, ctx.req, { method: 'POST', url: assetPath(id, '/transfer'), body });
  return getAsset(ctx, id);
}

export async function addSmallItemStock(ctx: ApiContext, id: string, body: In<typeof smallItemQtySchema>): Promise<SmallItemOut> {
  await dispatchOk(stockItemsRouter, ctx.req, { method: 'POST', url: smallPath(id, '/add'), body });
  return getSmallItem(ctx, id);
}

/** "Ravi took 2", "Ravi put 2 back", "Ravi lost 1". */
export async function recordSmallItem(ctx: ApiContext, id: string, body: In<typeof smallItemRecordSchema>): Promise<SmallItemOut> {
  await dispatchOk(stockItemsRouter, ctx.req, { method: 'POST', url: smallPath(id, '/record'), body });
  return getSmallItem(ctx, id);
}
