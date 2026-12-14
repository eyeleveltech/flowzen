import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { RolePreset } from '@prisma/client';

/**
 * A Management account is Management's to look after (review fix S1).
 *
 * Somebody given the Setup switch without being Management could take over
 * the founder's account: ask for a password link (which came back in the
 * answer), or change the login email and use "forgot password", or switch the
 * account off. Each is refused now; Management itself, and anything on a
 * non-Management account, works as before.
 */

const signIn = (id: string, preset: RolePreset, permissions: string[]) => {
  const me = {
    id,
    organizationId: 'org-1',
    name: 'Someone',
    email: `${id}@eyelevel.local`,
    preset,
    permissions,
    active: true,
    sessionsValidFrom: null,
  };
  (prisma.user.findUnique as any).mockResolvedValue(me);
  return [
    'Authorization',
    `Bearer ${signJwt({ userId: id, organizationId: 'org-1', email: me.email, preset, permissions })}`,
  ] as const;
};

/** Setup access, but not Management: an office manager. */
const OFFICE = () => signIn('usr-office', RolePreset.ACCOUNTS, ['setup.admin']);
const MGMT = () => signIn('usr-mgmt', RolePreset.MANAGEMENT, []);

const founder = (over: Record<string, unknown> = {}) => ({
  id: 'usr-founder',
  organizationId: 'org-1',
  name: 'Akmal',
  email: 'akmal@eyelevel.local',
  preset: RolePreset.MANAGEMENT,
  permissions: ['founder.view'],
  active: true,
  inviteToken: null,
  departmentId: null,
  department: null,
  extraDepartments: [],
  ...over,
});

beforeEach(() => {
  (prisma.user.update as any).mockImplementation(async ({ data }: any) => ({ ...founder(), ...data }));
  (prisma.activity.create as any).mockResolvedValue({});
  (prisma.userDepartment.findMany as any).mockResolvedValue([]);
});

describe('a Management account, asked about by Setup without Management', () => {
  it('gets no password link, and no token is written', async () => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder());
    const res = await request(app).post('/api/users/usr-founder/reset-link').set(...auth);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Only Management/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('gets no fresh invitation link for an invited Management account', async () => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder({ active: false, inviteToken: 'pending' }));
    const res = await request(app).post('/api/users/usr-founder/resend-invite').set(...auth);
    expect(res.status).toBe(403);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a new login email', { email: 'mine@evil.example' }],
    ['a lower access level', { preset: RolePreset.EMPLOYEE }],
    ['different switches', { permissions: [] }],
    ['switching it off', { active: false }],
  ])('cannot give it %s', async (_what, body) => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder());
    const res = await request(app).patch('/api/users/usr-founder').set(...auth).send(body);
    expect(res.status).toBe(403);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('can still correct the name, which hands nothing over', async () => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder());
    const res = await request(app).patch('/api/users/usr-founder').set(...auth).send({ name: 'Akmal B' });
    expect(res.status).toBe(200);
  });

  it('cannot take an invited Management account off the list', async () => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder({ active: false, inviteToken: 'pending' }));
    const res = await request(app).delete('/api/users/usr-founder').set(...auth);
    expect(res.status).toBe(403);
  });
});

describe('Management, and everybody else', () => {
  it('Management gets the link for another Management account, without a bare token beside it', async () => {
    const auth = MGMT();
    (prisma.user.findFirst as any).mockResolvedValue(founder());
    const res = await request(app).post('/api/users/usr-founder/reset-link').set(...auth);
    expect(res.status).toBe(200);
    expect(res.body.data.link).toMatch(/reset-password\?token=/);
    expect(res.body.data.resetToken).toBeUndefined();
  });

  it('Setup still issues links for people who are not Management', async () => {
    const auth = OFFICE();
    (prisma.user.findFirst as any).mockResolvedValue(founder({ id: 'usr-des', preset: RolePreset.EMPLOYEE }));
    const res = await request(app).post('/api/users/usr-des/reset-link').set(...auth);
    expect(res.status).toBe(200);
  });
});
