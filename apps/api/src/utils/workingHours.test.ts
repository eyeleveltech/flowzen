import { describe, it, expect } from 'vitest';
import { calculateWorkingMinutes, formatWorkingMinutes } from './workingHours.js';

/**
 * The agency clock: Mon–Sat, 10:00–19:00 IST, 540 minutes in a full day.
 *
 * Times below are written in UTC, so subtract 5h30m from the IST wall clock:
 * 10:00 IST = 04:30Z, 19:00 IST = 13:30Z.
 */
describe('calculateWorkingMinutes', () => {
  it('counts a part of one working day', () => {
    // Mon 10:00 → 13:00 IST = 3h
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-24T07:30:00Z');
    expect(r.totalMinutes).toBe(180);
    expect(r.formatted).toBe('3h');
  });

  it('counts a full working day as 540 minutes', () => {
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-24T13:30:00Z');
    expect(r.totalMinutes).toBe(540);
  });

  it('ignores time outside working hours', () => {
    // Assigned 08:00 IST (before open), completed 21:00 IST (after close).
    const r = calculateWorkingMinutes('2026-08-24T02:30:00Z', '2026-08-24T15:30:00Z');
    expect(r.totalMinutes).toBe(540);
  });

  it('skips Sunday', () => {
    // Sat 2026-08-29 10:00 IST → Mon 2026-08-31 10:00 IST.
    // Saturday 540 + Sunday 0 + Monday 0 (ends exactly at open) = 540.
    const r = calculateWorkingMinutes('2026-08-29T04:30:00Z', '2026-08-31T04:30:00Z');
    expect(r.totalMinutes).toBe(540);
  });

  it('deducts waiting time', () => {
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-24T07:30:00Z', 60);
    expect(r.totalMinutes).toBe(120);
  });

  it('never returns a negative total', () => {
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-24T07:30:00Z', 99999);
    expect(r.totalMinutes).toBe(0);
  });

  it('returns zero when the clock has not started', () => {
    expect(calculateWorkingMinutes('2026-08-24T07:30:00Z', '2026-08-24T04:30:00Z').totalMinutes).toBe(0);
    expect(calculateWorkingMinutes('nonsense', '2026-08-24T04:30:00Z').totalMinutes).toBe(0);
  });

  // ── Regression: the loop used to never terminate ──────────────────────────
  //
  // The day cursor compared year/month/date as three independent OR'd
  // conditions. Once it rolled into the next month, `date <= target.date`
  // was true again, so the loop spun forever and pinned the event loop —
  // taking the whole API down on any request that priced a task's clock.

  it('terminates when start and end fall on the last day of a month', () => {
    const r = calculateWorkingMinutes('2026-08-31T04:30:00Z', '2026-08-31T09:30:00Z');
    expect(r.totalMinutes).toBe(300);
  });

  it('terminates for a task open across a month end', () => {
    // Mon 2026-08-24 10:00 IST → Mon 2026-08-31 10:00 IST.
    // Six working days (Mon–Sat) at 540, Sunday skipped, Monday ends at open.
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-31T04:30:00Z');
    expect(r.totalMinutes).toBe(6 * 540);
  });

  it('terminates for a clock left running for a year', () => {
    const r = calculateWorkingMinutes('2025-08-31T04:30:00Z', '2026-08-31T09:30:00Z');
    expect(r.totalMinutes).toBeGreaterThan(0);
    expect(Number.isFinite(r.totalMinutes)).toBe(true);
  });

  it('terminates for every start/end day pairing in a month', () => {
    // Brute force: the old bug only showed up for particular day pairings,
    // which is why it survived to production. Cover all of them.
    for (let startDay = 1; startDay <= 28; startDay++) {
      for (let endDay = startDay; endDay <= 28; endDay++) {
        const from = `2026-08-${String(startDay).padStart(2, '0')}T04:30:00Z`;
        const to = `2026-09-${String(endDay).padStart(2, '0')}T09:30:00Z`;
        expect(Number.isFinite(calculateWorkingMinutes(from, to).totalMinutes)).toBe(true);
      }
    }
  });
});

describe('elapsed time reads in days and hours only', () => {
  it('a day is a working day, and minutes are left off', () => {
    expect(formatWorkingMinutes(600)).toBe('1d 1h');
    expect(formatWorkingMinutes(1080)).toBe('2d');
    expect(formatWorkingMinutes(270)).toBe('4h');
    expect(formatWorkingMinutes(59)).toBe('<1h');
    expect(formatWorkingMinutes(0)).toBe('0h');
    // A studio with an 8-hour day counts its own days.
    expect(formatWorkingMinutes(600, 480)).toBe('1d 2h');
  });

  it('a task open from Monday 10:00 to Wednesday 12:00 reads 2d 2h', () => {
    // 9h Monday + 9h Tuesday + 2h Wednesday = 20 working hours = 2 days of 9h, and 2h.
    const r = calculateWorkingMinutes('2026-08-24T04:30:00Z', '2026-08-26T06:30:00Z');
    expect(r.totalMinutes).toBe(1200);
    expect(r.formatted).toBe('2d 2h');
  });
});

describe('taskWorkingTime — every hold comes off, the open one too', async () => {
  const { taskWorkingTime, heldMinutesOn, DEFAULT_WORK_CALENDAR } = await import('./workCalendar.js');
  const cal = DEFAULT_WORK_CALENDAR;

  it('a hold is measured in working minutes, so a weekend does not wipe the clock', () => {
    // Sat 29 Aug 18:00 IST → Mon 31 Aug 11:00 IST: 60 + 60 working minutes.
    expect(heldMinutesOn(cal, '2026-08-29T12:30:00Z', '2026-08-31T05:30:00Z')).toBe(120);
    expect(heldMinutesOn(cal, null, '2026-08-31T05:30:00Z')).toBe(0);
  });

  it('a task still on hold stops ageing while it waits', () => {
    // Assigned Mon 10:00, on hold since Mon 13:00; it is now Tue 19:00 → 3h of work, not 18h.
    const t = { assignedAt: '2026-08-24T04:30:00Z', completedAt: null, waitingTotalMinutes: 0, waitingSince: '2026-08-24T07:30:00Z' };
    expect(taskWorkingTime(cal, t, new Date('2026-08-25T13:30:00Z')).totalMinutes).toBe(180);
  });

  it('closed holds are still taken off a finished task', () => {
    const t = { assignedAt: '2026-08-24T04:30:00Z', completedAt: '2026-08-24T13:30:00Z', waitingTotalMinutes: 60, waitingSince: null };
    expect(taskWorkingTime(cal, t).totalMinutes).toBe(480);
  });
});
