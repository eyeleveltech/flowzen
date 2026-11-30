import { TaskStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

/**
 * What a retainer client is promised each month, and what was delivered
 * (retainer health plan).
 *
 *   · A retainer lists its deliverables — "Posts 12, Reels 4". Archiving one
 *     keeps its history.
 *   · Each month keeps its own promise: the counts are copied onto the month
 *     when it opens (`snapshotDeliverables`), so changing the retainer later
 *     never rewrites a past month. The month's count can be edited on it.
 *   · Delivered is the sum of quantities of the month's DONE tasks tagged with
 *     that deliverable, plus manual ± adjustments (each with a reason) for
 *     work done outside Flowzen.
 *
 * Nothing here makes a task. Task templates were removed because they drifted
 * from the real work (workers/monthCard.cron.ts); this records the promise and
 * counts what was actually done.
 */

type Db = Pick<typeof prisma, 'retainerDeliverable' | 'monthCardDeliverable'>;

/**
 * The retainer's current promise, copied onto a month — for every deliverable
 * not archived. Months that already carry a row for one keep theirs.
 */
export async function snapshotDeliverables(db: Db, monthCardId: string, retainerId: string): Promise<number> {
  const live = await db.retainerDeliverable.findMany({
    where: { retainerId, archivedAt: null },
    select: { id: true, perMonth: true },
  });
  if (live.length === 0) return 0;
  const written = await db.monthCardDeliverable.createMany({
    data: live.map((d) => ({ monthCardId, deliverableId: d.id, promised: d.perMonth })),
    skipDuplicates: true,
  });
  return written.count;
}

export type PromiseRow = { deliverableId: string; name: string; sortOrder: number; archived: boolean; promised: number };
export type CountedTask = { id: string; title: string; status: string; deliverableId: string | null; deliverableQty: number };
export type AdjustmentRow = {
  id: string;
  deliverableId: string;
  delta: number;
  reason: string;
  createdAt: Date;
  createdBy: { id: string; name: string } | null;
};

export type DeliverableSummary = {
  deliverableId: string;
  name: string;
  archived: boolean;
  promised: number;
  /** From finished tasks. */
  done: number;
  /** From manual adjustments. */
  adjusted: number;
  /** done + adjusted, never below nothing. */
  delivered: number;
  short: boolean;
  /** The tasks counted, for "click to see". */
  tasks: { id: string; title: string; qty: number }[];
  adjustments: AdjustmentRow[];
};

/**
 * Promised vs delivered for one month — pure, so the counting rules are
 * tested without a database: only DONE tasks count, by their quantity; the
 * adjustments add (or take away); a deliverable worked on but not promised
 * this month still shows, as promised 0.
 */
export function summarizeDeliverables(
  promises: PromiseRow[],
  tasks: CountedTask[],
  adjustments: AdjustmentRow[],
  names: Map<string, { name: string; sortOrder: number; archived: boolean }> = new Map(),
): DeliverableSummary[] {
  const rows = new Map<string, DeliverableSummary>();
  const rowFor = (id: string) => {
    let r = rows.get(id);
    if (!r) {
      const known = promises.find((p) => p.deliverableId === id);
      const named = names.get(id);
      r = {
        deliverableId: id,
        name: known?.name ?? named?.name ?? 'Deliverable',
        archived: known?.archived ?? named?.archived ?? false,
        promised: known?.promised ?? 0,
        done: 0,
        adjusted: 0,
        delivered: 0,
        short: false,
        tasks: [],
        adjustments: [],
      };
      rows.set(id, r);
    }
    return r;
  };
  for (const p of promises) rowFor(p.deliverableId);
  for (const t of tasks) {
    if (!t.deliverableId || t.status !== TaskStatus.DONE) continue;
    const r = rowFor(t.deliverableId);
    const qty = Math.max(0, t.deliverableQty ?? 1);
    r.done += qty;
    r.tasks.push({ id: t.id, title: t.title, qty });
  }
  for (const a of adjustments) {
    const r = rowFor(a.deliverableId);
    r.adjusted += a.delta;
    r.adjustments.push(a);
  }
  const order = (id: string) => promises.find((p) => p.deliverableId === id)?.sortOrder ?? names.get(id)?.sortOrder ?? 999;
  return [...rows.values()]
    .map((r) => {
      const delivered = Math.max(0, r.done + r.adjusted);
      return { ...r, delivered, short: delivered < r.promised };
    })
    // An archived deliverable nothing was promised or done for this month says nothing.
    .filter((r) => !(r.archived && r.promised === 0 && r.delivered === 0 && r.adjustments.length === 0))
    .sort((a, b) => order(a.deliverableId) - order(b.deliverableId) || a.name.localeCompare(b.name));
}

/** Promised vs delivered for these months, read in three queries. */
export async function deliverablesForCards(monthCardIds: string[]): Promise<Map<string, DeliverableSummary[]>> {
  const out = new Map<string, DeliverableSummary[]>();
  if (monthCardIds.length === 0) return out;
  const [promises, tasks, adjustments] = await Promise.all([
    prisma.monthCardDeliverable.findMany({
      where: { monthCardId: { in: monthCardIds } },
      select: {
        monthCardId: true,
        deliverableId: true,
        promised: true,
        deliverable: { select: { name: true, sortOrder: true, archivedAt: true } },
      },
    }),
    prisma.task.findMany({
      where: { monthCardId: { in: monthCardIds }, deletedAt: null, deliverableId: { not: null }, status: TaskStatus.DONE },
      select: {
        id: true,
        title: true,
        status: true,
        monthCardId: true,
        deliverableId: true,
        deliverableQty: true,
        deliverable: { select: { name: true, sortOrder: true, archivedAt: true } },
      },
      orderBy: { completedAt: 'asc' },
    }),
    prisma.deliverableAdjustment.findMany({
      where: { monthCardId: { in: monthCardIds } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        monthCardId: true,
        deliverableId: true,
        delta: true,
        reason: true,
        createdAt: true,
        createdBy: { select: { id: true, name: true } },
        deliverable: { select: { name: true, sortOrder: true, archivedAt: true } },
      },
    }),
  ]);
  for (const id of monthCardIds) {
    const names = new Map<string, { name: string; sortOrder: number; archived: boolean }>();
    for (const t of tasks) if (t.monthCardId === id && t.deliverableId && t.deliverable) names.set(t.deliverableId, { name: t.deliverable.name, sortOrder: t.deliverable.sortOrder, archived: Boolean(t.deliverable.archivedAt) });
    for (const a of adjustments) if (a.monthCardId === id) names.set(a.deliverableId, { name: a.deliverable.name, sortOrder: a.deliverable.sortOrder, archived: Boolean(a.deliverable.archivedAt) });
    out.set(
      id,
      summarizeDeliverables(
        promises
          .filter((p) => p.monthCardId === id)
          .map((p) => ({
            deliverableId: p.deliverableId,
            name: p.deliverable.name,
            sortOrder: p.deliverable.sortOrder,
            archived: Boolean(p.deliverable.archivedAt),
            promised: p.promised,
          })),
        tasks.filter((t) => t.monthCardId === id),
        adjustments
          .filter((a) => a.monthCardId === id)
          .map(({ id: aid, deliverableId, delta, reason, createdAt, createdBy }) => ({ id: aid, deliverableId, delta, reason, createdAt, createdBy })),
        names,
      ),
    );
  }
  return out;
}

/** "Posts 9 / 12 · Reels 4 / 4" — for Zen and the brief. */
export const deliverablesLine = (rows: DeliverableSummary[]): string =>
  rows.map((r) => `${r.name} ${r.delivered} / ${r.promised}`).join(' · ');

/**
 * Why a task cannot carry this deliverable, or null when it can: the task has
 * to sit on a month of the deliverable's own retainer, and a new tag cannot be
 * an archived deliverable (one a task already carries may stay).
 */
export async function deliverableRefusal(
  monthCardId: string | null,
  deliverableId: string,
  keep: string | null = null,
): Promise<string | null> {
  if (!monthCardId) return 'Only a task on a retainer month can count towards one of its deliverables.';
  const ok = await prisma.retainerDeliverable.findFirst({
    where: { id: deliverableId, retainer: { monthCards: { some: { id: monthCardId } } } },
    select: { archivedAt: true },
  });
  if (!ok) return "That deliverable isn't one of this retainer's.";
  if (ok.archivedAt && deliverableId !== keep) return 'That deliverable is no longer promised. Choose another.';
  return null;
}
