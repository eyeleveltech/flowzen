import { AiFeature, RolePreset } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { logger } from '../utils/logger.js';
import { todayIn } from '../utils/workCalendar.js';
import type { AiUsage } from './ai/types.js';

/**
 * What the AI costs, and who it costs for.
 *
 * Every request to a model used to go to the server log and nowhere else, so
 * nobody could say what Zen cost or who was using it. Each request now adds to
 * a running total per person, month, feature and model (AiUsageMonth), which
 * Settings → Usage → AI reads back, and an optional monthly limit on Zen
 * questions is checked against it.
 */

export { AiFeature };

/** "2026-12", in the organisation's own time zone. */
export const monthIn = (timezone: string, now: Date = new Date()): string => todayIn(timezone, now).slice(0, 7);

const isMonth = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

/**
 * Add one request to the month's totals.
 *
 * Never throws: a count that could not be saved is logged, and the answer the
 * person is waiting for still arrives. `question` is set on the first request
 * of a question, so a question that takes four rounds counts once.
 */
export async function recordAiUsage(e: {
  organizationId: string;
  userId: string | null;
  feature: AiFeature;
  model: string;
  timezone: string;
  usage?: AiUsage;
  question?: boolean;
  now?: Date;
}): Promise<void> {
  const month = monthIn(e.timezone || 'Asia/Kolkata', e.now);
  const add = {
    questions: e.question ? 1 : 0,
    requests: 1,
    inputTokens: e.usage?.input ?? 0,
    outputTokens: e.usage?.output ?? 0,
    cacheReadTokens: e.usage?.cacheRead ?? 0,
    cacheWriteTokens: e.usage?.cacheCreation ?? 0,
  };
  const key = { organizationId: e.organizationId, userId: e.userId, month, feature: e.feature, model: e.model };
  try {
    const { count } = await prisma.aiUsageMonth.updateMany({
      where: key,
      data: Object.fromEntries(Object.entries(add).map(([k, v]) => [k, { increment: v }])),
    });
    if (count === 0) await prisma.aiUsageMonth.create({ data: { ...key, ...add } });
  } catch (err) {
    logger.warn(
      `AI usage not saved for org ${e.organizationId} (${e.feature}, ${e.model}): ${err instanceof Error ? err.message : err}`,
    );
  }
}

/** Refused before the model is asked: this person has used the month's questions. */
export class ZenLimitReached extends Error {
  constructor(public readonly limit: number) {
    super(
      `You've asked Zen ${limit} question${limit === 1 ? '' : 's'} this month, which is the limit. ` +
        'It starts again on the 1st, or Management can raise it in Settings → Zen assistant.',
    );
  }
}

/**
 * Throws ZenLimitReached when this person has no questions left this month.
 * Management is never held to it.
 */
export async function checkZenLimit(user: { userId: string; organizationId: string; preset: RolePreset | string }): Promise<void> {
  if (user.preset === RolePreset.MANAGEMENT) return;
  const org = await prisma.organization.findUnique({
    where: { id: user.organizationId },
    select: { zenMonthlyQuestionLimit: true, timezone: true },
  });
  const limit = org?.zenMonthlyQuestionLimit;
  if (limit === null || limit === undefined) return;
  const used = await prisma.aiUsageMonth.aggregate({
    where: {
      organizationId: user.organizationId,
      userId: user.userId,
      feature: AiFeature.ZEN,
      month: monthIn(org?.timezone || 'Asia/Kolkata'),
    },
    _sum: { questions: true },
  });
  if ((used._sum.questions ?? 0) >= limit) throw new ZenLimitReached(limit);
}

type Totals = {
  questions: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Estimated US dollars, or null when no prices are set. */
  cost: number | null;
};

const zero = (priced: boolean): Totals => ({
  questions: 0,
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: priced ? 0 : null,
});

/**
 * A month of AI use, for Settings → Usage → AI.
 *
 * The cost is an estimate from the prices Management types in. Cached input is
 * counted at the full input price, because each provider discounts it
 * differently: the real bill is the same or a little lower, never higher.
 */
export async function aiUsageReport(organizationId: string, monthAsked?: unknown) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      timezone: true,
      zenMonthlyQuestionLimit: true,
      aiPriceInputPerMillion: true,
      aiPriceOutputPerMillion: true,
    },
  });
  const thisMonth = monthIn(org?.timezone || 'Asia/Kolkata');
  const month = isMonth(monthAsked) ? monthAsked : thisMonth;
  const inPrice = org?.aiPriceInputPerMillion === null || org?.aiPriceInputPerMillion === undefined ? null : Number(org.aiPriceInputPerMillion);
  const outPrice = org?.aiPriceOutputPerMillion === null || org?.aiPriceOutputPerMillion === undefined ? null : Number(org.aiPriceOutputPerMillion);
  const priced = inPrice !== null && outPrice !== null;

  const [rows, monthRows] = await Promise.all([
    prisma.aiUsageMonth.findMany({
      where: { organizationId, month },
      select: {
        userId: true,
        feature: true,
        model: true,
        questions: true,
        requests: true,
        inputTokens: true,
        outputTokens: true,
        cacheReadTokens: true,
        cacheWriteTokens: true,
      },
    }),
    prisma.aiUsageMonth.findMany({
      where: { organizationId },
      select: { month: true },
      distinct: ['month'],
      orderBy: { month: 'desc' },
      take: 24,
    }),
  ]);

  const costOf = (r: Omit<Totals, 'cost' | 'questions' | 'requests'>) =>
    priced
      ? ((r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens) * inPrice! + r.outputTokens * outPrice!) / 1_000_000
      : null;
  const add = (t: Totals, r: (typeof rows)[number]) => {
    t.questions += r.questions;
    t.requests += r.requests;
    t.inputTokens += r.inputTokens;
    t.outputTokens += r.outputTokens;
    t.cacheReadTokens += r.cacheReadTokens;
    t.cacheWriteTokens += r.cacheWriteTokens;
    const c = costOf(r);
    if (c !== null) t.cost = (t.cost ?? 0) + c;
  };

  const total = zero(priced);
  const byFeature = new Map<AiFeature, Totals>();
  const byPerson = new Map<string | null, Totals>();
  const models = new Set<string>();
  for (const r of rows) {
    add(total, r);
    if (!byFeature.has(r.feature)) byFeature.set(r.feature, zero(priced));
    add(byFeature.get(r.feature)!, r);
    if (!byPerson.has(r.userId)) byPerson.set(r.userId, zero(priced));
    add(byPerson.get(r.userId)!, r);
    models.add(r.model);
  }

  const ids = [...byPerson.keys()].filter((id): id is string => id !== null);
  const people = ids.length
    ? await prisma.user.findMany({ where: { id: { in: ids }, organizationId }, select: { id: true, name: true, preset: true } })
    : [];
  const who = new Map(people.map((p) => [p.id, p]));

  const limit = org?.zenMonthlyQuestionLimit ?? null;
  const zenQuestions = new Map<string, number>();
  for (const r of rows) {
    if (r.feature === AiFeature.ZEN && r.userId) zenQuestions.set(r.userId, (zenQuestions.get(r.userId) ?? 0) + r.questions);
  }

  const months = monthRows.map((m) => m.month);
  if (!months.includes(thisMonth)) months.unshift(thisMonth);

  return {
    month,
    months,
    priced,
    prices: priced ? { inputPerMillion: inPrice!, outputPerMillion: outPrice! } : null,
    limit,
    models: [...models].sort(),
    total,
    features: [...byFeature.entries()].map(([feature, t]) => ({ feature, ...t })),
    people: [...byPerson.entries()]
      .map(([userId, t]) => {
        const person = userId ? who.get(userId) : undefined;
        const managed = person?.preset === RolePreset.MANAGEMENT;
        return {
          userId,
          // A person since removed still cost what they cost.
          name: userId ? (person?.name ?? 'Former member') : 'Flowzen (automatic)',
          zenQuestions: userId ? (zenQuestions.get(userId) ?? 0) : 0,
          // Management is never held to the limit, so it is not shown against them.
          zenLimit: userId && limit !== null && !managed ? limit : null,
          ...t,
        };
      })
      .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)),
  };
}

export type AiUsageReport = Awaited<ReturnType<typeof aiUsageReport>>;
