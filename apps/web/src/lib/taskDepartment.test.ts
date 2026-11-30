import { describe, expect, it } from 'vitest';
import { departmentAfterReassign, taskDepartmentChoices, taskDepartmentLabel } from './taskDepartment';

const DEPTS = [
  { id: 'design', name: 'Design' },
  { id: 'video', name: 'Video' },
  { id: 'content', name: 'Content' },
];
const PEOPLE = [
  { id: 'priya', departmentId: 'design', alsoIn: ['video'] },
  { id: 'ravi', departmentId: 'design', alsoIn: [] },
  { id: 'meena', departmentId: 'content' },
  { id: 'new', departmentId: null },
  { id: 'old', departmentId: 'gone' },
];
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe('taskDepartmentChoices', () => {
  it('somebody in two departments: both, their main one first', () => {
    expect(ids(taskDepartmentChoices(['priya'], PEOPLE, DEPTS))).toEqual(['design', 'video']);
  });
  it('somebody in one: just that, so no box', () => {
    expect(ids(taskDepartmentChoices(['ravi'], PEOPLE, DEPTS))).toEqual(['design']);
  });
  it('several people: the lead main first, then the others main, then extras, each once', () => {
    expect(ids(taskDepartmentChoices(['meena', 'priya', 'ravi'], PEOPLE, DEPTS))).toEqual(['content', 'design', 'video']);
  });
  it('nobody with a department, or only an archived one: none', () => {
    expect(taskDepartmentChoices(['new'], PEOPLE, DEPTS)).toEqual([]);
    expect(taskDepartmentChoices(['old'], PEOPLE, DEPTS)).toEqual([]);
  });
});

describe('departmentAfterReassign', () => {
  const choices = taskDepartmentChoices(['priya'], PEOPLE, DEPTS);
  it('keeps the department while the new people are in it', () => {
    expect(departmentAfterReassign('video', choices)).toEqual({ kind: 'keep' });
  });
  it('moves to the new people’s one department', () => {
    expect(departmentAfterReassign('video', taskDepartmentChoices(['meena'], PEOPLE, DEPTS))).toEqual({ kind: 'move', to: 'content' });
  });
  it('asks when they have several, starting on the lead’s main one', () => {
    expect(departmentAfterReassign('content', choices)).toEqual({ kind: 'ask', start: 'design' });
  });
  it('no department when nobody has one', () => {
    expect(departmentAfterReassign('design', [])).toEqual({ kind: 'move', to: null });
  });
});

describe('taskDepartmentLabel', () => {
  it('says when the department has been archived', () => {
    expect(taskDepartmentLabel({ name: 'Video', archivedAt: '2026-11-30T00:00:00Z' })).toBe('Video (archived)');
    expect(taskDepartmentLabel({ name: 'Video', archivedAt: null })).toBe('Video');
    expect(taskDepartmentLabel(null)).toBe('No department');
  });
});
