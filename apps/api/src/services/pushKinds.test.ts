import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { forgetWorkCalendar } from '../utils/workCalendar.js';
import { DEFAULT_PREFERENCES, PREF_FIELD, pushNewAlerts, pushTaskFinished, queuePushFor } from './push.js';
import { queueTimedPushes, timeWords, yourDayLine } from './pushScheduled.js';

vi.mock('../routes/notifications.js', async (original) => ({
  ...(await original<typeof import('../routes/notifications.js')>()),
  // The bell's own rule is notifications.ts's business; here every alert is seen.
  alertClausesFor: vi.fn(async () => [{ rule: { in: ['INVOICE_AGING_60', 'TASK_OVERDUE'] } }]),
}));

/**
 * Notifications Plan 1, Parts B and C: "Your day", due soon and overdue,
 * finished → whoever gave it, important alerts for Management — each behind
 * its own switch.
 */

const p = prisma as any;
const ORG = 'org-1';
const ist = (s: string) => new Date(`${s}+05:30`);
const ORG_ROW = {
  id: ORG,
  pushEnabled: true,
  timezone: 'Asia/Kolkata',
  workingHoursStart: '10:00',
  workingHoursEnd: '19:00',
  workingDays: [1, 2, 3, 4, 5, 6],
  holidays: [],
};
const queued = () => p.pushOutbox.createMany.mock.calls.flatMap((c: any[]) => c[0].data);

beforeAll(() => {
  process.env.VAPID_PUBLIC_KEY = `B${'p'.repeat(86)}`;
  process.env.VAPID_PRIVATE_KEY = 'q'.repeat(43);
  process.env.VAPID_SUBJECT = 'mailto:admin@studio.in';
});
afterAll(() => {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
});
beforeEach(() => {
  forgetWorkCalendar(ORG);
  p.organization.findUnique.mockResolvedValue(ORG_ROW);
  p.organization.findMany.mockResolvedValue([{ id: ORG, timezone: 'Asia/Kolkata' }]);
  p.pushOutbox.createMany.mockImplementation(async ({ data }: { data: unknown[] }) => ({ count: data.length }));
  // Whoever is asked about is active, has a phone, and has never touched a switch.
  p.user.findMany.mockImplementation(async ({ where }: any) =>
    (where.id?.in ?? []).map((id: string) => ({ id, notificationPreference: null })),
  );
});

// ── Your day ────────────────────────────────────────────────────────────────

describe('"Your day"', () => {
  it('says what is due, what is late and the first things booked', () => {
    expect(yourDayLine({ dueToday: 4, overdue: 2, events: [{ title: 'Acme shoot', time: '15:00' }] })).toBe(
      '4 due today · 2 overdue · 3:00 pm Acme shoot',
    );
    expect(yourDayLine({ dueToday: 1, overdue: 0, events: [{ title: 'Off-site', time: null }, { title: 'A', time: '09:30' }, { title: 'B', time: '11:00' }] })).toBe(
      '1 due today · Off-site · 9:30 am A · +1 more',
    );
    expect(timeWords('12:05')).toBe('12:05 pm');
    expect(timeWords('00:15')).toBe('12:15 am');
  });

  it('nothing to say: no push', () => {
    expect(yourDayLine({ dueToday: 0, overdue: 0, events: [] })).toBeNull();
  });

  describe('at the start of the working day', () => {
    beforeEach(() => {
      p.user.findMany.mockImplementation(async ({ where }: any) =>
        where.pushOutbox ? [{ id: 'priya' }, { id: 'ravi' }] : (where.id?.in ?? []).map((id: string) => ({ id, notificationPreference: null })),
      );
      // Priya has work; Ravi has nothing at all.
      p.taskAssignee.groupBy.mockImplementation(async ({ where }: any) =>
        where.task.dueDate instanceof Date ? [{ userId: 'priya', _count: { _all: 4 } }] : [{ userId: 'priya', _count: { _all: 2 } }],
      );
      p.calendarEventAttendee.findMany.mockResolvedValue([
        { userId: 'priya', event: { title: 'Acme shoot', startsAt: ist('2026-12-01T15:00:00'), allDay: false } },
      ]);
      p.task.findMany.mockResolvedValue([]);
    });

    it('once, at 10:00 on a working day, to Priya — and not to Ravi, who has nothing', async () => {
      const tally = await queueTimedPushes(ist('2026-12-01T10:00:00'));
      expect(tally.yourDay).toBe(1);
      expect(queued()).toEqual([
        expect.objectContaining({
          userId: 'priya',
          kind: 'YOUR_DAY',
          sourceKey: 'day:2026-12-01',
          title: 'Your day',
          body: '4 due today · 2 overdue · 3:00 pm Acme shoot',
          url: '/my-work',
        }),
      ]);
      // Somebody already sent theirs today is not asked again.
      expect(p.user.findMany.mock.calls[0][0].where.pushOutbox).toEqual({ none: { sourceKey: 'day:2026-12-01' } });
    });

    it('not before the start, not after its first hour, and not on a Sunday', async () => {
      for (const at of ['2026-12-01T09:59:00', '2026-12-01T11:00:00', '2026-12-06T10:00:00']) {
        await queueTimedPushes(ist(at));
      }
      expect(p.pushOutbox.createMany).not.toHaveBeenCalled();
    });
  });
});

// ── Due soon / overdue ──────────────────────────────────────────────────────

describe('due soon and overdue', () => {
  const task = (over: Record<string, unknown> = {}) => ({
    id: 't1',
    title: 'Banner sizes',
    dueDate: new Date('2026-12-01T00:00:00Z'),
    dueTime: '15:00',
    assignees: [{ userId: 'priya' }],
    ...over,
  });
  beforeEach(() => {
    // Nobody due a "Your day" in these tests.
    p.user.findMany.mockImplementation(async ({ where }: any) =>
      where.pushOutbox ? [] : (where.id?.in ?? []).map((id: string) => ({ id, notificationPreference: null })),
    );
    p.task.findMany.mockResolvedValue([task()]);
  });

  it('a 3:00 pm task pushes at 1:00 pm — not at 12:59', async () => {
    await queueTimedPushes(ist('2026-12-01T12:59:00'));
    expect(p.pushOutbox.createMany).not.toHaveBeenCalled();
    await queueTimedPushes(ist('2026-12-01T13:00:00'));
    expect(queued()[0]).toMatchObject({ kind: 'DUE_SOON', sourceKey: 'due:t1:2026-12-01T15:00:soon', title: 'Due at 3:00 pm', body: 'Banner sizes', userId: 'priya' });
  });

  it('once more if it is still open after 3:00 pm', async () => {
    await queueTimedPushes(ist('2026-12-01T15:01:00'));
    expect(queued()[0]).toMatchObject({ kind: 'DUE_SOON', sourceKey: 'due:t1:2026-12-01T15:00:over', title: 'Overdue: Banner sizes', body: 'Was due 3:00 pm' });
  });

  it('moved to tomorrow: a fresh reminder, under a different key', async () => {
    p.task.findMany.mockResolvedValue([task({ dueDate: new Date('2026-12-02T00:00:00Z') })]);
    await queueTimedPushes(ist('2026-12-02T13:00:00'));
    expect(queued()[0].sourceKey).toBe('due:t1:2026-12-02T15:00:soon');
  });

  it('two hours before is outside working hours: no due-soon push ("Your day" covers it)', async () => {
    p.task.findMany.mockResolvedValue([task({ dueTime: '11:00' })]);
    await queueTimedPushes(ist('2026-12-01T09:30:00'));
    expect(p.pushOutbox.createMany).not.toHaveBeenCalled();
  });

  it('only open, timed tasks due today or yesterday are looked at', async () => {
    await queueTimedPushes(ist('2026-12-01T13:00:00'));
    expect(p.task.findMany.mock.calls[0][0].where).toMatchObject({
      status: { in: ['TODO', 'IN_PROGRESS'] },
      dueTime: { not: null },
      dueDate: { in: [new Date('2026-11-30T00:00:00Z'), new Date('2026-12-01T00:00:00Z')] },
    });
  });
});

// ── Finished → whoever gave it ──────────────────────────────────────────────

describe('a task finished', () => {
  const now = ist('2026-12-01T12:00:00');
  const priya = { userId: 'priya', organizationId: ORG, name: 'Priya' };
  const t = (over: Record<string, unknown> = {}) => ({
    id: 't1',
    title: 'Banner sizes',
    assignedById: 'boss',
    createdById: 'typist',
    workId: null,
    notes: null,
    repeatId: null,
    createdAt: new Date('2026-11-20'),
    ...over,
  });

  it('tells whoever handed it over: "Priya finished Banner sizes"', async () => {
    expect(await pushTaskFinished(priya, t(), now)).toBe(1);
    expect(queued()[0]).toMatchObject({ userId: 'boss', kind: 'FINISHED', title: 'Task finished', body: 'Priya finished Banner sizes', url: '/my-work?task=t1' });
  });

  it('or, with nobody named, whoever typed it in', async () => {
    await pushTaskFinished(priya, t({ assignedById: null }), now);
    expect(queued()[0].userId).toBe('typist');
  });

  it('never when they finished it themselves', async () => {
    expect(await pushTaskFinished(priya, t({ assignedById: 'priya' }), now)).toBe(0);
  });

  it('not for the scanner’s follow-ups, or a repeat’s later copies', async () => {
    expect(await pushTaskFinished(priya, t({ workId: 'proposal_followup:p1' }), now)).toBe(0);
    p.task.count.mockResolvedValue(3);
    expect(await pushTaskFinished(priya, t({ repeatId: 'rep-1' }), now)).toBe(0);
    // The first task of a series is somebody's own work: it pushes.
    p.task.count.mockResolvedValue(0);
    expect(await pushTaskFinished(priya, t({ repeatId: 'rep-1' }), now)).toBe(1);
  });

  it('through the status route — the one the drawer, Zen and the API all use', async () => {
    const auth = `Bearer ${signJwt({ userId: 'priya', organizationId: ORG, email: 'p@x', preset: RolePreset.EMPLOYEE, permissions: ['work.own'] } as never)}`;
    p.user.findUnique.mockResolvedValue({ id: 'priya', organizationId: ORG, name: 'Priya', preset: RolePreset.EMPLOYEE, permissions: ['work.own'], active: true, sessionsValidFrom: null });
    p.task.findFirst.mockResolvedValue({ ...t(), organizationId: ORG, status: 'IN_PROGRESS', completedAt: null, reopenCount: 0, waitingSince: null, waitingTotalMinutes: 0 });
    p.task.update.mockImplementation(async ({ data }: any) => ({ id: 't1', ...data }));
    p.activity.create.mockResolvedValue({});
    const res = await request(app).patch('/api/tasks/t1/status').set('Authorization', auth).send({ status: 'DONE' });
    expect(res.status).toBe(200);
    expect(queued()[0]).toMatchObject({ userId: 'boss', kind: 'FINISHED' });
    expect(queued()[0].sourceKey).toMatch(/^task:t1:done:/);
  });
});

// ── Important alerts ────────────────────────────────────────────────────────

describe('important (HIGH) alerts', () => {
  const people = [
    { id: 'akmal', email: 'a@x', name: 'Akmal', preset: RolePreset.MANAGEMENT, permissions: [], notificationPreference: null },
    { id: 'off', email: 'o@x', name: 'Off', preset: RolePreset.MANAGEMENT, permissions: [], notificationPreference: { pushImportant: false } },
    { id: 'emp', email: 'e@x', name: 'Emp', preset: RolePreset.EMPLOYEE, permissions: [], notificationPreference: { pushBell: true } },
  ];
  beforeEach(() => {
    p.user.findMany.mockImplementation(async ({ where }: any) =>
      where.OR ? people : (where.id?.in ?? []).map((id: string) => ({ id, notificationPreference: people.find((x) => x.id === id)?.notificationPreference ?? null })),
    );
    p.alert.findMany.mockImplementation(async ({ where }: any) => {
      const all = [
        { id: 'a-high', rule: 'INVOICE_AGING_60', message: 'Invoice 60 days overdue', entityType: 'Invoice', entityId: 'i1', severity: 'HIGH' },
        { id: 'a-med', rule: 'TASK_OVERDUE', message: 'Task overdue', entityType: 'Task', entityId: 't1', severity: 'MED' },
      ];
      return where.severity ? all.filter((a) => a.severity === where.severity) : all;
    });
  });

  it('push to Management with the switch on (on by default) — and to nobody else unless they want everything', async () => {
    await pushNewAlerts(ORG, ['a-high', 'a-med']);
    const rows = queued();
    // Akmal: the HIGH one, as important. Not the MED one (he does not want everything).
    expect(rows.filter((r: any) => r.userId === 'akmal')).toEqual([expect.objectContaining({ kind: 'IMPORTANT', sourceKey: 'alert:a-high' })]);
    // Switched off: nothing.
    expect(rows.some((r: any) => r.userId === 'off')).toBe(false);
    // An employee with "everything in my bell" gets everything — as bell pushes.
    expect(rows.filter((r: any) => r.userId === 'emp').map((r: any) => r.kind)).toEqual(['BELL', 'BELL']);
  });
});

// ── One switch per kind ─────────────────────────────────────────────────────

describe('each switch turns its kind off', () => {
  const at = ist('2026-12-01T12:00:00');
  it.each(Object.entries(PREF_FIELD))('%s answers to %s', async (kind, field) => {
    p.user.findMany.mockResolvedValue([{ id: 'priya', notificationPreference: { ...DEFAULT_PREFERENCES, [field]: false } }]);
    expect(await queuePushFor(ORG, ['priya'], null, kind as never, `k:${kind}`, 't', 'b', '/', { now: at })).toBe(0);
    p.user.findMany.mockResolvedValue([{ id: 'priya', notificationPreference: { ...DEFAULT_PREFERENCES, [field]: true } }]);
    expect(await queuePushFor(ORG, ['priya'], null, kind as never, `k:${kind}`, 't', 'b', '/', { now: at })).toBe(1);
  });

  it('the new ones are on by default; "everything in my bell" stays off', () => {
    expect(DEFAULT_PREFERENCES).toMatchObject({ pushYourDay: true, pushDueSoon: true, pushFinished: true, pushImportant: true, pushBell: false });
  });

  it('Profile reads and sets every switch', async () => {
    const auth = `Bearer ${signJwt({ userId: 'priya', organizationId: ORG, email: 'p@x', preset: RolePreset.EMPLOYEE, permissions: ['work.own'] } as never)}`;
    p.user.findUnique.mockResolvedValue({ id: 'priya', organizationId: ORG, preset: RolePreset.EMPLOYEE, permissions: ['work.own'], active: true, sessionsValidFrom: null });
    p.notificationPreference.findUnique.mockResolvedValue(null);
    const got = await request(app).get('/api/push/preferences').set('Authorization', auth);
    expect(got.body.preferences).toEqual(DEFAULT_PREFERENCES);
    p.notificationPreference.upsert.mockImplementation(async ({ update }: any) => ({ ...DEFAULT_PREFERENCES, ...update }));
    const put = await request(app).put('/api/push/preferences').set('Authorization', auth).send({ pushYourDay: false, pushDueSoon: false });
    expect(put.status).toBe(200);
    expect(put.body.preferences).toMatchObject({ pushYourDay: false, pushDueSoon: false, pushFinished: true });
  });
});
