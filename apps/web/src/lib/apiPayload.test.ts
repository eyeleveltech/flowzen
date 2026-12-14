import { describe, it, expect, vi, afterEach } from 'vitest';
import { api, ApiError } from './api-v2';

/** A proxy's HTML error page is a sentence, not "Unexpected token <" (review fix R1). */
afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: string) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));

describe('reading an answer that is not JSON', () => {
  it('a gateway error page becomes a plain sentence with its status', async () => {
    answer(502, '<html><body>502 Bad Gateway</body></html>');
    const error = await api.config.get().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(502);
    expect(error.message).toBe('The server is not answering properly (502). Try again in a minute.');
  });

  it('a JSON answer reads as before', async () => {
    answer(200, JSON.stringify({ success: true, data: { name: 'EyeLevel' } }));
    expect(await api.config.get()).toEqual({ name: 'EyeLevel' });
  });

  it("a JSON refusal keeps the server's own words", async () => {
    answer(403, JSON.stringify({ success: false, error: 'Setup only.' }));
    const error = await api.config.get().catch((e) => e);
    expect(error.message).toBe('Setup only.');
  });
});
