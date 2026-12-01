import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { rehomeOpenTasks } from './departmentMembership.js';

/**
 * Open tasks follow their people (2026-12-01): sree madhura moved from
 * Digital Marketing to Social Media and her open task still said Digital
 * Marketing. Done and cancelled tasks keep theirs.
 */

const person = (id: string, departmentId: string | null, extras: string[] = []) => ({
  id,
  departmentId,
  extraDepartments: extras.map((departmentId) => ({ departmentId })),
});
const task = (id: string, departmentId: string | null, lead: ReturnType<typeof person>, helpers: ReturnType<typeof person>[] = []) => ({
  id,
  departmentId,
  assigneeId: lead.id,
  assignees: [lead, ...helpers].map((user) => ({ user })),
});

const p = prisma as any;
const moves = () => p.task.updateMany.mock.calls.map((c: any) => ({ ids: c[0].where.id.in, to: c[0].data.departmentId }));

beforeEach(() => {
  p.task.updateMany.mockImplementation(async ({ where }: any) => ({ count: where.id.in.length }));
});

describe('rehomeOpenTasks', () => {
  it('moves a moved person’s open task to their new main department', async () => {
    const sree = person('u-sree', 'd-social');
    p.task.findMany.mockResolvedValue([task('t-1', 'd-dm', sree)]);
    expect(await rehomeOpenTasks(prisma, 'org-1', ['u-sree'])).toBe(1);
    expect(moves()).toEqual([{ ids: ['t-1'], to: 'd-social' }]);
    // Only open tasks are asked for: done and cancelled keep theirs.
    const where = p.task.findMany.mock.calls[0][0].where;
    expect(where.status.in).toEqual(['TODO', 'IN_PROGRESS', 'IN_REVIEW', 'ON_HOLD']);
    expect(where.organizationId).toBe('org-1');
    expect(where.deletedAt).toBeNull();
  });

  it('leaves a task whose department somebody on it is still in', async () => {
    const sree = person('u-sree', 'd-social');
    const helper = person('u-help', 'd-dm');
    const keeps = person('u-keep', 'd-social', ['d-dm']);
    p.task.findMany.mockResolvedValue([
      task('t-helper', 'd-dm', sree, [helper]), // a helper is still in Digital Marketing
      task('t-also', 'd-dm', keeps), // kept it under "Also works in"
      task('t-same', 'd-social', sree), // already there
    ]);
    expect(await rehomeOpenTasks(prisma, 'org-1', ['u-sree', 'u-keep'])).toBe(0);
    expect(p.task.updateMany).not.toHaveBeenCalled();
  });

  it('follows the lead when a helper moved, and the next person when the lead has no department', async () => {
    const lead = person('u-lead', 'd-video');
    const movedHelper = person('u-help', 'd-social');
    const noDept = person('u-none', null);
    p.task.findMany.mockResolvedValue([
      task('t-1', 'd-dm', lead, [movedHelper]),
      task('t-2', 'd-dm', noDept, [movedHelper]),
      task('t-3', null, noDept), // nobody has a department: stays none
    ]);
    await rehomeOpenTasks(prisma, 'org-1', ['u-help', 'u-none']);
    expect(moves()).toEqual([
      { ids: ['t-1'], to: 'd-video' },
      { ids: ['t-2'], to: 'd-social' },
    ]);
  });
});

describe('the routes that move people', () => {
  const asAdmin = () => {
    p.user.findUnique.mockResolvedValue({
      id: 'u-me', organizationId: 'org-1', name: 'Admin', email: 'a@x', preset: RolePreset.MANAGEMENT, permissions: [], active: true, sessionsValidFrom: null,
    });
    return ['Authorization', `Bearer ${signJwt({ userId: 'u-me', organizationId: 'org-1', email: 'a@x', preset: RolePreset.MANAGEMENT, permissions: [] })}`] as const;
  };

  it('Edit person: a new main department brings their open tasks along', async () => {
    p.user.findFirst.mockResolvedValue({
      id: 'u-sree', organizationId: 'org-1', name: 'sree madhura', email: 's@x', preset: 'EMPLOYEE', permissions: [], active: true,
      departmentId: 'd-dm', department: { name: 'Digital Marketing' }, extraDepartments: [],
    });
    p.department.findFirst.mockResolvedValue({ id: 'd-social', name: 'Social Media', organizationId: 'org-1', archivedAt: null });
    p.user.update.mockImplementation(async ({ data }: any) => ({ id: 'u-sree', name: 'sree madhura', email: 's@x', preset: 'EMPLOYEE', permissions: [], ...data, department: { name: 'Social Media' } }));
    p.userDepartment.findMany.mockResolvedValue([]);
    p.task.findMany.mockResolvedValue([task('t-1', 'd-dm', person('u-sree', 'd-social'))]);
    const res = await request(app).patch('/api/users/u-sree').set(...asAdmin()).send({ departmentId: 'd-social' });
    expect(res.status).toBe(200);
    expect(moves()).toEqual([{ ids: ['t-1'], to: 'd-social' }]);
  });

  it('Edit person: changing only their name moves nothing', async () => {
    p.user.findFirst.mockResolvedValue({
      id: 'u-sree', organizationId: 'org-1', name: 'sree', email: 's@x', preset: 'EMPLOYEE', permissions: [], active: true,
      departmentId: 'd-dm', department: { name: 'Digital Marketing' }, extraDepartments: [],
    });
    p.user.update.mockImplementation(async ({ data }: any) => ({ id: 'u-sree', name: 'sree madhura', email: 's@x', preset: 'EMPLOYEE', permissions: [], departmentId: 'd-dm', ...data, department: { name: 'Digital Marketing' } }));
    p.userDepartment.findMany.mockResolvedValue([]);
    const res = await request(app).patch('/api/users/u-sree').set(...asAdmin()).send({ name: 'sree madhura' });
    expect(res.status).toBe(200);
    expect(p.task.findMany).not.toHaveBeenCalled();
  });

  it('Move people: their open tasks follow them', async () => {
    p.department.findFirst.mockResolvedValue({ id: 'd-social', name: 'Social Media', organizationId: 'org-1', archivedAt: null });
    p.user.findMany.mockResolvedValue([{ id: 'u-sree', departmentId: 'd-dm' }]);
    p.$transaction.mockImplementation(async (fn: any) => fn(p));
    p.user.updateMany.mockResolvedValue({ count: 1 });
    p.task.findMany.mockResolvedValue([task('t-1', 'd-dm', person('u-sree', 'd-social'))]);
    const res = await request(app).post('/api/departments/move-people').set(...asAdmin()).send({ userIds: ['u-sree'], departmentId: 'd-social' });
    expect(res.status).toBe(200);
    expect(moves()).toEqual([{ ids: ['t-1'], to: 'd-social' }]);
  });
});
