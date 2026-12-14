import { describe, it, expect } from 'vitest';
import { createInvoiceSchema } from './invoices.js';

/** A word where a date goes was a 500 from the database (review fix R1). */
describe('invoice dates', () => {
  const base = { companyId: 'co-1', amount: 1000 };

  it('refuses text that is not a date', () => {
    const r = createInvoiceSchema.safeParse({ ...base, dueAt: 'next week' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0].message).toBe('That is not a date.');
  });

  it('takes a date, or nothing', () => {
    expect(createInvoiceSchema.safeParse({ ...base, raisedAt: '2026-12-01', dueAt: '2026-12-16' }).success).toBe(true);
    expect(createInvoiceSchema.safeParse({ ...base, raisedAt: '' }).success).toBe(true);
    expect(createInvoiceSchema.safeParse(base).success).toBe(true);
  });
});
