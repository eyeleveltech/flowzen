import type { Request, Response, NextFunction } from 'express';
import { verifyJwt } from '../utils/jwt.js';
import { prisma } from '../lib/prisma.js';
import {
  type PermissionKey,
  ROLE_PRESET_PERMISSIONS,
  type RolePreset,
} from '@flowzen/shared';

export interface UserSession {
  userId: string;
  organizationId: string;
  email: string;
  name: string;
  preset: RolePreset;
  permissions: PermissionKey[];
  active: boolean;
}

export interface AuthRequest extends Request {
  user?: UserSession;
}

/**
 * Marks a request the public API (routes/apiV1.ts) is running through one of
 * the app's own routes, already authenticated as an API key's creator.
 *
 * A Symbol rather than a header or a field, so nothing arriving over the wire
 * can set it: only code in this process holds the symbol. That is what lets
 * `authenticate` accept the user already on the request without a session,
 * and still refuse an API key everywhere else.
 */
export const API_DISPATCH = Symbol('flowzen.apiDispatch');

/** The person as every route sees them, from their row: preset defaults plus their own switches. */
export function sessionOf(dbUser: {
  id: string;
  organizationId: string;
  email: string;
  name: string;
  preset: string;
  permissions: string[];
  active: boolean;
}): UserSession {
  const presetKey = (dbUser.preset as RolePreset) || 'EMPLOYEE';
  return {
    userId: dbUser.id,
    organizationId: dbUser.organizationId,
    email: dbUser.email,
    name: dbUser.name,
    preset: presetKey,
    permissions: resolvePermissions(presetKey, (dbUser.permissions as PermissionKey[]) ?? []),
    active: dbUser.active,
  };
}

/**
 * Resolves all permissions for a user from their preset and custom overrides.
 */
export function resolvePermissions(preset: RolePreset, customPermissions: (PermissionKey | string)[] = []): PermissionKey[] {
  const defaults = ROLE_PRESET_PERMISSIONS[preset] || [];
  return Array.from(new Set([...defaults, ...(customPermissions as PermissionKey[])]));
}

/**
 * Checks whether a user has a specific permission key.
 */
export function hasPermission(user: UserSession, permission: PermissionKey): boolean {
  if (!user.active) return false;
  // setup.admin or MANAGEMENT has universal master bypass
  if (user.permissions.includes('setup.admin') || user.preset === 'MANAGEMENT') {
    return true;
  }
  return user.permissions.includes(permission);
}

/**
 * Live session resolver & JWT authenticating middleware.
 */
export async function authenticate(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // The public API running one of these routes for a key it has already
    // checked. Unreachable from outside the process — see API_DISPATCH.
    if ((req as AuthRequest & { [API_DISPATCH]?: boolean })[API_DISPATCH] && req.user) {
      next();
      return;
    }

    let token: string | undefined;

    // 1. Bearer header
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    }

    // An API key only opens /api/v1 and /api/mcp. Said plainly, rather than
    // the "expired session" a key would otherwise get from the JWT check.
    if (token?.startsWith('fz_live_')) {
      res.status(401).json({
        success: false,
        error: 'API keys only work on /api/v1 and /api/mcp. This address needs a signed-in session.',
        code: 'API_KEY_NOT_ACCEPTED_HERE',
      });
      return;
    }

    // 2. Cookie fallback
    if (!token && req.cookies && req.cookies.token) {
      token = req.cookies.token;
    }

    if (!token) {
      res.status(401).json({ success: false, error: 'Authentication token missing' });
      return;
    }

    /*
     * jwt.verify throws on an expired, tampered or garbled token. Thrown here,
     * it reached the error handler as a 500 "Something went wrong" — and the
     * web app sends people to sign in only on a 401, so a session that had
     * simply expired left them stuck on an error instead of the login page.
     */
    let payload: ReturnType<typeof verifyJwt> | null;
    try {
      payload = verifyJwt(token);
    } catch {
      payload = null;
    }
    if (!payload || !payload.userId) {
      res.status(401).json({ success: false, error: 'Invalid or expired session' });
      return;
    }

    // Resolve user state from database
    const dbUser = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        organizationId: true,
        email: true,
        name: true,
        preset: true,
        permissions: true,
        active: true,
        sessionsValidFrom: true,
      },
    });

    if (!dbUser || !dbUser.active) {
      res.status(401).json({ success: false, error: 'User account is inactive or removed' });
      return;
    }

    // A password change stamps `sessionsValidFrom`, which retires every token
    // issued before it — the "you will be signed out everywhere" the profile
    // screen promises. `iat` is whole seconds, so the instant is floored to the
    // second; a token minted in the same second as the change survives, which
    // is the new one being issued by that very request.
    if (dbUser.sessionsValidFrom && typeof payload.iat === 'number') {
      const validFrom = Math.floor(dbUser.sessionsValidFrom.getTime() / 1000);
      if (payload.iat < validFrom) {
        res.status(401).json({ success: false, error: 'Session ended. Please sign in again.' });
        return;
      }
    }

    req.user = sessionOf(dbUser);

    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware: Requires a specific permission key.
 */
/**
 * Management, and only management.
 *
 * Not a permission switch, because no permission says what this means. The
 * closest is `money.figures`, and ACCOUNTS carries it — so gating on that
 * would let the accounts desk through a door meant for the people who run the
 * business. `setup.admin` is wrong for the same reason in reverse: it is about
 * configuring the app, not about being senior.
 *
 * So this reads the PRESET, which is the only thing in the model that means
 * "runs the business". Note that `hasPermission` lets MANAGEMENT through every
 * permission gate by design; this is the one place that fact is not enough,
 * because here the preset IS the requirement rather than a shortcut past it.
 */
export function requireManagement(detail = 'The assistant answers with figures across the whole business.') {
  return function managementGate(req: AuthRequest, res: Response, next: NextFunction): void {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    if (!req.user.active || req.user.preset !== 'MANAGEMENT') {
      res.status(403).json({
        success: false,
        error: 'This is for management only.',
        detail,
      });
      return;
    }
    next();
  };
}

export function requirePermission(permission: PermissionKey) {
  return function permissionGate(req: AuthRequest, res: Response, next: NextFunction): void {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    if (!hasPermission(req.user, permission)) {
      res.status(403).json({
        success: false,
        error: 'Insufficient permissions',
        detail: `This action requires the '${permission}' permission switch.`,
      });
      return;
    }

    next();
  };
}

/**
 * Any one of several permissions.
 *
 * For the handful of things two different jobs genuinely both do. A proforma
 * is the obvious one: selling raises it against a proposal (`pipeline.*`), and
 * Accounts raises one against every retainer month (`money.figures`) — Accounts
 * holds no pipeline switch, so a single gate left them unable to bill.
 */
export function requireAnyPermission(...permissions: PermissionKey[]) {
  return function anyPermissionGate(req: AuthRequest, res: Response, next: NextFunction): void {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    if (!permissions.some((p) => hasPermission(req.user!, p))) {
      res.status(403).json({
        success: false,
        error: 'Insufficient permissions',
        detail: `This action requires one of: ${permissions.map((p) => `'${p}'`).join(', ')}.`,
      });
      return;
    }

    next();
  };
}

/**
 * Legacy compatibility alias for existing role checks
 */
export function requireRole(minRole: string) {
  return function roleGate(req: AuthRequest, res: Response, next: NextFunction): void {
    if (!req.user) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }
    const map: Record<string, PermissionKey> = {
      MEMBER: 'work.own',
      SALES: 'pipeline.read',
      MANAGER: 'work.team',
      ADMIN: 'setup.admin',
      SUPER_ADMIN: 'setup.admin',
    };
    const needed = map[minRole] || 'work.own';
    if (!hasPermission(req.user, needed)) {
      res.status(403).json({ success: false, error: 'Insufficient permissions' });
      return;
    }
    next();
  };
}

/**
 * Legacy module gate compatibility
 */
export function requireModule(_mod: string) {
  return function moduleGate(_req: AuthRequest, _res: Response, next: NextFunction): void {
    next();
  };
}

/**
 * Self-action guard.
 */
export function notSelf(paramName = 'id', message = 'You cannot perform this action on your own account.') {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (req.user && req.params[paramName] === req.user.userId) {
      res.status(403).json({ success: false, error: message });
      return;
    }
    next();
  };
}
