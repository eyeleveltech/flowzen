import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { hashPassword } from '../utils/password.js';
import { LOGIN_REFUSED } from './auth.js';

/**
 * Login says the same thing for an unknown email and a wrong password (review
 * fix S5), so the sign-in page cannot be used to learn who has an account.
 * Only someone who knows the password hears that the login is switched off.
 */

const account = async (over: Record<string, unknown> = {}) => ({
  id: 'usr-1',
  organizationId: 'org-1',
  email: 'priya@eyelevel.local',
  name: 'Priya',
  passwordHash: await hashPassword('right-password'),
  preset: 'EMPLOYEE',
  permissions: [],
  active: true,
  organization: { id: 'org-1', name: 'EyeLevel' },
  department: null,
  ...over,
});

const login = (email: string, password: string) =>
  request(app).post('/api/auth/login').send({ email, password });

describe('POST /auth/login refusals', () => {
  it('an unknown email and a wrong password get the same answer', async () => {
    (prisma.user.findUnique as any).mockResolvedValue(null);
    const unknown = await login('nobody@eyelevel.local', 'whatever-it-is');

    (prisma.user.findUnique as any).mockResolvedValue(await account());
    const wrong = await login('priya@eyelevel.local', 'wrong-password');

    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error).toBe(LOGIN_REFUSED);
    expect(wrong.body.error).toBe(LOGIN_REFUSED);
  });

  it('a switched-off login is not given away by a wrong password', async () => {
    (prisma.user.findUnique as any).mockResolvedValue(await account({ active: false }));
    const res = await login('priya@eyelevel.local', 'wrong-password');
    expect(res.body.error).toBe(LOGIN_REFUSED);
  });

  it('is told, with the right password, that the login is switched off', async () => {
    (prisma.user.findUnique as any).mockResolvedValue(await account({ active: false }));
    const res = await login('priya@eyelevel.local', 'right-password');
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/switched off/);
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
