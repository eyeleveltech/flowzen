import { Router, type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import crypto from 'node:crypto';
import rateLimit from 'express-rate-limit';
import { prisma } from '../lib/prisma.js';
import { generateToken } from '../utils/jwt.js';
import { escapeHtml } from '../utils/html.js';
import { comparePassword, hashPassword } from '../utils/password.js';
import { authenticate, type AuthRequest, resolvePermissions } from '../middleware/auth.js';
import { roleForPreset } from '../utils/roles.js';
import { sendMail } from '../utils/mailer.js';
import { departmentsHeadedBy } from '../services/departmentPage.js';

export const authRouter = Router();

const emailKey = (req: { body?: { email?: unknown } }): string =>
  typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';

const ipKey = (ip: string | undefined): string => {
  if (!ip) return 'unknown';
  if (!ip.includes(':')) return ip;
  return ip.split(':').slice(0, 4).join(':');
};

const accountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => emailKey(req) || `ip:${ipKey(req.ip)}`,
  message: {
    success: false,
    error: 'Too many attempts for this account. Try again in a few minutes.',
  },
});

const addressLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKey(req.ip),
  message: { success: false, error: 'Too many attempts from this network. Try again in a few minutes.' },
});

const authLimiter: RequestHandler = (req, res, next) =>
  addressLimiter(req, res, (err?: unknown) =>
    err ? next(err) : accountLimiter(req, res, next),
  );

const issueSession = (
  res: Response,
  user: { id: string; email: string; organizationId: string; preset: string },
) => {
  const token = generateToken({
    userId: user.id,
    email: user.email,
    preset: user.preset,
    organizationId: user.organizationId,
  });

  res.cookie('token', token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });

  return token;
};

// ── Register Workspace ──────────────────────────────────────────────────────

const registerSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  organizationName: z.string().min(1, 'Organization name is required'),
});

authRouter.post('/register', authLimiter, async (req, res: Response, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    /*
     * Registration creates a workspace, so it is a first-run door, not a
     * sign-up page.
     *
     * It had no gate at all: no invite token, no admin check, nothing but a
     * rate limit and email uniqueness. Anyone who could reach the API could
     * create their own organisation and a MANAGEMENT account inside this
     * deployment. Tenancy is scoped by organizationId so they could not read
     * anybody else's rows — but they would be on the server, in the database,
     * and able to send through whatever SMTP account it is configured with.
     *
     * This instance is one studio's, not a product other people sign up to.
     * So: the first workspace may be created by whoever reaches it first,
     * which is how a fresh deployment gets its admin, and every account after
     * that arrives by invitation (POST /users/invite, setup.admin only).
     */
    /*
     * Closed (12 Nov): Flowzen is this studio's alone, and nobody sets up an
     * account for themselves — everybody arrives by invitation. The one way
     * in is a brand-new, empty server whose operator sets
     * ALLOW_FIRST_RUN_SETUP=true for the few minutes it takes to create the
     * first admin, and then removes it. The sign-up page is gone from the app.
     */
    const firstRunOpen = process.env.ALLOW_FIRST_RUN_SETUP === 'true';
    const alreadySetUp = await prisma.organization.count();
    if (alreadySetUp > 0 || !firstRunOpen) {
      res.status(403).json({
        success: false,
        error:
          alreadySetUp > 0
            ? 'This workspace is already set up. Ask an administrator to invite you.'
            : 'Sign-up is closed. Ask an administrator to invite you.',
      });
      return;
    }

    const { name, email, password, organizationName } = parsed.data;
    const cleanEmail = email.toLowerCase().trim();

    const existingUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
    });

    if (existingUser) {
      res.status(400).json({ success: false, error: 'An account with this email already exists.' });
      return;
    }

    const passwordHash = await hashPassword(password);

    // Create Organization and Admin User
    const org = await prisma.organization.create({
      data: {
        name: organizationName.trim(),
        currency: 'INR',
        timezone: 'Asia/Kolkata',
        proformaPrefix: 'EL/PI/',
      },
    });

    // Everybody is in a department, starting with the person who registered.
    const management = await prisma.department.create({
      data: { organizationId: org.id, name: 'Management', sortOrder: 0 },
    });

    const adminUser = await prisma.user.create({
      data: {
        organizationId: org.id,
        name: name.trim(),
        email: cleanEmail,
        passwordHash,
        departmentId: management.id,
        preset: 'MANAGEMENT',
        monthlyCost: 0,
        permissions: [
          'work.own',
          'work.team',
          'work.all',
          'pipeline.read',
          'pipeline.write',
          'company.read',
          'company.write',
          'money.figures',
          'cost.enter',
          'setup.admin',
        ],
        active: true,
      },
    });

    const effectivePermissions = resolvePermissions(adminUser.preset, adminUser.permissions);
    const token = issueSession(res, adminUser);

    res.status(201).json({
      success: true,
      token,
      user: {
        id: adminUser.id,
        name: adminUser.name,
        email: adminUser.email,
        dept: management.name,
        preset: adminUser.preset,
        role: roleForPreset(adminUser.preset),
        permissions: effectivePermissions,
        organization: {
          id: org.id,
          name: org.name,
          currency: org.currency,
          timezone: org.timezone,
        },
      },
    });
  } catch (error: any) {
    console.error('REGISTRATION ERROR:', error);
    next(error);
  }
});

// ── Login ───────────────────────────────────────────────────────────────────

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/**
 * Where a sign-in came from, for the activity log: the address and, roughly,
 * the browser. Roughly on purpose — "Chrome on Windows" is what somebody
 * reading the log can recognise as their own laptop or not; the full
 * user-agent string is noise.
 */
const signInFrom = (req: { ip?: string; headers: Record<string, unknown> }) => {
  const ua = String(req.headers['user-agent'] ?? '');
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Safari\//.test(ua)
            ? 'Safari'
            : null;
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad/.test(ua)
      ? 'iPhone'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X/.test(ua)
          ? 'Mac'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return {
    ip: req.ip ?? null,
    device: browser && os ? `${browser} on ${os}` : (browser ?? os),
  };
};

/**
 * Sign-ins go in the activity log — who got in, when, from where — and so do
 * wrong passwords against a real account, which is the line somebody looks for
 * when they wonder whether their account is being tried.
 *
 * Never allowed to stand between a person and signing in: a log write that
 * fails is swallowed, not surfaced as a failed login.
 */
const logSignIn = async (
  user: { id: string; organizationId: string },
  verb: 'signed_in' | 'sign_in_failed' | 'invite_accepted',
  req: { ip?: string; headers: Record<string, unknown> },
) => {
  try {
    await prisma.activity.create({
      data: {
        organizationId: user.organizationId,
        entityType: 'User',
        entityId: user.id,
        // A failed attempt is not something the account holder did.
        actorId: verb === 'sign_in_failed' ? null : user.id,
        verb,
        payload: signInFrom(req),
      },
    });
  } catch {
    // The log is not the door.
  }
};

export const LOGIN_REFUSED = 'That email and password do not match.';

/** A hash nobody's password matches, so an unknown email costs a bcrypt compare too. */
let noAccount: Promise<string> | null = null;
const noAccountHash = () => (noAccount ??= hashPassword(crypto.randomBytes(24).toString('hex')));

authRouter.post('/login', authLimiter, async (req, res: Response, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const { email, password } = parsed.data;
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      include: { organization: true, department: { select: { name: true } } },
    });

    /*
     * One answer for a wrong email and a wrong password, and the same work
     * done for both: an unknown email used to come back at once with its own
     * message, which told anyone which addresses have accounts here. That a
     * login is switched off is said only to someone who knows its password.
     */
    const validPassword = await comparePassword(password, user?.passwordHash ?? (await noAccountHash()));
    if (!user || !validPassword) {
      if (user) await logSignIn(user, 'sign_in_failed', req);
      res.status(401).json({ success: false, error: LOGIN_REFUSED });
      return;
    }
    if (!user.active) {
      res.status(401).json({ success: false, error: 'This login is switched off. Ask your admin to turn it back on.' });
      return;
    }

    const effectivePermissions = resolvePermissions(user.preset, user.permissions);
    const token = issueSession(res, user);
    await logSignIn(user, 'signed_in', req);

    res.json({
      success: true,
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        dept: user.department?.name ?? '',
        preset: user.preset,
        role: roleForPreset(user.preset),
        permissions: effectivePermissions,
        // The departments they head — what puts "My department" in the sidebar.
        headOf: (await departmentsHeadedBy(user.organizationId, user.id)).map((d) => d.id),
        // Their own menu (Ease Plan 3) — pinned and hidden sidebar hrefs, as
        // saved. The sidebar shows only those they can open now.
        navPinned: user.navPinned,
        navHidden: user.navHidden,
        organization: {
          id: user.organization.id,
          name: user.organization.name,
          currency: user.organization.currency,
          timezone: user.organization.timezone,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── Accept Invite ────────────────────────────────────────────────────────────
//
// The invite (POST /users/invite) already created the row, with a random
// unusable passwordHash and active: false — accepting only activates it and
// sets the real password, same split the frontend's own doc comment expects
// ("Accepting only ACTIVATES the account — the invitation created it").

const acceptInviteSchema = z.object({
  token: z.string().min(1),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

authRouter.post('/accept-invite', authLimiter, async (req, res: Response, next) => {
  try {
    const parsed = acceptInviteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const { token, password } = parsed.data;
    const user = await prisma.user.findFirst({
      where: { inviteToken: token, inviteTokenExpiresAt: { gt: new Date() } },
      include: { organization: true },
    });

    if (!user) {
      res.status(400).json({ success: false, error: 'This invite link is invalid or has expired. Ask whoever invited you to resend it.' });
      return;
    }

    const passwordHash = await hashPassword(password);
    const activated = await prisma.user.update({
      where: { id: user.id },
      // A fresh start: a cookie left from before the account was switched off
      // and invited again stops working.
      data: { passwordHash, active: true, inviteToken: null, inviteTokenExpiresAt: null, sessionsValidFrom: new Date() },
      include: { department: { select: { name: true } } },
    });

    const effectivePermissions = resolvePermissions(activated.preset, activated.permissions);
    const sessionToken = issueSession(res, activated);
    await logSignIn(activated, 'invite_accepted', req);

    res.json({
      success: true,
      token: sessionToken,
      user: {
        id: activated.id,
        name: activated.name,
        email: activated.email,
        dept: activated.department?.name ?? '',
        preset: activated.preset,
        role: roleForPreset(activated.preset),
        permissions: effectivePermissions,
        organization: {
          id: user.organization.id,
          name: user.organization.name,
          currency: user.organization.currency,
          timezone: user.organization.timezone,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── Set a New Password From an Admin-Issued Link ────────────────────────────
//
// /reset-password has always been a finished screen pointing at a route that
// was never written, so anybody who forgot their password was locked out for
// good — there is no other way back into an account.
//
// The design is the one that screen documents: no self-service "forgot my
// password" form, because a token has to REACH the person and the deployment
// cannot assume its mail server will. An admin generates the link from the
// Team screen (POST /users/:id/reset-link) and hands it over, exactly as
// invitations already work.


// ── Forgot password ─────────────────────────────────────────────────────────
//
// §16: "Auth | Email and password ... Password reset by email."
//
// Half of this existed: an admin could issue a link from Team, and
// POST /reset-password below consumes it. What was missing was the person
// being able to ask for one themselves — so the login screen said to go and
// find an admin, and out of hours that is the end of the working day.
//
// ─── Why the answer never changes ───────────────────────────────────────────
//
// This endpoint is unauthenticated, so "no account with that address" would
// turn it into a way to find out who works here. It answers identically
// whether the address is a real account, a former employee, or nonsense, and
// it never says whether mail was actually sent. The only party who learns
// anything is whoever can read that inbox.
//
// Rate limited by the same two-stage limiter as login: per address, then per
// account, so a list of guessed addresses gets nowhere.

/** A name goes into the HTML of an email, so it is escaped like any other markup. */
const escapeForMail = escapeHtml;

/** Short, because a live reset link is a live credential. */
const FORGOT_VALID_MINUTES = 60;

const forgotSchema = z.object({
  email: z.string().email('Enter the email address you sign in with'),
});

/** The same reply in every case. Deliberately says "if", not "we have sent". */
const FORGOT_REPLY = {
  success: true,
  message: 'If that address has an account here, a link to set a new password is on its way.',
};

authRouter.post('/forgot-password', authLimiter, async (req, res: Response, next) => {
  try {
    const parsed = forgotSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const email = parsed.data.email.trim().toLowerCase();
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true, active: true, organizationId: true },
    });

    // An account that has been switched off is not a password problem, and
    // sending a working link to one would quietly undo the switching off.
    if (!user || !user.active) {
      res.json(FORGOT_REPLY);
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + FORGOT_VALID_MINUTES * 60 * 1000);

    await prisma.user.update({
      where: { id: user.id },
      data: { resetToken: token, resetTokenExpiresAt: expiresAt },
    });

    const base = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
    const link = `${base}/reset-password?token=${token}`;

    try {
      await sendMail(user.organizationId, {
        to: user.email,
        subject: 'Set a new Flowzen password',
        html: `
          <p>Hello ${escapeForMail(user.name)},</p>
          <p>Somebody asked to reset the password for this Flowzen account. If that was you, use the link below. It works once and expires in ${FORGOT_VALID_MINUTES} minutes.</p>
          <p><a href="${escapeHtml(link)}">Set a new password</a></p>
          <p>If it was not you, nothing has changed and you can ignore this. Your current password still works.</p>
        `,
        text: `Somebody asked to reset the password for this Flowzen account.\n\nIf that was you: ${link}\n\nThe link works once and expires in ${FORGOT_VALID_MINUTES} minutes. If it was not you, nothing has changed.`,
      });
    } catch {
      // Mail not configured, or the server refused it. The reply is the same
      // either way — saying "we could not send it" to an unauthenticated
      // caller confirms the account exists.
    }

    // §16: every update writes an Activity row. Issuing a reset token is one,
    // and it is the row that answers "who asked for this, and when".
    await prisma.activity.create({
      data: {
        organizationId: user.organizationId,
        entityType: 'User',
        entityId: user.id,
        actorId: user.id,
        verb: 'password_reset_requested',
        payload: { expiresInMinutes: FORGOT_VALID_MINUTES },
      },
    });

    res.json(FORGOT_REPLY);
  } catch (error) {
    next(error);
  }
});

const resetSchema = z.object({
  token: z.string().min(1, 'This link is missing its token'),
  password: z.string().min(8, 'Use at least 8 characters'),
});

authRouter.post('/reset-password', authLimiter, async (req, res, next) => {
  try {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const { token, password } = parsed.data;

    const user = await prisma.user.findUnique({
      where: { resetToken: token },
      include: { organization: true },
    });

    // One message for "no such token" and "expired" alike — telling them apart
    // turns a guessed token into a probe for which ones once existed.
    if (!user || !user.resetTokenExpiresAt || user.resetTokenExpiresAt < new Date()) {
      res.status(400).json({ success: false, error: 'This link has expired. Ask an admin for a fresh one.' });
      return;
    }
    /*
     * Not an account that was switched off or taken off the team. A link
     * asked for while they still worked here used to sign them back in and
     * switch the account on again — undoing the switch-off without anybody
     * deciding to. An invitation still waiting (a token on the record) is the
     * one inactive account a reset may open.
     */
    if (user.removedAt || (!user.active && !user.inviteToken)) {
      res.status(400).json({ success: false, error: 'This link has expired. Ask an admin for a fresh one.' });
      return;
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(password),
        resetToken: null,
        resetTokenExpiresAt: null,
        // The screen promises every other device is signed out. Stamping this
        // is what makes that true of stateless tokens.
        sessionsValidFrom: new Date(),
        // A locked-out person coming back through a reset link is the same
        // event as accepting an invitation: the account becomes usable.
        active: true,
      },
      include: { department: { select: { name: true } } },
    });

    const effectivePermissions = resolvePermissions(updated.preset, updated.permissions);
    const sessionToken = issueSession(res, updated);

    await prisma.activity.create({
      data: {
        organizationId: user.organizationId,
        entityType: 'User',
        entityId: user.id,
        actorId: user.id,
        verb: 'password_reset',
        payload: {},
      },
    });

    res.json({
      success: true,
      token: sessionToken,
      user: {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        dept: updated.department?.name ?? '',
        preset: updated.preset,
        role: roleForPreset(updated.preset),
        permissions: effectivePermissions,
        organization: {
          id: user.organization.id,
          name: user.organization.name,
          currency: user.organization.currency,
          timezone: user.organization.timezone,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── Get Current Session User ────────────────────────────────────────────────

authRouter.get('/me', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.userId },
      include: { organization: true, department: { select: { name: true } } },
    });

    if (!user || !user.active) {
      res.status(401).json({ success: false, error: 'Account not found or inactive' });
      return;
    }

    const effectivePermissions = resolvePermissions(user.preset, user.permissions);

    res.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        dept: user.department?.name ?? '',
        preset: user.preset,
        role: roleForPreset(user.preset),
        permissions: effectivePermissions,
        // The departments they head — what puts "My department" in the sidebar
        // and opens /my-department (Department head page plan).
        headOf: (await departmentsHeadedBy(user.organizationId, user.id)).map((d) => d.id),
        // Their own menu (Ease Plan 3): what the sidebar reads on every load.
        // As saved — the sidebar filters again by what they can open now, so a
        // pin on a screen they have since lost simply does not show.
        navPinned: user.navPinned,
        navHidden: user.navHidden,
        // Strip monthlyCost if user lacks setup.admin
        monthlyCost: effectivePermissions.includes('setup.admin') ? user.monthlyCost : undefined,
        organization: {
          id: user.organization.id,
          name: user.organization.name,
          currency: user.organization.currency,
          timezone: user.organization.timezone,
          proformaPrefix: user.organization.proformaPrefix,
        },
      },
    });
  } catch (error) {
    next(error);
  }
});

// ── Logout ──────────────────────────────────────────────────────────────────

authRouter.post('/logout', (req, res: Response) => {
  res.clearCookie('token', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
  });
  res.json({ success: true, message: 'Logged out successfully' });
});
