import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { departmentChoicesFor, departmentIdsOf, inDepartments, resolveTaskDepartment } from './departmentMembership.js';

/**
 * Departments Plan 5: a person in more than one department, and a task that
 * knows which department it is for.
 *
 *   · Priya — main Design, also Video.
 *   · Ravi  — Design only.
 *   · Meena — Content only.
 *   · New   — not placed yet.
 *   · Old   — main department since archived.
 */

const DEPT = (id: string, archived = false) => ({ archivedAt: archived ? new Date('2026-11-01') : null, id });
const PEOPLE: Record<string, any> = {
  priya: { id: 'priya', departmentId: 'design', department: DEPT('design'), extraDepartments: [{ departmentId: 'video', department: DEPT('video') }] },
  ravi: { id: 'ravi', departmentId: 'design', department: DEPT('design'), extraDepartments: [] },
  meena: { id: 'meena', departmentId: 'content', department: DEPT('content'), extraDepartments: [] },
  new: { id: 'new', departmentId: null, department: null, extraDepartments: [] },
  old: { id: 'old', departmentId: 'gone', department: DEPT('gone', true), extraDepartments: [] },
};

beforeEach(() => {
  (prisma.user.findMany as any).mockImplementation(async ({ where }: any) =>
    (where.id.in as string[]).filter((id) => PEOPLE[id]).map((id) => PEOPLE[id]),
  );
});

describe('the person rule', () => {
  it('inDepartments asks main OR "also works in"', () => {
    expect(inDepartments(['video'])).toEqual({
      OR: [{ departmentId: { in: ['video'] } }, { extraDepartments: { some: { departmentId: { in: ['video'] } } } }],
    });
  });

  it('departmentIdsOf lists the main one first, each once', () => {
    expect(departmentIdsOf(PEOPLE.priya)).toEqual(['design', 'video']);
    expect(departmentIdsOf({ departmentId: 'design', extraDepartments: [{ departmentId: 'design' }] })).toEqual(['design']);
    expect(departmentIdsOf(PEOPLE.new)).toEqual([]);
  });
});

describe('the task rule (decision 3)', () => {
  const resolve = (people: string[], opts?: { chosen?: string | null; keep?: string | null }) =>
    resolveTaskDepartment(prisma, 'org-1', people, opts);

  it('choices: the lead’s main first, then the others’ main ones, then extras; archived left out', async () => {
    expect(await departmentChoicesFor(prisma, 'org-1', ['meena', 'priya', 'ravi'])).toEqual(['content', 'design', 'video']);
    expect(await departmentChoicesFor(prisma, 'org-1', ['old'])).toEqual([]);
  });

  it('one department between them: that one, no question', async () => {
    expect(await resolve(['ravi'])).toBe('design');
  });

  it('several: the lead’s main one unless another of theirs is chosen', async () => {
    expect(await resolve(['priya'])).toBe('design');
    expect(await resolve(['priya'], { chosen: 'video' })).toBe('video');
  });

  it('refuses a department none of the people work in', async () => {
    await expect(resolve(['ravi'], { chosen: 'video' })).rejects.toMatchObject({ status: 400 });
    // And "none" while somebody on it has a department.
    await expect(resolve(['priya'], { chosen: null })).rejects.toMatchObject({ status: 400 });
  });

  it('nobody with a department: none', async () => {
    expect(await resolve(['new'])).toBeNull();
    expect(await resolve(['new'], { chosen: null })).toBeNull();
  });

  it('a reassign keeps the department while the new people are in it, else moves', async () => {
    expect(await resolve(['priya'], { keep: 'video' })).toBe('video');
    expect(await resolve(['meena'], { keep: 'video' })).toBe('content');
    expect(await resolve(['new'], { keep: 'video' })).toBeNull();
  });

  it('an archived department the task already has can be kept as it is', async () => {
    expect(await resolve(['ravi'], { chosen: 'gone', keep: 'gone' })).toBe('gone');
  });
});

// ── Through the routes ──────────────────────────────────────────────────────

const head = [
  'Authorization',
  `Bearer ${signJwt({
    userId: 'usr-head',
    organizationId: 'org-1',
    email: 'head@studio.test',
    preset: RolePreset.MANAGEMENT,
    permissions: ['work.own', 'work.team', 'work.all'],
  })}`,
] as const;

const TASK = {
  id: 'task-1',
  organizationId: 'org-1',
  title: 'Reel',
  assigneeId: 'priya',
  createdById: 'usr-head',
  dueDate: new Date('2026-12-02'),
  priority: 'MEDIUM',
  status: 'TODO',
  notes: null,
  deletedAt: null,
  departmentId: 'video',
};

describe('POST /tasks and PATCH /tasks/:id', () => {
  beforeEach(() => {
    (prisma.$transaction as any).mockImplementation((fn: any) => fn(prisma));
    (prisma.user.findUnique as any).mockResolvedValue({
      id: 'usr-head',
      organizationId: 'org-1',
      name: 'Head',
      email: 'head@studio.test',
      preset: RolePreset.MANAGEMENT,
      permissions: ['work.own', 'work.team', 'work.all'],
      active: true,
      sessionsValidFrom: null,
    });
    (prisma.task.create as any).mockImplementation(async ({ data }: any) => ({
      ...TASK,
      ...data,
      id: 'task-new',
      assignees: (data.assignees?.create ?? []).map((a: any) => ({ user: { id: a.userId, name: a.userId, designation: null } })),
    }));
    (prisma.activity.create as any).mockResolvedValue({ id: 'act' });
    (prisma.task.findFirst as any).mockResolvedValue(TASK);
    (prisma.task.update as any).mockImplementation(async ({ data }: any) => ({ ...TASK, ...data }));
    (prisma.taskAssignee.findMany as any).mockResolvedValue([{ userId: 'priya' }]);
    (prisma.department.findMany as any).mockResolvedValue([
      { id: 'video', name: 'Video' },
      { id: 'design', name: 'Design' },
      { id: 'content', name: 'Content' },
    ]);
  });
  const create = (body: Record<string, unknown>) =>
    request(app).post('/api/tasks').set(...head).send({ title: 'Reel', dueDate: '2026-12-02', taskType: 'VIDEO', ...body });
  const created = () => (prisma.task.create as any).mock.calls.at(-1)[0].data;
  const patch = (body: Record<string, unknown>) => request(app).patch('/api/tasks/task-1').set(...head).send(body);
  const updated = () => (prisma.task.update as any).mock.calls.at(-1)[0].data;

  it('Priya, nothing chosen: her main department', async () => {
    expect((await create({ assigneeIds: ['priya'] })).status).toBe(201);
    expect(created().departmentId).toBe('design');
  });

  it('Priya, Video chosen: Video', async () => {
    expect((await create({ assigneeIds: ['priya'], departmentId: 'video' })).status).toBe(201);
    expect(created().departmentId).toBe('video');
  });

  it('Ravi (Design only): Design, and Video is refused', async () => {
    expect((await create({ assigneeIds: ['ravi'] })).status).toBe(201);
    expect(created().departmentId).toBe('design');
    const res = await create({ assigneeIds: ['ravi'], departmentId: 'video' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/isn't one the people on this task work in/);
  });

  it('reassigning to somebody still in its department keeps it', async () => {
    expect((await patch({ assigneeIds: ['priya'] })).status).toBe(200);
    expect(updated().departmentId).toBe('video');
  });

  it('reassigning outside it moves it to the new people’s department, by name in the history', async () => {
    expect((await patch({ assigneeIds: ['meena'] })).status).toBe(200);
    expect(updated().departmentId).toBe('content');
    const log = (prisma.activity.create as any).mock.calls.at(-1)[0].data;
    expect(log.payload.changed.department).toEqual({ from: 'Video', to: 'Content' });
  });

  it('reassigning to people with several takes the one chosen in the drawer', async () => {
    (prisma.task.findFirst as any).mockResolvedValue({ ...TASK, assigneeId: 'meena', departmentId: 'content' });
    expect((await patch({ assigneeIds: ['priya'], departmentId: 'video' })).status).toBe(200);
    expect(updated().departmentId).toBe('video');
  });

  it('changing only the department, among its people’s', async () => {
    expect((await patch({ departmentId: 'design' })).status).toBe(200);
    expect(updated().departmentId).toBe('design');
    expect((await patch({ departmentId: 'content' })).status).toBe(400);
  });

  it('an edit that leaves the people alone does not touch the department', async () => {
    expect((await patch({ title: 'Reel v2' })).status).toBe(200);
    expect(updated()).not.toHaveProperty('departmentId');
  });
});
