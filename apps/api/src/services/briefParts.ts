import type { Prisma } from '@prisma/client';

/**
 * The pieces of the Monday brief other screens read too — one definition,
 * never a copy (founder page plan; the Today plan adds its own pieces here).
 *
 * Money, as the Money screen and the brief count it:
 *
 *   · invoiced  — `Invoice.amount` (before GST), by the day it was raised;
 *                 a cancelled invoice was never billed;
 *   · collected — `Payment.amount`, by the day it came in, whichever invoice
 *                 it was against.
 *
 * Both are stored calendar days, so a range is `{ gte, lt }` of those days.
 */

export type DayRange = { gte: Date; lt: Date };

/** The invoices that count as invoiced in a range of days. */
export const invoicedWhere = (organizationId: string, days: DayRange): Prisma.InvoiceWhereInput => ({
  organizationId,
  raisedAt: days,
  status: { not: 'CANCELLED' },
});

/** The payments that count as collected in a range of days. */
export const collectedWhere = (organizationId: string, days: DayRange): Prisma.PaymentWhereInput => ({
  receivedAt: days,
  invoice: { organizationId },
});
