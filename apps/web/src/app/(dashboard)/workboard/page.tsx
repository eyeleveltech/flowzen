'use client';

/**
 * The Workboard: a person's own tasks as a board, and the clients they are for.
 *
 * The same tasks as My Work, from the same request and the same cached list, so
 * a change on either shows on both. My Work answers WHEN — what is late, what
 * is due today — and stays the screen a day starts on. This answers HOW FAR:
 * what is started, what is stuck, and how each client stands.
 *
 * Moving a card IS changing its status, with everything that does: On hold asks
 * what it is waiting on, Done tells whoever gave it. So there is no Undo that
 * would pretend those did not happen; a card moved by mistake is moved back.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DragDropContext, type DropResult } from '@hello-pangea/dnd';
import toast from 'react-hot-toast';
import { Plus, Search, SquareKanban } from 'lucide-react';
import { api } from '@/lib/api-v2';
import { cn } from '@/lib/utils';
import { changedBackMessage } from '@/lib/optimistic';
import { askWaitingOn } from '@/lib/task-status';
import { useRemembered } from '@/lib/remembered';
import { jobLabel, localDayKey, toDrawerTask, type TaskItem } from '@/lib/my-task';
import {
  COLUMNS,
  columnLabel,
  columnsOf,
  matchesText,
  placeIn,
  tally,
  withMoves,
  type BoardMove,
  type BoardStatus,
} from '@/lib/workboard';
import { qk } from '@/hooks/queries';
import { useIsMobile } from '@/hooks/use-breakpoint';
import { usePageHeader } from '@/hooks/usePageHeader';
import { Button } from '@/components/ui/button';
import { EmptyState, LoadError } from '@/components/ui/empty-state';
import { WorkboardSkeleton } from '@/components/ui/skeleton-screens';
import { NewTaskModal } from '@/components/work/NewTaskModal';
import { TaskDrawer } from '@/components/work/TaskDrawer';
import { useWorkingOnNow } from '@/components/work/WorkingOnNow';
import type { CardActions } from './components/BoardCard';
import { ClientBoard, ColumnBoard, PhoneBoard, TallyLine, zoneOf } from './components/Board';
import { ClientStrip } from './components/ClientStrip';

const MY_TASKS = ['tasks', 'my'];
const VIEWS = ['all', 'client'] as const;
/** The server takes this many in one order. */
const MOST_IN_ORDER = 500;

const STATUS_OPTIONS = [
  ...COLUMNS.map((c) => ({ value: c.status as string, label: c.label })),
  { value: 'CANCELLED', label: 'Cancelled' },
];

export default function WorkboardPage() {
  usePageHeader('Workboard', 'Your own tasks, and the clients they are for');
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();
  const { data, isPending, isError, error, refetch } = useQuery({ queryKey: MY_TASKS, queryFn: () => api.tasks.my() });

  /** Moves the server's list does not carry yet, drawn over it (lib/workboard). */
  const [moves, setMoves] = useState<BoardMove[]>([]);
  const moveKey = useRef(0);
  const tasks = useMemo(() => {
    const g = data?.tasks;
    const list: TaskItem[] = g ? [...g.overdue, ...g.today, ...g.thisWeek, ...g.later, ...g.completed] : [];
    return withMoves(list, moves);
  }, [data, moves]);

  const [view, setView] = useRemembered('flowzen.workboard.view', 'all', VIEWS);
  const [pickedClient, setPickedClient] = useState<string | null>(null);
  const [words, setWords] = useState('');
  const [phoneColumn, setPhoneColumn] = useState<BoardStatus>('TODO');
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const { focus } = useWorkingOnNow();

  const today = localDayKey();
  // A client whose last task has gone is not a filter anybody could see or clear.
  const client = pickedClient !== null && tasks.some((t) => t.clientName === pickedClient) ? pickedClient : null;
  const shown = useMemo(
    () => tasks.filter((t) => (client === null || t.clientName === client) && matchesText(t, jobLabel(t), words)),
    [tasks, client, words],
  );
  const everyColumn = useMemo(() => columnsOf(tasks), [tasks]);
  const columns = useMemo(() => columnsOf(shown), [shown]);
  const open = tasks.find((t) => t.id === openId) ?? null;

  const load = useCallback(async () => {
    await refetch();
    // A task finished or held stops being "now" on the server.
    void queryClient.invalidateQueries({ queryKey: qk.myFocus });
    // A status change can tick a Getting started step.
    void queryClient.invalidateQueries({ queryKey: qk.gettingStarted });
  }, [refetch, queryClient]);

  /**
   * Move a task to a column, or within one. `order` is that whole column, top
   * to bottom. The card moves now and the save follows; refused, it goes back.
   * Resolves true once the new status is saved.
   */
  const move = async (t: TaskItem, to: BoardStatus, order: string[] | null): Promise<boolean> => {
    const changes = to !== t.status;
    let waitingOn: BoardMove['waitingOn'];
    if (changes && to === 'ON_HOLD') {
      // Asked first: nothing moves until it is answered, and cancelled means nothing moved.
      const choice = await askWaitingOn(t);
      if (choice === undefined) return false;
      waitingOn = choice;
    }
    const m: BoardMove = { key: ++moveKey.current, id: t.id, status: to, order, waitingOn, at: new Date().toISOString() };
    setMoves((list) => [...list, m]);
    setBusyId(t.id);
    let saved = !changes;
    try {
      if (changes) {
        await (to === 'ON_HOLD' ? api.tasks.wait(t.id, waitingOn ?? null) : api.tasks.updateStatus(t.id, to));
        saved = true;
      }
      if (order) await api.tasks.saveBoardOrder(order.slice(0, MOST_IN_ORDER));
    } catch (e) {
      // With the status saved, only the card's place in the column was refused.
      toast.error(changes && saved ? `Moved to ${columnLabel(to)}, but its place in the column was not saved.` : changedBackMessage(e));
      // Nothing was saved: back at once, rather than after the reload below.
      if (!saved) setMoves((list) => list.filter((x) => x.key !== m.key));
    }
    // Saved or refused, the server's list is the one to trust now.
    await load();
    setMoves((list) => list.filter((x) => x.key !== m.key));
    setBusyId((id) => (id === t.id ? null : id));
    return saved;
  };

  /** From a menu or the drawer, where no place was pointed at: the top of the column. */
  const moveToTop = (t: TaskItem, to: BoardStatus) =>
    move(t, to, to === 'DONE' ? null : [t.id, ...everyColumn[to].map((x) => x.id).filter((id) => id !== t.id)]);

  const onDragEnd = ({ draggableId, source, destination }: DropResult) => {
    setDragging(null);
    const t = tasks.find((x) => x.id === draggableId);
    if (!t || !destination) return;
    // Done is always newest first, so there is nothing to arrange inside it.
    if (destination.droppableId === source.droppableId && (destination.index === source.index || t.status === 'DONE')) return;
    const { status: to, client: row } = zoneOf(destination.droppableId);
    const onScreen = columns[to].filter((x) => row === null || x.clientName === row);
    const order =
      to === 'DONE'
        ? null
        : placeIn(
            everyColumn[to].map((x) => x.id),
            onScreen.map((x) => x.id),
            t.id,
            destination.index,
          );
    void move(t, to, order);
  };

  const cancel = async (t: TaskItem) => {
    setBusyId(t.id);
    try {
      await api.tasks.updateStatus(t.id, 'CANCELLED');
      toast.success('Task cancelled');
    } catch (e) {
      toast.error(changedBackMessage(e));
    }
    await load();
    setBusyId(null);
  };

  const changeFromDrawer = (id: string, next: string) => {
    const t = tasks.find((x) => x.id === id);
    if (!t || next === t.status) return;
    void (next === 'CANCELLED' ? cancel(t) : moveToTop(t, next as BoardStatus));
  };

  if (isPending) return <WorkboardSkeleton />;
  if (isError && !data) return <LoadError what="your tasks" error={error} onRetry={() => void refetch()} />;

  const addButton = (
    <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreating(true)} className="h-9">
      Task for myself
    </Button>
  );

  const actions: CardActions = {
    today,
    nowId: focus?.id ?? null,
    onOpen: (t) => setOpenId(t.id),
    onMove: (t, to) =>
      void moveToTop(t, to).then((saved) => {
        if (!saved) return;
        // The card left from under the pointer, so say where it went and keep the keyboard on it.
        toast.success(`Moved to ${columnLabel(to)}`);
        document
          .querySelector<HTMLElement>(`[data-board-task="${CSS.escape(t.id)}"] button`)
          ?.focus({ preventScroll: true });
      }),
  };

  const emptyWords = (status: BoardStatus) => {
    if (words.trim()) return 'No match in this column.';
    if (client) return `Nothing here for ${client}.`;
    return COLUMNS.find((c) => c.status === status)?.empty ?? '';
  };

  return (
    <div className="page-shell">
      {tasks.length === 0 ? (
        <EmptyState
          icon={SquareKanban}
          title="No tasks yet"
          hint="When someone gives you a task it lands in To do, and its client appears along the top. You can also add one for yourself."
          action={addButton}
        />
      ) : (
        <>
          <ClientStrip tasks={tasks} today={today} picked={client} onPick={setPickedClient} />

          <div className="mb-3 mt-3 flex flex-wrap items-center gap-2">
            <div className="mr-auto min-w-0 max-md:w-full">
              <h2 className="truncate text-base font-semibold text-primary">{client ?? 'All your tasks'}</h2>
              <TallyLine counts={tally(shown, today)} />
            </div>
            <div className="relative max-md:flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-secondary"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Find a task"
                placeholder="Find a task"
                value={words}
                onChange={(e) => setWords(e.target.value)}
                className="h-9 w-full rounded-lg border border-border bg-white pl-8 pr-2.5 text-sm text-body outline-none focus:border-primary md:w-52"
              />
            </div>
            {!isMobile && (
              <div className="flex h-9 rounded-lg border border-border bg-white p-0.5 text-sm" role="group" aria-label="How to show the board">
                {VIEWS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={view === v}
                    onClick={() => setView(v)}
                    className={cn(
                      'rounded-md px-2.5 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40',
                      view === v ? 'bg-subtle font-medium text-primary' : 'text-secondary hover:text-primary',
                    )}
                  >
                    {v === 'all' ? 'All together' : 'By client'}
                  </button>
                ))}
              </div>
            )}
            {addButton}
          </div>

          {shown.length === 0 ? (
            <EmptyState
              title={`No task matches “${words.trim()}”`}
              hint={client ? `Only ${client} is being searched.` : 'Try part of the task, the client or the job.'}
              action={
                <Button size="sm" onClick={() => setWords('')}>
                  Clear the search
                </Button>
              }
            />
          ) : isMobile ? (
            <PhoneBoard columns={columns} actions={actions} column={phoneColumn} onColumn={setPhoneColumn} emptyWords={emptyWords} />
          ) : (
            <DragDropContext
              onDragStart={(d) => setDragging(tasks.find((t) => t.id === d.draggableId)?.clientName ?? null)}
              onDragEnd={onDragEnd}
            >
              {view === 'client' ? (
                <ClientBoard tasks={shown} columns={columns} actions={actions} dragging={dragging} />
              ) : (
                <ColumnBoard columns={columns} actions={actions} doneDays={data?.doneDays ?? 14} emptyWords={emptyWords} />
              )}
            </DragDropContext>
          )}
        </>
      )}

      <NewTaskModal
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={() => {
          setCreating(false);
          void load();
        }}
      />
      <TaskDrawer
        task={toDrawerTask(open)}
        statusOptions={STATUS_OPTIONS}
        busy={busyId !== null && busyId === openId}
        onClose={() => setOpenId(null)}
        onStatusChange={(t, next) => changeFromDrawer(t.id, next)}
        onChanged={load}
      />
    </div>
  );
}
