/**
 * One navigation, and the one question that decides what is on it.
 *
 * This is worth testing because the failure is silent in both directions: an
 * item that should be hidden renders a door onto a 403, and an item that
 * should be visible simply is not there — and nobody reports a menu entry they
 * have never seen. Both happened. The sidebar used to score people on a rank
 * ladder while the server enforced permission switches, so a department head
 * carried four links that only ever produced a permission error.
 *
 * The rule these tests hold: a link is in the navigation if and only if the
 * screen behind it will open.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ROLE_PRESET_PERMISSIONS, type RolePreset } from '@flowzen/shared';
import {
  NAV_SECTIONS,
  NAV_ITEMS,
  BOTTOM_NAV_ITEMS,
  canSee,
  headsOnlyAccess,
  offered,
  visibleSections,
  permissionForPath,
  managementOnlyAccess,
} from './navigation';

const HERE = dirname(fileURLToPath(import.meta.url));

/** A person, described the way every auth response describes them: their switches, and their preset. */
const as = (preset: RolePreset) => ({ permissions: ROLE_PRESET_PERMISSIONS[preset], preset });

const labels = (sections: { items: { label: string }[] }[]) =>
  sections.flatMap((s) => s.items.map((i) => i.label));

const seenBy = (preset: RolePreset) => labels(visibleSections(as(preset)));

describe('the four sections', () => {
  it('is Daily, Business, Management and Admin — in that order', () => {
    expect(NAV_SECTIONS.map((s) => s.title)).toEqual(['DAILY', 'BUSINESS', 'MANAGEMENT', 'ADMIN']);
  });

  it('has no route twice — two lit items is a navigation arguing with itself', () => {
    const hrefs = [...NAV_ITEMS, ...BOTTOM_NAV_ITEMS].map((i) => i.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it('offers nothing that no longer exists', () => {
    // /modules was the switcher, /crm the second morning screen, /revenue the
    // money page before it was renamed, /build-spec a removed feature. A link
    // to any of them is a door onto a redirect.
    const hrefs = [...NAV_ITEMS, ...BOTTOM_NAV_ITEMS].map((i) => i.href);
    for (const gone of ['/modules', '/crm', '/revenue', '/build-spec']) {
      expect(hrefs).not.toContain(gone);
    }
  });
});

describe('permission — the only question', () => {
  it('admits exactly who holds the switch an item names', () => {
    const board = { needs: 'pipeline.read' as const };
    expect(canSee(board, ['work.own'])).toBe(false);
    expect(canSee(board, ['pipeline.read'])).toBe(true);
  });

  it('is not a ladder — a head does not inherit what business development has', () => {
    // The exact bug this replaced. HEAD outranked BD on the old scale, so the
    // sidebar handed a department head the pipeline; the server refused it.
    const board = { needs: 'pipeline.read' as const };
    expect(canSee(board, ROLE_PRESET_PERMISSIONS.BD)).toBe(true);
    expect(canSee(board, ROLE_PRESET_PERMISSIONS.HEAD)).toBe(false);
  });

  it('honours setup.admin as the master switch, exactly as the server does', () => {
    expect(canSee({ needs: 'pipeline.read' }, ['setup.admin'])).toBe(true);
  });

  it('shows an unmarked item to everybody, and nothing to a person with no switches', () => {
    expect(canSee({}, ['work.own'])).toBe(true);
    expect(canSee({ needs: 'work.own' }, [])).toBe(false);
    expect(canSee({ needs: 'work.own' }, undefined)).toBe(false);
  });

  it('gives an unauthenticated caller nothing at all', () => {
    expect(visibleSections(null)).toEqual([]);
    expect(visibleSections({})).toEqual([]);
  });

  it('drops a section rather than leaving a heading over a gap', () => {
    const sections = visibleSections(as('EMPLOYEE'));
    expect(sections.every((s) => s.items.length > 0)).toBe(true);
  });
});

describe('what each preset actually gets', () => {
  it('gives an Employee their own work and the equipment catalogue, and nothing else', () => {
    // Assets is deliberately ungated. A designer needs to know whether the
    // 24-70 is free on Friday, and a register only half the office can read is
    // one the other half keeps in a WhatsApp thread instead. What they cannot
    // do inside it — hand anything over, see what it cost — the server refuses.
    //
    // And the Calendar: everybody books and is booked on shoots and meetings.
    expect(seenBy('EMPLOYEE')).toEqual(['My Work', 'Workboard', 'Calendar', 'Assets']);
  });

  it('shows an Employee both rows without a heading over either', () => {
    // Assets lives under MANAGEMENT, and an Employee has none of the other
    // three items there — so the section used to reduce to a MANAGEMENT
    // heading carrying one row about who is holding a lens. A heading over a
    // single link groups nothing and, here, described it wrongly.
    // My Work, the Workboard and the Calendar share the first section, so it keeps its
    // heading; Assets alone under MANAGEMENT still goes without one.
    const sections = visibleSections(as('EMPLOYEE'));
    expect(sections.map((s) => s.title)).toEqual(['DAILY', null]);
    expect(sections.map((s) => s.items.length)).toEqual([3, 1]);
  });

  it('keeps the headings for everybody with more than one row under them', () => {
    // The rule is about grouping, not about hiding words: the moment a second
    // item appears under a heading it is doing its job and stays.
    const titled = visibleSections(as('MANAGEMENT')).filter((s) => s.items.length > 1);
    expect(titled.length).toBeGreaterThan(0);
    expect(titled.every((s) => s.title !== null)).toBe(true);
  });

  it('gives Business Development the clients and the board, but not the work or the money', () => {
    const seen = seenBy('BD');
    expect(seen).toEqual(
      expect.arrayContaining(['My Work', 'Companies', 'Outreach list', 'Pipeline', 'Proposals']),
    );
    expect(seen).not.toContain('Live work');
    expect(seen).not.toContain('Money');
    expect(seen).not.toContain('Team');
  });

  it('gives a Head the work and their team, but not the pipeline', () => {
    const seen = seenBy('HEAD');
    expect(seen).toEqual(expect.arrayContaining(['My Work', 'Team', 'Live work', 'Time split']));
    expect(seen).not.toContain('Pipeline');
    expect(seen).not.toContain('Proposals');
    expect(seen).not.toContain('Companies');
  });

  it('gives Accounts the money, but not the team or the pipeline', () => {
    const seen = seenBy('ACCOUNTS');
    expect(seen).toEqual(expect.arrayContaining(['My Work', 'Companies', 'Money', 'Time split']));
    expect(seen).not.toContain('Team');
    expect(seen).not.toContain('Pipeline');
    // The management reports are `reports.read`, which Accounts does not hold.
    expect(seen).not.toContain('Monday brief');
    expect(seen).not.toContain('Forecast');
  });

  it('gives Management every screen there is — My department only if they head one, Founder only when ticked', () => {
    // Management opens any department's page from Settings → Departments instead.
    // Founder is in no preset and the Management bypass does not open it (founder page plan).
    const everything = NAV_ITEMS.map((i) => i.label);
    const ticked = { ...as('MANAGEMENT'), permissions: [...ROLE_PRESET_PERMISSIONS.MANAGEMENT, 'founder.view' as const] };
    expect(seenBy('MANAGEMENT').sort()).toEqual(everything.filter((l) => l !== 'My department' && l !== 'Founder').sort());
    expect(labels(visibleSections({ ...ticked, headOf: ['d-mgmt'] })).sort()).toEqual(everything.sort());
  });

  it('shows Founder to nobody else, even with the switch', () => {
    for (const preset of ['EMPLOYEE', 'BD', 'HEAD', 'ACCOUNTS'] as RolePreset[]) {
      const withIt = { ...as(preset), permissions: [...ROLE_PRESET_PERMISSIONS[preset], 'setup.admin' as const, 'founder.view' as const] };
      expect(labels(visibleSections(withIt))).not.toContain('Founder');
    }
  });
});

describe('the mobile tab bar', () => {
  const primaries = NAV_ITEMS.filter((i) => i.isPrimaryMobile);

  it('marks more primaries than fit, so every role fills its four', () => {
    expect(primaries.length).toBeGreaterThan(4);
  });

  it('gives every preset at least one real tab, and never a locked one', () => {
    for (const preset of ['EMPLOYEE', 'BD', 'HEAD', 'ACCOUNTS', 'MANAGEMENT'] as RolePreset[]) {
      const mine = primaries.filter((i) => canSee(i, ROLE_PRESET_PERMISSIONS[preset]));
      expect(mine.length).toBeGreaterThan(0);
      for (const item of mine) {
        expect(canSee(item, ROLE_PRESET_PERMISSIONS[preset])).toBe(true);
      }
    }
  });
});

describe('every item names a permission the API actually enforces', () => {
  it('uses only real permission keys', () => {
    // A typo here fails open or closed silently, so the set is checked against
    // the shared contract rather than trusted.
    // Plus the switches that are in no preset on purpose, ticked per person.
    const real = new Set<string>([...Object.values(ROLE_PRESET_PERMISSIONS).flat(), 'founder.view']);
    for (const item of NAV_ITEMS) {
      if (item.needs) expect(real.has(item.needs)).toBe(true);
    }
  });

  it('leaves three screens open to everybody, and gates the rest', () => {
    // Deliberately a short list, and each one is a decision:
    //   /my-work   everybody has their own work
    //   /profile   everybody has an account
    //   /assets    everybody needs to know where the kit is (the ACTIONS
    //              inside it are gated on asset.manage by the server)
    //   /how-it-works  the explainer: it describes screens, it opens none
    // A fifth arriving here without a reason written beside it is the thing
    // this assertion exists to stop.
    const open = [...NAV_ITEMS, ...BOTTOM_NAV_ITEMS].filter((i) => !i.needs).map((i) => i.href);
    expect(open.sort()).toEqual(['/assets', '/how-it-works', '/my-work', '/profile']);
  });
});

describe('every screen in the app is behind the guard, not just the listed ones', () => {
  /*
   * The layout asks `permissionForPath`, which used to read NAV_ITEMS alone —
   * so any screen reached by clicking through rather than from the sidebar
   * answered `undefined`, and `undefined` means open. `/projects/[id]` and
   * `/retainers/[id]` were both in that gap: a kept URL mounted a client's
   * record for anybody, and the page then assembled itself out of the server's
   * refusals instead of redirecting.
   *
   * This reads the routes off the filesystem rather than a list somebody has
   * to remember to update, so the next screen added lands here on its own.
   */
  const DASHBOARD = join(HERE, '..', 'app', '(dashboard)');

  /** Deliberately open, each for a reason — same three the sidebar allows. */
  // Trash: each section asks for the access that deleted it (TrashTab), and
  // the server refuses the rest — there is no one permission for the page.
  // `/[...missing]` is the not-found page for any address that is no screen.
  const OPEN = new Set(['/my-work', '/profile', '/assets', '/trash', '/how-it-works', '/[...missing]']);

  it('gates every route under (dashboard) that is not deliberately open', () => {
    const routes = readdirSync(DASHBOARD, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `/${e.name}`);

    // A sanity check on the reading itself: if this ever finds nothing, the
    // assertions below would pass by being vacuous.
    expect(routes.length).toBeGreaterThan(10);

    const ungated = routes.filter((r) => !OPEN.has(r) && permissionForPath(r) === undefined);
    expect(ungated, `these screens are open to anybody who types the URL: ${ungated.join(', ')}`).toEqual([]);
  });

  it('gates the record pages underneath them too', () => {
    // The guard prefix-matches, so a child route inherits its parent's answer.
    expect(permissionForPath('/projects/abc123')).toBe('work.all');
    expect(permissionForPath('/retainers/abc123')).toBe('work.all');
    expect(permissionForPath('/companies/abc123')).toBe('company.read');
  });
});

describe('My department — a department head\'s page (Department head page plan)', () => {
  const item = NAV_ITEMS.find((i) => i.href === '/my-department')!;

  it('is in the sidebar of somebody who heads a department, and nobody else', () => {
    // Ravi heads Development.
    expect(offered(item, { ...as('HEAD'), headOf: ['d-dev'] })).toBe(true);
    // A Department head who heads nothing yet, and an Employee.
    expect(offered(item, { ...as('HEAD'), headOf: [] })).toBe(false);
    expect(offered(item, { ...as('EMPLOYEE'), headOf: [] })).toBe(false);
    // Before the session has said which departments they head: not yet.
    expect(offered(item, as('HEAD'))).toBe(false);
  });

  it('refuses the address to anybody but a head or Management', () => {
    // An Employee (Janani) is stopped by the permission before anything else.
    expect(permissionForPath('/my-department')).toBe('work.team');
    expect(canSee({ needs: 'work.team' }, ROLE_PRESET_PERMISSIONS.EMPLOYEE)).toBe(false);
    // Holding the permission is not enough: a head of nothing is refused.
    expect(headsOnlyAccess('/my-department', { ...as('HEAD'), headOf: [] })).toBe('refused');
    expect(headsOnlyAccess('/my-department', { ...as('HEAD'), headOf: ['d-dev'] })).toBe('open');
    // Management, from Settings — with a department in the address or not.
    expect(headsOnlyAccess('/my-department', { ...as('MANAGEMENT'), preset: 'MANAGEMENT', headOf: [] })).toBe('open');
    // Unknown until /auth/me answers, so the page waits rather than flashing a refusal.
    expect(headsOnlyAccess('/my-department', as('HEAD'))).toBe('unknown');
    // Every other screen is untouched by it.
    expect(headsOnlyAccess('/members', { ...as('HEAD'), headOf: [] })).toBe('open');
  });
});

describe('Subscriptions — its own screen, Management by preset', () => {
  const item = NAV_ITEMS.find((i) => i.href === '/subscriptions')!;

  it('sits under MANAGEMENT for Management only', () => {
    expect(item.managementOnly).toBe(true);
    expect(offered(item, as('MANAGEMENT'))).toBe(true);
    for (const preset of ['EMPLOYEE', 'HEAD', 'BD', 'ACCOUNTS'] as RolePreset[]) expect(seenBy(preset), preset).not.toContain('Subscriptions');
    expect(managementOnlyAccess('/subscriptions', as('MANAGEMENT'))).toBe('open');
    expect(managementOnlyAccess('/subscriptions', as('ACCOUNTS'))).toBe('refused');
  });
});

describe('Logins — Management by preset, not by permission (Credentials plan)', () => {
  const item = NAV_ITEMS.find((i) => i.href === '/logins')!;

  it('is offered to Management, and to nobody else — a Head handed setup.admin included', () => {
    expect(item.managementOnly).toBe(true);
    expect(offered(item, as('MANAGEMENT'))).toBe(true);
    // The permission alone opens the door for canSee; the preset is what offered() asks on top.
    expect(canSee(item, [...ROLE_PRESET_PERMISSIONS.HEAD, 'setup.admin'])).toBe(true);
    expect(offered(item, { permissions: [...ROLE_PRESET_PERMISSIONS.HEAD, 'setup.admin'], preset: 'HEAD' })).toBe(false);
    for (const preset of ['EMPLOYEE', 'HEAD', 'BD', 'ACCOUNTS'] as RolePreset[]) expect(seenBy(preset), preset).not.toContain('Logins');
  });

  it('refuses the address to anybody but Management, and waits until it knows who is asking', () => {
    expect(managementOnlyAccess('/logins', as('MANAGEMENT'))).toBe('open');
    expect(managementOnlyAccess('/logins', { permissions: [...ROLE_PRESET_PERMISSIONS.HEAD, 'setup.admin'], preset: 'HEAD' })).toBe('refused');
    expect(managementOnlyAccess('/logins', null)).toBe('unknown');
    expect(managementOnlyAccess('/money', as('ACCOUNTS'))).toBe('open');
  });
});
