/**
 * One of the signed-in person's own tasks, as GET /tasks/my sends it — the row
 * My Work lists and the Workboard draws as a card. Both open the same drawer.
 */

import type { DrawerTask } from '@/components/work/TaskDrawer';
import type { TaskRepeatInfo } from '@/lib/repeat';

export type TStatus = 'TODO' | 'IN_PROGRESS' | 'ON_HOLD' | 'DONE' | 'CANCELLED';

type Person = { id: string; name: string; designation: string | null };

export interface TaskItem {
  id: string;
  title: string;
  status: TStatus;
  priority: string;
  waitingOn?: 'CLIENT' | 'ANOTHER_PERSON' | null;
  waitingSince?: string | null;
  /** Whether "The client" can be offered when it goes on hold. */
  hasClient?: boolean;
  dueDate: string;
  /** Optional, "17:30" — shown after the date. */
  dueTime?: string | null;
  assignedAt: string;
  completedAt?: string | null;
  reopenCount: number;
  notes?: string | null;
  taskType?: string | null;
  assignee?: Person | null;
  assignees?: Person[];
  assignedBy?: Person | null;
  creator?: Person | null;
  reviewer?: Person | null;
  clientName: string;
  /** Exactly one of these is ever set — the two are mutually exclusive in the data. */
  monthCardMonth?: string | null;
  projectName?: string | null;
  /** Filed under an internal project — or neither, for "Internal — no project". */
  internalProjectId?: string | null;
  internalProjectName?: string | null;
  workingHoursText: string;
  workingMinutes: number;
  typeMedianMinutes: number | null;
  typeMedianText: string | null;
  /** The repeat, if it is a copy in one — the small mark beside the title. */
  repeat?: TaskRepeatInfo | null;
  /** Which department it is for (Departments Plan 5). */
  department?: { id: string; name: string; archivedAt?: string | null } | null;
  /** Its place in its column on the Workboard; null until that column is arranged. */
  boardOrder?: number | null;
}

/** "2026-09" is a key. This is the label. */
const monthLabel = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric' }).format(new Date(y, m - 1, 1));
};

/** The retainer month a task hangs off, if it hangs off one at all. */
export const retainerLabel = (t: Pick<TaskItem, 'monthCardMonth'>) =>
  t.monthCardMonth ? `${monthLabel(t.monthCardMonth)} retainer` : null;

/**
 * Which job the task hangs off, in one line, for the row.
 *
 * A task belongs to a month card or to a project, never both — 0 of 83 rows
 * carry the two — so one line always has exactly one answer to give.
 */
export const jobLabel = (t: Pick<TaskItem, 'monthCardMonth' | 'projectName'>) => retainerLabel(t) ?? t.projectName ?? null;

/*
 * The same drawer the retainer screen opens, fed from this person's own row.
 *
 * My Work used to open a dialog of its own that could change one thing — the
 * note — so the identical task read one way from a retainer and another way
 * from here, and a wrong due date could only be fixed by cancelling the task
 * and typing it again. Every one of those routes already accepts `work.own`,
 * which is the permission this whole screen runs on; the editing was never
 * withheld, it just was not offered.
 *
 * No hrefs. An employee's sidebar is My Work and Assets, so a link to the
 * company behind the task lands them on a screen they cannot open.
 *
 * `workLabel` is the RETAINER only. The drawer has a "Project" row of its own
 * fed by `projectName`, so a `workLabel` that fell back to the project name
 * put the same string in two rows — "Work: Website and Booking System" over
 * "Project: Website and Booking System" — on every project task. The row's
 * one line still wants either, which is why the two are separate functions.
 */
export const toDrawerTask = (t: TaskItem | null): DrawerTask | null => t && { ...t, workLabel: retainerLabel(t) };

/** Today on this computer's calendar, as "2026-10-26" — the date the due filter reads from. */
export const localDayKey = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
