import { Router, type Response, type NextFunction } from 'express';
import { authenticate, requireManagement, type AuthRequest } from '../middleware/auth.js';
import { ttlCache } from '../utils/ttlCache.js';
import { founderStats, type FounderStats } from '../services/founderStats.js';
import { FOUNDER_PERMISSION } from './users.js';

/**
 * GET /api/founder — the Founder page (founder page plan): how the business is
 * doing over the last 12 months and this one.
 *
 * Management AND the "Founder page" switch ticked for them: the Management
 * bypass does not stand in for it, because the page shows profit across every
 * client and names people. Nobody has it until somebody ticks it.
 *
 * Monthly trends, so held ten minutes per organisation. `?refresh=1` works it
 * out again — at most once a minute per organisation.
 */

export const founderRouter = Router();
founderRouter.use(authenticate);

export const FOUNDER_CACHE_MS = 10 * 60_000;
export const FOUNDER_REFRESH_MS = 60_000;
const cache = ttlCache<FounderStats>(FOUNDER_CACHE_MS, 100);
const lastRefresh = new Map<string, number>();

/** For the tests: start clean. */
export const forgetFounderCache = () => {
  lastRefresh.clear();
  cache.forgetPrefix('');
};

founderRouter.get('/', requireManagement('The Founder page is for management only.'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    // The switch itself, never the bypass.
    if (!req.user!.permissions.includes(FOUNDER_PERMISSION)) {
      res.status(403).json({ success: false, error: 'The Founder page has not been turned on for you. It is ticked per person in Team → Access.' });
      return;
    }
    const orgId = req.user!.organizationId;
    const now = Date.now();
    let refreshed = false;
    if (req.query.refresh === '1') {
      const last = lastRefresh.get(orgId) ?? 0;
      if (now - last >= FOUNDER_REFRESH_MS) {
        cache.forget(orgId);
        lastRefresh.set(orgId, now);
        refreshed = true;
      }
    }
    const stats = await cache.get(orgId, () => founderStats(orgId, new Date(now)), now);
    res.json({ success: true, ...stats, refreshed });
  } catch (e) {
    next(e);
  }
});
