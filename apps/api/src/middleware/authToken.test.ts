import { describe, it, expect } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { app } from '../index.js';

/**
 * A token that does not verify is a 401, not a 500.
 *
 * jwt.verify throws on an expired or tampered token; the throw reached the
 * error handler as "Something went wrong", and the web app only sends people
 * to sign in on a 401 — so an expired session left them on an error screen.
 */
describe('a token that does not check out', () => {
  const secret = process.env.JWT_SECRET!;
  const cases: [string, string][] = [
    ['expired', jwt.sign({ userId: 'usr-1', organizationId: 'org-1', exp: Math.floor(Date.now() / 1000) - 60 }, secret)],
    ['signed with another secret', jwt.sign({ userId: 'usr-1', organizationId: 'org-1' }, 'not-the-secret')],
    ['not a token at all', 'garbage.garbage.garbage'],
  ];

  it.each(cases)('%s → 401 from a Bearer header', async (_label, token) => {
    const res = await request(app).get('/api/tasks/my').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Invalid or expired session');
  });

  it.each(cases)('%s → 401 from the cookie', async (_label, token) => {
    const res = await request(app).get('/api/tasks/my').set('Cookie', `token=${token}`);
    expect(res.status).toBe(401);
  });
});
