import { describe, it, expect } from 'vitest';
import { isPrivateAddress, resolvesPrivate } from './oauth.js';

/** A client metadata document is never fetched from inside the network (review fix S5). */
describe('isPrivateAddress', () => {
  it.each(['127.0.0.2', '10.0.0.5', '172.20.1.1', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fd12:3456::1', 'fe80::1'])(
    'is private: %s',
    (a) => expect(isPrivateAddress(a)).toBe(true),
  );
  it.each(['8.8.8.8', '104.16.1.1', '2606:4700::1111'])('is public: %s', (a) => expect(isPrivateAddress(a)).toBe(false));
});

describe('resolvesPrivate', () => {
  it('checks a literal address without a lookup', async () => {
    expect(await resolvesPrivate('[::ffff:7f00:1]')).toBe(true);
    expect(await resolvesPrivate('8.8.8.8')).toBe(false);
  });
  it('treats a name that resolves to loopback as private', async () => {
    expect(await resolvesPrivate('localhost')).toBe(true);
  });
  it('treats a name that does not resolve as private', async () => {
    expect(await resolvesPrivate('no-such-host.invalid')).toBe(true);
  });
});
