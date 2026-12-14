import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { ROLE_PRESET_PERMISSIONS } from '@flowzen/shared';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';

/**
 * A new task's client project has to be this organisation's.
 *
 * Its month card, internal project, company and retainer project were each
 * checked; the client project was written as given — another organisation's
 * id included, and the task then sat on that organisation's project page.
 */
const p = prisma as any;
const ME = {
  id: 'usr-boss',
  organizationId: 'org-1',
  name: 'Boss',
  email: 'boss@x',
  preset: RolePreset.MANAGEMENT,
  permissions: [],
  active: true,
  sessionsValidFrom: null,
};
const auth = [
  'Authorization',
  `Bearer ${signJwt({ userId: ME.id, organizationId: 'org-1', email: ME.email, preset: ME.preset, permissions: [...ROLE_PRESET_PERMISSIONS.MANAGEMENT] } as never)}`,
] as const;

beforeEach(() => {
  p.user.findUnique.mockResolvedValue(ME);
  p.user.findMany.mockResolvedValue([{ id: ME.id }]);
  p.user.count.mockResolvedValue(1);
});

const create = (body: Record<string, unknown>) =>
  request(app)
    .post('/api/tasks')
    .set(...auth)
    .send({ title: 'Cut the teaser', assigneeId: ME.id, dueDate: '2026-11-02', ...body });

describe('a task on a client project', () => {
  it.each([
    ['projectId', { workType: 'PROJECT', projectId: 'proj-other-org' }],
    ['workId', { workType: 'PROJECT', workId: 'proj-other-org' }],
  ])('refuses a project that is not this organisation’s (named by %s)', async (_how, body) => {
    p.project.findFirst.mockResolvedValue(null);
    const res = await create(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('That project is not one of yours.');
    expect(p.project.findFirst.mock.calls.at(-1)[0].where).toEqual({ id: 'proj-other-org', organizationId: 'org-1', deletedAt: null });
    expect(p.task.create).not.toHaveBeenCalled();
  });
});
