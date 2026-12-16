import { prisma } from '../lib/prisma.js';
import { logger } from '../utils/logger.js';
import { AssistantNotConfigured } from './ai/index.js';
import { settingsFor } from './moneyAssistant.js';
import { AiFeature, recordAiUsage } from './aiUsage.js';
import type { MondayBrief } from '../routes/brief.js';
import { forgetBrief } from './briefCache.js';

/**
 * The Monday brief's opening paragraph, written by the same AI connection Zen
 * uses, and only from the brief's own numbers.
 *
 * Stored once per organisation per week (WeeklyBrief) so the screen does not
 * call the model on every load, and so the email and the screen say the same
 * thing. It is shown to EVERY reader of the brief — which is why what it is
 * written from never holds a member of staff's name: no owners, nobody on a
 * shoot, and never the Management-only "Not using Flowzen" block. Clients are
 * named; employees are not.
 */

const SYSTEM = [
  "You write the opening paragraph of a creative agency's Monday brief, read by its management.",
  'You are given last week\'s numbers, the week before\'s, what is waiting on them, what is coming up and the team by department.',
  '',
  'Rules:',
  '- Plain English, 3 to 5 sentences, at most about 120 words.',
  '- Lead with the most important thing.',
  '- Use only numbers that appear in the input. Do no maths beyond saying a figure went up or down against the week before.',
  '- Never invent facts, reasons or causes.',
  '- Name clients where it helps. Never name employees.',
  '- No greeting and no sign-off. Plain text: no headings, bullet points, bold or other markdown.',
  '',
  "In the team block the counts overlap — an overdue task can also be active or waiting on the client — so never call one count part, or all, of another.",
].join(String.fromCharCode(10));

/**
 * What the summary is written from, and what is saved beside it.
 *
 * Built field by field rather than by trimming the brief, so nothing new added
 * to the brief can reach the model by accident. No owner names, no people on
 * events, no usage block: counts, clients and amounts only.
 */
export function summaryInputFrom(brief: MondayBrief) {
  const s = brief.scoreboard;
  const top = (groups: MondayBrief['needsAction']) =>
    groups.map((g) => ({
      group: g.group,
      count: g.items.length,
      top: g.items.slice(0, 3).map((i) => ({ client: i.clientName, ...(i.amount !== undefined ? { amount: i.amount } : {}) })),
    }));
  const events = brief.comingUp.events;
  return {
    currency: brief.currency,
    lastWeek: brief.weeks.last,
    weekBefore: brief.weeks.before,
    scoreboard: {
      cashCollected: { lastWeek: s.cashCollected.last, weekBefore: s.cashCollected.before },
      invoiced: { lastWeek: s.invoiced.last, weekBefore: s.invoiced.before },
      dealsWon: { lastWeek: s.dealsWon.last, weekBefore: s.dealsWon.before },
      proposalVersionsSent: { lastWeek: s.proposalsSent.last, weekBefore: s.proposalsSent.before },
      tasksDone: { lastWeek: s.tasksDone.last, weekBefore: s.tasksDone.before },
    },
    needsAction: top(brief.needsAction),
    risks: top(brief.risks),
    comingUp: {
      invoicesDue: {
        count: brief.comingUp.invoicesDue.length,
        total: brief.comingUp.invoicesDue.reduce((sum, i) => sum + i.balance, 0),
      },
      projectsEnding: brief.comingUp.projectsEnding.length,
      renewals: brief.comingUp.renewals.length,
      shoots: events.filter((e) => e.kind === 'SHOOT').length,
      meetings: events.filter((e) => e.kind === 'MEETING').length,
    },
    // The counts per department; the bar's split of them is for the screen.
    team: brief.team.map(({ segments: _segments, ...counts }) => counts),
  };
}

/**
 * Whether the live lists no longer say what the summary was written from
 * (QA19 fixes plan, small wins).
 *
 * The summary is a snapshot — written once, at 07:00 on Monday — while the
 * action lists, the week ahead and the risks under it are live. By Wednesday
 * the paragraph can quote "three invoices to chase" over a list of one, and
 * read as if it were wrong. The screen labels the two, and says so in one
 * muted line when a count the summary saw has since moved.
 *
 * `saved` is the stored `summaryInput`; anything unreadable counts as
 * unchanged, so an old row never puts the line up on its own.
 */
export function numbersChangedSince(
  saved: unknown,
  live: {
    needsAction: { group: string; items: unknown[] }[] | null;
    risks: { group: string; items: unknown[] }[] | null;
    comingUp: {
      invoicesDue: unknown[];
      projectsEnding: unknown[];
      renewals: unknown[];
      events: { kind: string }[];
    } | null;
  },
): boolean {
  if (!saved || typeof saved !== 'object') return false;
  const s = saved as {
    needsAction?: { group: string; count: number }[];
    risks?: { group: string; count: number }[];
    comingUp?: { invoicesDue?: { count: number }; projectsEnding?: number; renewals?: number; shoots?: number; meetings?: number };
  };
  const groups = (gs: { group: string; count: number }[] | undefined) =>
    JSON.stringify((gs ?? []).filter((g) => g.count > 0).map((g) => [g.group, g.count]).sort());
  const liveGroups = (gs: { group: string; items: unknown[] }[] | null) =>
    groups((gs ?? []).map((g) => ({ group: g.group, count: g.items.length })));
  if (s.needsAction && groups(s.needsAction) !== liveGroups(live.needsAction)) return true;
  if (s.risks && groups(s.risks) !== liveGroups(live.risks)) return true;
  if (s.comingUp && live.comingUp) {
    const was = [s.comingUp.invoicesDue?.count, s.comingUp.projectsEnding, s.comingUp.renewals, s.comingUp.shoots, s.comingUp.meetings];
    const c = live.comingUp;
    const now = [
      c.invoicesDue.length,
      c.projectsEnding.length,
      c.renewals.length,
      c.events.filter((e) => e.kind === 'SHOOT').length,
      c.events.filter((e) => e.kind === 'MEETING').length,
    ];
    if (was.some((n, i) => n !== undefined && n !== now[i])) return true;
  }
  return false;
}

/** "2026-09-29" → the UTC midnight a `@db.Date` column stores it at. */
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

/**
 * Write this week's summary and save it. Null — logged, never thrown — when AI
 * is not set up or the call fails: the brief and the email go out without one.
 */
export async function generateBriefSummary(
  orgId: string,
  brief: MondayBrief,
): Promise<{ text: string; generatedAt: Date; model: string } | null> {
  try {
    const { provider, apiKey, model, baseUrl, timezone } = await settingsFor(orgId);
    const input = summaryInputFrom(brief);
    const reply = await provider.complete({
      apiKey,
      baseUrl,
      model,
      system: SYSTEM,
      turns: [{ role: 'user', text: JSON.stringify(input) }],
      tools: [],
      temperature: 0.2,
      maxOutputTokens: 16_000,
    });
    // Nobody asked for it: the studio's own line on Settings → Usage → AI.
    await recordAiUsage({ organizationId: orgId, userId: null, feature: AiFeature.BRIEF_SUMMARY, model, timezone, usage: reply.usage });
    if (reply.stop === 'refusal' || !reply.text.trim()) {
      logger.warn(`Monday brief summary for org ${orgId}: the model ${reply.stop === 'refusal' ? 'declined' : 'wrote nothing'}.`);
      return null;
    }
    // Plain text on the screen and in the email: any markdown emphasis the model added goes.
    const text = reply.text.replace(/\*\*|__/g, '').trim();
    const generatedAt = new Date();
    const weekStart = asDate(brief.weeks.weekStart);
    await prisma.weeklyBrief.upsert({
      where: { organizationId_weekStart: { organizationId: orgId, weekStart } },
      create: { organizationId: orgId, weekStart, summary: text, summaryModel: model, summaryInput: input, generatedAt },
      update: { summary: text, summaryModel: model, summaryInput: input, generatedAt },
    });
    // The held brief carries the old paragraph: the next read composes it afresh.
    forgetBrief(orgId);
    return { text, generatedAt, model };
  } catch (e) {
    if (e instanceof AssistantNotConfigured) {
      logger.info(`Monday brief summary for org ${orgId}: skipped, no AI key is set.`);
    } else {
      logger.warn(`Monday brief summary for org ${orgId} failed: ${e instanceof Error ? e.message : e}`);
    }
    return null;
  }
}
