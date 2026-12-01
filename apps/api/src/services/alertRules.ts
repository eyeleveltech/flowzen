/**
 * Alert rules raised by a worker other than the hourly health scanner.
 *
 * The scanner resolves every open alert it did not raise on its last pass, so
 * an alert owned by anybody else would be closed within the hour. This is the
 * one list of those rules; the scanner skips them, and the bell works out
 * their audience from people rather than a permission.
 */

/** Calendar events: the morning-of reminder, and "you were booked / it moved". */
export const EVENT_RULES = ['EVENT_TODAY', 'EVENT_UPDATE'];

/**
 * A proposal handed to Management to price and finalise (AI Proposal Builder,
 * phase 2). Raised by "Send for review", resolved by Finalise or "Send back".
 */
export const REVIEW_RULE = 'PROPOSAL_REVIEW_REQUESTED';

/**
 * An API key made or revoked (API Plan 1): told to every setup.admin. Raised
 * by Settings → API, and closed after two weeks by the API clean-up.
 */
export const API_KEY_RULE = 'API_KEY_CHANGED';

/**
 * Logins (Credentials plan): somebody opened an unusual number of logins, or
 * left Management having opened some. Raised by the reveal route and the
 * team screen; closed by the daily logins purge after a month.
 */
export const CREDENTIAL_RULES = ['CREDENTIAL_UNUSUAL_ACTIVITY', 'CREDENTIAL_ACCESS_LOST'];

/**
 * "Something confusing? Tell us" (Ease Plan 3). FEEDBACK_NEW is Management's
 * one "3 new feedback notes" alert per organisation, kept in step by the
 * feedback routes; FEEDBACK_LOOKED_AT is the sender's "your note was looked
 * at" bell, closed after two weeks by the daily usage clean-up.
 */
export const FEEDBACK_NEW_RULE = 'FEEDBACK_NEW';
export const FEEDBACK_REPLY_RULE = 'FEEDBACK_LOOKED_AT';

/**
 * "Usage review for October is ready": Management's, early each month, raised
 * by the daily usage clean-up and closed when the Screens view is opened or
 * the next month's arrives.
 */
export const USAGE_REVIEW_RULE = 'USAGE_REVIEW';

/**
 * "Turn phone notifications on again" (Notifications Plan 1): one bell to a
 * person whose device was removed because it was signed up with an old key
 * and could not sign itself up again. Raised by services/pushDevices.ts,
 * closed when they turn notifications on again.
 */
export const PUSH_TURN_ON_AGAIN_RULE = 'PUSH_TURN_ON_AGAIN';

/**
 * Kit people report (assets self-service plan). ASSET_REQUESTS_OPEN is the
 * asset managers' one "4 asset requests waiting" per organisation, kept in
 * step by the request routes; ASSET_REQUEST_ANSWERED is the person's "refused /
 * return confirmed / not received" bell, closed after two weeks by the daily
 * usage clean-up. (The stock-check bell, ASSET_STOCK_CHECK, is the scanner's.)
 */
export const ASSET_REQUESTS_RULE = 'ASSET_REQUESTS_OPEN';
export const ASSET_REPLY_RULE = 'ASSET_REQUEST_ANSWERED';

/**
 * A webhook that paused itself after 20 failed sends in a row (API Plan 3,
 * Part D). Raised by services/webhooks.ts for the Management person who made
 * it, outside the scanner.
 */
export const WEBHOOK_PAUSED_RULE = 'WEBHOOK_PAUSED';

export const EXTERNAL_RULES = [
  ...EVENT_RULES,
  REVIEW_RULE,
  API_KEY_RULE,
  ...CREDENTIAL_RULES,
  FEEDBACK_NEW_RULE,
  FEEDBACK_REPLY_RULE,
  USAGE_REVIEW_RULE,
  PUSH_TURN_ON_AGAIN_RULE,
  ASSET_REQUESTS_RULE,
  ASSET_REPLY_RULE,
  WEBHOOK_PAUSED_RULE,
];
