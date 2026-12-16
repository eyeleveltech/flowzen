import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';

/**
 * PUT /api/tasks/my/board-order: one column of the Workboard, top to bottom.
 *
 * The board reads the same list as My Work but is arranged on its own, so the
 * rule held here is that arranging one never writes the other's order — and
 * that neither touches a task that is not the caller's.
 */

const p = prisma as any;
const ME = 'usr-me';

beforeEach(() => {
  p.user.findUnique.mockResolvedValue({
    id: ME, organizationId: 'org-1', name: 'Me', email: 'me@eyelevel.local',
    preset: RolePreset.EMPLOYEE, permissions: [], active: true, sessionsValidFrom: null,
  });
  p.taskAssignee.update.mockResolvedValue({});
  p.$transaction.mockImplementation(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(p)));
});

const token = () => `Bearer ${signJwt({ userId: ME, organizationId: 'org-1', email: 'me@eyelevel.local', preset: RolePreset.EMPLOYEE, permissions: [] })}`;
const put = (path: string, taskIds: unknown) => request(app).put(`/api/tasks/my/${path}`).set('Authorization', token()).send({ taskIds });
const written = () => p.taskAssignee.update.mock.calls.map((c: any[]) => [c[0].where.taskId_userId, c[0].data]);

describe('arranging the Workboard', () => {
  it('saves the board’s own order, on my rows only, and leaves My Work’s alone', async () => {
    p.taskAssignee.findMany.mockResolvedValue([{ taskId: 'b' }, { taskId: 'a' }]);
    const res = await put('board-order', ['b', 'a']);
    expect(res.status).toBe(200);
    expect(written()).toEqual([
      [{ taskId: 'b', userId: ME }, { boardOrder: 0 }],
      [{ taskId: 'a', userId: ME }, { boardOrder: 1 }],
    ]);
    expect(p.taskAssignee.findMany.mock.calls[0][0].where).toMatchObject({ userId: ME, task: { organizationId: 'org-1' } });
  });

  it('arranging My Work still writes only My Work’s', async () => {
    p.taskAssignee.findMany.mockResolvedValue([{ taskId: 'a' }]);
    expect((await put('order', ['a'])).status).toBe(200);
    expect(written()).toEqual([[{ taskId: 'a', userId: ME }, { sortOrder: 0 }]]);
  });

  it('refuses the whole column when one task is not mine', async () => {
    p.taskAssignee.findMany.mockResolvedValue([{ taskId: 'a' }]);
    expect((await put('board-order', ['a', 'somebody-elses'])).status).toBe(400);
    expect(p.taskAssignee.update).not.toHaveBeenCalled();
  });

  it('refuses an empty or malformed list, and anybody signed out', async () => {
    expect((await put('board-order', [])).status).toBe(400);
    expect((await put('board-order', 'a')).status).toBe(400);
    expect((await request(app).put('/api/tasks/my/board-order').send({ taskIds: ['a'] })).status).toBe(401);
    expect(p.taskAssignee.update).not.toHaveBeenCalled();
  });
});
