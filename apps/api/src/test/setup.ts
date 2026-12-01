/**
 * A secret for the tests, set before anything imports the auth middleware.
 *
 * `utils/jwt.ts` refuses to load with a well-known placeholder — deliberately —
 * and nothing in a unit test loads `.env`. Whether a test file passed therefore
 * depended on whether something earlier in ITS import chain happened to pull in
 * a module that loaded the environment first, which is not a property a test
 * suite should have.
 */
process.env.JWT_SECRET ||= 'unit-tests-do-not-sign-anything-real';

import { vi, beforeEach } from 'vitest';
import { mockDeep, mockReset } from 'vitest-mock-extended';
import { PrismaClient } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { forgetAllCaches } from '../utils/ttlCache.js';

// Mock the Prisma Client instance
vi.mock('../lib/prisma.js', () => ({
  prisma: mockDeep<PrismaClient>(),
}));

beforeEach(() => {
  // Reset the mock before every test to ensure isolated state
  mockReset(prisma);
  // And the in-memory caches (Perf Plan 2), so one test's answer never reaches the next.
  forgetAllCaches();
  /*
   * Nobody is on any calendar event unless a test says so. Every bell and
   * digest asks this (the event alerts' audience is the event's people), and
   * an unmocked findMany answers undefined — which would fail every existing
   * bell test for a table none of them is about.
   */
  (prisma.calendarEventAttendee.findMany as any).mockResolvedValue([]);
  /*
   * No departments unless a test says so. GET /config lists their names for
   * old readers, the team screen and the brief group by them — and every test
   * that touches those would otherwise fail on a table it is not about.
   */
  (prisma.department.findMany as any).mockResolvedValue([]);
  /*
   * No internal projects unless a test says so. The bell asks which ones a
   * person owns (their past-target reminder) and the scanner looks for ones
   * past their date — tables most bell and scanner tests are not about.
   */
  (prisma.internalProject.findMany as any).mockResolvedValue([]);
  /*
   * No owned retainers and no deliverables unless a test says so (retainer
   * health plan): the bell asks which retainers a person owns (the 25th
   * health nudge), and every new month copies the retainer's promise.
   */
  (prisma.retainer.findMany as any).mockResolvedValue([]);
  (prisma.retainerDeliverable.findMany as any).mockResolvedValue([]);
  (prisma.monthCardDeliverable.createMany as any).mockResolvedValue({ count: 0 });
  /*
   * No small items and nobody holding any unless a test says so (small items
   * and scan plan): the scanner asks for low stock, My kit and the offboarding
   * check ask what a person holds — tables those tests are not about.
   */
  (prisma.stockItem.findMany as any).mockResolvedValue([]);
  /*
   * Nobody works in a second department unless a test says so (Departments
   * Plan 5): a task's department and the team list read these, and tests
   * written before then never set them up.
   */
  (prisma.userDepartment.findMany as any).mockResolvedValue([]);
  (prisma.stockHolding.findMany as any).mockResolvedValue([]);
});
