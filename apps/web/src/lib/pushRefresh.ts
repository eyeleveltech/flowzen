/**
 * When the server's phone-notification key changes (Notifications Plan 1,
 * Part A), every device signed up with the old key stops getting pushes. A
 * browser that has already allowed notifications signs itself up again with
 * the new key as the app opens — no click, no prompt.
 *
 * Only when this browser holds a subscription made with ANOTHER key. One with
 * no subscription, or one already on the current key, is left alone: that is
 * somebody who turned notifications off on this device, or one that already
 * works, and quietly adding it back would undo the first and repeat the second.
 * A device that cannot sign up again is removed by the server, and its owner is
 * asked, once, in the bell.
 */

import { api } from './api-v2';
import { currentSubscription, pushSupport, sameKey, subscribeThisBrowser } from './pushDevice';

/** True when this browser re-signed up with the current key. */
export async function refreshPushSubscription(): Promise<boolean> {
  if (pushSupport() !== 'supported' || Notification.permission !== 'granted') return false;
  const sub = await currentSubscription();
  if (!sub) return false;
  const config = await api.push.config();
  if (!config.enabled || !config.publicKey) return false;
  if (sameKey(sub.options.applicationServerKey, config.publicKey)) return false;
  // Swaps the old-key subscription for one on the current key (subscribeThisBrowser).
  const fresh = await subscribeThisBrowser(config.publicKey);
  await api.push.subscribe(fresh);
  return true;
}
