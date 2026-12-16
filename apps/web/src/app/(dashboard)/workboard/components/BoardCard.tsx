'use client';

/** One task on the Workboard, as its card — the same on a computer and on a phone. */

import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import { CalendarDays, Check, CirclePause } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDate } from '@/lib/api-v2';
import { getPriorityBadge, getPriorityLabel } from '@/lib/priority';
import { jobLabel, localDayKey, type TaskItem } from '@/lib/my-task';
import { COLUMNS, dueWords, holdWords, isLate, type BoardStatus } from '@/lib/workboard';
import { NowBadge } from '@/components/work/WorkingOnNow';
import { RepeatMark } from '@/components/work/RepeatMark';
import { RowMenu } from '@/components/ui/row-menu';

/** What every shape of the board hands each of its cards. */
export type CardActions = {
  today: string;
  /** The task they said they are working on now, if any. */
  nowId: string | null;
  onOpen: (t: TaskItem) => void;
  /** Moved from the card's own menu: to the top of that column. */
  onMove: (t: TaskItem, to: BoardStatus) => void;
};

/** When it is due, what it waits on, or when it was finished. */
function When({ t, today }: { t: TaskItem; today: string }) {
  const icon = 'h-3.5 w-3.5 shrink-0';
  const row = 'inline-flex items-center gap-1.5';
  if (t.status === 'DONE')
    return (
      <span className={cn(row, 'text-secondary')}>
        <Check className={icon} strokeWidth={2} aria-hidden="true" />
        Done {formatDate(t.completedAt)}
      </span>
    );
  if (t.status === 'ON_HOLD')
    return (
      <span className={cn(row, 'text-warning-ink')}>
        <CirclePause className={icon} strokeWidth={1.75} aria-hidden="true" />
        {holdWords(t, t.waitingSince ? localDayKey(new Date(t.waitingSince)) : null, today)}
      </span>
    );
  return (
    <span className={cn(row, isLate(t, today) ? 'font-semibold text-danger' : 'text-body')}>
      <CalendarDays className={icon} strokeWidth={1.75} aria-hidden="true" />
      {dueWords(t, today)}
    </span>
  );
}

export function BoardCard({
  task: t,
  actions: { today, nowId, onOpen, onMove },
  underClient = false,
  lifted = false,
  handle,
}: {
  task: TaskItem;
  actions: CardActions;
  /** Already in its client's row, so the card does not name the client again. */
  underClient?: boolean;
  lifted?: boolean;
  /** The drag handle's props. The menu stays outside it, so dragging never starts on the menu. */
  handle?: DraggableProvidedDragHandleProps | null;
}) {
  const job = jobLabel(t);
  const now = nowId === t.id;
  const loud = t.status !== 'DONE' && (t.priority === 'URGENT' || t.priority === 'HIGH');
  return (
    <div
      data-board-task={t.id}
      className={cn(
        'relative rounded-card border bg-white transition-colors hover:border-primary/30',
        now ? 'border-info/40' : 'border-border',
        lifted && 'border-primary/30 shadow-overlay',
      )}
    >
      {/* The title is the button a keyboard reaches; a click anywhere on the card lands here too. */}
      <div
        {...handle}
        role={undefined}
        tabIndex={-1}
        onClick={() => onOpen(t)}
        className="cursor-pointer rounded-card px-3 py-2.5 outline-none"
      >
        {now && <NowBadge className="mb-1" />}
        <p className="pr-7 wrap-anywhere">
          <button
            type="button"
            className={cn(
              'cursor-pointer rounded-sm text-left text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
              t.status === 'DONE' ? 'text-secondary' : 'text-primary',
            )}
          >
            {t.title}
          </button>{' '}
          <RepeatMark repeat={t.repeat} />
        </p>
        {(!underClient || job) && (
          <p className="mt-0.5 text-xs text-secondary wrap-anywhere">
            {!underClient && <span className="font-medium text-body">{t.clientName}</span>}
            {!underClient && job && ' · '}
            {job}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs tabular-nums">
          <When t={t} today={today} />
          {loud && (
            <span className={cn('rounded-full border px-2 py-0.5 text-micro font-semibold', getPriorityBadge(t.priority))}>
              {getPriorityLabel(t.priority)}
            </span>
          )}
        </div>
      </div>
      <div className="absolute right-1.5 top-1.5">
        <RowMenu
          label={`Move ${t.title}`}
          actions={COLUMNS.filter((c) => c.status !== t.status).map((c) => ({
            label: `Move to ${c.label}`,
            onSelect: () => onMove(t, c.status),
          }))}
        />
      </div>
    </div>
  );
}
