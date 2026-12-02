'use client';

/**
 * One task, opened.
 *
 * ─── Why a drawer and not a wider row ───────────────────────────────────────
 *
 * A task list is scanned; a task is read. The list answers "what is late and
 * whose is it", and everything else about a task — the note somebody left, how
 * many times it has been reopened, which client and which piece of work it
 * hangs off — is detail that would turn every row into a paragraph if it had
 * to live in the table. So the table stays scannable and this holds the rest.
 *
 * ─── Editing ────────────────────────────────────────────────────────────────
 *
 * Until now the only field anybody could change after creation was the note.
 * A task typed with the wrong due date, or handed to the wrong person, could
 * only be cancelled and typed again — which loses the thread and leaves a
 * cancelled row behind pretending somebody decided not to do the work.
 *
 * ─── Deleting ───────────────────────────────────────────────────────────────
 *
 * Soft, per §16, and undoable from the toast rather than from a trash screen —
 * a task is an everyday object and the moment you want it back is the second
 * after it goes. The server refuses outright once a task is finished, because
 * its timing already counts towards how long this kind of work takes.
 */

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import toast from 'react-hot-toast';
import { Pencil, Trash2 } from 'lucide-react';
import { api, formatDate, type InternalProject } from '@/lib/api-v2';
import { useAuthStore, useConfirmStore } from '@/stores';
import { Drawer } from '@/components/ui/drawer';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Field, FieldSelect } from '@/components/ui/field';
import { AssigneeField, AssignedByField } from '@/components/work/AssigneeField';
import { TASK_TYPE_OPTIONS, taskTypeLabel } from '@/lib/task-type';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { getPriorityBadge, getPriorityLabel } from '@/lib/priority';
import { plural } from '@/lib/utils';
import { personLine } from '@/lib/people';
import { useDepartments, useTeamMembers } from '@/hooks/queries';
import { departmentAfterReassign, taskDepartmentChoices, taskDepartmentLabel } from '@/lib/taskDepartment';
import { withDueTime } from '@/lib/due-time';
import { DueTimeField } from '@/components/work/DueTimeField';
import { Repeat as RepeatIcon } from 'lucide-react';
import { isRepeating, repeatOptions, repeatRuleLabel, REPEAT_HINT, type TaskRepeatInfo } from '@/lib/repeat';
import { WorkingOnNowControl } from '@/components/work/WorkingOnNow';

export type DrawerTask = {
  id: string;
  title: string;
  /**
   * False when this person may look but not change it — another
   * department's task, open to a Head on a shared project. Absent means yes.
   */
  canChange?: boolean;
  status: string;
  /** MONTH_CARD, PROJECT or INTERNAL — what kind of work this is. */
  workType?: string;
  /** Which piece of the studio's own work it is filed under, if any. */
  internalProjectId?: string | null;
  /** The piece of retainer work it sits in. */
  retainerProjectId?: string | null;
  /** Its retainer: All tasks sends it flat, My Work inside its month card. */
  retainerId?: string | null;
  monthCard?: { retainerId?: string | null } | null;
  /** The client. On an internal task, the one it is about, if any. */
  companyId?: string | null;
  priority: string;
  dueDate: string;
  /** Optional, "17:30". */
  dueTime?: string | null;
  /** The repeat this task is a copy in, if it repeats. */
  repeat?: TaskRepeatInfo | null;
  assignedAt?: string | null;
  completedAt?: string | null;
  notes?: string | null;
  reopenCount?: number;
  waitingOn?: 'CLIENT' | 'ANOTHER_PERSON' | null;
  /** Whether it has a client — "Waiting on the client" is only offered when it does. */
  hasClient?: boolean;
  /** The lead — the first of `assignees`, kept apart so "whose task" always has an answer. */
  assignee?: { id: string; name: string; designation?: string | null } | null;
  /** Everybody on it, the lead included. */
  assignees?: { id: string; name: string; designation?: string | null }[];
  /** Who asked for the work. Chosen on the form; falls back to `creator`. */
  assignedBy?: { id: string; name: string; designation?: string | null } | null;
  /** Who typed it in. Only worth showing when it is somebody else. */
  creator?: { id: string; name: string; designation?: string | null } | null;
  /** Who checks it before it counts as done. */
  reviewer?: { id: string; name: string; designation?: string | null } | null;
  taskType?: string | null;
  /**
   * Which department it is for (Departments Plan 5). Absent when the screen
   * did not send it — then the drawer neither shows nor changes it.
   */
  department?: { id: string; name: string; archivedAt?: string | null } | null;
  /** The retainer month it sits on, when it does — what its deliverables come from. */
  monthCardId?: string | null;
  /** The retainer deliverable it counts towards, and how many (retainer health plan). */
  deliverableId?: string | null;
  deliverableQty?: number;
  deliverable?: { id: string; name: string } | null;
  /** Everything below is context the caller knows and the task row does not carry. */
  clientName?: string | null;
  clientHref?: string | null;
  workLabel?: string | null;
  workHref?: string | null;
  projectName?: string | null;
  projectHref?: string | null;
  /** My Work computes these; nothing else does. */
  workingHoursText?: string | null;
  typeMedianText?: string | null;
};

const PRIORITY_OPTIONS = [
  { value: 'LOW', label: 'Low' },
  { value: 'MEDIUM', label: 'Medium' },
  { value: 'HIGH', label: 'High' },
  { value: 'URGENT', label: 'Urgent' },
];

/** The date input wants `YYYY-MM-DD`; the API sends a full ISO timestamp. */
const dateValue = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '');

export function TaskDrawer({
  task: taskProp,
  statusOptions,
  team: teamProp,
  busy = false,
  onClose,
  onStatusChange,
  onChanged,
}: {
  task: DrawerTask | null;
  statusOptions: { value: string; label: string }[];
  /**
   * Assignee choices, when the screen already has them.
   *
   * Optional now, and only an optimisation: the drawer fetches the roster
   * itself when a screen does not pass one. It used to decide whether the
   * assignee could be changed AT ALL, which meant reassigning worked on All
   * tasks and nowhere else — not on My Work, not on a client, not inside a
   * project. Who may reassign is a permission, not a property of the screen
   * somebody happened to open the task from.
   */
  team?: { id: string; name: string; dept?: string }[];
  busy?: boolean;
  onClose: () => void;
  onStatusChange: (t: DrawerTask, next: string) => void;
  /** Called after any edit, delete or restore, so the caller can refetch. */
  onChanged: () => void;
}) {
  const confirm = useConfirmStore((s) => s.confirm);
  /*
   * The same list every creation form uses, cached by the query layer — so a
   * screen that passes one saves a request and a screen that does not still
   * gets a working picker.
   */
  const roster = useTeamMembers();
  const people = teamProp ?? roster;
  const { departments } = useDepartments();

  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState('');
  const [assigneeIds, setAssigneeIds] = useState<string[]>([]);
  const [assignedById, setAssignedById] = useState('');
  const [taskType, setTaskType] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [dueTime, setDueTime] = useState('');
  const [repeat, setRepeat] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [notes, setNotes] = useState('');
  // The department picked here; null follows the rule (kept, moved, or the lead's main).
  const [chosenDepartment, setChosenDepartment] = useState<string | null>(null);
  // The deliverable it counts towards, and how many (retainer health plan).
  const [deliverableId, setDeliverableId] = useState('');
  const [deliverableQty, setDeliverableQty] = useState('1');
  /*
   * Where an internal task is filed.
   *
   * This is the path that matters most for internal projects: creating a bucket
   * backfills nothing, so every task that already exists is filed by opening it
   * here and choosing one. It is also how a task moves between buckets, and how
   * it comes back out — "Not part of anything" clears it.
   */
  const [internalProjects, setInternalProjects] = useState<InternalProject[]>([]);
  const [internalProjectId, setInternalProjectId] = useState('');
  /*
   * Which piece of a retainer's work it sits in, and which client an internal
   * task is about. Both were set when the task was made and fixed after — a
   * task filed under the wrong campaign, or a follow-up made without its
   * client, stayed that way.
   */
  const [retainerProjects, setRetainerProjects] = useState<{ id: string; name: string; status: string }[]>([]);
  const [retainerProjectId, setRetainerProjectId] = useState('');
  const [clients, setClients] = useState<{ id: string; name: string }[]>([]);
  const [clientId, setClientId] = useState('');
  /*
   * What was just saved, shown at once.
   *
   * The drawer showed the task it was handed, and a save only told the screen
   * to refetch — so until that came back (or, on a screen holding the row it
   * was clicked from, until the drawer was closed and reopened) it showed the
   * old title, date and people. The saved values sit on top of the task until
   * the screen hands over a fresh one.
   */
  const [saved, setSaved] = useState<Partial<DrawerTask> | null>(null);

  // Reset to the task in front of you whenever it changes, including when the
  // drawer is closed and reopened on a different row — otherwise the form
  // keeps the last task's title and offers to save it onto this one.
  useEffect(() => {
    setEditing(false);
    // A fresh task from the screen replaces anything shown from the last save.
    setSaved(null);
    setTitle(taskProp?.title ?? '');
    // Falls back to the lead when a caller has not sent the whole set, so a
    // screen that only knows one person still opens a usable form.
    setAssigneeIds(taskProp?.assignees?.map((a) => a.id) ?? (taskProp?.assignee ? [taskProp.assignee.id] : []));
    // Who it says — not the creator, which every save then wrote in as
    // "assigned by" whether anybody had said so or not.
    setAssignedById(taskProp?.assignedBy?.id ?? '');
    setTaskType(taskProp?.taskType ?? '');
    setDueDate(dateValue(taskProp?.dueDate));
    setDueTime(taskProp?.dueTime ?? '');
    setRepeat(isRepeating(taskProp?.repeat) ? taskProp!.repeat!.frequency : '');
    setPriority(taskProp?.priority ?? 'MEDIUM');
    setNotes(taskProp?.notes ?? '');
    setInternalProjectId(taskProp?.internalProjectId ?? '');
    setRetainerProjectId(taskProp?.retainerProjectId ?? '');
    setClientId(taskProp?.companyId ?? '');
    setChosenDepartment(null);
    setDeliverableId(taskProp?.deliverableId ?? '');
    setDeliverableQty(String(taskProp?.deliverableQty ?? 1));
  }, [taskProp]);

  // A retainer month's task can count towards one of its deliverables.
  const cardId = taskProp?.monthCardId ?? null;
  const deliverablesQuery = useQuery({
    queryKey: ['deliverables-for', cardId ?? ''],
    queryFn: () => api.retainers.deliverablesFor({ monthCardId: cardId }),
    enabled: Boolean(cardId),
    staleTime: 60_000,
  });
  const deliverableOptions = deliverablesQuery.data?.deliverables ?? [];

  const retainerOf = taskProp?.retainerId ?? taskProp?.monthCard?.retainerId ?? null;
  // Which piece of a client's work a task sits in is a head's call — the same
  // `work.all` that lists a retainer's projects at all.
  const canRefile = useAuthStore((s) =>
    Boolean(s.user?.permissions?.some((p) => p === 'work.all' || p === 'setup.admin')),
  );
  useEffect(() => {
    if (taskProp?.workType !== 'MONTH_CARD' || !retainerOf || !canRefile) return;
    void api.retainers
      .projects(retainerOf)
      .then((res) => setRetainerProjects(res.projects))
      .catch(() => {});
  }, [taskProp?.workType, retainerOf, canRefile]);

  // Only when the row said which client it has — otherwise a save would clear one.
  const knowsClient = taskProp?.workType === 'INTERNAL' && taskProp.companyId !== undefined;
  useEffect(() => {
    if (!knowsClient) return;
    void api.companies
      .list()
      .then((res) => setClients(res.companies))
      .catch(() => {});
  }, [knowsClient]);

  // Only for an internal task, and only the open buckets. Nothing else has a
  // use for this list, and asking for it on every task would be a request per
  // row opened.
  useEffect(() => {
    if (taskProp?.workType !== 'INTERNAL') return;
    void api.internalProjects
      .list('ACTIVE')
      .then((res) => setInternalProjects(res.projects))
      .catch(() => {});
  }, [taskProp?.workType]);

  const task: DrawerTask | null = taskProp && saved ? { ...taskProp, ...saved } : taskProp;
  if (!task) return null;

  const finished = task.status === 'DONE' || task.status === 'CANCELLED';

  /*
   * Which department it is for (Departments Plan 5). Offered from the people
   * on it: kept while they are still in it, moved when they have one
   * department between them, and asked — starting on the lead's main one —
   * when they have several. Only on a screen that sent the department.
   */
  const knowsDepartment = task.department !== undefined;
  const currentDepartment = task.department?.id ?? null;
  const editPeople = assigneeIds.length > 0 ? assigneeIds : task.assignee ? [task.assignee.id] : [];
  const departmentChoices = taskDepartmentChoices(editPeople, roster, departments);
  const afterReassign = departmentAfterReassign(currentDepartment, departmentChoices);
  const departmentValue =
    chosenDepartment && departmentChoices.some((d) => d.id === chosenDepartment)
      ? chosenDepartment
      : afterReassign.kind === 'keep'
        ? currentDepartment!
        : afterReassign.kind === 'ask'
          ? afterReassign.start
          : (afterReassign.to ?? '');
  const departmentAsked = knowsDepartment && departmentChoices.length > 1;
  const departmentNote =
    knowsDepartment && !departmentAsked && afterReassign.kind === 'move' && afterReassign.to !== currentDepartment
      ? afterReassign.to
        ? `Moves to ${departments.find((d) => d.id === afterReassign.to)?.name ?? 'their department'} with the people on it.`
        : 'Nobody on it has a department, so it will have none.'
      : null;

  const save = async () => {
    if (!title.trim()) {
      toast.error('A task needs a title');
      return;
    }
    // There is no form submit here, so `required` on the fields enforces
    // nothing on its own: the same three things the create forms insist on.
    if (!dueDate) {
      toast.error('A task needs a due date');
      return;
    }
    if (!taskType) {
      toast.error('Choose the type of work');
      return;
    }
    setSaving(true);
    try {
      const res = await api.tasks.update(task.id, {
        title: title.trim(),
        dueDate,
        // Always sent, so emptying the field clears the time.
        dueTime: dueTime || null,
        // Start, change or stop the repeat — only when it was changed here.
        ...(repeat !== (isRepeating(task.repeat) ? task.repeat.frequency : '') ? { repeat: repeat || null } : {}),
        priority,
        notes: notes.trim() || null,
        // Only when changed: a task "assigned by" somebody since switched off
        // sent their id back on every save, and the server refused it.
        ...(assignedById && assignedById !== (task.assignedBy?.id ?? '') ? { assignedById } : {}),
        // The Reviewer picker is gone, so the field is left as it is rather
        // than cleared by every save.
        taskType: taskType || null,
        ...(task.workType === 'INTERNAL' ? { internalProjectId: internalProjectId || null } : {}),
        // Only when changed here, and only when the row said what it was.
        ...(retainerProjects.length > 0 && retainerProjectId !== (task.retainerProjectId ?? '')
          ? { retainerProjectId: retainerProjectId || null }
          : {}),
        ...(knowsClient && clientId !== (task.companyId ?? '') ? { companyId: clientId || null } : {}),
        // The deliverable, only when changed here.
        ...(cardId && (deliverableId !== (task.deliverableId ?? '') || (deliverableId && Number(deliverableQty) !== (task.deliverableQty ?? 1)))
          ? { deliverableId: deliverableId || null, ...(deliverableId ? { deliverableQty: Math.max(1, Number(deliverableQty) || 1) } : {}) }
          : {}),
        // Only when it was asked and answered differently; otherwise the
        // server keeps it or moves it with the people, by the same rule.
        ...(departmentAsked && departmentValue && departmentValue !== currentDepartment ? { departmentId: departmentValue } : {}),
        // Sent whenever there is a set. The server refuses a reassignment from
        // somebody who may not make one, which is the check that counts.
        // Only when the people changed, and only people still on the team. A
        // switched-off person on the task had no chip to remove and was sent
        // back every time, so no edit to that task could be saved — not even
        // handing it to somebody else.
        ...(() => {
          const before = task.assignees?.map((a) => a.id) ?? (task.assignee ? [task.assignee.id] : []);
          const same = before.length === assigneeIds.length && before.every((id) => assigneeIds.includes(id));
          const onTeam = assigneeIds.filter((id) => people.some((p) => p.id === id));
          return !same && onTeam.length > 0 ? { assigneeIds: onTeam } : {};
        })(),
      });
      // Shown at once; the screen's refetch replaces it with the real row.
      const person = (id: string) => {
        const p = people.find((x) => x.id === id);
        return p ? { id: p.id, name: p.name } : null;
      };
      const team = assigneeIds.map(person).filter((p): p is { id: string; name: string } => Boolean(p));
      const row = (res as { task?: Partial<DrawerTask> } | undefined)?.task;
      setSaved({
        title: title.trim(),
        dueDate: row?.dueDate ?? dueDate,
        dueTime: dueTime || null,
        priority,
        notes: notes.trim() || null,
        taskType: row?.taskType ?? (taskType || null),
        ...(task.workType === 'INTERNAL' ? { internalProjectId: internalProjectId || null } : {}),
        ...(retainerProjects.length > 0 ? { retainerProjectId: retainerProjectId || null } : {}),
        ...(knowsClient
          ? {
              companyId: clientId || null,
              clientName: clients.find((c) => c.id === clientId)?.name ?? (clientId ? task.clientName : 'Internal'),
            }
          : {}),
        ...(team.length > 0 ? { assignees: team, assignee: team[0] } : {}),
        ...(assignedById && person(assignedById) ? { assignedBy: person(assignedById) } : {}),
        ...(knowsDepartment && row && 'departmentId' in row
          ? (() => {
              const id = (row as { departmentId?: string | null }).departmentId ?? null;
              const d = departments.find((x) => x.id === id);
              return { department: id ? (d ? { id, name: d.name } : task.department) : null };
            })()
          : {}),
      });
      toast.success('Task updated');
      setEditing(false);
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save that');
    } finally {
      setSaving(false);
    }
  };

  /** Stop the repeat. Copies already made stay; the next is not made. */
  const stopRepeating = async () => {
    const ok = await confirm({
      title: 'Stop repeating this task?',
      message: 'No more copies will be made. The ones already made stay as they are.',
      confirmText: 'Stop repeating',
      variant: 'danger',
    });
    if (!ok) return;
    try {
      await api.tasks.update(task.id, { repeat: null });
      toast.success('Repeat stopped');
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not stop the repeat');
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: 'Delete this task?',
      message: `"${task.title}" will be deleted. You can undo it for a few seconds afterwards.`,
      confirmText: 'Delete',
      variant: 'danger',
    });
    if (!ok) return;

    try {
      await api.tasks.remove(task.id);
      onClose();
      onChanged();
      // Undo for a few seconds — the moment you want it back is the second after it goes.
      const id = task.id;
      toast.success(
        (t) => (
          <span className="flex items-center gap-3">
            Task deleted
            <button
              type="button"
              className="font-semibold underline underline-offset-2"
              onClick={() => {
                toast.dismiss(t.id);
                void api.tasks
                  .restore(id)
                  .then(() => {
                    toast.success('Task brought back');
                    onChanged();
                  })
                  .catch((e) => toast.error(e instanceof Error ? e.message : 'Could not bring it back'));
              }}
            >
              Undo
            </button>
          </span>
        ),
        { duration: 8000 },
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete that task');
    }
  };

  return (
    <Drawer
      isOpen={Boolean(task)}
      onClose={onClose}
      variant="slideover"
      title={editing ? 'Edit task' : task.title}
      description={editing ? undefined : (task.clientName ?? undefined)}
    >
      {/*
        The slideover hands its child the bare panel — no padding, no column —
        unlike the bottom sheet, which pads for you. Without this wrapper the
        content ran to both edges and the detail block's right border was cut
        off by the panel. `flex h-full flex-col` is the pairing the Drawer's
        own comment documents: the body takes the free space and scrolls
        inside itself, and the actions sit on the bottom edge instead of
        stopping wherever the content happened to end.

        px-6 / py-5 and the footer below are ModalBody and ModalFooter's
        measurements, so a task opened in a drawer is spaced like every other
        dialog in the product.
      */}
      <div className="flex h-full flex-col">
        {editing ? (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
              <Field label="What needs doing?" value={title} onChange={setTitle} required />
              {/*
                Reassigning, and who may do it.

                One gate, not two. These used to be hidden unless the SCREEN
                passed a roster, which meant a head could move a task on All
                tasks and nowhere else — not from My Work, not from a client,
                not inside a project. Who may hand work to somebody else is a
                permission (`work.team` or `work.all` — heads and management),
                and the field enforces it itself: anybody else sees their own
                name and the reason, rather than a picker that refuses on save.

                Several people, because several people do the work, and the
                first is the lead — the one a person's load, the overload alerts
                and "whose task is this" all resolve to.
              */}
              <AssigneeField value={assigneeIds} onChange={setAssigneeIds} />
              {departmentAsked && (
                <FieldSelect
                  label="Department"
                  value={departmentValue}
                  onChange={setChosenDepartment}
                  required
                  options={departmentChoices.map((d) => ({ value: d.id, label: d.name }))}
                  hint="Which department this work is for. Its filters and its head go by this."
                />
              )}
              {departmentNote && <p className="-mt-2 text-micro text-secondary">{departmentNote}</p>}
              {cardId && deliverableOptions.length > 0 && (
                <div className="grid grid-cols-[1fr_6rem] gap-3">
                  <FieldSelect
                    label="Counts towards"
                    value={deliverableId || 'none'}
                    onChange={(v) => setDeliverableId(v === 'none' ? '' : v)}
                    options={[
                      { value: 'none', label: 'Nothing promised' },
                      ...deliverableOptions.map((d) => ({ value: d.id, label: `${d.name} (${d.perMonth} a month)` })),
                      // One since taken off the retainer, still on this task.
                      ...(task.deliverableId && !deliverableOptions.some((d) => d.id === task.deliverableId) && task.deliverable
                        ? [{ value: task.deliverableId, label: `${task.deliverable.name} (no longer promised)` }]
                        : []),
                    ]}
                    hint="What the client is promised that this delivers, once it is done."
                  />
                  {deliverableId && (
                    <Field label="How many" type="number" value={deliverableQty} onChange={(v) => setDeliverableQty(v.replace(/\D/g, '').slice(0, 3))} />
                  )}
                </div>
              )}
              <AssignedByField value={assignedById} onChange={setAssignedById} />
              {/* Required, as on every create form — an older task with no
                  type is asked for one the first time it is edited. */}
              <FieldSelect
                label="Type of work"
                value={taskType}
                onChange={setTaskType}
                required
                placeholder="Choose…"
                options={TASK_TYPE_OPTIONS}
              />
              {/* The same choice as the New task form: an internal project, or No project. */}
              {task.workType === 'INTERNAL' && internalProjects.length > 0 && (
                <FieldSelect
                  label="Which internal project?"
                  value={internalProjectId || 'none'}
                  onChange={(v) => setInternalProjectId(v === 'none' ? '' : v)}
                  options={[
                    { value: 'none', label: 'No project (general internal task)' },
                    ...internalProjects.map((ip) => ({ value: ip.id, label: ip.name })),
                  ]}
                  hint="An internal project, or No project for a one-off studio job."
                />
              )}
              {task.workType === 'MONTH_CARD' && retainerProjects.length > 0 && (
                <FieldSelect
                  label="Retainer project"
                  value={retainerProjectId || 'none'}
                  onChange={(v) => setRetainerProjectId(v === 'none' ? '' : v)}
                  // No "Not under a project": a retainer month's task must sit
                  // under one, and the database refused the save with a 500.
                  options={[
                    ...retainerProjects
                      .filter((rp) => rp.status === 'ACTIVE' || rp.id === task.retainerProjectId)
                      .map((rp) => ({ value: rp.id, label: rp.name })),
                  ]}
                  hint="Which piece of this client's work it belongs to."
                />
              )}
              {knowsClient && clients.length > 0 && (
                <FieldSelect
                  label="Client it is about"
                  value={clientId || 'none'}
                  onChange={(v) => setClientId(v === 'none' ? '' : v)}
                  options={[{ value: 'none', label: 'None (studio work)' }, ...clients.map((c) => ({ value: c.id, label: c.name }))]}
                  hint="A follow-up or pitch shows on that client's page. Not billed to them."
                />
              )}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Field label="Due date" type="date" value={dueDate} onChange={setDueDate} required />
                <DueTimeField value={dueTime} onChange={setDueTime} />
                <FieldSelect label="Priority" value={priority} onChange={setPriority} options={PRIORITY_OPTIONS} />
              </div>
              <FieldSelect
                label="Repeat"
                value={repeat}
                onChange={setRepeat}
                // Worded from the due date — except the repeat it already has,
                // which keeps its own day (a copy moved off a holiday does not
                // move the rest).
                options={repeatOptions(dueDate).map((o) =>
                  isRepeating(task.repeat) && o.value === task.repeat.frequency
                    ? { ...o, label: repeatRuleLabel(task.repeat) }
                    : o,
                )}
                hint={repeat ? REPEAT_HINT : undefined}
              />
              <Field label="Description" value={notes} onChange={setNotes} textarea rows={3} />
            </div>
            <div className="flex shrink-0 items-center justify-end gap-2.5 border-t border-border bg-surface px-6 py-4">
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button variant="primary" loading={saving} onClick={() => void save()}>
                Save changes
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
              <div>
                <Eyebrow>Status</Eyebrow>
                <Select
                  value={task.status}
                  onChange={(v) => onStatusChange(task, v)}
                  options={statusOptions}
                  ariaLabel="Status"
                  disabled={busy || task.canChange === false}
                  className="mt-1.5 w-full"
                />
                {task.canChange === false && (
                  <p className="mt-1.5 text-micro text-secondary">
                    Another department’s task. Its Head, or Management, can change it.
                  </p>
                )}
                {/* Their own open task: "Working on this now", or the Now badge and Clear. */}
                <WorkingOnNowControl
                  task={task}
                  onStarted={(status) => {
                    // To do moves to In progress — shown at once, then the screen refetches.
                    if (status !== task.status) setSaved((s) => ({ ...(s ?? {}), status }));
                    onChanged();
                  }}
                />
              </div>

              <Card padding="none" className="overflow-hidden">
                <dl className="divide-y divide-border text-sm">
                        {/* `personLine` rather than `name`: the job title lives in
                      its own column now, and this row is where somebody checks
                      they handed the work to the right people. */}
                  <Row
                    label="Assigned to"
                    value={
                      task.assignees && task.assignees.length > 1
                        ? task.assignees.map((a) => a.name).join(', ')
                        : personLine(task.assignee)
                    }
                  />
                  {/* Who asked for the work. Falls back to whoever typed it
                      in, which is the same person on all but the tasks
                      somebody wrote up on another person's behalf. */}
                  {(task.assignedBy ?? task.creator) && (
                    <Row label="Assigned by" value={personLine(task.assignedBy ?? task.creator)} />
                  )}
                  {/* And only when those are two different people: the row
                      earns its place by disagreeing with the one above it.
                      Shown rather than hidden because "Janani asked for this"
                      is a claim somebody typed, and who typed it is the
                      answer to whether it is true. */}
                  {task.creator && task.assignedBy && task.creator.id !== task.assignedBy.id && (
                    <Row label="Added by" value={personLine(task.creator)} />
                  )}
                  {task.reviewer && <Row label="Reviewed by" value={personLine(task.reviewer)} />}
                  {knowsDepartment && <Row label="Department" value={taskDepartmentLabel(task.department)} />}
                  {task.deliverableId && (
                    <Row
                      label="Counts towards"
                      value={`${task.deliverable?.name ?? deliverableOptions.find((d) => d.id === task.deliverableId)?.name ?? 'A deliverable'}${(task.deliverableQty ?? 1) > 1 ? ` ×${task.deliverableQty}` : ''}`}
                    />
                  )}
                  {taskTypeLabel(task.taskType) && <Row label="Type of work" value={taskTypeLabel(task.taskType)} />}
                  {task.assignedAt && <Row label="Assigned on" value={formatDate(task.assignedAt)} />}
                  <Row label="Due" value={withDueTime(formatDate(task.dueDate), task.dueTime)} />
                  {task.repeat && (
                    <Row
                      label="Repeats"
                      value={
                        task.repeat.stoppedAt ? (
                          <span className="text-secondary">
                            Repeat stopped on {formatDate(task.repeat.stoppedAt)}
                            {task.repeat.stoppedReason ? ` — ${task.repeat.stoppedReason}.` : '.'}
                          </span>
                        ) : (
                          <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
                            <span className="inline-flex items-center gap-1.5">
                              <RepeatIcon className="h-3.5 w-3.5 shrink-0 text-secondary" strokeWidth={1.75} aria-hidden="true" />
                              {repeatRuleLabel(task.repeat)}
                              {' · Next copy: '}
                              {task.repeat.frequency === 'DAILY' && !finished
                                ? 'once this one is done'
                                : task.repeat.nextDue
                                  ? formatDate(task.repeat.nextDue)
                                  : '—'}
                            </span>
                            <button
                              type="button"
                              onClick={() => void stopRepeating()}
                              className="rounded-sm text-xs font-semibold text-primary underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-primary/40"
                            >
                              Stop repeating
                            </button>
                          </span>
                        )
                      }
                    />
                  )}
                  <Row
                    label="Priority"
                    value={
                      <span className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-micro font-semibold tracking-[0.03em] ${getPriorityBadge(task.priority)}`}>
                        {getPriorityLabel(task.priority)}
                      </span>
                    }
                  />
                  {/*
                    A month card's task never has a project and a project's
                    task never has a month card — the two are mutually
                    exclusive in the data, so each row appears only where it
                    means something rather than as a dash.
                  */}
                  {task.clientName && (
                    <Row
                      label="Client"
                      value={
                        task.clientHref ? (
                          <DrawerLink href={task.clientHref}>{task.clientName}</DrawerLink>
                        ) : (
                          task.clientName
                        )
                      }
                    />
                  )}
                  {task.workLabel && (
                    <Row
                      label="Work"
                      value={
                        task.workHref ? <DrawerLink href={task.workHref}>{task.workLabel}</DrawerLink> : task.workLabel
                      }
                    />
                  )}
                  {task.projectName && (
                    <Row
                      label="Project"
                      value={
                        task.projectHref ? (
                          <DrawerLink href={task.projectHref}>{task.projectName}</DrawerLink>
                        ) : (
                          task.projectName
                        )
                      }
                    />
                  )}
                  {task.workingHoursText && (
                    <Row
                      label={finished ? 'Time taken' : 'Open for'}
                      value={
                        task.typeMedianText
                          ? `${task.workingHoursText} (usually ~${task.typeMedianText})`
                          : task.workingHoursText
                      }
                    />
                  )}
                  {Boolean(task.reopenCount) && <Row label="Reopened" value={plural(task.reopenCount!, 'time')} />}
                  {task.status === 'ON_HOLD' && task.waitingOn && (
                    <Row
                      label="Waiting on"
                      value={
                        <Badge tone="warn">
                          {task.waitingOn === 'ANOTHER_PERSON' ? 'Someone else' : 'The client'}
                        </Badge>
                      }
                    />
                  )}
                </dl>
              </Card>

              <div>
                <Eyebrow>Notes</Eyebrow>
                {task.notes ? (
                  <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-primary">{task.notes}</p>
                ) : (
                  <p className="mt-1.5 rounded-card border border-dashed border-line bg-subtle/40 px-3.5 py-3 text-sm text-secondary">
                    Nothing written down yet. Edit the task to leave one.
                  </p>
                )}
              </div>
            </div>

            {/*
              Destructive on the left, everything else on the right, with the
              full width of the panel between them. Delete and Edit sitting
              side by side puts a millimetre between the two, and only one of
              them needs the toast noticed to be taken back.

              It keeps its word. A bare bin icon in a corner is the smallest,
              least labelled thing in the drawer and also the only one that
              removes something.
            */}
            <div className="flex shrink-0 items-center gap-2.5 border-t border-border bg-surface px-6 py-4">
              {/*
                Hidden once a task is finished rather than shown and refused:
                the server says no, and a button whose only outcome is an error
                message is a worse way to say that than not offering it.
              */}
              {!finished && task.canChange !== false && (
                <Button
                  variant="ghost"
                  icon={Trash2}
                  className="text-danger hover:bg-danger-tint hover:text-danger"
                  onClick={() => void remove()}
                >
                  Delete
                </Button>
              )}
              <Button variant="ghost" className="ml-auto" onClick={onClose}>
                Close
              </Button>
              {task.canChange !== false && (
                <Button variant="secondary" icon={Pencil} onClick={() => setEditing(true)}>
                  Edit
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </Drawer>
  );
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <p className="eyebrow">{children}</p>;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-2.5">
      <dt className="shrink-0 text-secondary">{label}</dt>
      {/* `min-w-0` so a long client name truncates instead of pushing the row
          wider than the panel, which is what put the card's right border off
          the edge of the screen. */}
      <dd className="min-w-0 truncate text-right font-medium text-primary">{value}</dd>
    </div>
  );
}

function DrawerLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className="rounded-sm underline underline-offset-2 outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-primary/40"
    >
      {children}
    </Link>
  );
}
