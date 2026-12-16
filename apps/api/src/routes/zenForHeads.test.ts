import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { RolePreset } from '@prisma/client';
import { ALL_TOOLS } from '../services/moneyAssistant.js';
import { ZEN_TOOL_RULE_NAMES, asSeenBy, zenToolsFor, type ZenAsker } from '../services/zenAccess.js';

/**
 * Zen for team leaders.
 *
 * A Head asks Zen now, and Zen sees what the Head sees: the tools their
 * screens allow, their departments' work and people, the bell they would get,
 * and no rupee figure unless they hold money.figures. Management's Zen is
 * unchanged.
 */

const p = prisma as any;

const HEAD = {
  id: 'usr-head',
  preset: RolePreset.HEAD as RolePreset,
  permissions: ['work.own', 'work.team', 'work.all', 'money.status', 'cost.enter', 'asset.manage'],
};
const BOSS = { id: 'usr-boss', preset: RolePreset.MANAGEMENT as RolePreset, permissions: [] as string[] };
const DESIGNER = { id: 'usr-des', preset: RolePreset.EMPLOYEE as RolePreset, permissions: ['work.own'] };
const PEOPLE = [HEAD, BOSS, DESIGNER];

const asker = (who: typeof HEAD): ZenAsker => ({
  userId: who.id,
  organizationId: 'org-1',
  preset: who.preset,
  permissions: who.permissions as never,
  active: true,
});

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
  aiModel: 'gemini-2.0-flash',
  aiBaseUrl: null,
};

/** The model's replies in order: each a list of Gemini parts. */
const scripted = (...replies: unknown[][]) => {
  let n = 0;
  const fetchMock = vi.fn(async () => {
    const parts = replies[Math.min(n, replies.length - 1)];
    n += 1;
    return new Response(JSON.stringify({ candidates: [{ content: { parts } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const bodyOf = (fetchMock: ReturnType<typeof scripted>, i = 0) =>
  JSON.parse((fetchMock.mock.calls[i] as unknown as [string, RequestInit])[1].body as string);
const toolNames = (body: any): string[] => body.tools[0].functionDeclarations.map((f: { name: string }) => f.name);

beforeEach(() => {
  p.user.findUnique.mockImplementation(async ({ where }: any) => {
    const who = PEOPLE.find((x) => x.id === where.id);
    return who
      ? { id: who.id, organizationId: 'org-1', name: who === HEAD ? 'Ramya' : 'Somebody', email: 'x@eyelevel.local', preset: who.preset, permissions: [...who.permissions], active: true, sessionsValidFrom: null }
      : null;
  });
  p.organization.findUnique.mockResolvedValue(ORG);
  p.organization.findFirst.mockResolvedValue(ORG);
  p.activity.create.mockResolvedValue({});
  p.zenConversation.create.mockResolvedValue({ id: 'zen-1' });
  p.zenConversation.findFirst.mockResolvedValue(null);
  p.zenConversation.update.mockResolvedValue({ id: 'zen-1' });
  p.zenMessage.create.mockResolvedValue({ id: 'msg-1' });
  p.zenMessage.count.mockResolvedValue(2);
  p.zenMemory.findMany.mockResolvedValue([]);
  p.monthCard.findMany.mockResolvedValue([]);
  p.company.findMany.mockResolvedValue([{ name: 'Da One', status: 'CLIENT' }]);
  p.user.findMany.mockResolvedValue([{ name: 'Janani', department: { name: 'Design' } }]);
  p.task.findMany.mockResolvedValue([]);
  p.project.findMany.mockResolvedValue([]);
  // Ramya leads Design.
  p.department.findMany.mockResolvedValue([{ id: 'dep-design', name: 'Design' }]);
});
afterEach(() => vi.unstubAllGlobals());

describe('who may ask Zen', () => {
  it('a team leader may; a designer may not', async () => {
    scripted([{ text: 'ok' }]);
    expect((await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' })).status).toBe(200);
    const refused = await request(app).post('/api/assistant/ask').set(...auth(DESIGNER)).send({ question: 'what is late' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toBe('Zen is for Management and team leaders.');
  });

  it("the AI provider settings stay Management's", async () => {
    expect((await request(app).get('/api/assistant/providers').set(...auth(HEAD))).status).toBe(403);
  });
});

describe("what a team leader's Zen can use", () => {
  it('their work, their team and the kit — not money, clients or the pipeline', () => {
    const names = zenToolsFor(asker(HEAD), ALL_TOOLS).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['getTasks', 'getProjects', 'getMonthCard', 'getTeamLoad', 'getDepartment', 'getAssets', 'getAlerts', 'getHistory', 'draftTask', 'prepareTasks', 'prepareTaskChanges', 'prepareEvent', 'rememberThis']));
    for (const hidden of ['getMonth', 'getInvoices', 'getCosts', 'getForecast', 'getSubscriptions', 'getBrief', 'searchClients', 'getClient', 'getOutreach', 'getPipeline', 'getProformas', 'prepareFollowUp', 'prepareSalesStep', 'prepareMonthClose']) {
      expect(names).not.toContain(hidden);
    }
  });

  it("Management's list is every tool, as before", () => {
    expect(zenToolsFor(asker(BOSS), ALL_TOOLS)).toHaveLength(ALL_TOOLS.length);
  });

  it('every tool has a rule, so a new one is never offered by accident', () => {
    for (const t of ALL_TOOLS) expect(ZEN_TOOL_RULE_NAMES).toContain(t.name);
  });

  it('is what the model is actually offered', async () => {
    const fetchMock = scripted([{ text: 'ok' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' });
    const names = toolNames(bodyOf(fetchMock));
    expect(names).toContain('getTasks');
    expect(names).not.toContain('getMonth');
  });
});

describe('what Zen is told about a team leader', () => {
  it('no client list and no month totals up front, and says what their access leaves out', async () => {
    const fetchMock = scripted([{ text: 'ok' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' });
    const context: string = bodyOf(fetchMock).contents.at(-1).parts[0].text;
    const known = JSON.parse(context.slice(context.indexOf('{'), context.lastIndexOf('}') + 1));
    expect(known.clients).toBeUndefined();
    expect(known.thisMonthTotals).toBeUndefined();
    expect(known.team).toContain('Janani — Design');
    expect(context).toContain('Ramya, a team leader');
    expect(context).toMatch(/does not show money figures/);
    expect(p.company.findMany).not.toHaveBeenCalled();
  });
});

describe('what a team leader reads through Zen', () => {
  it("tasks are narrowed to their departments, like their All Work list", async () => {
    p.user.findMany.mockResolvedValue([{ id: 'usr-janani', departmentId: 'dep-design', extraDepartments: [] }]);
    scripted([{ functionCall: { name: 'getTasks', args: { status: 'LATE' } } }], [{ text: 'Nothing is late.' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is late' });
    const where = p.task.findMany.mock.calls.at(-1)[0].where;
    expect(JSON.stringify(where)).toContain('dep-design');
    expect(JSON.stringify(where)).toContain('usr-head');
  });

  it('a tool they were not offered is refused if the model names it anyway', async () => {
    const fetchMock = scripted([{ functionCall: { name: 'getMonth', args: {} } }], [{ text: 'I cannot see that.' }]);
    const res = await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'what is our margin' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(bodyOf(fetchMock, 1))).toContain('not part of what your access shows');
    expect(p.monthCard.findMany).not.toHaveBeenCalled();
  });

  it("a project's quoted value never reaches them", async () => {
    p.project.findMany.mockResolvedValue([
      { id: 'pr-1', name: 'Website', quotedValue: 250000, status: 'LIVE', startDate: null, endDate: null, company: { name: 'Da One' }, owner: { name: 'Ramya' }, milestones: [] },
    ]);
    const fetchMock = scripted([{ functionCall: { name: 'getProjects', args: {} } }], [{ text: 'One project.' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'which projects are live' });
    const sent = JSON.stringify(bodyOf(fetchMock, 1));
    expect(sent).toContain('Website');
    expect(sent).not.toContain('250000');
  });

  it("a retainer month: its work and billing state, never a figure", async () => {
    p.company.findFirst.mockResolvedValue({ id: 'co-1', name: 'Da One' });
    p.monthCard.findFirst.mockResolvedValue({
      id: 'mc-1',
      month: '2026-12',
      status: 'OPEN',
      revenue: 180000,
      retainerId: 'ret-1',
      health: 'GOOD',
      healthNote: null,
      invoice: { number: 'INV-77', amount: 212400, status: 'SENT', dueAt: new Date('2026-12-30'), payments: [{ amount: 50000 }] },
      costs: [{ category: 'Software', vendor: 'Figma', amount: 4321, incurredAt: new Date('2026-12-03'), confirmed: true }],
      tasks: [{ id: 't-1', title: 'December reels', status: 'IN_PROGRESS', dueDate: new Date('2026-12-20'), assignees: [{ user: { name: 'Janani' } }] }],
    });
    p.proforma.findFirst.mockResolvedValue({ number: 'PF-12', status: 'SENT', amount: 180000, total: 212400, validTill: new Date('2026-12-15') });
    p.monthCardDeliverable.findMany.mockResolvedValue([]);
    p.deliverableAdjustment.findMany.mockResolvedValue([]);
    const fetchMock = scripted([{ functionCall: { name: 'getMonthCard', args: { client: 'Da One' } } }], [{ text: 'One task open.' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: "what's left on Da One this month" });
    const sent = JSON.stringify(bodyOf(fetchMock, 1));
    expect(sent).toContain('December reels');
    expect(sent).toContain('INV-77');
    expect(sent).toContain('Record payment');
    for (const figure of ['180000', '212400', '50000', '4321', '162400', 'Figma']) expect(sent).not.toContain(figure);
    expect(sent).toContain('Management can answer those');
  });

  it("another department's page is refused", async () => {
    p.department.findFirst.mockImplementation(async ({ where }: any) =>
      where.id ? { id: 'dep-dev', name: 'Development', headId: 'usr-other', head: { name: 'Arun' } } : { id: 'dep-dev', name: 'Development', headId: 'usr-other', head: { name: 'Arun' } },
    );
    const fetchMock = scripted([{ functionCall: { name: 'getDepartment', args: { department: 'Development' } } }], [{ text: 'I cannot.' }]);
    await request(app).post('/api/assistant/ask').set(...auth(HEAD)).send({ question: 'how is development doing' });
    expect(JSON.stringify(bodyOf(fetchMock, 1))).toContain("Development's page is for its head and Management");
  });
});

describe('asSeenBy', () => {
  it('takes every figure out, however deep, for somebody without money.figures', () => {
    const seen = asSeenBy(asker(HEAD), { projects: [{ name: 'Website', quoted: 1, milestones: [{ label: 'M1', amount: 2 }] }], fee: 3 }) as any;
    expect(seen).toEqual({ projects: [{ name: 'Website', milestones: [{ label: 'M1' }] }] });
  });
  it('leaves Management’s answers as they were', () => {
    const answer = { quoted: 1, fee: 3 };
    expect(asSeenBy(asker(BOSS), answer)).toBe(answer);
  });
});
