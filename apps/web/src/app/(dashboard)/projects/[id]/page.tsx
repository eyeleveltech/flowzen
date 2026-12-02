'use client';

/**
 * One project.
 *
 * Rewritten against the real v2 API (routes/projects.ts). The previous
 * version of this page destructured `project.type`, `.platform`, `.scope`,
 * `.health`, `.company.engagements`, `.members`, and rendered a task board
 * with statuses (TODO/IN_PROGRESS/IN_REVIEW/DONE/BLOCKED) and a `reviewer`
 * field — none of which the backend has returned since the CRM rebuild.
 * Every field here is one the API actually sends.
 *
 * Milestone billing (advance/mid/final…) has no owner concept — v2's Project
 * has one ownerId, not a member roster — so there is no "Team" tab; who did
 * what shows up through task assignees and the activity feed instead.
 */

import { localToday } from '@/lib/utils';
import { use, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { InvoiceStatusBadge } from '@/components/work/InvoiceStatusBadge';
import { moneyDate } from '@/lib/money';
import { useWorkCacheNudge } from '@/hooks/useWorkCacheNudge';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Plus, Printer, Settings2, Trash2 } from 'lucide-react';
import { api, ApiError, formatMoney, formatDate, type OrgConfig, type Company } from '@/lib/api-v2';
import { useConfig, useTeamMembers } from '@/hooks/queries';
import toast from 'react-hot-toast';
import { useConfirmStore } from '@/stores/confirm';
import { Button } from '@/components/ui/button';
import { Badge, type Tone } from '@/components/ui/badge';
import { Select } from '@/components/ui/select';
import { Card, CardHeader, CardTitle, CardBody } from '@/components/ui/card';
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal';
import { Field, FieldSelect } from '@/components/ui/field';
import { EmptyState, ErrorNote } from '@/components/ui/empty-state';
import { NotFoundPanel } from '@/components/ui/not-found-panel';
import { ActivityFeed, type FeedItem } from '@/components/activities/ActivityFeed';
import { ProjectDetailSkeleton } from '@/components/ui/skeleton-loaders';
import { StatTile } from '@/components/ui/stat-tile';
import { plural } from '@/lib/utils';
import { Tabs, useTabState, type TabDef } from '@/components/ui/tabs';
import { MultiSelect } from '@/components/ui/multi-select';
import { useAuthStore } from '@/stores';
import { TASK_FILTER_OPTIONS, matchesStatusFilter, isTaskLate } from '@/components/retainers/task-shared';
import type { DrawerTask } from '@/components/work/TaskDrawer';
import { GstAmountFields } from '@/components/work/GstAmountFields';
import type { MilestoneForBilling } from '@/components/work/MilestoneInvoiceModal';
import { PRIORITY_CONFIG, getPriorityDot, getPriorityBadge, getPriorityLabel } from '@/lib/priority';
import { personOptions } from '@/lib/people';
import { withDueTime } from '@/lib/due-time';
import { RepeatMark } from '@/components/work/RepeatMark';
import type { TaskRepeatInfo } from '@/lib/repeat';
import { taskTypeLabel } from '@/lib/task-type';
import { usePageHeader } from '@/hooks/usePageHeader';
import { Breadcrumbs } from '@/components/ui/breadcrumbs';
import { changeTaskStatus as changeStatusAsking, waitingWords } from '@/lib/task-status';
import { viaText } from '@/lib/activity';

/*
 * The dialogs and the task drawer, fetched when first opened rather than with
 * the page (Perf Plan 3) — about two thousand lines between them, plus what
 * they import, for forms many visits never open. The two types taken from them
 * above are `import type`, which is erased, so nothing pulls them back in.
 */
const TaskDrawer = dynamic(() => import('@/components/work/TaskDrawer').then((m) => m.TaskDrawer), { ssr: false });
const NewWorkTaskModal = dynamic(
  () => import('@/components/work/NewWorkTaskModal').then((m) => m.NewWorkTaskModal),
  { ssr: false },
);
const NewWorkCostModal = dynamic(
  () => import('@/components/work/NewWorkCostModal').then((m) => m.NewWorkCostModal),
  { ssr: false },
);
const EditCostModal = dynamic(() => import('@/components/work/EditCostModal').then((m) => m.EditCostModal), { ssr: false });
const MilestoneInvoiceModal = dynamic(
  () => import('@/components/work/MilestoneInvoiceModal').then((m) => m.MilestoneInvoiceModal),
  { ssr: false },
);
const NewProformaModal = dynamic(
  () => import('@/components/clients/NewProformaModal').then((m) => m.NewProformaModal),
  { ssr: false },
);

/*
 * This page's cache. `project`, singular, on purpose: `['projects']` is the
 * list screen's, in another shape, and the prefixes `useWorkCacheNudge` clears
 * after every read here must not include this page's own keys, or each read
 * would set off the next.
 */
const projectKey = (id: string) => ['project', id] as const;
const projectTasksKey = (id: string) => ['project', id, 'tasks'] as const;
const projectActivityKey = (id: string) => ['project', id, 'activity'] as const;

/*
 * How the project and its tasks are read.
 *
 * - Every visit asks again, painting the last visit's copy meanwhile. Writes
 *   made elsewhere — a task on My Work, an invoice on Money — do not clear
 *   these keys, so trusting a two-minute-old copy would show the project as it
 *   was, where every visit used to ask.
 * - A 4xx is an answer, not a blip, so a missing or forbidden project says so
 *   at once. Anything else is tried once more, the app's default.
 * - Asked even when the browser believes it is offline, so "Couldn't load"
 *   still appears instead of a skeleton waiting for a connection.
 */
const PAGE_READ = {
  refetchOnMount: 'always',
  retry: (failures: number, err: unknown) =>
    !(err instanceof ApiError && err.status >= 400 && err.status < 500) && failures < 1,
  networkMode: 'always',
} as const;

const PRIORITY_OPTIONS = Object.entries(PRIORITY_CONFIG).map(([value, cfg]) => ({ value, label: cfg.label }));

type Status = 'LIVE' | 'DELIVERED' | 'CANCELLED';
type MStatus = 'PENDING' | 'PROFORMA_RAISED' | 'INVOICED' | 'PAID';
type TStatus = 'TODO' | 'IN_PROGRESS' | 'ON_HOLD' | 'DONE' | 'CANCELLED';

const TASK_STATUS_OPTIONS = [
  { value: 'TODO', label: 'To do' },
  { value: 'IN_PROGRESS', label: 'In progress' },
  { value: 'ON_HOLD', label: 'On hold' },
  { value: 'DONE', label: 'Done' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

type Milestone = {
  id: string;
  label: string;
  percent: number;
  amount: string | number | null;
  status: MStatus;
  order: number;
  proformas?: { id: string; number: string; status: string }[];
  /** The invoice settling it, when one has been recorded. */
  invoices?: { id: string; number: string; amount: string | number | null; gstAmount?: string | number | null; status: string; paidAt?: string | null }[];
};
type Task = {
  id: string;
  title: string;
  /** False: another department's task — a Head may look, not change. */
  canChange?: boolean;
  status: TStatus;
  priority: string;
  taskType?: string | null;
  dueDate: string;
  dueTime?: string | null;
  /** The repeat, if it is a copy in one — the small mark beside the title. */
  repeat?: TaskRepeatInfo | null;
  assignedAt: string;
  completedAt: string | null;
  waitingOn: 'CLIENT' | 'ANOTHER_PERSON' | null;
  waitingSince: string | null;
  reopenCount: number;
  /*
   * `designation` and `assignees` have always been on the wire — TASK_PEOPLE
   * selects both — this type just never declared them, so the screen could not
   * show what it was already being sent.
   */
  assignee: { id: string; name: string; dept: string; designation?: string | null } | null;
  assignees?: { id: string; name: string; designation?: string | null }[];
};
const NO_TASKS: Task[] = [];
type Cost = { id: string; category: string; vendor: string; paidBy?: string | null; amount: string | number | null; incurredAt: string; enteredBy: { id: string; name: string } | null };
type Invoice = {
  id: string;
  number: string;
  amount: string | number | null;
  status: string;
  dueAt: string;
  /** The badge, worked out on the server — the same as /money's. */
  state?: string;
  isOverdue?: boolean;
  partPaid?: boolean;
};
type Allocation = {
  id: string;
  month: string;
  percent: number;
  user: { id: string; name: string; dept: string; monthlyCost?: string | number | null };
};

type ProjectDetail = {
  id: string;
  name: string;
  companyId: string;
  company: { id: string; name: string; vertical: string; city: string };
  quotedValue: string | number | null;
  /** Work given away — nothing quoted, nothing billed, costs still counted. */
  isSample?: boolean;
  /** The GST charged on the quote, beside it. Null is "not said". */
  gstPercent?: number | null;
  actualCostTotal: string | number | null;
  /** Absent without money.figures — the server does not send it. */
  profit?: {
    revenue: number;
    directCost: number;
    peopleCost: number;
    actualCost: number;
    profit: number;
    marginPercent: number | null;
    /** `'none'` when nobody has recorded a cost or an allocation — see jobProfit.ts. */
    costBasis?: 'recorded' | 'none';
  };
  costRisk?: {
    projectedCost: number | null;
    projectedProfit: number | null;
    level: 'OK' | 'WATCH' | 'OVER' | 'LOSS';
    reason: string | null;
  };
  /** How far through the work is. Not a figure, so everybody sees it. */
  percentComplete: number;
  percentCompleteBasis: 'milestones' | 'calendar';
  startDate: string;
  endDate: string;
  status: Status;
  priority: string;
  description: string | null;
  ownerId: string;
  owner: { id: string; name: string; email: string; dept: string } | null;
  milestones: Milestone[];
  costs: Cost[];
  invoices: Invoice[];
  allocations: Allocation[];
};

const STATUS: Record<Status, { label: string; tone: Tone }> = {
  LIVE: { label: 'Live', tone: 'good' },
  DELIVERED: { label: 'Delivered', tone: 'info' },
  CANCELLED: { label: 'Cancelled', tone: 'bad' },
};

const MSTATUS: Record<MStatus, { label: string; tone: Tone }> = {
  PENDING: { label: 'Pending', tone: 'neutral' },
  PROFORMA_RAISED: { label: 'Proforma raised', tone: 'info' },
  INVOICED: { label: 'Invoiced', tone: 'warn' },
  PAID: { label: 'Paid', tone: 'good' },
};
const MSTATUS_NEXT: Record<MStatus, MStatus | null> = {
  PENDING: 'PROFORMA_RAISED',
  PROFORMA_RAISED: 'INVOICED',
  INVOICED: 'PAID',
  PAID: null,
};

/*
 * And back, one step, for a mis-click.
 *
 * The ladder only ever went up, and there was no button at Paid — so "Mark
 * paid" pressed on the wrong row counted the money as collected, moved the
 * progress bar, and left the database as the only way back.
 *
 * Not below Proforma raised while a proforma exists: the server refuses it,
 * because that document went to the client with a number on it.
 */
const MSTATUS_BACK: Record<MStatus, MStatus | null> = {
  PENDING: null,
  PROFORMA_RAISED: 'PENDING',
  INVOICED: 'PROFORMA_RAISED',
  PAID: 'INVOICED',
};

export default function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const confirm = useConfirmStore((st) => st.confirm);
  const nudgeWorkCaches = useWorkCacheNudge();
  const queryClient = useQueryClient();

  /*
   * Read through React Query (Perf Plan 3), so a project opened again paints at
   * once from what was here last time while it re-asks, instead of showing the
   * skeleton on every visit. The three reads start together, as they did in
   * one Promise.all; the settings come from the shared `useConfig`, which is
   * usually cached before anybody opens a project.
   */
  const projectQ = useQuery({
    queryKey: projectKey(id),
    queryFn: async () => {
      const res = await api.projects.get(id);
      // Every fresh read tells the list screens, as load() did — see useWorkCacheNudge.
      nudgeWorkCaches();
      return res.project as ProjectDetail;
    },
    ...PAGE_READ,
  });
  const tasksQ = useQuery({
    queryKey: projectTasksKey(id),
    queryFn: async () => ((await api.tasks.list({ projectId: id })).tasks ?? []) as Task[],
    ...PAGE_READ,
  });
  const configQ = useConfig();
  const project = projectQ.data ?? null;
  const tasks = tasksQ.data ?? NO_TASKS;
  const config: OrgConfig | null = configQ.data ?? null;
  const team = useTeamMembers();
  /*
   * A failure counts once it is this visit's own answer. One left in the cache
   * by an earlier visit is being asked again already, so a revisit shows the
   * skeleton while it is — as every visit used to — not last time's error.
   */
  const projectFailure = projectQ.isFetchedAfterMount ? projectQ.error : null;
  const tasksFailure = tasksQ.isFetchedAfterMount ? tasksQ.error : null;
  const configFailure = configQ.isFetchedAfterMount ? configQ.error : null;
  /** Not there, or not this person's to see: the panel, even over a copy kept from an earlier visit. */
  const refused =
    projectFailure instanceof ApiError && (projectFailure.status === 404 || projectFailure.status === 403);
  /** Why the project did not load — a 404 is "isn't here", anything else "couldn't load". */
  const loadFailure = refused
    ? projectFailure
    : (!project && projectFailure) || (!tasksQ.data && tasksFailure) || (!config && configFailure) || null;
  /*
   * A read that failed with a page still to show — the refresh after a write,
   * or the re-ask on a revisit. The page stays as it was with this note above
   * it, until a later read succeeds or somebody dismisses it.
   */
  const refreshFailure = projectFailure ?? tasksFailure ?? configFailure;
  const [dismissedFailure, setDismissedFailure] = useState<unknown>(null);
  const error =
    refreshFailure && refreshFailure !== dismissedFailure
      ? refreshFailure instanceof Error
        ? refreshFailure.message
        : 'Could not load this project'
      : null;
  /*
   * One list, read by both the row that draws the tabs and the hook that
   * decides which is open, so a tab cannot be shown without being selectable.
   * `people` counts distinct people across the allocation rows — the same
   * thing peopleBreakdown groups by further down.
   */
  const tabs: TabDef<'milestones' | 'tasks' | 'costs' | 'people' | 'activity'>[] = [
    // Hidden on sample work rather than shown empty: an empty billing plan
    // invites somebody to fill it in, and the server would refuse them.
    {
      key: 'milestones',
      label: 'Milestones',
      count: project?.milestones.length ?? 0,
      visible: !project?.isSample,
    },
    { key: 'tasks', label: 'Tasks', count: tasks.length },
    {
      key: 'costs',
      label: 'Costs',
      count: project?.costs.length ?? 0,
      visible: (config?.me.permissions ?? []).some((p) => p === 'cost.enter' || p === 'money.figures'),
    },
    { key: 'people', label: 'People', count: new Set((project?.allocations ?? []).map((a) => a.user.id)).size },
    { key: 'activity', label: 'Activity' },
  ];
  const [tab, setTab] = useTabState(tabs);
  /*
   * The feed is asked for when its tab is opened, not with the page. A failure
   * shows an empty feed, as it always has.
   */
  const { data: activity } = useQuery({
    queryKey: projectActivityKey(id),
    queryFn: async (): Promise<FeedItem[]> => {
      try {
        const res = await api.activities.list({ entityType: 'Project', entityId: id });
        return (res ?? []).map((a: any) => ({
          key: a.id,
          at: a.at,
          text: humanizeVerb(a.verb, a.payload),
          body: null,
          // "Harish (via API: n8n)" for a change made through an API key.
          userName: a.actor?.name && viaText(a.payload) ? `${a.actor.name} (${viaText(a.payload)})` : a.actor?.name,
        }));
      } catch {
        return [];
      }
    },
    enabled: tab === 'activity',
    networkMode: 'always',
  });
  const [editing, setEditing] = useState(false);
  const [addingTask, setAddingTask] = useState(false);
  const [addingCost, setAddingCost] = useState(false);
  /*
   * A cost can be corrected here, the way it already can on a retainer month.
   *
   * The row offered Delete and nothing else, so a typo in the amount or the
   * wrong heading meant deleting the row and entering it again — which loses
   * who entered it and when, the two things that make a figure explainable
   * later. The modal is the same one the retainer uses.
   */
  const [editingCost, setEditingCost] = useState<any>(null);
  const [billing, setBilling] = useState<{ mode: 'INVOICE' | 'PAYMENT'; milestone: MilestoneForBilling } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /*
   * The task open in the drawer. A row here could not be opened at all — the
   * table showed a title, a person and a date, and the notes, the history, who
   * else is on it and the edit form were on every other task list but this
   * one. Same drawer as the retainer project page and My Work.
   */
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  /** Today, for the late comparison in the task table. */
  const todayStr = localToday();
  const { user: me } = useAuthStore();
  /*
   * Empty means no filter, and it is a list rather than a single choice
   * because "Open AND Late" is one question, not two. The same control, the
   * same vocabulary and the same helpers as a retainer project's task list —
   * this is the other place the same kind of work is listed.
   */
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [mineOnly, setMineOnly] = useState(false);
  const [raisingProformaForMilestone, setRaisingProformaForMilestone] = useState<Milestone | null>(null);
  const [addingMilestone, setAddingMilestone] = useState(false);
  const [editingMilestone, setEditingMilestone] = useState<Milestone | null>(null);
  // Fetched the first time each is opened, then kept mounted to animate its close.
  const taskModalWanted = useOnceWanted(addingTask);
  const costModalWanted = useOnceWanted(addingCost);

  /*
   * After a write: the project and its tasks again, awaited, so the screen
   * shows what was saved before the toast or the close — what load() did. The
   * settings are not asked again: nothing here changes them. The feed is only
   * marked out of date, so it is fresh the next time its tab is opened and does
   * not move under somebody reading it.
   */
  const reload = async () => {
    void queryClient.invalidateQueries({ queryKey: projectActivityKey(id), refetchType: 'none' });
    await Promise.all([projectQ.refetch(), tasksQ.refetch()]);
  };

  // The tab and the bar name the project (QA19 fixes plan, small wins).
  usePageHeader(project?.name ?? 'Project', project?.company?.name ?? null);

  // Nothing to show yet: the skeleton while the first answers are out, or why they failed.
  if (!project || !tasksQ.data || !config || refused) {
    if (loadFailure) {
      return (
        <NotFoundPanel
          thing="project"
          error={loadFailure}
          back={{ href: '/live-work?tab=projects', label: 'Back to Projects' }}
          onRetry={() => Promise.all([projectQ.refetch(), tasksQ.refetch(), configQ.refetch()])}
        />
      );
    }
    return (
      <div className="page-shell">
        <ProjectDetailSkeleton />
      </div>
    );
  }

  const perms = config?.me.permissions ?? [];
  const canManage = perms.includes('company.write');
  const canDelete = perms.includes('setup.admin');
  const canEnterCost = perms.includes('cost.enter');
  const canSeeFigures = perms.includes('money.figures');
  const currency = config?.organization.currency ?? 'INR';
  const locale = config?.organization.locale ?? 'en-IN';
  const tz = config?.organization.timezone ?? 'Asia/Kolkata';
  const date = (v: string | null | undefined) => formatDate(v, tz, locale);
  /** A cost is dated to the day, year included: a list can span two. */
  const fullDate = (v: string | null | undefined) => formatDate(v, tz, locale, true);

  const money = (v: string | number | null) => formatMoney(v, currency, locale);

  const actual = project.actualCostTotal != null ? Number(project.actualCostTotal) : null;
  // Against the quote now, not against a guess made before the work began.
  const overEstimate =
    actual != null && project.quotedValue != null && actual > Number(project.quotedValue);
  /**
   * Nobody has recorded what this job cost — so `profit` is arithmetic on an
   * empty set, not a finding. The server decides this (jobProfit.ts), because
   * a zero on the wire cannot tell "we spent nothing" from "nobody has said".
   */
  const noCostBasis = project.profit?.costBasis === 'none';
  /** The projection already says this job ends below cost. */
  const headingForLoss = !noCostBasis && project.costRisk?.level === 'LOSS';
  /** Days past the expected end, for a project still running. Nought when fine. */
  const overdueByDays = (() => {
    if (project.status !== 'LIVE') return 0;
    const end = new Date(project.endDate);
    if (Number.isNaN(end.getTime())) return 0;
    const days = Math.floor((Date.now() - end.getTime()) / 86_400_000);
    return days > 0 ? days : 0;
  })();
  const openTasks = tasks.filter((t) => t.status !== 'DONE' && t.status !== 'CANCELLED');
  /** Counted before the filters are applied, so the figures do not move when you use them. */
  const lateTasks = tasks.filter((t) => isTaskLate(t, todayStr));
  const visibleTasks = tasks.filter((t) => {
    if (!matchesStatusFilter(t as never, statusFilter, todayStr)) return false;
    if (mineOnly && me?.id) {
      const onIt = t.assignee?.id === me.id || (t.assignees ?? []).some((a) => a.id === me.id);
      if (!onIt) return false;
    }
    return true;
  });

  // Cost breakdown by person (brief §10: Project screen requires this).
  // Grouped across every month the project ran, since a person's allocation
  // is stored per-month — the same rows allocationCost() sums server-side
  // for actualCostTotal. monthlyCost arrives undefined for anyone without
  // setup.admin (server-masked), so a viewer without it still sees who
  // worked on the job and their percent, just not the rupee figure.
  const peopleBreakdown = Object.values(
    project.allocations.reduce<Record<string, { user: Allocation['user']; months: number; totalPercent: number; cost: number | null }>>((acc, a) => {
      const entry = acc[a.user.id] ?? { user: a.user, months: 0, totalPercent: 0, cost: a.user.monthlyCost != null ? 0 : null };
      entry.months += 1;
      entry.totalPercent += a.percent;
      if (entry.cost != null && a.user.monthlyCost != null) {
        entry.cost += (a.percent / 100) * Number(a.user.monthlyCost);
      }
      acc[a.user.id] = entry;
      return acc;
    }, {}),
  ).sort((a, b) => (b.cost ?? b.totalPercent) - (a.cost ?? a.totalPercent));

  /*
   * Moving a milestone on now means writing down what moved it.
   *
   * This used to PATCH the status straight up the ladder, which recorded
   * nothing at all — no number, no amount, no date, nobody — so "invoiced" and
   * "collected" were assertions and could not be reconciled against Tally.
   * The server refuses that now; the status follows the document.
   *
   * Proforma raised is not here because it already worked that way: raising
   * the proforma is what moves it, on the client's Invoices & Proformas tab.
   */
  const billMilestone = (m: Milestone, mode: 'INVOICE' | 'PAYMENT') =>
    setBilling({
      mode,
      milestone: {
        id: m.id,
        label: m.label,
        amount: m.amount,
        status: m.status,
        // The route sends at most one live invoice per milestone; the payment
        // form needs the one it is paying against.
        invoice: m.invoices?.[0] ?? null,
      },
    });

  const stepMilestoneBack = async (m: Milestone) => {
    const back = MSTATUS_BACK[m.status];
    if (!back) return;
    const ok = await confirm({
      title: `Move back to ${MSTATUS[back].label}?`,
      message:
        m.status === 'PAID'
          ? 'It stops counting as collected, and the progress on this project moves with it. Nothing else changes: an invoice or a proforma raised against it stays as it is.'
          : 'Nothing else changes: any document already raised against it stays as it is.',
      confirmText: `Move to ${MSTATUS[back].label.toLowerCase()}`,
      variant: 'info',
    });
    if (!ok) return;
    setBusyId(m.id);
    try {
      await api.projects.updateMilestone(project.id, m.id, back);
      await reload();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not move that milestone back');
    } finally {
      setBusyId(null);
    }
  };

  const removeMilestone = async (m: Milestone) => {
    const ok = await confirm({
      title: 'Delete this milestone?',
      message: `${m.label} — ${m.percent}%, ${money(m.amount)}. Only possible because nothing has been billed against it yet.`,
      confirmText: 'Delete milestone',
      variant: 'danger',
    });
    if (!ok) return;
    setBusyId(m.id);
    try {
      await api.projects.deleteMilestone(project.id, m.id);
      toast.success('Milestone deleted.');
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete that milestone');
    } finally {
      setBusyId(null);
    }
  };

  const changeTaskStatus = async (t: Task, next: TStatus) => {
    if (next === t.status) return;
    setBusyId(t.id);
    try {
      // The shared way: On hold asks what it is waiting on, and leaving it
      // closes the wait (on the server, in the same request). A client project's task always has a client to wait on.
      if (!(await changeStatusAsking({ ...t, hasClient: true }, next))) return;
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not update that task');
    } finally {
      setBusyId(null);
    }
  };

  const removeCost = async (c: Cost) => {
    const ok = await confirm({
      title: 'Delete this cost?',
      message: `${c.category} — ${c.vendor}, ${money(c.amount)}. It will be removed from the project's actuals immediately.`,
      confirmText: 'Delete cost',
      variant: 'danger',
    });
    if (!ok) return;
    setBusyId(c.id);
    try {
      await api.costs.delete(c.id);
      toast.success('Cost deleted.');
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete that cost');
    } finally {
      setBusyId(null);
    }
  };

  const removeProject = async () => {
    const ok = await confirm({
      title: 'Delete this project?',
      message:
        'It will be removed from every list immediately. If any tasks, costs, or billing are attached the server will refuse. Set it to Cancelled instead, which stops it counting as live work and keeps the record.',
      confirmText: 'Delete project',
      variant: 'danger',
      requireText: project.name,
      requireTextLabel: 'Type the project name to confirm',
    });
    if (!ok) return;
    try {
      await api.projects.delete(id);
      toast.success('Project deleted.');
      router.push('/live-work?tab=PROJECTS');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete this project.');
    }
  };

  return (
    <>
      {/*
        Where this sits — Companies › Acme › the project — each step a way back
        (QA19 fixes plan). It replaced a single back link that went to Live
        work unless the page was opened with `?from=company`.
      */}
      <Breadcrumbs
        items={[
          { label: 'Companies', href: '/companies' },
          { label: project.company.name, href: `/companies/${project.company.id}?tab=WORK` },
          { label: project.name },
        ]}
      />

      <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight text-primary">{project.name}</h1>
            <Badge tone={STATUS[project.status].tone}>{STATUS[project.status].label}</Badge>
            <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${getPriorityBadge(project.priority)}`}>
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${getPriorityDot(project.priority)}`} />
              {getPriorityLabel(project.priority)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-secondary">
            <Link href={`/companies/${project.company.id}`} className="hover:underline">
              {project.company.name}
            </Link>
            {project.owner && <span>· owner {project.owner.name}</span>}
            {/* The dates moved here when Profit took the fourth figure slot. A
                timeline is context for the work, not one of the four numbers
                the screen exists to produce. */}
            <span>
              · {date(project.startDate)} – {date(project.endDate)}
            </span>
            {/*
              A live project whose end date has gone is the plainest overdue
              signal the screen has, and it was the one thing here that said
              nothing: a job that finished eighty days ago still read "Live"
              with its dates in the same quiet grey as everything else.
            */}
            {overdueByDays > 0 && (
              <span className="font-medium text-danger">
                · {plural(overdueByDays, 'day')} past the end date
              </span>
            )}
          </div>
          {project.description && <p className="mt-2 max-w-2xl text-sm text-secondary">{project.description}</p>}
        </div>

        <div className="flex items-center gap-2">
          {canManage && (
            <Button variant="ghost" icon={Settings2} onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
          {canDelete && (
            <Button variant="ghost" icon={Trash2} onClick={() => void removeProject()}>
              Delete
            </Button>
          )}
          <Button variant="primary" icon={Plus} onClick={() => setAddingTask(true)}>
            Task
          </Button>
        </div>
      </div>

      {error && <ErrorNote onDismiss={() => setDismissedFailure(refreshFailure)}>{error}</ErrorNote>}

      {/*
        The four figures a project exists to produce, in the same treatment the
        retainer month card uses — and Profit as the single dark card, because
        every other number here is an input to it.

        This used to be Quoted / Estimated / Actual / Timeline: three costs and
        a date, with no profit anywhere. A retainer could answer "did we make
        money on that job" per month card and a project could not answer it at
        all, which is the half of the business where it matters most, because a
        project ENDS.
      */}
      {/*
        Two questions the money tiles have to answer before they show a figure:
        has anybody said what this cost, and is the figure about to go negative.
      */}
      <div className="mb-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {/* "33% done" under a money figure reads as "33% billed", which it is
            not — it is how much of the WORK is finished, and it sits next to a
            milestone table stating a different percentage that IS about money. */}
        {/* ₹0 reads as "we charged nothing and that is the deal"; "Sample
            work" reads as the decision it actually was. */}
        {/*
          The quote stays the revenue — before GST, which is what every figure
          beside it is measured against. The client's total is the note, so
          the two are never read as the same number.
        */}
        <StatTile
          label={project.isSample ? 'Charged' : 'Quoted'}
          value={project.isSample ? 'Nothing — sample' : money(project.quotedValue)}
          note={
            !project.isSample && project.gstPercent && Number(project.quotedValue) > 0
              ? `+${project.gstPercent}% GST = ${money(Number(project.quotedValue) * (1 + project.gstPercent / 100))} · ${project.percentComplete}% done`
              : `${project.percentComplete}% of the work done`
          }
        />
        {/*
          A number, including when the number is nought.

          This said "Nothing entered", which is the same fact written as prose:
          a job with no costs against it has cost ₹0, and a tile of four figures
          with one sentence in it reads as an error rather than an answer. The
          note underneath is where "nothing recorded yet" belongs, because that
          is the part somebody might want to act on.
        */}
        <StatTile
          label="Cost"
          value={money(actual ?? 0)}
          note={
            noCostBasis
              ? 'nothing recorded yet'
              : project.profit
                ? `${money(project.profit.directCost)} external · ${money(project.profit.peopleCost)} people`
                : 'external and people'
          }
          tone={overEstimate ? 'danger' : undefined}
        />
        {project.profit ? (
          /*
            The answer tile, and it has to stop answering when it cannot.

            Two ways it lied. With no costs and nobody allocated, the
            arithmetic returns the whole quote and a 100% margin — a job with
            no tasks, no costs and no people read as the best work in the
            studio, in the one tile designed to be read first. And on a job
            already projected to overrun the quote it kept the celebratory ink
            block while the banner directly beneath it said "on course to lose
            money", so the big number and the warning contradicted each other
            on the same screen.

            So: "not known yet" when nothing has been recorded, and the dark
            treatment surrendered — plain card, red figure — once the projection
            says the job loses money.
          */
          <StatTile
            label={project.status === 'DELIVERED' ? 'Final profit' : 'Profit'}
            value={
              headingForLoss
                ? money(project.costRisk?.projectedProfit ?? project.profit.profit)
                : money(project.profit.profit)
            }
            note={
              noCostBasis
                ? 'the whole quote, with no costs recorded against it yet'
                : headingForLoss
                  ? 'projected (see the warning below)'
                  : project.profit.marginPercent === null
                    ? 'no quoted value to measure against'
                    : `${project.profit.marginPercent}% margin`
            }
            dark={!noCostBasis && !headingForLoss}
            tone={headingForLoss ? 'danger' : undefined}
          />
        ) : (
          <div className="rounded-card border border-dashed border-border bg-surface p-5">
            <p className="eyebrow">Profit</p>
            <p className="mt-2 text-sm text-secondary">
              What this job costs and makes is hidden. The work on it is yours to see.
            </p>
          </div>
        )}
      </div>

      {/*
        The early warning the brief asks for (§11.3 step 4) — "while there is
        still time to act". Comparing spend to estimate only says something on
        the last day; comparing it to how much is actually FINISHED says it in
        week two.
      */}
      {project.costRisk && project.costRisk.reason && (
        <div
          className={`mb-6 rounded-card border px-4 py-3 ${
            project.costRisk.level === 'LOSS'
              ? 'border-danger/30 bg-danger-tint'
              : 'border-warning/30 bg-warning-tint'
          }`}
        >
          <p
            className={`text-sm font-semibold ${
              project.costRisk.level === 'LOSS' ? 'text-danger' : 'text-warning-ink'
            }`}
          >
            {project.costRisk.level === 'LOSS' ? 'On course to lose money' : 'Running above the estimate'}
          </p>
          <p
            className={`mt-0.5 text-sm ${
              project.costRisk.level === 'LOSS' ? 'text-danger' : 'text-warning-ink'
            }`}
          >
            {project.costRisk.reason}
            {project.costRisk.projectedCost != null && (
              <> At this rate it finishes at {money(project.costRisk.projectedCost)}.</>
            )}
          </p>
        </div>
      )}

      <Tabs className="mb-5" tabs={tabs} active={tab} onChange={setTab} />

      {tab === 'milestones' && (
        <div className="space-y-5">
          <Card padding="none">
            <CardHeader>
              <CardTitle>Billing milestones</CardTitle>
              {canManage && (
                <Button size="sm" variant="ghost" icon={Plus} className="ml-auto" onClick={() => setAddingMilestone(true)}>
                  Milestone
                </Button>
              )}
            </CardHeader>
            <CardBody className="p-0!">
              {project.milestones.length === 0 ? (
                <div className="p-6">
                  <EmptyState title="No milestones set" hint="This project has no billing stages." />
                </div>
              ) : (
                <div className="overflow-x-auto">
                <table className="w-full text-sm data-table">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="eyebrow text-left">Stage</th>
                      <th className="eyebrow text-right">%</th>
                      <th className="eyebrow text-right">Amount</th>
                      <th className="eyebrow text-left">Status</th>
                      <th className="eyebrow text-left">Document</th>
                      <th className="" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {project.milestones.map((m) => (
                      <tr key={m.id}>
                        <td className="font-medium text-primary">{m.label}</td>
                        <td className="text-right text-secondary">{m.percent}%</td>
                        <td className="text-right">{money(m.amount)}</td>
                        <td className="">
                          <Badge tone={MSTATUS[m.status].tone}>{MSTATUS[m.status].label}</Badge>
                          {/* When the client actually paid — the date entered
                              with the payment, not the day it was recorded. */}
                          {m.status === 'PAID' && m.invoices?.[0]?.paidAt && (
                            <span className="mt-0.5 block text-micro text-secondary">
                              on {date(m.invoices[0].paidAt)}
                            </span>
                          )}
                        </td>
                        {/*
                          A milestone can sit at "Proforma raised" with nothing
                          in this column, because the status advances by hand
                          and raising the document is a separate act. An em
                          dash read as "no document needed"; what it actually
                          means is that the status claims one exists and none
                          is on file, which is the one case worth naming.
                        */}
                        <td className="font-mono text-xs text-secondary">
                          {m.proformas?.[0]?.number ? (
                            m.proformas[0].number
                          ) : m.invoices?.[0]?.number ? (
                            // Invoiced straight from Tally, with no proforma first.
                            m.invoices[0].number
                          ) : m.status === 'PENDING' ? (
                            '—'
                          ) : (
                            <span className="font-sans text-warning-ink">Not on file</span>
                          )}
                        </td>
                        <td className="text-right">
                          <div className="flex items-center justify-end gap-1">
                            {canManage && m.status === 'PENDING' && (
                              <>
                                <Button size="sm" variant="ghost" onClick={() => setRaisingProformaForMilestone(m)}>
                                  Raise proforma
                                </Button>
                                <button
                                  onClick={() => setEditingMilestone(m)}
                                  disabled={busyId === m.id}
                                  title="Edit milestone"
                                  className="rounded-lg p-1.5 text-secondary hover:bg-subtle hover:text-primary transition-colors"
                                >
                                  <Settings2 className="h-4 w-4" />
                                </button>
                                <button
                                  onClick={() => void removeMilestone(m)}
                                  disabled={busyId === m.id}
                                  title="Delete milestone"
                                  className="rounded-lg p-1.5 text-secondary hover:bg-danger-tint hover:text-danger transition-colors"
                                >
                                  <Trash2 className="h-4 w-4" />
                                </button>
                              </>
                            )}
                            {/*
                              Gated on money.figures, not on canManage: these
                              write an invoice and a payment, which is the
                              accounts desk's act. A Head running the work can
                              see the ladder and cannot claim money moved on it.
                            */}
                            {canSeeFigures && m.status === 'PROFORMA_RAISED' && (
                              <Button size="sm" variant="ghost" onClick={() => billMilestone(m, 'INVOICE')}>
                                Record invoice
                              </Button>
                            )}
                            {canSeeFigures && m.status === 'INVOICED' && (
                              <Button size="sm" variant="ghost" onClick={() => billMilestone(m, 'PAYMENT')}>
                                Record payment
                              </Button>
                            )}
                            {/* The way back from a mis-click — see MSTATUS_BACK. */}
                            {canManage && MSTATUS_BACK[m.status] && (
                              <Button
                                size="sm"
                                variant="ghost"
                                loading={busyId === m.id}
                                onClick={() => void stepMilestoneBack(m)}
                                title={`Move back to ${MSTATUS[MSTATUS_BACK[m.status]!].label}`}
                              >
                                Undo
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              )}
            </CardBody>
          </Card>

          {project.invoices.length > 0 && (
            <Card padding="none">
              <CardHeader>
                <CardTitle>Invoices raised against this project</CardTitle>
              </CardHeader>
              <CardBody className="p-0!">
                <div className="overflow-x-auto">
                <table className="w-full text-sm data-table">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="eyebrow text-left">Number</th>
                      <th className="eyebrow text-right">Amount</th>
                      <th className="eyebrow text-left">Due</th>
                      <th className="eyebrow text-left">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {project.invoices.map((inv) => (
                      <tr key={inv.id}>
                        <td className="font-medium text-primary">{inv.number}</td>
                        <td className="text-right">{money(inv.amount)}</td>
                        <td className="text-secondary">{moneyDate(inv.dueAt)}</td>
                        <td>
                          <InvoiceStatusBadge invoice={inv} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </CardBody>
            </Card>
          )}
        </div>
      )}

      {tab === 'tasks' && (
        <Card padding="none">
          <CardHeader className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>Tasks</CardTitle>
              <span className="text-micro text-secondary">
                {openTasks.length} open
                {lateTasks.length > 0 && (
                  <span className="ml-1.5 font-semibold text-danger">{lateTasks.length} late</span>
                )}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <MultiSelect
                compact
                ariaLabel="Filter by status"
                placeholder="Any status"
                options={TASK_FILTER_OPTIONS}
                value={statusFilter}
                onChange={setStatusFilter}
                triggerClassName="h-8 min-w-[9rem] text-xs"
              />
              {me?.id && (
                <button
                  type="button"
                  onClick={() => setMineOnly((v) => !v)}
                  className={`h-8 rounded-lg border px-2.5 text-xs font-semibold transition-colors ${
                    mineOnly
                      ? 'border-primary bg-primary text-white'
                      : 'border-border text-secondary hover:bg-subtle hover:text-primary'
                  }`}
                >
                  Mine
                </button>
              )}
            </div>
          </CardHeader>
          <CardBody className="p-0!">
            {tasks.length === 0 ? (
              <div className="p-6">
                <EmptyState title="No tasks yet" hint="Add the first one." action={<Button icon={Plus} onClick={() => setAddingTask(true)}>Task</Button>} />
              </div>
            ) : (
              /*
                The same columns as a retainer project's task list.

                This was a two-line list item — title, then "Janani · due 20
                Sept" in small grey — which meant the two questions you ask of
                a task list, who has it and what is late, could not be scanned
                down a column. Priority was a dot that only appeared for High
                and Urgent, so Medium and Low looked like no answer at all.
              */
              <div className="overflow-x-auto">
                <table className="data-table w-full text-sm">
                  <thead>
                    <tr className="border-b border-border">
                      <th className="eyebrow text-left">Task</th>
                      <th className="eyebrow text-left">Type of work</th>
                      <th className="eyebrow text-left">Assigned to</th>
                      <th className="eyebrow text-left">Assigned</th>
                      <th className="eyebrow text-left">Due</th>
                      <th className="eyebrow text-left">Priority</th>
                      <th className="eyebrow text-left">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {visibleTasks.map((t) => {
                      const late = isTaskLate(t, todayStr);
                      return (
                        <tr
                          key={t.id}
                          onClick={() => setOpenTaskId(t.id)}
                          className="cursor-pointer transition-colors hover:bg-subtle"
                        >
                          <td>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setOpenTaskId(t.id);
                              }}
                              className={`rounded-sm text-left font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary/40 ${
                                t.status === 'DONE' || t.status === 'CANCELLED'
                                  ? 'text-secondary line-through'
                                  : 'text-primary'
                              }`}
                            >
                              {t.title}
                            </button>{' '}
                            <RepeatMark repeat={t.repeat} />
                            {t.status === 'ON_HOLD' && t.waitingOn && (
                              <p className="mt-0.5 text-micro text-secondary">
                                {waitingWords(t.waitingOn)}
                              </p>
                            )}
                          </td>
                          <td className="whitespace-nowrap text-secondary">{taskTypeLabel(t.taskType) ?? '—'}</td>
                          <td>
                            <p className="text-body">
                              {t.assignee?.name ?? 'Unassigned'}
                              {(t.assignees?.length ?? 1) > 1 && (
                                <span className="text-secondary">
                                  {' '}
                                  +{(t.assignees?.length ?? 1) - 1}
                                </span>
                              )}
                            </p>
                            {t.assignee?.designation && (
                              <p className="text-micro text-secondary">{t.assignee.designation}</p>
                            )}
                          </td>
                          <td className="whitespace-nowrap text-secondary">{date(t.assignedAt)}</td>
                          <td
                            className={`whitespace-nowrap ${
                              late ? 'font-semibold text-danger' : 'text-secondary'
                            }`}
                          >
                            {withDueTime(date(t.dueDate), t.dueTime)}
                          </td>
                          <td className="whitespace-nowrap">
                            <span className="inline-flex items-center gap-1.5 text-secondary">
                              <span
                                className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${getPriorityDot(t.priority)}`}
                              />
                              {getPriorityLabel(t.priority)}
                            </span>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <Select
                              value={t.status}
                              onChange={(v) => void changeTaskStatus(t, v as TStatus)}
                              options={TASK_STATUS_OPTIONS}
                              ariaLabel={`Status for ${t.title}`}
                              buttonClassName="px-2.5 py-1.5 text-xs w-32"
                              // Another department's task: a Head may look, not change.
                              disabled={busyId === t.id || t.canChange === false}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {visibleTasks.length === 0 && (
                  <EmptyState
                    size="sm"
                    className="m-4"
                    title="Nothing matches that."
                    hint={`${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'} on this project altogether.`}
                  />
                )}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'costs' && (
        <Card padding="none">
          <CardHeader>
            <CardTitle>Costs</CardTitle>
            {/*
              A sheet of what this job cost, for a meeting or for whoever is
              asking. A page the browser prints rather than the statutory PDF
              pipeline, which exists for documents that go out with a number on
              them — see app/print/costs.
            */}
            <Button
              size="sm"
              variant="ghost"
              icon={Printer}
              className="ml-auto"
              onClick={() =>
                window.open(
                  `/print/costs?projectId=${project.id}&client=${encodeURIComponent(project.company?.name ?? '')}&job=${encodeURIComponent(project.name)}`,
                  '_blank',
                )
              }
            >
              Print
            </Button>
            {canEnterCost && (
              <Button size="sm" variant="ghost" icon={Plus} className="ml-2" onClick={() => setAddingCost(true)}>
                Cost
              </Button>
            )}
          </CardHeader>
          <CardBody className="p-0!">
            {project.costs.length === 0 ? (
              <div className="p-6">
                <EmptyState title="Nothing spent yet" hint="Bills and expenses entered against this project show up here." />
              </div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full text-sm data-table">
                <thead>
                  <tr className="border-b border-border">
                    <th className="eyebrow text-left">Paid towards</th>
                    <th className="eyebrow text-left">Paid to</th>
                    <th className="eyebrow text-left">Company</th>
                    <th className="eyebrow text-left">Entered by</th>
                    <th className="eyebrow text-left">Date</th>
                    <th className="eyebrow text-right">Amount</th>
                    {canEnterCost && <th className="w-10"></th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {project.costs.map((c) => (
                    <tr key={c.id}>
                      <td className="font-medium text-primary">{c.category}</td>
                      <td className="text-secondary">{c.vendor}</td>
                      <td className="text-secondary">{c.paidBy || '—'}</td>
                      <td className="text-secondary">{c.enteredBy?.name ?? '—'}</td>
                      <td className="text-secondary whitespace-nowrap">{fullDate(c.incurredAt)}</td>
                      <td className="text-right">{money(c.amount)}</td>
                      {canEnterCost && (
                        <td className="text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setEditingCost(c)}
                            className="rounded-lg border border-border px-2.5 py-1 text-micro font-medium text-body transition-colors hover:bg-subtle"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => void removeCost(c)}
                            disabled={busyId === c.id}
                            aria-label={`Remove the ${c.vendor} cost`}
                            title="Delete cost"
                            className="ml-1.5 rounded-lg p-1.5 text-secondary hover:bg-danger-tint hover:text-danger transition-colors"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'people' && (
        <Card padding="none">
          <CardHeader>
            <CardTitle>Cost breakdown by person</CardTitle>
          </CardHeader>
          <CardBody className="p-0!">
            {peopleBreakdown.length === 0 ? (
              <div className="p-6">
                <EmptyState title="Nobody allocated yet" hint="Heads confirm each person's split for the month on the monthly time split screen." />
              </div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full text-sm data-table">
                <thead>
                  <tr className="border-b border-border">
                    <th className="eyebrow text-left">Person</th>
                    <th className="eyebrow text-right">Months</th>
                    <th className="eyebrow text-right">Total split</th>
                    <th className="eyebrow text-right">Cost</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {peopleBreakdown.map((p) => (
                    <tr key={p.user.id}>
                      <td className="font-medium text-primary">{p.user.name} <span className="text-secondary font-normal">· {p.user.dept}</span></td>
                      <td className="text-right text-secondary">{p.months}</td>
                      <td className="text-right text-secondary">{p.totalPercent}%</td>
                      <td className="text-right font-medium text-primary">{p.cost != null ? money(p.cost) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {tab === 'activity' && (
        <Card>
          {!activity ? (
            <p className="text-sm text-secondary">Loading…</p>
          ) : (
            <ActivityFeed items={activity} />
          )}
        </Card>
      )}

      {/* Drawn only while a task is open (it draws nothing otherwise), so its code is fetched on the first click. */}
      {openTaskId !== null && (
        <TaskDrawer
          task={
            (() => {
              const t = tasks.find((x) => x.id === openTaskId);
              return t
                ? ({
                    ...t,
                    // Context this page has and the task record does not, so the
                    // drawer names the client and the project rather than "Work".
                    hasClient: true,
                    companyId: project.company.id,
                    clientName: project.company.name,
                    clientHref: `/companies/${project.company.id}`,
                    projectName: project.name,
                    projectHref: `/projects/${id}`,
                  } as unknown as DrawerTask)
                : null;
            })()
          }
          statusOptions={TASK_STATUS_OPTIONS}
          team={team}
          busy={busyId === openTaskId}
          onClose={() => setOpenTaskId(null)}
          onStatusChange={(t, next) => void changeTaskStatus(t as unknown as Task, next as TStatus)}
          onChanged={() => void reload()}
        />
      )}

      {taskModalWanted && (
        <NewWorkTaskModal
          open={addingTask}
          team={team}
          companyId={project.companyId}
          defaultTarget={{ kind: 'PROJECT', projectId: id }}
          onClose={() => setAddingTask(false)}
          onCreated={() => {
            setAddingTask(false);
            void reload();
          }}
        />
      )}

      {billing && project?.company?.id && (
        <MilestoneInvoiceModal
          mode={billing.mode}
          projectId={project.id}
          companyId={project.company.id}
          milestone={billing.milestone}
          onClose={() => setBilling(null)}
          onDone={() => {
            setBilling(null);
            void reload();
          }}
        />
      )}

      {editingCost && (
        <EditCostModal
          cost={editingCost}
          onClose={() => setEditingCost(null)}
          onSaved={() => {
            setEditingCost(null);
            void reload();
          }}
        />
      )}

      {costModalWanted && (
        <NewWorkCostModal
          open={addingCost}
          target={{ kind: 'PROJECT', projectId: id }}
          onClose={() => setAddingCost(false)}
          onCreated={() => {
            setAddingCost(false);
            void reload();
          }}
        />
      )}

      <EditProjectModal
        project={editing ? project : null}
        team={team}
        onClose={() => setEditing(false)}
        onSaved={() => {
          setEditing(false);
          void reload();
        }}
      />

      {raisingProformaForMilestone && (
        <NewProformaModal
          companyId={project.companyId}
          companyName={project.company.name}
          source={{ type: 'MILESTONE', projectId: project.id, milestoneId: raisingProformaForMilestone.id }}
          defaultAmount={Number(raisingProformaForMilestone.amount ?? 0)}
          defaultDescription={`${raisingProformaForMilestone.label} — ${project.name}`}
          onCancel={() => setRaisingProformaForMilestone(null)}
          onConfirm={() => {
            setRaisingProformaForMilestone(null);
            void reload();
          }}
        />
      )}

      <MilestoneFormModal
        open={addingMilestone || Boolean(editingMilestone)}
        milestone={editingMilestone}
        quotedValue={project.quotedValue != null ? Number(project.quotedValue) : null}
        onClose={() => {
          setAddingMilestone(false);
          setEditingMilestone(null);
        }}
        onSave={async (body) => {
          if (editingMilestone) {
            await api.projects.editMilestone(project.id, editingMilestone.id, body);
            toast.success('Milestone updated.');
          } else {
            await api.projects.addMilestone(project.id, body);
            toast.success('Milestone added.');
          }
          setAddingMilestone(false);
          setEditingMilestone(null);
          await reload();
        }}
      />
    </>
  );
}

function humanizeVerb(verb: string, payload: Record<string, unknown> | null | undefined): string {
  const p = payload ?? {};
  switch (verb) {
    case 'project_created':
      return `Project created${p.quotedValue ? ` at ₹${Number(p.quotedValue).toLocaleString('en-IN')}` : ''}.`;
    case 'project_edited':
      return `Project details updated (${Array.isArray(p.fields) ? p.fields.join(', ') : 'fields changed'}).`;
    case 'milestone_status_changed':
      return `Milestone "${p.label ?? ''}" moved from ${p.from ?? '?'} to ${p.to ?? '?'}.`;
    case 'milestone_added':
      return `Milestone "${p.label ?? ''}" added${p.percent ? ` (${p.percent}%)` : ''}.`;
    case 'milestone_edited':
      return `Milestone "${p.label ?? ''}" edited.`;
    case 'milestone_deleted':
      return `Milestone "${p.label ?? ''}" deleted.`;
    case 'task_created':
      return `Task "${p.title ?? ''}" created.`;
    case 'task_completed':
      return `Task marked done.`;
    case 'task_reopened':
      return `Task reopened.`;
    case 'task_waiting':
      return `Task put on hold, waiting on ${p.waitingOn === 'CLIENT' ? 'the client' : 'another person'}.`;
    case 'task_resumed':
      return `Task resumed.`;
    case 'created':
      return `Cost recorded — ${p.category ?? ''}, ${p.vendor ?? ''}${p.amount ? ` (₹${Number(p.amount).toLocaleString('en-IN')})` : ''}.`;
    default:
      return verb.replace(/_/g, ' ');
  }
}

/**
 * True from the first time `wanted` is, and from then on.
 *
 * For a dialog loaded on demand: nothing is fetched until it is first opened,
 * and after that it stays mounted, so it can still animate its own close — the
 * command palette's rule (components/layout/command-palette-mount.tsx).
 */
function useOnceWanted(wanted: boolean): boolean {
  const [seen, setSeen] = useState(wanted);
  // Adjusting state while rendering — React's pattern for state that follows a prop.
  if (wanted && !seen) setSeen(true);
  return seen || wanted;
}

function EditProjectModal({
  project,
  team,
  onClose,
  onSaved,
}: {
  project: ProjectDetail | null;
  team: { id: string; name: string; dept: string }[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState('');
  const [quotedValue, setQuotedValue] = useState('');
  /** Beside the quote, never folded into it — see NewProjectModal. */
  const [gstPercent, setGstPercent] = useState('');
  /*
   * Moving work between given away and charged for.
   *
   * Both directions happen: a piece quoted and then handed over to keep a
   * client sweet, and a sample they liked enough to pay for. The server
   * refuses either once anything has been billed, and turning a project into
   * a sample clears the milestones that were never raised against — so the
   * warning below says so before somebody finds out by doing it.
   */
  const [isSample, setIsSample] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [status, setStatus] = useState<Status>('LIVE');
  const [priority, setPriority] = useState('MEDIUM');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /*
   * The billing split, editable here.
   *
   * It could be chosen when the project was created and never changed: the only
   * way to move a 40/30/30 to 50/50 afterwards was the pencil on each row of the
   * Milestones tab, one at a time, with no running total to say whether the
   * result still came to the quote. Same builder as the create form, and the
   * same rule — percent and value each fill in the other.
   *
   * A milestone that has been billed is shown and locked, because the server
   * refuses to change one once a proforma exists against it. Its money still
   * counts towards the total, or the sums would disagree with the invoices.
   */
  type MRow = { id?: string; label: string; percent: string; amount: string; locked: boolean; status: string };
  const [rows, setRows] = useState<MRow[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);

  const quotedNumber = Number(quotedValue) || 0;
  const rowAmountTotal = rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const rowsAddUp = quotedNumber > 0 && Math.abs(rowAmountTotal - quotedNumber) <= Math.max(1, rows.length);

  const setRow = (idx: number, patch: Partial<MRow>) =>
    setRows((list) => list.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  const rowFromPercent = (percent: string): Partial<MRow> =>
    quotedNumber > 0 && Number(percent) > 0
      ? { percent, amount: String(Math.round((quotedNumber * Number(percent)) / 100)) }
      : { percent };

  const rowFromAmount = (amount: string): Partial<MRow> =>
    quotedNumber > 0 && Number(amount) > 0
      ? { amount, percent: String(Math.round((Number(amount) / quotedNumber) * 100)) }
      : { amount };

  useEffect(() => {
    if (!project) return;
    setName(project.name);
    setQuotedValue(project.quotedValue != null ? String(Number(project.quotedValue)) : '');
    setGstPercent(project.gstPercent != null ? String(project.gstPercent) : '');
    setStartDate(project.startDate.slice(0, 10));
    setEndDate(project.endDate.slice(0, 10));
    setOwnerId(project.ownerId);
    setStatus(project.status);
    setPriority(project.priority);
    setDescription(project.description ?? '');
    setRows(
      (project.milestones ?? []).map((m: any) => ({
        id: m.id,
        label: m.label,
        percent: String(m.percent ?? ''),
        amount: m.amount != null ? String(Number(m.amount)) : '',
        // Anything past Pending has a document against it; the server refuses
        // to change those and this says so rather than letting somebody try.
        locked: m.status !== 'PENDING',
        status: m.status,
      })),
    );
    setRemoved([]);
    setIsSample(Boolean(project.isSample));
    setError(null);
  }, [project]);

  if (!project) return null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await api.projects.update(project.id, {
        name: name.trim(),
        isSample,
        quotedValue: isSample ? 0 : quotedValue ? Number(quotedValue) : undefined,
        gstPercent: isSample || !gstPercent ? null : Number(gstPercent),
        startDate,
        endDate,
        ownerId: ownerId || undefined,
        status,
        priority,
        description: description.trim() || null,
      });

      /*
       * The split, as a diff.
       *
       * Removed first, then changed, then added: a project briefly holding two
       * halves of a rewrite would sum to more than the quote, and the deletes
       * are what make room. Each call is its own request because each one is
       * its own decision on the server — a milestone with billing against it
       * refuses, and the refusal names which.
       */
      for (const id of removed) {
        await api.projects.deleteMilestone(project.id, id);
      }
      const original = new Map((project.milestones ?? []).map((m: any) => [m.id, m]));
      for (const r of rows) {
        const label = r.label.trim();
        const percent = Number(r.percent) || 0;
        const amount = Number(r.amount) || 0;
        if (!label || amount <= 0) continue;
        if (!r.id) {
          await api.projects.addMilestone(project.id, { label, percent, amount });
          continue;
        }
        if (r.locked) continue;
        const was: any = original.get(r.id);
        const changed =
          !was ||
          was.label !== label ||
          Number(was.percent) !== percent ||
          Number(was.amount) !== amount;
        if (changed) await api.projects.editMilestone(project.id, r.id, { label, percent, amount });
      }

      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save this project');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={Boolean(project)} onClose={onClose} title="Edit project" size="lg">
      <form onSubmit={submit}>
        <ModalBody className="space-y-4">
          <Field label="Project name" value={name} onChange={setName} required />
          {!isSample && (
            <GstAmountFields
              mode="revenue"
              label="Quoted value (₹)"
              amount={quotedValue}
              onAmountChange={setQuotedValue}
              gstPercent={gstPercent}
              onGstChange={setGstPercent}
              required={false}
              hint="Before GST. It can be nought."
            />
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Start date" value={startDate} onChange={setStartDate} type="date" required />
            <Field label="Expected end" value={endDate} onChange={setEndDate} type="date" required />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <FieldSelect label="Owner" value={ownerId} onChange={setOwnerId} options={personOptions(team)} />
            <FieldSelect
              label="Status"
              value={status}
              onChange={(v) => setStatus(v as Status)}
              options={[
                { value: 'LIVE', label: 'Live' },
                { value: 'DELIVERED', label: 'Delivered' },
                { value: 'CANCELLED', label: 'Cancelled' },
              ]}
            />
          </div>
          <FieldSelect label="Priority" value={priority} onChange={setPriority} options={PRIORITY_OPTIONS} />
          <Field label="Description" value={description} onChange={setDescription} textarea rows={3} />

          <label className="flex cursor-pointer items-start gap-3 rounded-card border border-border bg-subtle/40 p-3">
            <input
              type="checkbox"
              checked={isSample}
              onChange={(e) => setIsSample(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-primary"
            />
            <span className="min-w-0">
              <span className="block text-sm font-medium text-primary">This is sample work</span>
              <span className="mt-0.5 block text-xs text-secondary">
                Nothing is quoted and nothing is billed. What it costs is still tracked.
              </span>
              {/* Said before it happens, not discovered afterwards. */}
              {isSample && !project.isSample && rows.length > 0 && (
                <span className="mt-1.5 block text-xs font-medium text-warning-ink">
                  The {rows.length} billing milestone{rows.length === 1 ? '' : 's'} below will be removed. If anything has
                  already been billed, the change is refused instead.
                </span>
              )}
              {!isSample && project.isSample && (
                <span className="mt-1.5 block text-xs font-medium text-warning-ink">
                  It becomes ordinary work. Give it a value when there is one. It need not be now.
                </span>
              )}
            </span>
          </label>

          {/* ── Billing milestones ──────────────────────────────────────── */}
          <div className={`space-y-2 ${isSample ? 'hidden' : ''}`}>
            <span className="eyebrow block">Billing milestones</span>
            {rows.length === 0 && (
              <EmptyState size="sm" title="No milestones." hint="This project bills in one go." />
            )}
            {rows.map((row, idx) => (
              <div key={row.id ?? `new-${idx}`} className="flex items-center gap-2">
                <input
                  className="flex-1 rounded-input border border-border bg-white px-3 py-2 text-sm text-body outline-none disabled:bg-subtle/60 disabled:text-secondary focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
                  value={row.label}
                  onChange={(e) => setRow(idx, { label: e.target.value })}
                  placeholder="Milestone label"
                  aria-label={`Milestone ${idx + 1} label`}
                  disabled={row.locked}
                />
                <input
                  className="w-20 rounded-input border border-border bg-white px-3 py-2 text-sm text-body outline-none disabled:bg-subtle/60 disabled:text-secondary focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
                  type="number"
                  value={row.percent}
                  onChange={(e) => setRow(idx, rowFromPercent(e.target.value))}
                  placeholder="%"
                  aria-label={`Milestone ${idx + 1} percent of the quote`}
                  disabled={row.locked}
                />
                <input
                  className="w-28 rounded-input border border-border bg-white px-3 py-2 text-sm text-body outline-none disabled:bg-subtle/60 disabled:text-secondary focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25"
                  type="number"
                  value={row.amount}
                  onChange={(e) => setRow(idx, rowFromAmount(e.target.value))}
                  placeholder="₹"
                  aria-label={`Milestone ${idx + 1} amount`}
                  disabled={row.locked}
                />
                {row.locked ? (
                  /* Billed, so the figures are settled — the document that went
                     out says what they were. */
                  <span className="w-20 shrink-0 text-right text-micro text-secondary" title="A proforma has been raised against this one">
                    {row.status.replace(/_/g, ' ').toLowerCase()}
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      if (row.id) setRemoved((list) => [...list, row.id!]);
                      setRows((list) => list.filter((_, i) => i !== idx));
                    }}
                    className="w-20 shrink-0 rounded-lg p-1.5 text-right text-secondary hover:text-danger"
                    aria-label={`Remove milestone ${idx + 1}`}
                  >
                    <Trash2 className="ml-auto h-4 w-4" />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setRows((list) => [...list, { label: '', percent: '', amount: '', locked: false, status: 'PENDING' }])}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <Plus className="h-3.5 w-3.5" /> Add milestone
            </button>
            {rows.length > 0 && (
              <p className={`text-xs ${rowsAddUp ? 'text-secondary' : 'text-danger font-medium'}`}>
                {formatMoney(rowAmountTotal)} of {formatMoney(quotedNumber)} allocated
                {!rowsAddUp && '. The milestones must add up to the quoted value'}
              </p>
            )}
          </div>
          {error && <ErrorNote>{error}</ErrorNote>}
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!name.trim()}>
            Save changes
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

function MilestoneFormModal({
  open,
  milestone,
  quotedValue,
  onClose,
  onSave,
}: {
  open: boolean;
  milestone: Milestone | null;
  quotedValue: number | null;
  onClose: () => void;
  onSave: (body: { label: string; percent: number; amount: number }) => Promise<void>;
}) {
  const [label, setLabel] = useState('');
  const [percent, setPercent] = useState('');
  const [amount, setAmount] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLabel(milestone?.label ?? '');
    setPercent(milestone ? String(milestone.percent) : '');
    setAmount(milestone?.amount != null ? String(Number(milestone.amount)) : '');
    setError(null);
  }, [open, milestone]);

  const suggestedAmount = quotedValue != null && Number(percent) > 0 ? Math.round((quotedValue * Number(percent)) / 100) : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const percentNum = Number(percent);
    const amountNum = Number(amount);
    if (!label.trim() || !(percentNum > 0) || !(amountNum > 0)) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({ label: label.trim(), percent: percentNum, amount: amountNum });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save that milestone');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={milestone ? 'Edit milestone' : 'Add milestone'}>
      <form onSubmit={submit}>
        <ModalBody className="space-y-4">
          <Field label="Stage" value={label} onChange={setLabel} placeholder="e.g. Design sign-off" required />
          <div className="grid grid-cols-2 gap-4">
            <Field label="Percent" type="number" value={percent} onChange={setPercent} required />
            <Field
              label="Amount"
              type="number"
              value={amount}
              onChange={setAmount}
              hint={suggestedAmount != null ? `${suggestedAmount.toLocaleString('en-IN')} at ${percent}% of quoted value` : undefined}
              required
            />
          </div>
          {error && <ErrorNote>{error}</ErrorNote>}
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={saving} disabled={!label.trim() || !(Number(percent) > 0) || !(Number(amount) > 0)}>
            {milestone ? 'Save changes' : 'Add milestone'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}
