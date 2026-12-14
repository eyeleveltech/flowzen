import { describe, it, expect } from 'vitest';
import { isPushServiceUrl } from './pushHosts.js';

describe('isPushServiceUrl', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc:123',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
    'https://web.push.apple.com/QGuQyavXutnMH',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA',
  ])('takes a browser push service: %s', (u) => expect(isPushServiceUrl(u)).toBe(true));

  it.each([
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/admin',
    'https://intranet.studio.local/hook',
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com.evil.example/x',
    'https://evilnotify.windows.com.attacker.io/',
    'https://fcm.googleapis.com:8443/x',
    'https://user:pw@fcm.googleapis.com/x',
    'not a url',
  ])('refuses anything else: %s', (u) => expect(isPushServiceUrl(u)).toBe(false));
});
