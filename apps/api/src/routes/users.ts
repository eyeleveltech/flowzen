import { Router, type Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import { prisma } from '../lib/prisma.js';
import { personOut } from '../services/taskPeople.js';
import { changesBetween } from '../utils/activityDiff.js';
import { emitToOrganization } from '../sse.js';
import { authenticate, requirePermission, hasPermission, type AuthRequest } from '../middleware/auth.js';
import { departmentFor } from './departments.js';
import { roleForPreset } from '../utils/roles.js';
import { hashPassword } from '../utils/password.js';
import { sendMail } from '../utils/mailer.js';
import { escapeHtml } from '../utils/html.js';
import { logger } from '../utils/logger.js';
import { Prisma, RolePreset } from '@prisma/client';
import { bookValue } from '../utils/assetValue.js';
import { teamScope } from '../services/teamScope.js';
import { managementAccessLost } from '../services/credentials.js';
import { rehomeOpenTasks } from '../services/departmentMembership.js';
import { smallItemsHeldBy } from '../services/stockItems.js';

const PERMISSION_KEYS = [
  'work.own', 'work.team', 'work.all',
  'company.read', 'company.write',
  'pipeline.read', 'pipeline.write',
  'money.status', 'money.figures',
  'cost.enter', 'reports.read', 'setup.admin',
  // The per-user escape hatch the asset plan leans on: a studio manager on the
  // HEAD preset who should issue gear gets this one switch added here, rather
  // than the whole MANAGEMENT preset being widened for one person.
  'asset.manage',
  // "Connect AI apps": may let Claude or ChatGPT sign in as them (API Plan 2).
  // In no preset — Management ticks it per person.
  'api.connect',
  // "Founder page" (founder page plan): business trends with income and profit
  // across every client. In no preset, Management only — see the PATCH below.
  'founder.view',
] as const;

/** The Founder page's own switch. Never a stand-in: Management needs it ticked. */
export const FOUNDER_PERMISSION = 'founder.view' as const;

/**
 * A Management account is Management's to look after.
 *
 * `setup.admin` can be ticked for somebody who is not Management (an office
 * manager running people and numbering), and promoting anybody TO Management
 * was already refused to them. But a password link, an invitation link, a new
 * login email, switching the account off or changing its access all hand
 * over — or take away — the account itself: a reset link for the founder is
 * the founder's Logins, Zen and every figure. So each of those is refused
 * unless the caller is Management too. Their own account is not affected:
 * the self rules further down already cover that.
 */
function managementAccountRefusal(req: AuthRequest, target: { id: string; preset: RolePreset }): string | null {
  if (target.preset !== RolePreset.MANAGEMENT) return null;
  if (target.id === req.user!.userId) return null;
  if (req.user!.preset === RolePreset.MANAGEMENT) return null;
  return 'Only Management can change a Management account.';
}

export const usersRouter = Router();

usersRouter.use(authenticate);

// ── The people here ─────────────────────────────────────────────────────────
//
// Settings' Team tab and every "who works here" list read this. It had no
// route, and the caller swallowed the 404 into an empty array — so the tab
// rendered "Just you so far." to an organisation of twelve.
//
// WHO IS ASKING decides the shape. Manager and above get the full record;
// below that this is a picker — name, job title, whether the account is live
// — because a Member has no reason to learn everyone's phone number. A Head
// gets the full record for the people of the departments they lead, and
// themselves; everybody else is in the list the picker way.

usersRouter.get('/', async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const detailed = hasPermission(req.user!, 'work.team');
    const scope = await teamScope(req.user!);

    const users = await prisma.user.findMany({
      // Not anybody taken off the team (DELETE /users/:id below).
      where: { organizationId: orgId, removedAt: null },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        designation: true,
        active: true,
        inviteToken: true,
        inviteTokenExpiresAt: true,
        ...(detailed
          ? {
              email: true,
              phone: true,
              preset: true,
              createdAt: true,
              department: { select: { id: true, name: true } },
              extraDepartments: { select: { department: { select: { id: true, name: true } } } },
            }
          : {}),
      },
    });

    // A Head's people: in a department they lead, as main or "also works in" (Departments Plan 5).
    const mine = (u: any) =>
      scope.all ||
      u.id === req.user!.userId ||
      (u.department && scope.departmentIds.includes(u.department.id)) ||
      (u.extraDepartments ?? []).some((e: any) => scope.departmentIds.includes(e.department.id));

    res.json(
      users.map((u: any) => ({
        id: u.id,
        name: u.name,
        // Nothing in this app uploads a picture; the lists draw initials.
        avatar: null,
        designation: u.designation,
        // An invited person exists but cannot sign in yet — `active: false`
        // with a token still on the record is PENDING, not switched off.
        status: u.active ? 'ACTIVE' : u.inviteToken ? 'PENDING' : 'INACTIVE',
        ...(detailed && mine(u)
          ? {
              email: u.email,
              phone: u.phone,
              role: roleForPreset(u.preset),
              // The record, not the text — its id is what filters and pickers use.
              department: u.department ? { id: u.department.id, name: u.department.name } : null,
              // The other departments they also work in (Departments Plan 5).
              alsoIn: (u.extraDepartments ?? []).map((e: any) => ({ id: e.department.id, name: e.department.name })),
              joiningDate: u.createdAt.toISOString(),
              // A pending invitation whose link has lapsed: it needs resending,
              // not chasing — the person cannot accept it however often asked.
              inviteExpired:
                !u.active && Boolean(u.inviteToken) && Boolean(u.inviteTokenExpiresAt) && u.inviteTokenExpiresAt < new Date(),
            }
          : {}),
      })),
    );
  } catch (error) {
    next(error);
  }
});

// ── Issue a password-reset link ─────────────────────────────────────────────
//
// The other half of /reset-password. Somebody who has forgotten their password
// has no way back in on their own — there is no self-service form, because a
// token has to reach the person and this deployment cannot assume its mail
// server will. An admin presses this and hands the link over.
//
// The link is always returned, emailed or not, for the same reason an
// invitation's is: an admin who cannot see it has no way to unblock anybody
// the first time a mail server refuses a connection.

const RESET_VALID_MINUTES = 60;

usersRouter.post('/:id/reset-link', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const user = await prisma.user.findFirst({ where: { id, organizationId: orgId } });
    if (!user) {
      res.status(404).json({ success: false, error: 'Person not found' });
      return;
    }
    const refused = managementAccountRefusal(req, user);
    if (refused) {
      res.status(403).json({ success: false, error: refused });
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + RESET_VALID_MINUTES * 60 * 1000);

    await prisma.user.update({
      where: { id },
      data: { resetToken: token, resetTokenExpiresAt: expiresAt },
    });

    const base = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
    const link = `${base}/reset-password?token=${token}`;

    let emailed = false;
    let emailFailure: 'NOT_CONFIGURED' | 'SEND_FAILED' | undefined;
    try {
      await sendMail(orgId, {
        to: user.email,
        subject: 'Set a new Flowzen password',
        text: `Hello ${user.name}, choose a new password: ${link} (the link stops working in an hour).`,
        html: `<p>Hello ${escapeHtml(user.name)},</p>
<p>An admin has issued a new password link for your Flowzen account.</p>
<p><a href="${escapeHtml(link)}">Choose a new password</a></p>
<p>The link stops working in an hour. If you did not expect this, ignore it. Nothing has changed yet.</p>`,
      });
      emailed = true;
    } catch (e) {
      const message = (e as Error).message;
      // The two failures ask for different things of the admin: configure mail,
      // or just hand the link over this once.
      emailFailure = message.includes('No mail server is configured') ? 'NOT_CONFIGURED' : 'SEND_FAILED';
      logger.error(`Reset link email failed for ${user.email}: ${message}`);
    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'User',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'password_reset_link_issued',
        payload: { emailed },
      },
    });

    res.json({
      success: true,
      // The link, which the admin hands over when mail fails. Not the bare
      // token beside it: it is already inside the link, and a second copy in
      // the answer is one more place for it to be logged or cached.
      data: {
        link,
        expiresInMinutes: RESET_VALID_MINUTES,
        emailed,
        ...(emailFailure ? { emailFailure } : {}),
      },
      message: emailed
        ? `A reset link is on its way to ${user.email}.`
        : 'Link created. Mail did not go out, so hand it over yourself.',
    });
  } catch (error) {
    next(error);
  }
});

// ── Invite a person ─────────────────────────────────────────────────────────
//
// Creates the account with a random, never-handed-out password hash and
// active: false — it exists but can't sign in until /auth/accept-invite sets
// a real password. The link is always returned in the response either way
// (see `emailed`) — if no mail server is configured, or sending fails, the
// admin can still copy and send it themselves instead of the invite being
// silently stuck.

const inviteSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address'),
  /** Required: everybody is in exactly one department. Free text is gone. */
  departmentId: z.string({ required_error: 'Choose a department.' }).min(1, 'Choose a department.'),
  preset: z.nativeEnum(RolePreset),
});

const INVITE_VALID_DAYS = 7;

usersRouter.post('/invite', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = inviteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const { name, email, departmentId, preset } = parsed.data;
    const cleanEmail = email.toLowerCase().trim();

    // This organisation's, and not archived.
    const placed = await departmentFor(orgId, departmentId);
    if ('error' in placed) {
      res.status(400).json({ success: false, error: placed.error });
      return;
    }

    const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
    const comingBack = existing && existing.organizationId === orgId && !existing.active && existing.removedAt;
    if (existing && !comingBack) {
      // Say what to do instead — a bare refusal left no way forward for a
      // lapsed invitation or somebody coming back.
      const sameOrg = existing.organizationId === orgId;
      const error = !sameOrg
        ? 'Someone with this email is already in the system.'
        : existing.active
          ? `${existing.name} already has an account with this email.`
          : existing.inviteToken
            ? `${existing.name} was invited already. Use “Resend invite” under “Not signed in” on the Team page.`
            : `${existing.name} was switched off. Use “Switch back on” under “Not signed in” on the Team page.`;
      res.status(400).json({ success: false, error });
      return;
    }

    const inviteToken = crypto.randomBytes(32).toString('hex');
    const inviteTokenExpiresAt = new Date(Date.now() + INVITE_VALID_DAYS * 24 * 3600 * 1000);
    // Random and never returned to anyone — the account cannot be signed
    // into until accept-invite overwrites this with a real password.
    const placeholderHash = await hashPassword(crypto.randomBytes(32).toString('hex'));

    const invited = {
      name: name.trim(),
      passwordHash: placeholderHash,
      departmentId: placed.department.id,
      preset,
      permissions: [],
      active: false,
      inviteToken,
      inviteTokenExpiresAt,
    };
    // Somebody taken off the team earlier: the same row, invited afresh, so
    // their history stays theirs. Their old password stops working.
    const user = comingBack
      ? await prisma.user.update({ where: { id: existing.id }, data: { ...invited, removedAt: null } })
      : await prisma.user.create({
          data: { organizationId: orgId, email: cleanEmail, monthlyCost: 0, ...invited },
        });

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'User',
        entityId: user.id,
        actorId: req.user!.userId,
        verb: 'user_invited',
        payload: { name: user.name, email: user.email, preset },
      },
    });

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
    const inviteLink = `${appUrl}/accept-invite?token=${inviteToken}`;

    let emailed = false;
    try {
      await sendMail(orgId, {
        to: user.email,
        subject: "You're invited to Flowzen",
        html: `<p>Hi ${escapeHtml(user.name)},</p><p>You've been invited to Flowzen. <a href="${escapeHtml(inviteLink)}">Set your password</a> to get started. This link expires in ${INVITE_VALID_DAYS} days.</p>`,
        text: `Hi ${user.name}, you've been invited to Flowzen. Set your password: ${inviteLink} (expires in ${INVITE_VALID_DAYS} days)`,
      });
      emailed = true;
    } catch (mailErr) {
      logger.error(`Invite email to ${user.email} failed: ${mailErr}`);
    }

    // The team list on every other open tab is now wrong. Say so.
    emitToOrganization(orgId, 'member:changed', { userId: user.id });

    res.status(201).json({
      success: true,
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          dept: placed.department.name,
          departmentId: user.departmentId,
          preset: user.preset,
          active: user.active,
        },
        inviteToken,
        inviteLink,
        emailed,
      },
      message: emailed ? `Invite emailed to ${user.email}.` : 'Invite created. Mail did not go out, so share the link yourself.',
    });
  } catch (error) {
    next(error);
  }
});

// ── Send an invitation again ────────────────────────────────────────────────
//
// An invitation lapses after seven days, and there was nothing to do about it.
// Inviting the same email again was refused ("already in the system"), so a
// person who missed the mail for a week could never join — short of somebody
// editing the database. This issues a fresh link on the same account, and,
// like the first invitation, returns it whether or not the mail went out.

usersRouter.post('/:id/resend-invite', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const user = await prisma.user.findFirst({ where: { id, organizationId: orgId } });
    if (!user) {
      res.status(404).json({ success: false, error: 'Person not found' });
      return;
    }
    // An invitation link sets the password of whoever it was made for: for an
    // invited Management account, it is that account.
    const refused = managementAccountRefusal(req, user);
    if (refused) {
      res.status(403).json({ success: false, error: refused });
      return;
    }
    if (user.active) {
      res.status(409).json({ success: false, error: `${user.name} has already joined.` });
      return;
    }
    // No token: they joined once and were switched off. Another invitation
    // would hand them a new password without anybody deciding to let them back.
    if (!user.inviteToken) {
      res.status(409).json({
        success: false,
        error: `${user.name} was switched off, not invited. Switch them back on instead.`,
      });
      return;
    }

    const inviteToken = crypto.randomBytes(32).toString('hex');
    const inviteTokenExpiresAt = new Date(Date.now() + INVITE_VALID_DAYS * 24 * 3600 * 1000);
    await prisma.user.update({ where: { id }, data: { inviteToken, inviteTokenExpiresAt } });

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || 'http://localhost:3000';
    const inviteLink = `${appUrl}/accept-invite?token=${inviteToken}`;

    let emailed = false;
    let emailFailure: 'NOT_CONFIGURED' | 'SEND_FAILED' | undefined;
    try {
      await sendMail(orgId, {
        to: user.email,
        subject: "You're invited to Flowzen",
        html: `<p>Hi ${escapeHtml(user.name)},</p><p>You've been invited to Flowzen. <a href="${escapeHtml(inviteLink)}">Set your password</a> to get started. This link expires in ${INVITE_VALID_DAYS} days.</p>`,
        text: `Hi ${user.name}, you've been invited to Flowzen. Set your password: ${inviteLink} (expires in ${INVITE_VALID_DAYS} days)`,
      });
      emailed = true;
    } catch (e) {
      const message = (e as Error).message;
      emailFailure = message.includes('No mail server is configured') ? 'NOT_CONFIGURED' : 'SEND_FAILED';
      logger.error(`Invite resend to ${user.email} failed: ${message}`);
    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'User',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'user_invite_resent',
        payload: { name: user.name, email: user.email, emailed },
      },
    });

    emitToOrganization(orgId, 'member:changed', { userId: id });

    res.json({
      success: true,
      data: {
        inviteLink,
        expiresInDays: INVITE_VALID_DAYS,
        emailed,
        ...(emailFailure ? { emailFailure } : {}),
      },
      message: emailed
        ? `A new invitation is on its way to ${user.email}.`
        : 'New link created. Mail did not go out, so send it to them yourself.',
    });
  } catch (error) {
    next(error);
  }
});

// ── Edit access and cost ────────────────────────────────────────────────────
//
// `permissions` here is the FULL set of extra switches beyond whatever the
// preset already grants — resolvePermissions unions the two, and there is no
// way to revoke a preset-granted switch for one person short of moving them
// to a smaller preset. That's a real limit of the additive model, not a bug
// this endpoint works around.

const updateSchema = z.object({
  /*
   * A person's own details, which nothing could change.
   *
   * The only editable fields were their access, their cost and whether they
   * were switched on — so a misspelled name, or somebody who changed theirs,
   * stayed wrong for ever. `email` is the login, so a typo locks them out;
   * the unique index is what catches a clash and the handler turns it into a
   * sentence rather than a 500.
   */
  name: z.string().trim().min(1, 'A name is required').max(120).optional(),
  email: z.string().trim().email('That is not an email address').optional(),
  preset: z.nativeEnum(RolePreset).optional(),
  permissions: z.array(z.enum(PERMISSION_KEYS)).optional(),
  monthlyCost: z.number().min(0).optional(),
  /**
   * Which department. Never cleared: once placed, somebody can only be moved —
   * the edit form requires one, and so does this.
   */
  departmentId: z.string().min(1, 'Choose a department.').optional(),
  /**
   * "Also works in" (Departments Plan 5): the whole set of their OTHER
   * departments. Their main department is never one of them — listing it here
   * is ignored, and moving somebody's main department onto one of their
   * extras takes it out of the extras.
   */
  alsoIn: z.array(z.string().min(1)).max(30).optional(),
  /**
   * Turning somebody off. Refused with a 409 while they are still holding
   * company equipment, unless `force` says to record it anyway — see the note
   * on the handler below.
   */
  active: z.boolean().optional(),
  force: z.boolean().optional(),
});

// ── Take somebody off the "Not signed in" list ─────────────────────────────
//
// An invitation that will never be accepted, or a person who has left for
// good, used to sit under "Not signed in" on the Team page forever: there was
// Resend and Switch back on, and no way to say "not coming". This takes them
// off every list of people. Only somebody who cannot sign in — invited, or
// already switched off — never a live account, and never yourself.
//
// The row stays. Their name is on tasks, costs, salaries and the history, and
// deleting it would rewrite all of that; Flowzen does not hard delete what a
// person did (§16). The invitation link stops working at once. Inviting the
// same email later brings the row back as a fresh invitation.

usersRouter.delete('/:id', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const user = await prisma.user.findFirst({ where: { id, organizationId: orgId, removedAt: null } });
    if (!user) {
      res.status(404).json({ success: false, error: 'Person not found' });
      return;
    }
    if (user.id === req.user!.userId) {
      res.status(400).json({ success: false, error: 'You cannot remove yourself.' });
      return;
    }
    const refused = managementAccountRefusal(req, user);
    if (refused) {
      res.status(403).json({ success: false, error: refused });
      return;
    }
    if (user.active) {
      res.status(409).json({
        success: false,
        error: `${user.name} can still sign in. Switch their account off first, then remove them under “Not signed in”.`,
      });
      return;
    }

    const wasInvite = Boolean(user.inviteToken);
    await prisma.user.update({
      where: { id },
      data: {
        removedAt: new Date(),
        inviteToken: null,
        inviteTokenExpiresAt: null,
        resetToken: null,
        resetTokenExpiresAt: null,
        sessionsValidFrom: new Date(),
      },
    });
    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'User',
        entityId: id,
        actorId: req.user!.userId,
        verb: wasInvite ? 'user_invite_cancelled' : 'user_removed',
        payload: { name: user.name, email: user.email },
      },
    });
    emitToOrganization(orgId, 'member:changed', { userId: id });

    res.json({
      success: true,
      message: wasInvite ? `${user.name}’s invitation is cancelled.` : `${user.name} is off the team list.`,
    });
  } catch (error) {
    next(error);
  }
});

usersRouter.patch('/:id', requirePermission('setup.admin'), async (req: AuthRequest, res: Response, next) => {
  try {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.issues[0].message });
      return;
    }

    const orgId = req.user!.organizationId;
    const id = String(req.params.id);

    const existing = await prisma.user.findFirst({
      where: { id, organizationId: orgId },
      include: {
        department: { select: { name: true } },
        extraDepartments: { select: { departmentId: true, department: { select: { name: true } } } },
      },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Person not found' });
      return;
    }

    const { name, email, preset, permissions, monthlyCost, departmentId, alsoIn, active, force } = parsed.data;

    /*
     * Your own account: you cannot switch yourself off or change your own
     * access level. The only admin doing either left nobody able to run the
     * workspace — and /auth/register is closed once one exists. Somebody
     * else with Setup access changes yours.
     */
    if (id === req.user!.userId && (active === false || (preset !== undefined && preset !== existing.preset))) {
      res.status(400).json({
        success: false,
        error: active === false ? 'You cannot switch off your own account.' : 'You cannot change your own access level. Ask another admin.',
      });
      return;
    }
    // The login, the access level, the switches and whether the account works
    // at all are the account itself: for a Management account, Management's
    // call. Name, department and cost stay with whoever runs Setup.
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((p) => b.includes(p));
    const touchesAccount =
      (email !== undefined && email.toLowerCase() !== existing.email.toLowerCase()) ||
      (preset !== undefined && preset !== existing.preset) ||
      (permissions !== undefined && !sameSet(permissions, existing.permissions ?? [])) ||
      (active !== undefined && active !== existing.active);
    const refusedAccount = touchesAccount ? managementAccountRefusal(req, existing) : null;
    if (refusedAccount) {
      res.status(403).json({ success: false, error: refusedAccount });
      return;
    }

    // Making somebody Management opens Logins, Zen and every figure: only
    // Management may do it, not anyone handed the Setup switch.
    if (preset === RolePreset.MANAGEMENT && existing.preset !== RolePreset.MANAGEMENT && req.user!.preset !== RolePreset.MANAGEMENT) {
      res.status(403).json({ success: false, error: 'Only Management can give someone Management access.' });
      return;
    }

    /*
     * The Founder page names people and shows profit across every client, so
     * its switch is for Management only (founder page plan, decision 1):
     * ticking it for anybody else is refused, and only Management may tick it.
     * Moving somebody off Management takes it away with the preset.
     */
    const presetAfter = preset ?? existing.preset;
    const hadFounder = (existing.permissions ?? []).includes(FOUNDER_PERMISSION);
    const asksFounder = permissions?.includes(FOUNDER_PERMISSION) ?? false;
    if (asksFounder && presetAfter !== RolePreset.MANAGEMENT) {
      res.status(400).json({ success: false, error: 'The Founder page is for Management only.' });
      return;
    }
    if (asksFounder && !hadFounder && req.user!.preset !== RolePreset.MANAGEMENT) {
      res.status(403).json({ success: false, error: 'Only Management can give someone the Founder page.' });
      return;
    }
    const permissionsAfter =
      presetAfter !== RolePreset.MANAGEMENT && permissions === undefined && hadFounder
        ? (existing.permissions ?? []).filter((p) => p !== FOUNDER_PERMISSION)
        : permissions;

    // This organisation's, and not archived.
    let placed: { id: string; name: string } | null = null;
    if (departmentId !== undefined) {
      const found = await departmentFor(orgId, departmentId);
      if ('error' in found) {
        res.status(400).json({ success: false, error: found.error });
        return;
      }
      placed = found.department;
    }

    /*
     * "Also works in": what the extras become. Each must be one of this
     * organisation's departments and not archived; the main one is never an
     * extra too — so a new main department that was an extra leaves the
     * extras (decision 7).
     */
    const mainAfter = placed?.id ?? existing.departmentId;
    const extrasBefore = existing.extraDepartments.map((e) => e.departmentId);
    let extrasAfter: string[] | null = null;
    if (alsoIn !== undefined) {
      const wanted = [...new Set(alsoIn)].filter((d) => d !== mainAfter);
      const found = await prisma.department.findMany({
        where: { organizationId: orgId, id: { in: wanted }, archivedAt: null },
        select: { id: true },
      });
      if (found.length !== wanted.length) {
        res.status(400).json({ success: false, error: 'One of those departments is not one of yours, or it is archived.' });
        return;
      }
      extrasAfter = wanted;
    } else if (placed && extrasBefore.includes(placed.id)) {
      extrasAfter = extrasBefore.filter((d) => d !== placed!.id);
    }

    // ── The offboarding gate ────────────────────────────────────────────────
    //
    // Somebody leaving with a laptop still logged out to them is the single
    // most common way an asset register goes stale — nobody thinks about the
    // MacBook on the day the person stops having an account.
    //
    // A SOFT gate, deliberately. It returns the list and the total book value
    // so the person deactivating can see what they are about to lose track of,
    // and `force: true` goes through anyway. People genuinely do leave with
    // kit, and a register should record reality rather than refuse it.
    if (active === false && existing.active && !force) {
      const held = await prisma.asset.findMany({
        where: { organizationId: orgId, currentHolderId: id, deletedAt: null },
        select: {
          id: true,
          tag: true,
          name: true,
          purchasePrice: true,
          salvageValue: true,
          usefulLifeMonths: true,
          purchasedAt: true,
        },
      });
      // Small items they took and have not put back count too (small items and scan plan).
      const small = await smallItemsHeldBy(orgId, id);
      if (held.length > 0 || small.length > 0) {
        const smallCount = small.reduce((n, s) => n + s.qty, 0);
        const totalBookValue = Math.round(
          held.reduce(
            (sum, a) =>
              sum +
              bookValue({
                purchasePrice: Number(a.purchasePrice),
                salvageValue: Number(a.salvageValue),
                usefulLifeMonths: a.usefulLifeMonths,
                purchasedAt: a.purchasedAt,
              }),
            0,
          ),
        );
        res.status(409).json({
          success: false,
          error: `${existing.name} is still holding ${held.length + smallCount} item${held.length + smallCount === 1 ? '' : 's'}.`,
          code: 'ASSETS_STILL_HELD',
          data: {
            assets: held.map((a) => ({ id: a.id, tag: a.tag, name: a.name })),
            smallItems: small.map((s) => ({ id: s.id, name: s.name, qty: s.qty })),
            // The figure is only meaningful to somebody allowed to see prices.
            totalBookValue: hasPermission(req.user!, 'money.figures') ? totalBookValue : undefined,
          },
        });
        return;
      }
    }

    /*
     * The email is the login and the unique index is the only thing enforcing
     * it, so a clash arrives as P2002 — an opaque 500 unless it is caught here
     * and turned into the one sentence that helps.
     */
    if (email !== undefined) {
      const clash = await prisma.user.findFirst({
        where: { email: email.toLowerCase(), NOT: { id } },
        select: { name: true },
      });
      if (clash) {
        res.status(400).json({
          success: false,
          error: `${clash.name} already uses that email address.`,
        });
        return;
      }
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name } : {}),
        // Lower-cased, because the unique index is not: "A@x.com" and
        // "a@x.com" would be two accounts and one person.
        ...(email !== undefined ? { email: email.toLowerCase() } : {}),
        ...(preset !== undefined ? { preset } : {}),
        ...(permissionsAfter !== undefined ? { permissions: permissionsAfter as string[] } : {}),
        ...(monthlyCost !== undefined ? { monthlyCost } : {}),
        ...(placed ? { departmentId: placed.id } : {}),
        ...(active !== undefined ? { active } : {}),
        ...(active !== undefined && active !== existing.active
          ? {
              // Every session signed in before this stops working — a lost
              // laptop's cookie does not come back when the account does.
              sessionsValidFrom: new Date(),
              // And a reset link asked for earlier cannot reopen the account.
              ...(active === false ? { resetToken: null, resetTokenExpiresAt: null } : {}),
            }
          : {}),
      },
      include: { department: { select: { name: true } } },
    });

    if (extrasAfter) {
      const keep = extrasAfter;
      await prisma.$transaction([
        prisma.userDepartment.deleteMany({ where: { userId: id, departmentId: { notIn: keep } } }),
        prisma.userDepartment.createMany({ data: keep.map((departmentId) => ({ userId: id, departmentId })), skipDuplicates: true }),
      ]);
    }
    // A new main department, or one taken out of "Also works in": their open
    // tasks on a department nobody on them is in any more follow them.
    if ((placed && placed.id !== existing.departmentId) || extrasAfter) {
      await rehomeOpenTasks(prisma, orgId, [id]);
    }
    const extrasNow = await prisma.userDepartment.findMany({
      where: { userId: id },
      orderBy: { department: { sortOrder: 'asc' } },
      select: { department: { select: { id: true, name: true } } },
    });
    const namesOf = (names: string[]) => [...names].sort().join(', ');

    // No longer HEAD or Management: no longer a department's head, so its
    // page (which checks the head, not the preset) is closed to them too.
    if (preset !== undefined && preset !== RolePreset.HEAD && preset !== RolePreset.MANAGEMENT) {
      await prisma.department.updateMany({ where: { organizationId: orgId, headId: id }, data: { headId: null } });
    }

    await prisma.activity.create({
      data: {
        organizationId: orgId,
        entityType: 'User',
        entityId: id,
        actorId: req.user!.userId,
        verb: 'user_access_updated',
        payload: {
          name: updated.name,
          // `dept` by name, so a move still reads "Department: Design → Video" in history.
          changed: changesBetween(
            { ...personOut(existing), alsoIn: namesOf(existing.extraDepartments.map((e) => e.department.name)) },
            { ...personOut(updated), alsoIn: namesOf(extrasNow.map((e) => e.department.name)) },
            ['name', 'email', 'preset', 'permissions', 'monthlyCost', 'dept', 'alsoIn', 'active'],
          ),
        } as Prisma.InputJsonValue,
      },
    });

    // Permissions, department or cost changed -- and somebody's own sidebar
    // may now show more or less than it did a moment ago.
    emitToOrganization(orgId, 'member:changed', { userId: id });

    // Somebody who could open the logins no longer can (Credentials plan,
    // decision 6): the remaining Management members hear how many they opened.
    const leftManagement = existing.preset === 'MANAGEMENT' && (updated.preset !== 'MANAGEMENT' || (existing.active && !updated.active));
    if (leftManagement) await managementAccessLost(orgId, { id: updated.id, name: updated.name }).catch(() => undefined);

    res.json({
      success: true,
      data: {
        id: updated.id,
        name: updated.name,
        dept: updated.department?.name ?? '',
        departmentId: updated.departmentId,
        alsoIn: extrasNow.map((e) => e.department),
        preset: updated.preset,
        permissions: updated.permissions,
        monthlyCost: updated.monthlyCost,
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/users/:id/assets — what one person is holding.
 *
 * Self-serve: anybody may ask about themselves, which is the point. Seeing a
 * MacBook and two lenses listed against your own name on /profile is what
 * actually gets gear returned — far more than any alert does. Asking about
 * somebody ELSE needs `work.team`, the same key the rest of the roster uses.
 *
 * Prices are omitted without `money.figures`, exactly as on the register: what
 * you are responsible for is not the same question as what it cost.
 */
usersRouter.get('/:id/assets', async (req: AuthRequest, res: Response, next) => {
  try {
    const orgId = req.user!.organizationId;
    const id = String(req.params.id);
    const isSelf = id === req.user!.userId;

    if (!isSelf && !hasPermission(req.user!, 'work.team')) {
      res.status(403).json({
        success: false,
        error: 'Insufficient permissions',
        detail: "Seeing what somebody else is holding requires the 'work.team' permission switch.",
      });
      return;
    }

    const person = await prisma.user.findFirst({
      where: { id, organizationId: orgId },
      select: { id: true, name: true },
    });
    if (!person) {
      res.status(404).json({ success: false, error: 'Person not found' });
      return;
    }

    const assets = await prisma.asset.findMany({
      where: { organizationId: orgId, currentHolderId: id, deletedAt: null },
      orderBy: [{ category: 'asc' }, { tag: 'asc' }],
    });

    const open = await prisma.assetMovement.findMany({
      where: { userId: id, returnedAt: null },
      select: { assetId: true, kind: true, dueAt: true, purpose: true, outAt: true },
    });
    const movementByAsset = new Map(open.map((m) => [m.assetId, m]));

    const canSeeFigures = hasPermission(req.user!, 'money.figures');
    const now = new Date();

    const data = assets.map((a) => {
      const m = movementByAsset.get(a.id);
      const overdue = Boolean(m?.dueAt && m.dueAt < now);
      return {
        id: a.id,
        tag: a.tag,
        name: a.name,
        category: a.category,
        status: a.status,
        condition: a.condition,
        heldSince: m?.outAt ?? null,
        kind: m?.kind ?? null,
        dueAt: m?.dueAt ?? null,
        purpose: m?.purpose ?? null,
        overdue,
        ...(canSeeFigures
          ? {
              purchasePrice: Number(a.purchasePrice),
              bookValue: bookValue({
                purchasePrice: Number(a.purchasePrice),
                salvageValue: Number(a.salvageValue),
                usefulLifeMonths: a.usefulLifeMonths,
                purchasedAt: a.purchasedAt,
              }),
            }
          : {}),
      };
    });

    res.json({ success: true, data, person, assets: data });
  } catch (error) {
    next(error);
  }
});
