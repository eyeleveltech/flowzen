import { logger } from '../utils/logger.js';
import { runWebhooks } from '../services/webhooks.js';

/**
 * Webhooks (API Plan 3, Part D): every minute, read new events and send what
 * is due. A retry waits its turn in the queue (services/webhooks.ts), so a
 * minute is as late as anything is ever sent. Nothing in tests.
 */
export function startWebhooks(intervalMs = 60_000) {
  if (process.env.NODE_ENV === 'test') return;
  const run = () => runWebhooks().catch((e) => logger.error(`Webhooks error: ${e}`));
  void run();
  setInterval(run, intervalMs);
}
