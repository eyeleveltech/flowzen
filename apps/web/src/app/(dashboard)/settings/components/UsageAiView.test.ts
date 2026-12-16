import { describe, expect, it } from 'vitest';
import { compactTokens, dollars, monthLabel } from './UsageAiView';

describe('Usage → AI figures', () => {
  it('shortens token counts', () => {
    expect(compactTokens(950)).toBe('950');
    expect(compactTokens(45_200)).toBe('45.2k');
    expect(compactTokens(1_234_567)).toBe('1.2M');
  });
  it('shows dollars with cents, and says so under a cent', () => {
    expect(dollars(3.456)).toBe('$3.46');
    expect(dollars(0)).toBe('$0.00');
    expect(dollars(0.004)).toBe('under $0.01');
  });
  it('names the month', () => {
    expect(monthLabel('2026-12')).toBe('December 2026');
  });
});
