/**
 * The Workboard's rules: which column a task is in, what order a column is in,
 * and what a client's tile says. Pure, so they are tested without the screen.
 */

import { formatDate } from '@/lib/api-v2';
import { withDueTime } from '@/lib/due-time';
import type { TaskItem } from '@/lib/my-task';

export type BoardStatus = 'TODO' | 'IN_PROGRESS' | 'ON_HOLD' | 'DONE';

/** The four columns, left to right, with the colour each one has everywhere on the page. */
export const COLUMNS: { status: BoardStatus; label: string; dot: string; empty: string }[] = [
  { status: 'TODO', label: 'To do', dot: 'bg-secondary/50', empty: 'Nothing waiting to start.' },
  { status: 'IN_PROGRESS', label: 'In progress', dot: 'bg-info', empty: 'Nothing started. Move a task here when you begin it.' },
  { status: 'ON_HOLD', label: 'On hold', dot: 'bg-warning', empty: 'Nothing is waiting on anyone.' },
  { status: 'DONE', label: 'Done', dot: 'bg-success', empty: 'Nothing finished lately.' },
];
export const columnLabel = (status: string) => COLUMNS.find((c) => c.status === status)?.label ?? status;

/** What the server files work with no client under. */
export const INTERNAL = 'Internal';

/**
 * A move not on the server's list yet, drawn over it until it is. The board
 * shows the server's list with these on top, so a refused move is put back by
 * dropping it — there is no second copy of the list to roll back.
 */
export type BoardMove = {
  key: number;
  id: string;
  status: BoardStatus;
  /** The whole column it landed in, top to bottom. Null for Done, which is never arranged. */
  order: string[] | null;
  waitingOn?: TaskItem['waitingOn'];
  /** When it was made, ISO. */
  at: string;
};

export function withMoves(tasks: TaskItem[], moves: BoardMove[]): TaskItem[] {
  return moves.reduce((list, m) => {
    const place = new Map(m.order?.map((id, i) => [id, i]) ?? []);
    return list.map((t) => {
      const boardOrder = place.get(t.id) ?? t.boardOrder;
      if (t.id !== m.id) return boardOrder === t.boardOrder ? t : { ...t, boardOrder };
      if (t.status === m.status) return { ...t, boardOrder };
      return {
        ...t,
        boardOrder,
        status: m.status,
        waitingOn: m.status === 'ON_HOLD' ? (m.waitingOn ?? null) : null,
        waitingSince: m.status === 'ON_HOLD' ? m.at : null,
        completedAt: m.status === 'DONE' ? m.at : null,
      };
    });
  }, tasks);
}

/**
 * The tasks of each column, in order.
 *
 * Open columns: the order this person arranged, with anything not arranged yet
 * first — new work is seen rather than filed under a list already put in order
 * — and those by due date, as the list arrives. Done is history: newest first.
 */
export function columnsOf(tasks: TaskItem[]): Record<BoardStatus, TaskItem[]> {
  const of = (status: BoardStatus) => tasks.filter((t) => t.status === status);
  const arranged = (status: BoardStatus) =>
    of(status).sort((a, b) => (a.boardOrder ?? -1) - (b.boardOrder ?? -1));
  return {
    TODO: arranged('TODO'),
    IN_PROGRESS: arranged('IN_PROGRESS'),
    ON_HOLD: arranged('ON_HOLD'),
    DONE: of('DONE').sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? '')),
  };
}

/**
 * The whole column after `id` is dropped at `index` among the cards on screen.
 *
 * With a client picked, or a search typed, the screen shows only some of the
 * column — so the card is put straight after the one shown above it, and the
 * cards nobody can see keep their places.
 */
export function placeIn(column: string[], shown: string[], id: string, index: number): string[] {
  const rest = column.filter((x) => x !== id);
  const above = shown.filter((x) => x !== id)[index - 1];
  const at = above === undefined ? 0 : rest.indexOf(above) + 1;
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** Open, and due before today. On hold is never late: it is waiting, and says on what. */
export const isLate = (t: Pick<TaskItem, 'status' | 'dueDate'>, today: string) =>
  (t.status === 'TODO' || t.status === 'IN_PROGRESS') && t.dueDate.slice(0, 10) < today;

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`;

/** "2 days late", "Due today", "Due tomorrow", "Due 18 Dec" — with the time, when it has one. */
export function dueWords(t: Pick<TaskItem, 'status' | 'dueDate' | 'dueTime'>, today: string): string {
  const due = t.dueDate.slice(0, 10);
  const ahead = daysBetween(today, due);
  if (isLate(t, today)) return `${days(-ahead)} late`;
  return withDueTime(ahead === 0 ? 'Due today' : ahead === 1 ? 'Due tomorrow' : `Due ${formatDate(t.dueDate)}`, t.dueTime);
}

/** "Waiting on the client, 4 days". `sinceDay` is the day it went on hold, on the reader's calendar. */
export function holdWords(t: Pick<TaskItem, 'waitingOn'>, sinceDay: string | null, today: string): string {
  const what = t.waitingOn === 'CLIENT' ? 'Waiting on the client' : t.waitingOn === 'ANOTHER_PERSON' ? 'Waiting on someone else' : 'On hold';
  if (!sinceDay) return what;
  const n = daysBetween(sinceDay, today);
  return n > 0 ? `${what}, ${days(n)}` : `${what}, since today`;
}

export type Tally = { open: number; late: number; onHold: number; blocks: BoardStatus[] };

/** What a tile or a heading counts, and one block per task in its column's colour. */
export function tally(tasks: TaskItem[], today: string): Tally {
  const columns = columnsOf(tasks);
  return {
    open: columns.TODO.length + columns.IN_PROGRESS.length + columns.ON_HOLD.length,
    late: tasks.filter((t) => isLate(t, today)).length,
    onHold: columns.ON_HOLD.length,
    blocks: COLUMNS.flatMap((c) => columns[c.status].map(() => c.status)),
  };
}

/** The clients this person has tasks for, by name, the studio's own work last. */
export const clientsOf = (tasks: TaskItem[]): string[] =>
  [...new Set(tasks.map((t) => t.clientName))].sort(
    (a, b) => Number(a === INTERNAL) - Number(b === INTERNAL) || a.localeCompare(b),
  );

/** Words in the title, the client or the job. */
export function matchesText(t: TaskItem, job: string | null, words: string): boolean {
  const w = words.trim().toLowerCase();
  return !w || [t.title, t.clientName, job].filter(Boolean).join(' ').toLowerCase().includes(w);
}
