'use client';

/**
 * The clients along the top of the Workboard.
 *
 * Each tile carries a tiny copy of its own board — one block per task, in its
 * column's colour — so every client's state is read before anything is clicked.
 * A click narrows the board to that client; a second click shows everything.
 *
 * Built from the person's own tasks, never from the client records: most of
 * the people here cannot open those, and all this says is a name and counts.
 */

import { cn } from '@/lib/utils';
import type { TaskItem } from '@/lib/my-task';
import { COLUMNS, clientsOf, tally, type Tally } from '@/lib/workboard';

/** Past this many, a block each is too thin to see, so the same colours become one bar. */
const MOST_BLOCKS = 18;

const countOf = (blocks: Tally['blocks'], status: string) => blocks.filter((b) => b === status).length;

function Blocks({ blocks }: { blocks: Tally['blocks'] }) {
  return (
    <span className="my-2 flex h-1.5 gap-0.75" aria-hidden="true">
      {blocks.length <= MOST_BLOCKS
        ? blocks.map((s, i) => (
            <span key={i} className={cn('max-w-4.5 flex-1 rounded-xs', COLUMNS.find((c) => c.status === s)?.dot)} />
          ))
        : COLUMNS.filter((c) => countOf(blocks, c.status) > 0).map((c) => (
            <span key={c.status} style={{ flexGrow: countOf(blocks, c.status) }} className={cn('basis-0 rounded-xs', c.dot)} />
          ))}
    </span>
  );
}

function Tile({ name, counts, picked, onPick }: { name: string; counts: Tally; picked: boolean; onPick: () => void }) {
  const inWords = COLUMNS.filter((c) => countOf(counts.blocks, c.status) > 0)
    .map((c) => `${countOf(counts.blocks, c.status)} ${c.label.toLowerCase()}`)
    .join(', ');
  return (
    <button
      type="button"
      aria-pressed={picked}
      title={`${name}: ${inWords}`}
      onClick={onPick}
      className={cn(
        // Relative, so the hidden "open" below stays inside the strip's own scroll.
        'relative w-37 shrink-0 rounded-card border bg-white px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 md:w-auto md:min-w-37 md:max-w-58 md:flex-1',
        picked ? 'border-primary bg-subtle ring-1 ring-inset ring-primary' : 'border-border hover:border-primary/30',
      )}
    >
      <span className="flex items-baseline justify-between gap-2 text-sm font-semibold text-primary">
        <span className="truncate">{name}</span>
        <span className="font-medium tabular-nums text-secondary">
          {counts.open}
          <span className="sr-only"> open</span>
        </span>
      </span>
      <Blocks blocks={counts.blocks} />
      <span className={cn('block text-micro', counts.late > 0 ? 'font-semibold text-danger' : 'text-secondary')}>
        {counts.late > 0
          ? `${counts.late} late`
          : counts.onHold > 0
            ? `${counts.onHold} on hold`
            : counts.open > 0
              ? 'Nothing late'
              : 'All done'}
      </span>
    </button>
  );
}

export function ClientStrip({
  tasks,
  today,
  picked,
  onPick,
}: {
  tasks: TaskItem[];
  today: string;
  picked: string | null;
  onPick: (client: string | null) => void;
}) {
  return (
    <section aria-label="Your clients">
      <h2 className="eyebrow mb-2">Your clients</h2>
      <div className="flex gap-2 overflow-x-auto pb-2">
        <Tile name="All clients" counts={tally(tasks, today)} picked={picked === null} onPick={() => onPick(null)} />
        {clientsOf(tasks).map((name) => (
          <Tile
            key={name}
            name={name}
            counts={tally(
              tasks.filter((t) => t.clientName === name),
              today,
            )}
            picked={picked === name}
            onPick={() => onPick(picked === name ? null : name)}
          />
        ))}
      </div>
    </section>
  );
}
