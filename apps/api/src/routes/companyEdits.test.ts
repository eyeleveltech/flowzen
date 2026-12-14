import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { RolePreset } from '@prisma/client';

/**
 * Editing a company (review fix Q1).
 *
 * A status is earned, not typed: a client is one because a deal was won, so
 * the edit route takes only "past" (the remove dialog). And the command
 * palette's "Follow up on" was dropped on the floor: there is no such column,
 * and the palette said it was saved. It makes the follow-up task now.
 */

const BD = { id: 'usr-bd', preset: RolePreset.BD, permissions: ['company.read', 'company.write'] };
const auth = () => {
  (prisma.user.findUnique as any).mockResolvedValue({
    id: BD.id, organizationId: 'org-1', name: 'Asha', email: 'asha@eyelevel.local',
    preset: BD.preset, permissions: BD.permissions, active: true, sessionsValidFrom: null,
  });
  return ['Authorization', `Bearer ${signJwt({ userId: BD.id, organizationId: 'org-1', email: 'asha@eyelevel.local', preset: BD.preset, permissions: BD.permissions })}`] as const;
};

const COMPANY = { id: 'co-1', organizationId: 'org-1', name: 'Suvai Foods', status: 'PROSPECT', ownerId: 'usr-owner', stateCode: null, stateName: null };

beforeEach(() => {
  (prisma.company.findFirst as any).mockResolvedValue(COMPANY);
  (prisma.company.update as any).mockImplementation(async ({ data }: any) => ({ ...COMPANY, ...data }));
  (prisma.task.create as any).mockResolvedValue({ id: 'task-9' });
  (prisma.user.findMany as any).mockResolvedValue([]);
});

const edit = (body: Record<string, unknown>) => request(app).patch('/api/companies/co-1').set(...auth()).send(body);

describe('PATCH /companies/:id status', () => {
  it('a lead cannot be typed into a client', async () => {
    const res = await edit({ status: 'CLIENT' }).expect(400);
    expect(res.body.error).toMatch(/winning a deal/);
    expect(prisma.company.update).not.toHaveBeenCalled();
  });

  it('the remove dialog can still make a company past', async () => {
    await edit({ status: 'PAST' }).expect(200);
    expect((prisma.company.update as any).mock.calls[0][0].data.status).toBe('PAST');
  });
});

describe('PATCH /companies/:id followUpDate', () => {
  it('makes a follow-up task for the owner, and never writes a column that is not there', async () => {
    const res = await edit({ followUpDate: '2026-12-20' }).expect(200);
    expect(res.body.followUpTaskId).toBe('task-9');
    expect((prisma.company.update as any).mock.calls[0][0].data).not.toHaveProperty('followUpDate');
    const task = (prisma.task.create as any).mock.calls[0][0].data;
    expect(task).toMatchObject({ title: 'Follow up: Suvai Foods', companyId: 'co-1', assigneeId: 'usr-owner', status: 'TODO' });
    expect(task.dueDate).toEqual(new Date('2026-12-20'));
    expect(task.assignees).toEqual({ create: { userId: 'usr-owner' } });
  });

  it('refuses a date that is not one', async () => {
    const res = await edit({ followUpDate: 'soon' }).expect(400);
    expect(res.body.error).toBe('That is not a date.');
  });

  it('an ordinary edit makes no task', async () => {
    await edit({ city: 'Coimbatore' }).expect(200);
    expect(prisma.task.create).not.toHaveBeenCalled();
  });
});
