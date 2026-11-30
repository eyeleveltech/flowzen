/**
 * Which department a task is for (Departments Plan 5) — the browser's half of
 * `resolveTaskDepartment` (api services/departmentMembership.ts), so the form
 * and the drawer offer exactly what the server will accept.
 *
 * A person has a main department and may also work in others. The choices for
 * a task are its people's departments between them: the lead's main one first
 * (where the box starts), then the other people's main ones, then the extras.
 * One choice: no box, it is filled in. None: no department.
 */

export type DepartmentPerson = { id: string; departmentId: string | null; alsoIn?: string[] };
export type DepartmentName = { id: string; name: string };

/** The departments these people are in between them, in the order the server uses. */
export function taskDepartmentChoices(
  peopleIds: string[],
  members: DepartmentPerson[],
  departments: DepartmentName[],
): DepartmentName[] {
  const byId = new Map(members.map((m) => [m.id, m]));
  const active = new Map(departments.map((d) => [d.id, d]));
  const out: DepartmentName[] = [];
  const add = (id: string | null | undefined) => {
    const d = id ? active.get(id) : undefined;
    if (d && !out.some((o) => o.id === d.id)) out.push(d);
  };
  for (const id of peopleIds) add(byId.get(id)?.departmentId);
  for (const id of peopleIds) for (const extra of byId.get(id)?.alsoIn ?? []) add(extra);
  return out;
}

/**
 * What a reassign does to the task's department: kept while the new people are
 * in it, otherwise their one department, or — with several — `ask` starting on
 * the lead's main one.
 */
export function departmentAfterReassign(
  current: string | null,
  choices: DepartmentName[],
): { kind: 'keep' } | { kind: 'move'; to: string | null } | { kind: 'ask'; start: string } {
  if (current && choices.some((c) => c.id === current)) return { kind: 'keep' };
  if (choices.length === 0) return { kind: 'move', to: null };
  if (choices.length === 1) return { kind: 'move', to: choices[0].id };
  return { kind: 'ask', start: choices[0].id };
}

/** "Video", or "Video (archived)" for a task whose department has since been archived. */
export function taskDepartmentLabel(d: { name: string; archivedAt?: string | null } | null | undefined): string {
  if (!d) return 'No department';
  return d.archivedAt ? `${d.name} (archived)` : d.name;
}
