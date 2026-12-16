'use client';

/**
 * The Workboard's three shapes, over the same cards.
 *
 *   Columns    — the four statuses side by side, each scrolling on its own.
 *   By client  — a row per client across the same four columns. A task keeps
 *                its client, so a row only takes its own cards.
 *   On a phone — one column at a time, picked from the four at the top. There
 *                is no dragging there; a card moves from its menu.
 */

import { Draggable, Droppable } from '@hello-pangea/dnd';
import { cn } from '@/lib/utils';
import type { TaskItem } from '@/lib/my-task';
import { COLUMNS, clientsOf, columnsOf, tally, type BoardStatus, type Tally } from '@/lib/workboard';
import { BoardCard, type CardActions } from './BoardCard';

type Columns = Record<BoardStatus, TaskItem[]>;

/** A drop zone's id: its column, and its client when the board is By client. */
const zoneId = (status: BoardStatus, client?: string) => `${status}|${client ?? ''}`;

export function zoneOf(id: string): { status: BoardStatus; client: string | null } {
  const at = id.indexOf('|');
  return { status: id.slice(0, at) as BoardStatus, client: id.slice(at + 1) || null };
}

/** "14 open · 2 late · 3 on hold" — late in red, and only what there is. */
export function TallyLine({ counts }: { counts: Tally }) {
  return (
    <p className="text-xs tabular-nums text-secondary">
      {counts.open} open
      {counts.late > 0 && (
        <>
          {' · '}
          <span className="font-semibold text-danger">{counts.late} late</span>
        </>
      )}
      {counts.onHold > 0 && ` · ${counts.onHold} on hold`}
    </p>
  );
}

const EMPTY = 'rounded-card border border-dashed border-border px-3 py-3.5 text-xs text-secondary';

function Zone({
  status,
  client,
  tasks,
  actions,
  empty,
  className,
}: {
  status: BoardStatus;
  client?: string;
  tasks: TaskItem[];
  actions: CardActions;
  empty?: string;
  className?: string;
}) {
  return (
    // A type of its own per client is what keeps a card inside its client's row.
    <Droppable droppableId={zoneId(status, client)} type={client === undefined ? 'COLUMN' : `CLIENT ${client}`}>
      {(drop, over) => (
        <div
          ref={drop.innerRef}
          {...drop.droppableProps}
          data-board-column={status}
          className={cn('p-2 transition-colors', className, over.isDraggingOver && 'bg-primary/5')}
        >
          {tasks.length === 0 && !over.isDraggingOver && empty && <p className={EMPTY}>{empty}</p>}
          {tasks.map((t, i) => (
            // The title is a button, and a drag has to be able to start on it.
            <Draggable key={t.id} draggableId={t.id} index={i} disableInteractiveElementBlocking>
              {(drag, snap) => (
                <div ref={drag.innerRef} {...drag.draggableProps} className="pb-2">
                  <BoardCard
                    task={t}
                    actions={actions}
                    underClient={client !== undefined}
                    lifted={snap.isDragging}
                    handle={drag.dragHandleProps}
                  />
                </div>
              )}
            </Draggable>
          ))}
          {drop.placeholder}
        </div>
      )}
    </Droppable>
  );
}

function ColumnName({ status, count }: { status: BoardStatus; count: number }) {
  const column = COLUMNS.find((c) => c.status === status);
  return (
    <span className="flex items-center gap-2 text-sm font-semibold text-primary">
      <span className={cn('h-2 w-2 shrink-0 rounded-xs', column?.dot)} aria-hidden="true" />
      {column?.label}
      <span className="font-medium tabular-nums text-secondary">{count}</span>
    </span>
  );
}

export function ColumnBoard({
  columns,
  actions,
  doneDays,
  emptyWords,
}: {
  columns: Columns;
  actions: CardActions;
  doneDays: number;
  emptyWords: (status: BoardStatus) => string;
}) {
  return (
    <div className="overflow-x-auto">
      <div className="grid h-[max(26rem,calc(100dvh-19.5rem))] min-w-220 grid-cols-4 grid-rows-[minmax(0,1fr)] gap-3">
        {COLUMNS.map(({ status, label }) => (
          <section
            key={status}
            aria-label={label}
            className="flex min-h-0 flex-col overflow-hidden rounded-card border border-border bg-subtle/60"
          >
            <h3 className="flex items-center justify-between px-3 pb-1 pt-2.5">
              <ColumnName status={status} count={columns[status].length} />
              {status === 'DONE' && <span className="text-micro text-secondary">Last {doneDays} days</span>}
            </h3>
            <Zone
              status={status}
              tasks={columns[status]}
              actions={actions}
              empty={emptyWords(status)}
              className="min-h-0 flex-1 overflow-y-auto"
            />
          </section>
        ))}
      </div>
    </div>
  );
}

const ROW = 'grid min-w-240 grid-cols-[10rem_repeat(4,minmax(0,1fr))]';

export function ClientBoard({
  tasks,
  columns,
  actions,
  dragging,
}: {
  tasks: TaskItem[];
  columns: Columns;
  actions: CardActions;
  /** The client of the card in the air: the other rows will not take it, so they fade. */
  dragging: string | null;
}) {
  return (
    <div className="overflow-x-auto rounded-card border border-border bg-white">
      <div className={cn(ROW, 'border-b border-border')}>
        <p className="px-3 py-2.5 text-sm font-semibold text-primary">Client</p>
        {COLUMNS.map(({ status }) => (
          <div key={status} className="px-3 py-2.5">
            <ColumnName status={status} count={columns[status].length} />
          </div>
        ))}
      </div>
      {clientsOf(tasks).map((client) => {
        const theirs = tasks.filter((t) => t.clientName === client);
        const row = columnsOf(theirs);
        return (
          <section
            key={client}
            aria-label={client}
            className={cn(
              ROW,
              'border-b border-border transition-opacity last:border-b-0',
              dragging !== null && dragging !== client && 'opacity-40',
            )}
          >
            <div className="px-3 py-3">
              <h3 className="text-sm font-semibold text-primary wrap-anywhere">{client}</h3>
              <TallyLine counts={tally(theirs, actions.today)} />
            </div>
            {COLUMNS.map(({ status }) => (
              <Zone
                key={status}
                status={status}
                client={client}
                tasks={row[status]}
                actions={actions}
                className="min-h-16 border-l border-border bg-subtle/60"
              />
            ))}
          </section>
        );
      })}
    </div>
  );
}

export function PhoneBoard({
  columns,
  actions,
  column,
  onColumn,
  emptyWords,
}: {
  columns: Columns;
  actions: CardActions;
  column: BoardStatus;
  onColumn: (status: BoardStatus) => void;
  emptyWords: (status: BoardStatus) => string;
}) {
  return (
    <>
      <div role="group" aria-label="Which column to show" className="mb-3 grid grid-cols-4 border-b border-border">
        {COLUMNS.map(({ status, label }) => (
          <button
            key={status}
            type="button"
            aria-pressed={status === column}
            onClick={() => onColumn(status)}
            className={cn(
              '-mb-px border-b-2 px-0.5 py-2 text-center text-xs font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40',
              status === column ? 'border-primary text-primary' : 'border-transparent text-secondary',
            )}
          >
            <span className="block text-base tabular-nums">{columns[status].length}</span>
            {label}
          </button>
        ))}
      </div>
      {columns[column].length === 0 ? (
        <p className={EMPTY}>{emptyWords(column)}</p>
      ) : (
        <ul className="space-y-2">
          {columns[column].map((t) => (
            <li key={t.id}>
              <BoardCard task={t} actions={actions} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
