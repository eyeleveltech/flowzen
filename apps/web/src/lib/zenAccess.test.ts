import { describe, expect, it } from 'vitest';
import { mayAskZen } from './zenAccess';

describe('mayAskZen', () => {
  it('lets Management and team leaders ask Zen', () => {
    expect(mayAskZen('MANAGEMENT')).toBe(true);
    expect(mayAskZen('HEAD')).toBe(true);
  });
  it('hides Zen from everyone else', () => {
    for (const p of ['BD', 'ACCOUNTS', 'DESIGNER', 'MEMBER', undefined, null, '']) {
      expect(mayAskZen(p as never)).toBe(false);
    }
  });
});
