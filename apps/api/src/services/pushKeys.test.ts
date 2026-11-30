import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { currentKeyTag, keyTagOf, logPushKeysProblemOnce, pushConfigured, pushKeysProblem } from './push.js';
import { removeDevicesWithOldKey } from './pushDevices.js';
import { cleanPushError, pushHealth } from './pushHealth.js';
import { runPushWorker } from '../workers/push.cron.js';
import { logger } from '../utils/logger.js';

/**
 * Notifications Plan 1, Part A: the keys are checked, devices signed up with an
 * old key go (and their owners are asked once), and Setup can see it all.
 */

const p = prisma as any;
const PUBLIC = `B${'p'.repeat(86)}`;
const PRIVATE = 'q'.repeat(43);
const SUBJECT = 'mailto:admin@studio.in';
const setKeys = (pub: string, priv: string, subject: string) => {
  process.env.VAPID_PUBLIC_KEY = pub;
  process.env.VAPID_PRIVATE_KEY = priv;
  process.env.VAPID_SUBJECT = subject;
};
const clearKeys = () => {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
};

beforeEach(() => setKeys(PUBLIC, PRIVATE, SUBJECT));
afterEach(clearKeys);

describe('pushKeysProblem', () => {
  it('right keys: no problem, and push is configured', () => {
    expect(pushKeysProblem()).toBeNull();
    expect(pushConfigured()).toBe(true);
    // An https:// subject is allowed too, and quotes around values are taken off.
    setKeys(`"${PUBLIC}"`, PRIVATE, 'https://flowzen.example.com');
    expect(pushKeysProblem()).toBeNull();
  });

  it("the old .env.example's order (email, public, private): says what each one should be", () => {
    setKeys('mailto: <admin@studio.in>', PUBLIC, PRIVATE);
    const problem = pushKeysProblem()!;
    expect(problem).toMatch(/VAPID_PUBLIC_KEY must be the public key: 87 characters starting with B/);
    expect(problem).toMatch(/VAPID_PRIVATE_KEY holds a public key — the values look like they are in the wrong lines/);
    expect(problem).toMatch(/VAPID_SUBJECT must look like mailto:you@company.com/);
    expect(pushConfigured()).toBe(false);
  });

  it('never prints a value', () => {
    setKeys('mailto: <admin@studio.in>', PUBLIC, PRIVATE);
    const problem = pushKeysProblem()!;
    for (const v of [PUBLIC, PRIVATE, 'admin@studio.in']) expect(problem).not.toContain(v);
  });

  it('each wrong shape on its own', () => {
    const only = (pub: string, priv: string, subject: string) => {
      setKeys(pub, priv, subject);
      return pushKeysProblem();
    };
    expect(only(PUBLIC.slice(0, 80), PRIVATE, SUBJECT)).toMatch(/^VAPID_PUBLIC_KEY must be the public key/);
    expect(only(`A${PUBLIC.slice(1)}`, PRIVATE, SUBJECT)).toMatch(/^VAPID_PUBLIC_KEY/);
    expect(only(PUBLIC, PRIVATE.slice(0, 40), SUBJECT)).toMatch(/^VAPID_PRIVATE_KEY must be the private key: 43 characters/);
    expect(only(PUBLIC, PRIVATE, 'mailto: admin@studio.in')).toMatch(/^VAPID_SUBJECT must look like/);
    expect(only(PUBLIC, PRIVATE, 'mailto:<admin@studio.in>')).toMatch(/^VAPID_SUBJECT must look like/);
    expect(only(PUBLIC, PRIVATE, 'admin@studio.in')).toMatch(/^VAPID_SUBJECT must look like/);
    expect(only(PUBLIC, PRIVATE, 'http://flowzen.example.com')).toMatch(/^VAPID_SUBJECT must look like/);
    expect(only(PUBLIC, '', SUBJECT)).toBe('VAPID_PRIVATE_KEY is empty.');
  });

  it('none set at all is "not set up", and the boot log stays quiet about it', () => {
    clearKeys();
    expect(pushKeysProblem()).toMatch(/not set up/);
    const err = vi.spyOn(logger, 'error').mockImplementation(() => logger);
    logPushKeysProblemOnce();
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('the key tag is 12 hex characters of the public key, and follows a key change', () => {
    expect(keyTagOf(PUBLIC)).toMatch(/^[0-9a-f]{12}$/);
    expect(currentKeyTag()).toBe(keyTagOf(PUBLIC));
    setKeys(`B${'r'.repeat(86)}`, PRIVATE, SUBJECT);
    expect(currentKeyTag()).not.toBe(keyTagOf(PUBLIC));
    setKeys('wrong', PRIVATE, SUBJECT);
    expect(currentKeyTag()).toBeNull();
  });
});

describe('devices signed up with an old key', () => {
  beforeEach(() => {
    p.alert.findFirst.mockResolvedValue(null);
    p.alert.create.mockResolvedValue({});
  });

  it('at boot: devices tagged with another key go, untagged ones stay, each owner gets one bell', async () => {
    p.pushSubscription.findMany.mockResolvedValue([
      { id: 'd1', organizationId: 'org-1', userId: 'priya' },
      { id: 'd2', organizationId: 'org-1', userId: 'priya' },
      { id: 'd3', organizationId: 'org-1', userId: 'ravi' },
    ]);
    expect(await removeDevicesWithOldKey()).toEqual({ removed: 3, people: 2 });
    // Tagged, and not with the current key — a null tag is left alone.
    expect(p.pushSubscription.findMany.mock.calls[0][0].where).toEqual({ keyTag: { not: null }, NOT: { keyTag: currentKeyTag() } });
    expect(p.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['d1', 'd2', 'd3'] } } });
    expect(p.alert.create).toHaveBeenCalledTimes(2);
    expect(p.alert.create.mock.calls[0][0].data).toMatchObject({
      rule: 'PUSH_TURN_ON_AGAIN',
      entityType: 'PushDevices',
      entityId: 'priya',
      message: 'Turn phone notifications on again — Profile → Phone notifications.',
    });
  });

  it('one bell per person: not a second while the first is open', async () => {
    p.pushSubscription.findMany.mockResolvedValue([{ id: 'd1', organizationId: 'org-1', userId: 'priya' }]);
    p.alert.findFirst.mockResolvedValue({ id: 'already' });
    await removeDevicesWithOldKey();
    expect(p.alert.create).not.toHaveBeenCalled();
  });

  it('without working keys, nothing is removed', async () => {
    setKeys('wrong', PRIVATE, SUBJECT);
    expect(await removeDevicesWithOldKey()).toEqual({ removed: 0, people: 0 });
    expect(p.pushSubscription.findMany).not.toHaveBeenCalled();
  });
});

describe('the worker and a refused device', () => {
  const now = new Date('2026-11-30T06:00:00Z');
  const row = { id: 'o1', organizationId: 'org-1', userId: 'priya', kind: 'TASKS', title: 't', body: 'b', url: '/', dueAt: now, createdAt: now, attempts: 0, organization: { pushEnabled: true } };
  beforeEach(() => {
    p.pushOutbox.findMany.mockResolvedValue([row]);
    p.pushOutbox.count.mockResolvedValue(0);
    p.pushSubscription.findUnique.mockImplementation(async ({ where }: any) => ({ organizationId: 'org-1', userId: 'priya', id: where.id }));
    p.alert.findFirst.mockResolvedValue(null);
    p.alert.create.mockResolvedValue({});
  });

  it.each([401, 403])('a %i (no longer this server’s key) removes the device and asks its owner once', async (status) => {
    p.pushSubscription.findMany.mockResolvedValue([{ id: 'd1', endpoint: 'https://push.example/1', p256dh: 'k', auth: 'a', keyTag: null }]);
    const deliver = vi.fn(async () => {
      throw Object.assign(new Error('Forbidden'), { statusCode: status });
    });
    await runPushWorker(now, deliver);
    expect(p.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 'd1' } });
    expect(p.alert.create.mock.calls[0][0].data).toMatchObject({ rule: 'PUSH_TURN_ON_AGAIN', entityId: 'priya' });
    expect(p.pushOutbox.update).toHaveBeenCalledWith({ where: { id: 'o1' }, data: { sentAt: now, attempts: 1, lastError: 'No devices' } });
  });

  it('a 410 removes the device without a bell — it is gone, not on an old key', async () => {
    p.pushSubscription.findMany.mockResolvedValue([{ id: 'd1', endpoint: 'https://push.example/1', p256dh: 'k', auth: 'a', keyTag: null }]);
    await runPushWorker(now, vi.fn(async () => {
      throw Object.assign(new Error('Gone'), { statusCode: 410 });
    }));
    expect(p.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 'd1' } });
    expect(p.alert.create).not.toHaveBeenCalled();
  });

  it('a send that works gives an untagged device the current key’s tag', async () => {
    p.pushSubscription.findMany.mockResolvedValue([{ id: 'd1', endpoint: 'https://push.example/1', p256dh: 'k', auth: 'a', keyTag: null }]);
    await runPushWorker(now, vi.fn(async () => undefined));
    expect(p.pushSubscription.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1' },
      data: { lastUsedAt: now, failedCount: 0, keyTag: currentKeyTag() },
    });
  });
});

describe('subscribing', () => {
  const auth = `Bearer ${signJwt({ userId: 'priya', organizationId: 'org-1', email: 'p@x', preset: RolePreset.EMPLOYEE, permissions: ['work.own'] } as never)}`;
  beforeEach(() => {
    p.user.findUnique.mockResolvedValue({ id: 'priya', organizationId: 'org-1', preset: RolePreset.EMPLOYEE, permissions: ['work.own'], active: true, sessionsValidFrom: null });
    p.organization.findUnique.mockResolvedValue({ pushEnabled: true });
    p.pushSubscription.upsert.mockResolvedValue({ id: 'd1' });
    p.pushSubscription.findMany.mockResolvedValue([{ id: 'd1' }]);
    p.alert.updateMany.mockResolvedValue({ count: 1 });
  });

  it('records the key the device was made with, and closes "turn on again"', async () => {
    const res = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', auth)
      .send({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'k', auth: 'a' } });
    expect(res.status).toBe(201);
    const call = p.pushSubscription.upsert.mock.calls[0][0];
    expect(call.create.keyTag).toBe(currentKeyTag());
    expect(call.update.keyTag).toBe(currentKeyTag());
    expect(p.alert.updateMany.mock.calls[0][0].where).toMatchObject({ rule: 'PUSH_TURN_ON_AGAIN', entityId: 'priya', resolvedAt: null });
  });
});

describe('Setup → Notifications', () => {
  const as = (preset: RolePreset) =>
    `Bearer ${signJwt({ userId: 'u1', organizationId: 'org-1', email: 'u@x', preset, permissions: [] } as never)}`;
  beforeEach(() => {
    p.organization.findUnique.mockResolvedValue({ pushEnabled: true });
    p.pushSubscription.count.mockResolvedValue(5);
    p.pushSubscription.groupBy.mockResolvedValue([{ userId: 'a' }, { userId: 'b' }, { userId: 'c' }]);
    p.user.count.mockResolvedValue(14);
    p.pushOutbox.findMany.mockResolvedValue([
      { sentAt: new Date(), lastError: null },
      { sentAt: new Date(), lastError: null },
      { sentAt: null, lastError: null },
      { sentAt: new Date(), lastError: 'No devices' },
      { sentAt: new Date(), lastError: 'Gave up: 403 Received unexpected response code https://web.push.apple.com/QOabcdefghijklmnopqrstuvwxyz0123' },
      { sentAt: new Date(), lastError: 'Gave up: 403 Received unexpected response code https://web.push.apple.com/QOzyxwvutsrqponmlkjihgfedcba9876' },
      { sentAt: null, lastError: '500 Internal Server Error' },
    ]);
  });

  it('counts the week, and shows the errors without addresses or tokens', async () => {
    const h = await pushHealth('org-1');
    expect(h.keys).toEqual({ ok: true, missing: false, problem: null });
    expect(h.phones).toEqual({ devices: 5, peopleWithDevice: 3, activePeople: 14 });
    expect(h.lastDays).toMatchObject({ queued: 7, sent: 2, failed: 2, waiting: 2, notSent: 1 });
    expect(h.lastDays.topErrors[0]).toEqual({ message: '403 Received unexpected response code …', count: 2 });
    expect(JSON.stringify(h)).not.toContain('apple.com');
    expect(cleanPushError('x'.repeat(200)).length).toBeLessThanOrEqual(80);
  });

  it('shows the key problem', async () => {
    setKeys('mailto: <admin@studio.in>', PUBLIC, PRIVATE);
    const h = await pushHealth('org-1');
    expect(h.keys.ok).toBe(false);
    expect(h.keys.problem).toMatch(/VAPID_SUBJECT must look like mailto:you@company.com/);
  });

  it('is Management’s only', async () => {
    const mgmt = { id: 'u1', organizationId: 'org-1', preset: RolePreset.MANAGEMENT, permissions: [], active: true, sessionsValidFrom: null };
    p.user.findUnique.mockResolvedValue(mgmt);
    expect((await request(app).get('/api/push/health').set('Authorization', as(RolePreset.MANAGEMENT))).status).toBe(200);
    p.user.findUnique.mockResolvedValue({ ...mgmt, preset: RolePreset.HEAD });
    expect((await request(app).get('/api/push/health').set('Authorization', as(RolePreset.HEAD))).status).toBe(403);
  });
});
