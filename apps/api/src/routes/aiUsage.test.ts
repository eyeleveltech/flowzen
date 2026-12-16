import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { AiFeature, RolePreset } from '@prisma/client';
import { aiUsageReport, checkZenLimit, monthIn, recordAiUsage, ZenLimitReached } from '../services/aiUsage.js';

/**
 * What the AI costs, and who it costs for.
 *
 * Every request to a model adds to a running total per person, month, feature
 * and model; Management reads it on Settings → Usage → AI; and an optional
 * monthly limit stops a person's Zen questions, never Management's.
 */

const p = prisma as any;

const HEAD = {
  id: 'usr-head',
  preset: RolePreset.HEAD as RolePreset,
  permissions: ['work.own', 'work.team', 'work.all', 'money.status', 'cost.enter', 'asset.manage'],
};
const BOSS = { id: 'usr-boss', preset: RolePreset.MANAGEMENT as RolePreset, permissions: [] as string[] };
const PEOPLE = [HEAD, BOSS];

const auth = (who: typeof HEAD) =>
  [
    'Authorization',
    `Bearer ${signJwt({ userId: who.id, organizationId: 'org-1', email: 'x@eyelevel.local', preset: who.preset, permissions: [...who.permissions] } as never)}`,
  ] as const;

const ORG = {
  id: 'org-1',
  name: 'EyeLevel Growth Studio',
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  aiProvider: 'GEMINI',
  aiApiKey: 'AIza-test',
  aiModel: 'gemini-2.5-flash',
  aiBaseUrl: null,
  zenMonthlyQuestionLimit: null as number | null,
  aiPriceInputPerMillion: null as number | null,
  aiPriceOutputPerMillion: null as number | null,
};

/** The model's replies in order, each with a token count. */
const scripted = (...replies: unknown[][]) => {
  let n = 0;
  const fetchMock = vi.fn(async () => {
    const parts = replies[Math.min(n, replies.length - 1)];
    n += 1;
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

beforeEach(() => {
  p.user.findUnique.mockImplementation(async ({ where }: any) => {
    const who = PEOPLE.find((x) => x.id === where.id);
    return who
      ? { id: who.id, organizationId: 'org-1', name: who === HEAD ? 'Ramya' : 'Akmal', email: 'x@eyelevel.local', preset: who.preset, permissions: [...who.permissions], active: true, sessionsValidFrom: null }
      : null;
  });
  p.organization.findUnique.mockResolvedValue({ ...ORG });
  p.organization.findFirst.mockResolvedValue({ ...ORG });
  p.activity.create.mockResolvedValue({});
  p.zenConversation.create.mockResolvedValue({ id: 'zen-1' });
  p.zenConversation.findFirst.mockResolvedValue(null);
  p.zenConversation.update.mockResolvedValue({ id: 'zen-1' });
  p.zenMessage.create.mockResolvedValue({ id: 'msg-1' });
  p.zenMessage.count.mockResolvedValue(2);
  p.zenMemory.findMany.mockResolvedValue([]);
  p.monthCard.findMany.mockResolvedValue([]);
  p.company.findMany.mockResolvedValue([]);
  p.user.findMany.mockResolvedValue([]);
  p.task.findMany.mockResolvedValue([]);
  p.project.findMany.mockResolvedValue([]);
  p.department.findMany.mockResolvedValue([]);
  p.aiUsageMonth.updateMany.mockResolvedValue({ count: 0 });
  p.aiUsageMonth.create.mockResolvedValue({});
  p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 0 } });
});
afterEach(() => vi.unstubAllGlobals());

describe('recording', () => {
  it('counts the month in the studio’s own time zone', () => {
    // 20:00 UTC on 30 November is 01:30 on 1 December in Chennai.
    expect(monthIn('Asia/Kolkata', new Date('2026-11-30T20:00:00Z'))).toBe('2026-12');
  });

  it('adds to the row it finds', async () => {
    p.aiUsageMonth.updateMany.mockResolvedValue({ count: 1 });
    await recordAiUsage({
      organizationId: 'org-1',
      userId: 'usr-head',
      feature: AiFeature.ZEN,
      model: 'gemini-2.5-flash',
      timezone: 'Asia/Kolkata',
      usage: { input: 100, output: 20, cacheRead: 900, cacheCreation: 0 },
      question: true,
      now: new Date('2026-12-10T06:00:00Z'),
    });
    const call = p.aiUsageMonth.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ organizationId: 'org-1', userId: 'usr-head', month: '2026-12', feature: 'ZEN', model: 'gemini-2.5-flash' });
    expect(call.data).toEqual({
      questions: { increment: 1 },
      requests: { increment: 1 },
      inputTokens: { increment: 100 },
      outputTokens: { increment: 20 },
      cacheReadTokens: { increment: 900 },
      cacheWriteTokens: { increment: 0 },
    });
    expect(p.aiUsageMonth.create).not.toHaveBeenCalled();
  });

  it('makes the row when there is none', async () => {
    await recordAiUsage({ organizationId: 'org-1', userId: null, feature: AiFeature.BRIEF_SUMMARY, model: 'm', timezone: 'Asia/Kolkata' });
    expect(p.aiUsageMonth.create.mock.calls[0][0].data).toMatchObject({ userId: null, feature: 'BRIEF_SUMMARY', requests: 1, questions: 0 });
  });

  it('never fails the answer when the count cannot be saved', async () => {
    p.aiUsageMonth.updateMany.mockRejectedValue(new Error('database away'));
    await expect(
      recordAiUsage({ organizationId: 'org-1', userId: 'u', feature: AiFeature.ZEN, model: 'm', timezone: 'Asia/Kolkata' }),
    ).resolves.toBeUndefined();
  });

  it('a Zen question that takes two requests counts once, and both requests’ tokens', async () => {
    scripted([{ functionCall: { name: 'getTasks', args: {} } }], [{ text: 'Nothing is late.' }]);
    const res = await request(app).post('/api/assistant/ask').set(...auth(BOSS)).send({ question: 'what is late' });
    expect(res.status).toBe(200);
    const writes = p.aiUsageMonth.updateMany.mock.calls.map((c: any) => c[0]);
    expect(writes).toHaveLength(2);
    expect(writes.map((w: any) => w.data.questions.increment)).toEqual([1, 0]);
    expect(writes.every((w: any) => w.where.userId === 'usr-boss' && w.where.feature === 'ZEN' && w.data.inputTokens.increment === 1000)).toBe(true);
  });
});

describe('the monthly limit', () => {
  it('stops a team leader at the limit, before a model is asked', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 30 });
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 30 } });
    const fetchMock = scripted([{ text: 'ok' }]);
    const res = await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('ZEN_LIMIT');
    expect(res.body.error).toMatch(/30 questions this month/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(p.zenConversation.create).not.toHaveBeenCalled();
  });

  it('the streamed path refuses the same way', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 30 });
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 31 } });
    const fetchMock = scripted([{ text: 'ok' }]);
    const res = await request(app).post('/api/assistant/stream').set(...auth(HEAD)).send({ question: 'what is late' });
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('ZEN_LIMIT');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('lets them ask while they are under it', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 30 });
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 29 } });
    scripted([{ text: 'ok' }]);
    expect((await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' })).status).toBe(200);
  });

  it('never holds Management to it', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 1 });
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 500 } });
    await expect(checkZenLimit({ userId: 'usr-boss', organizationId: 'org-1', preset: 'MANAGEMENT' })).resolves.toBeUndefined();
  });

  it('no limit set: nobody is stopped', async () => {
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 10_000 } });
    await expect(checkZenLimit({ userId: 'usr-head', organizationId: 'org-1', preset: 'HEAD' })).resolves.toBeUndefined();
  });

  it('counts only this month’s Zen questions, for that person', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 5 });
    p.aiUsageMonth.aggregate.mockResolvedValue({ _sum: { questions: 5 } });
    await expect(checkZenLimit({ userId: 'usr-head', organizationId: 'org-1', preset: 'HEAD' })).rejects.toBeInstanceOf(ZenLimitReached);
    const where = p.aiUsageMonth.aggregate.mock.calls[0][0].where;
    expect(where).toMatchObject({ organizationId: 'org-1', userId: 'usr-head', feature: 'ZEN' });
    expect(where.month).toMatch(/^\d{4}-\d{2}$/);
  });
});

describe('the report', () => {
  const ROWS = [
    { userId: 'usr-boss', feature: 'ZEN', model: 'gemini-2.5-flash', questions: 10, requests: 14, inputTokens: 400_000, outputTokens: 20_000, cacheReadTokens: 600_000, cacheWriteTokens: 0 },
    { userId: 'usr-head', feature: 'ZEN', model: 'gemini-2.5-flash', questions: 4, requests: 6, inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { userId: 'usr-head', feature: 'PROPOSAL_WRITER', model: 'gemini-2.5-flash', questions: 2, requests: 2, inputTokens: 50_000, outputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { userId: null, feature: 'BRIEF_SUMMARY', model: 'gemini-2.5-flash', questions: 0, requests: 1, inputTokens: 8_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ];

  beforeEach(() => {
    p.aiUsageMonth.findMany.mockImplementation(async ({ distinct }: any) =>
      distinct ? [{ month: '2026-12' }, { month: '2026-11' }] : ROWS,
    );
    p.user.findMany.mockResolvedValue([
      { id: 'usr-boss', name: 'Akmal', preset: 'MANAGEMENT' },
      { id: 'usr-head', name: 'Ramya', preset: 'HEAD' },
    ]);
  });

  it('totals by person and by feature, tokens only when no prices are set', async () => {
    const r = await aiUsageReport('org-1', '2026-12');
    expect(r.priced).toBe(false);
    expect(r.total).toMatchObject({ questions: 16, requests: 23, inputTokens: 558_000, outputTokens: 35_500, cost: null });
    const ramya = r.people.find((x) => x.name === 'Ramya')!;
    expect(ramya).toMatchObject({ questions: 6, zenQuestions: 4, inputTokens: 150_000 });
    expect(r.people.find((x) => x.userId === null)!.name).toBe('Flowzen (automatic)');
    expect(r.features.map((f) => f.feature).sort()).toEqual(['BRIEF_SUMMARY', 'PROPOSAL_WRITER', 'ZEN']);
  });

  it('estimates the cost from the prices, counting cached input at the full price', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, aiPriceInputPerMillion: 0.3, aiPriceOutputPerMillion: 2.5 });
    const r = await aiUsageReport('org-1', '2026-12');
    const akmal = r.people.find((x) => x.name === 'Akmal')!;
    // (400k + 600k) × $0.30 + 20k × $2.50, per million.
    expect(akmal.cost).toBeCloseTo(0.3 + 0.05, 6);
    expect(r.people[0].name).toBe('Akmal'); // most expensive first
  });

  it('shows the limit against everybody but Management', async () => {
    p.organization.findUnique.mockResolvedValue({ ...ORG, zenMonthlyQuestionLimit: 50 });
    const r = await aiUsageReport('org-1', '2026-12');
    expect(r.people.find((x) => x.name === 'Ramya')!.zenLimit).toBe(50);
    expect(r.people.find((x) => x.name === 'Akmal')!.zenLimit).toBeNull();
  });

  it('is Management’s to read', async () => {
    expect((await request(app).get('/api/usage/ai').set(...auth(HEAD))).status).toBe(403);
    const res = await request(app).get('/api/usage/ai?month=2026-12').set(...auth(BOSS));
    expect(res.status).toBe(200);
    expect(res.body.month).toBe('2026-12');
    expect(res.body.months).toContain('2026-11');
  });

  it('a month that is not one falls back to this month', async () => {
    const r = await aiUsageReport('org-1', "2026-12'; drop table");
    expect(r.month).toMatch(/^\d{4}-\d{2}$/);
    expect(r.month).not.toContain('drop');
  });
});

describe('the settings', () => {
  it('saves the limit and the prices, and clears them with null', async () => {
    p.organization.update.mockResolvedValue({ ...ORG });
    const set = await request(app)
      .patch('/api/config')
      .set(...auth(BOSS))
      .send({ zenMonthlyQuestionLimit: 40, aiPriceInputPerMillion: 0.3, aiPriceOutputPerMillion: 2.5 });
    expect(set.status).toBe(200);
    expect(p.organization.update.mock.calls[0][0].data).toMatchObject({
      zenMonthlyQuestionLimit: 40,
      aiPriceInputPerMillion: 0.3,
      aiPriceOutputPerMillion: 2.5,
    });
    await request(app).patch('/api/config').set(...auth(BOSS)).send({ zenMonthlyQuestionLimit: null });
    expect(p.organization.update.mock.calls[1][0].data).toMatchObject({ zenMonthlyQuestionLimit: null });
  });

  it('refuses a limit of zero or a negative price', async () => {
    expect((await request(app).patch('/api/config').set(...auth(BOSS)).send({ zenMonthlyQuestionLimit: 0 })).status).toBe(400);
    expect((await request(app).patch('/api/config').set(...auth(BOSS)).send({ aiPriceInputPerMillion: -1 })).status).toBe(400);
  });
});
