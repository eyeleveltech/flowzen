import { describe, it, expect } from 'vitest';
import { stripMoney } from './activityAccess.js';

/**
 * Figures out of a history row, for somebody without money.figures.
 *
 * Invoice history is readable with money.status (Heads, BD). A payment's
 * correction wrote `amountWas` / `amountNow` / `gstNow`, and proformas and
 * proposal documents wrote `total`, `subtotal`, `floor` — none of them on the
 * list, so all of them reached people who see an invoice's status only.
 */
describe('stripMoney', () => {
  it('takes out a payment correction, and a document’s totals and floor', () => {
    expect(
      stripMoney({
        invoiceNumber: 'INV/26-27/0200',
        amountWas: 118000,
        amountNow: 59000,
        gstNow: 9000,
        reason: 'Typo',
      }),
    ).toEqual({ invoiceNumber: 'INV/26-27/0200', reason: 'Typo' });
    expect(stripMoney({ number: 'PI/1', amount: 100, total: 118, subtotal: 100, gstAmount: 18 })).toEqual({ number: 'PI/1' });
    expect(stripMoney({ n: 2, monthlyValue: 90000, floor: 80000, reason: 'Long-standing client' })).toEqual({
      n: 2,
      reason: 'Long-standing client',
    });
  });

  it('keeps what is not money', () => {
    expect(stripMoney({ from: 'UNPAID', to: 'CANCELLED', fields: ['terms'] })).toEqual({ from: 'UNPAID', to: 'CANCELLED', fields: ['terms'] });
  });
});
