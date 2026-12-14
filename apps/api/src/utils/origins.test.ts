import { describe, it, expect, afterEach } from 'vitest';
import { allowedOrigins } from './origins.js';

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe('allowedOrigins', () => {
  it('uses CORS_ORIGIN when it is set, trimmed, without trailing slashes', () => {
    process.env.CORS_ORIGIN = ' https://app.flowzen.in/ , https://staff.flowzen.in';
    expect(allowedOrigins()).toEqual(['https://app.flowzen.in', 'https://staff.flowzen.in']);
  });

  it("falls back to the web app's own address, never to every origin", () => {
    delete process.env.CORS_ORIGIN;
    process.env.NEXT_PUBLIC_APP_URL = 'https://app.flowzen.in/';
    expect(allowedOrigins()).toEqual(['https://app.flowzen.in']);
  });

  it('is the local web app in development with nothing set', () => {
    delete process.env.CORS_ORIGIN;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    expect(allowedOrigins()).toEqual(['http://localhost:3000']);
  });
});
