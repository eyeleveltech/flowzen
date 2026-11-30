/**
 * Did a retainer month make money — the one calculation behind Money's profit
 * by client (`GET /retainers/profitability`) and the Founder page's client
 * profit (founder page plan). Pulled out of the route so both read it, never
 * a copy.
 *
 *   profit = fee − external costs − people cost (allocation % × monthly cost)
 *
 * A month nobody has put a cost against — no cost row and no people time with
 * a salary behind it — is not 100% profit: `costed` is false and its profit is
 * unknown. Callers never present it as a figure.
 */

/** People cost: each allocation's share of the person's monthly cost (brief §8). */
export const allocationCost = (allocations: { percent: number; user: { monthlyCost: unknown } }[]) =>
  allocations.reduce((acc, a) => acc + (a.percent / 100) * Number(a.user.monthlyCost), 0);

export type MonthProfit = {
  revenue: number;
  externalCost: number;
  peopleCost: number;
  profit: number;
  marginPercent: number;
  /** Something was put against the month. False: profit is unknown, not the whole fee. */
  costed: boolean;
};

/** One month card's profit. */
export function monthCardProfit(card: {
  revenue: unknown;
  costs: { amount: unknown }[];
  allocations: { percent: number; user: { monthlyCost: unknown } }[];
}): MonthProfit {
  const revenue = Number(card.revenue);
  const externalCost = card.costs.reduce((acc, c) => acc + Number(c.amount), 0);
  const peopleCost = allocationCost(card.allocations);
  const profit = revenue - externalCost - peopleCost;
  return {
    revenue,
    externalCost,
    peopleCost,
    profit,
    marginPercent: revenue > 0 ? Math.round((profit / revenue) * 1000) / 10 : 0,
    costed: externalCost > 0 || peopleCost > 0,
  };
}
