'use client';

/**
 * Shared server-state queries.
 *
 * ─── Why these live in one place ────────────────────────────────────────────
 *
 * Every screen used to fetch its own data in a `useEffect` and hold it in
 * `useState`. That has two costs which only show up once the app is being used
 * rather than built: the same request is made again every single time you
 * arrive on a screen, even one you left two seconds ago; and data that several
 * screens share is fetched once per screen instead of once.
 *
 * `/config` was the clearest case — seven different call sites, all asking for
 * the same organisation settings that change roughly never.
 *
 * React Query was already installed and mounted app-wide in `providers.tsx`,
 * with a 30s `staleTime` configured, and `useQuery` was called nowhere. These
 * hooks are what start using what was already being paid for.
 */

import { useQuery } from '@tanstack/react-query';
import { api, type Department, type MyFocus, type OrgConfig, type TeamScope } from '@/lib/api-v2';

/** Query keys, in one place, so an invalidation elsewhere can find them. */
export const qk = {
  config: ['config'] as const,
  tasksMy: ['tasks', 'my'] as const,
  companies: (filter: string, pages: number) => ['companies', filter, pages] as const,
  liveWork: ['live-work'] as const,
  retainers: (status?: string) => ['retainers', status ?? 'all'] as const,
  projects: (status?: string) => ['projects', status ?? 'all'] as const,
  team: ['team'] as const,
  teamScoped: ['team', 'scoped'] as const,
  teamScope: ['team', 'scope'] as const,
  departments: ['departments'] as const,
  myFocus: ['me', 'focus'] as const,
  /** Not under ['tasks']: only creating a task changes it, and that says so (useLastChoices). */
  lastChoices: ['last-choices'] as const,
  /** My Work's Getting started card. Refreshed after anything that can tick a step. */
  gettingStarted: ['getting-started'] as const,
};

/** Settings-like data — config, the roster, departments — holds for ten minutes (Perf Plan 1). */
const SETTINGS_STALE_MS = 10 * 60 * 1000;

/**
 * Organisation settings: stages, sources, verticals, tax defaults, and the
 * caller's own permissions.
 *
 * Ten minutes of `staleTime` rather than the app default of two. This is
 * configuration — it changes when somebody edits Settings, and that path
 * invalidates this key itself, so there is nothing to be gained by re-asking
 * for it on every navigation.
 */
export function useConfig() {
  return useQuery<OrgConfig>({
    queryKey: qk.config,
    queryFn: () => api.config.get(),
    staleTime: SETTINGS_STALE_MS,
    gcTime: 60 * 60 * 1000,
  });
}

/** One person, as the owner and assignee pickers need them. */
export type TeamMemberOption = {
  id: string;
  name: string;
  designation: string | null;
  dept: string;
  departmentId: string | null;
  /** Other departments they also work in (Departments Plan 5), by id. */
  alsoIn?: string[];
};

/**
 * The roster behind every owner / assignee picker.
 *
 * Nine call sites each ran this in their own `useEffect` — two screens and
 * seven modals — so opening a dialog refetched the whole team every time, and
 * a screen that hosts two dialogs fetched it three times over. The list changes
 * when somebody joins or leaves, so it is cached for ten minutes and shared.
 *
 * Returns `[]` rather than undefined while loading: every caller was already
 * written against an empty array, and a picker with no options is the correct
 * thing to show before the names arrive.
 */
export function useTeamMembers() {
  const { data } = useQuery({
    queryKey: qk.team,
    queryFn: () => api.team.members(),
    staleTime: SETTINGS_STALE_MS,
    gcTime: 60 * 60 * 1000,
  });
  return (data?.members ?? []) as TeamMemberOption[];
}

/**
 * The roster, narrowed to a Head's own people — for filters over the work they
 * manage, like the calendar's team layer. Everybody for anyone whose view is
 * not limited. Pickers that ASSIGN use `useTeamMembers`, which is everybody.
 */
export function useScopedTeamMembers() {
  const { data } = useQuery({
    queryKey: qk.teamScoped,
    queryFn: () => api.team.members({ scoped: true }),
    staleTime: SETTINGS_STALE_MS,
    gcTime: 60 * 60 * 1000,
  });
  return (data?.members ?? []) as TeamMemberOption[];
}

/**
 * What the caller said they are working on now — the task drawer and My Work
 * both read it, so the "Now" badge agrees wherever a task is opened. The app's
 * default staleTime: it changes when its task is finished elsewhere, and every
 * screen that changes a status invalidates it.
 */
export function useMyFocus(enabled = true): { focus: MyFocus | null; loaded: boolean } {
  const { data, isSuccess } = useQuery({
    queryKey: qk.myFocus,
    queryFn: () => api.me.focus(),
    enabled,
  });
  return { focus: data?.focus ?? null, loaded: isSuccess };
}

/**
 * Whose people the caller manages — everybody, or the departments they lead.
 * Null while loading, so a screen says nothing rather than the wrong thing.
 */
export function useTeamScope(): TeamScope | null {
  const { data } = useQuery({
    queryKey: qk.teamScope,
    queryFn: () => api.team.scope(),
    staleTime: SETTINGS_STALE_MS,
  });
  return data?.scope ?? null;
}

/**
 * The organisation's departments, in their order — the ONE list every screen
 * offers and filters by (Members, All work, Calendar, the brief, Usage, the
 * invite and edit forms). Before this each screen built its own: from
 * Settings, from people's text, or from both, and they disagreed.
 *
 * Active departments only; group and filter by `id`, never by name.
 */
export function useDepartments() {
  const { data, isPending } = useQuery({
    queryKey: qk.departments,
    queryFn: () => api.departments.list(),
    staleTime: SETTINGS_STALE_MS,
  });
  return { departments: (data?.departments ?? []) as Department[], loading: isPending };
}

/**
 * What the next new task starts from (Ease Plan 1, decision 2): the type of
 * work and "belongs to" of this person's last hand-made task, and the studio's
 * today. Held a long time — only creating a task changes it, and every way of
 * creating one invalidates `qk.lastChoices`.
 */
export function useLastChoices() {
  return useQuery({
    queryKey: qk.lastChoices,
    queryFn: () => api.tasks.lastChoices(),
    staleTime: 30 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
  });
}

/**
 * The Getting started card (Ease Plan 2). Asked again on every visit — a step
 * can be done on another screen (How it works, Profile, a phone) — and
 * refreshed straight after the actions on My Work that tick one.
 */
export function useGettingStarted() {
  return useQuery({
    queryKey: qk.gettingStarted,
    queryFn: () => api.me.gettingStarted(),
    staleTime: 0,
  });
}
