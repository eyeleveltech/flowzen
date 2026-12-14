import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';

/**
 * Two places that handed a Head (work.all and cost.enter, no money.figures)
 * figures every other screen hides from them: a milestone's amount in the
 * reply to adding or editing one, and every amount in the cost bin.
 */
const p = prisma as any;
const HEAD = {
  id: 'usr-head',
  organizationId: 'org-1',
  name: 'Head',
  email: 'head@x',
  preset: RolePreset.HEAD as RolePreset,
  permissions: ['work.all', 'cost.enter'],
  active: true,
  sessionsValidFrom: null,
};
const OWNER = { ...HEAD, id: 'usr-boss', preset: RolePreset.MANAGEMENT, permissions: [] as string[] };
const as = (u: typeof HEAD) => [
  'Authorization',
  `Bearer ${signJwt({ userId: u.id, organizationId: 'org-1', email: u.email, preset: u.preset, permissions: u.permissions } as never)}`,
] as const;

beforeEach(() => {
  p.user.findUnique.mockImplementation(async ({ where }: any) => (where.id === HEAD.id ? HEAD : where.id === OWNER.id ? OWNER : null));
  p.activity.create.mockResolvedValue({});
});

describe('a milestone added by somebody without money.figures', () => {
  beforeEach(() => {
    p.project.findFirst.mockResolvedValue({ id: 'proj-1', organizationId: 'org-1', isSample: false, milestones: [] });
    p.milestone.create.mockImplementation(async ({ data }: any) => ({ id: 'ms-1', status: 'PENDING', ...data }));
  });
  const add = (u: typeof HEAD) =>
    request(app).post('/api/projects/proj-1/milestones').set(...as(u)).send({ label: 'Kickoff', percent: 40, amount: 80000 });

  it('comes back with its amount as null, not the figure', async () => {
    const res = await add(HEAD);
    expect(res.status).toBe(200);
    expect(res.body.milestone).toMatchObject({ label: 'Kickoff', percent: 40, amount: null });
  });

  it('comes back in full for somebody who sees money', async () => {
    const res = await add(OWNER);
    expect(res.body.milestone.amount).toBe(80000);
  });
});

describe('the cost bin', () => {
  beforeEach(() => {
    p.cost.findMany.mockResolvedValue([
      { id: 'c-1', category: 'Ad spend', vendor: 'Meta', amount: 25000, deletedAt: new Date(), enteredBy: { id: 'u', name: 'U' } },
    ]);
  });

  it('hides amounts from cost.enter without money.figures, as the live list does', async () => {
    const res = await request(app).get('/api/costs/trash').set(...as(HEAD));
    expect(res.status).toBe(200);
    expect(res.body.costs[0]).toMatchObject({ id: 'c-1', vendor: 'Meta', amount: null });
  });

  it('shows them to somebody who sees money', async () => {
    const res = await request(app).get('/api/costs/trash').set(...as(OWNER));
    expect(res.body.costs[0].amount).toBe(25000);
  });
});
