'use client';

/**
 * Settings.
 *
 * Everything here is read by something that would otherwise be a constant: the
 * timezone decides where a day ends, the state decides CGST+SGST versus IGST,
 * the prefix and financial year decide what a document is called (master plan
 * §3.11). That is why it is a screen and not a config file.
 *
 * Sectioned rather than one long form, because the parts answer different
 * questions and are edited at different times — the tax identity is set once,
 * the team changes constantly. A side panel of grouped sections, each with
 * its icon, and the open one beside it: a title, a line saying what it is
 * for, then its sections as headings over clean cards (components/ui/
 * section-card.tsx). On a narrow screen the panel is one scrolling strip.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { qk } from '@/hooks/queries';
import Link from 'next/link';
import { Check, Mail } from 'lucide-react';
import {
  api,
  ApiError,
  formatDate,
  type Member,
  type OrgConfig,
} from '@/lib/api-v2';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { SectionCard, SettingRow } from '@/components/ui/section-card';
import { Field, FieldSelect } from '@/components/ui/field';
import { ListField } from '@/components/ui/list-field';
import { Toggle } from '@/components/ui/toggle';
import { ErrorNote, Note } from '@/components/ui/empty-state';
import { PageSkeleton } from '@/components/ui/skeleton-loaders';
import { MailTab } from './components/MailTab';
import { ZenMemorySection } from './components/ZenMemorySection';
import { DocumentSettingsTab } from './components/DocumentSettingsTab';
import { PricingSetupTab } from './components/PricingSetupTab';
import { OnboardingTab } from './components/OnboardingTab';
import { TrashTab } from './components/TrashTab';
import { ActivityTab } from './components/ActivityTab';
import { DepartmentsTab } from './components/DepartmentsTab';
import { UsageTab } from './components/UsageTab';
import { UsageScreensView } from './components/UsageScreensView';
import { UsageAiView } from './components/UsageAiView';
import { FeedbackTab } from './components/FeedbackTab';
import { NotificationsTab } from './components/NotificationsTab';
import { IntegrationsTab } from './components/IntegrationsTab';
import { AssetsTab } from './components/AssetsTab';
import { ApiTab } from './components/ApiTab';
import { SETTINGS_GROUPS } from '@/config/settingsTabs';
import { Tabs } from '@/components/ui/tabs';

const GROUPS = SETTINGS_GROUPS;

type TabKey = (typeof GROUPS)[number]['tabs'][number]['key'];
type TabDef = (typeof GROUPS)[number]['tabs'][number];

const ALL_TABS: readonly TabDef[] = GROUPS.flatMap((g) => [...g.tabs] as TabDef[]);
const isTabKey = (v: string | null): v is TabKey => ALL_TABS.some((t) => t.key === v);

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
].map((label, i) => ({ value: String(i + 1), label }));

/**
 * The states and union territories GST recognises.
 *
 * A free-text box would let "TN", "Tamilnadu" and "Tamil Nadu" all exist, and
 * the split is decided by comparing the seller's state to the buyer's — so a
 * spelling difference silently becomes an IGST invoice that should have been
 * CGST+SGST (§3.11).
 */
const STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar',
  'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa',
  'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka',
  'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu',
  'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
].map((s) => ({ value: s, label: s }));

type Form = {
  name: string;
  website: string;
  phone: string;
  address: string;
  state: string;
  gstNumber: string;
  currency: string;
  timezone: string;
  locale: string;
  documentPrefix: string;
  fiscalYearStart: string;
  mailFromName: string;
  mailFromEmail: string;
  allowPasswordLogin: boolean;
  workingHoursStart: string;
  workingHoursEnd: string;
  workingDays: number[];
  /*
   * Lists, not text.
   *
   * Both were a textarea holding one value per line, split on save — so the
   * control could not refuse a duplicate department or a date typed the wrong
   * way round, and the blank line at the end of a paste was normal. `ListField`
   * holds the list itself and adds to it one row at a time.
   */
  holidays: string[];
  aiProvider: string;
  /** Typed to replace what is stored; blank means "leave it alone". */
  aiApiKey: string;
  aiModel: string;
  aiBaseUrl: string;
  /** Zen questions per person per month; blank for no limit. */
  zenMonthlyQuestionLimit: string;
  /** US dollars per million tokens; blank for no cost estimate. */
  aiPriceInputPerMillion: string;
  aiPriceOutputPerMillion: string;
  stageProbProposalSent: string;
  stageProbInNegotiation: string;
  stageProbProformaIssued: string;
  stageProbVerbalYes: string;
  dealStaleDays: string;
  outreachStaleDays: string;
  /** Subscriptions: rupees per dollar, blank for no estimate; and the upload space in MB. */
  usdInrRate: string;
  uploadQuotaMb: string;
};

export default function SettingsPage() {
  const queryClient = useQueryClient();
  const router = useRouter();
  const search = useSearchParams();
  /*
   * The open tab is in the address (/settings?tab=zen), so a message that
   * says "add a key in Settings" can link straight to the right place, and
   * the back button goes back a tab. It always opened on Organisation before.
   */
  const asked = search.get('tab');
  const [tab, setTabState] = useState<TabKey>(isTabKey(asked) ? asked : 'organisation');
  const setTab = (key: TabKey) => {
    setTabState(key);
    router.replace(`/settings?tab=${key}`, { scroll: false });
  };
  /*
   * Usage has two views: People (who, by name) and Screens (the monthly
   * review, counts only — Ease Plan 3). The review's bell links to
   * ?tab=usage&view=screens.
   */
  type UsageView = 'people' | 'screens' | 'ai';
  const askedView = search.get('view');
  const [usageView, setUsageViewState] = useState<UsageView>(askedView === 'screens' || askedView === 'ai' ? askedView : 'people');
  const setUsageView = (view: UsageView) => {
    setUsageViewState(view);
    router.replace(view === 'people' ? '/settings?tab=usage' : `/settings?tab=usage&view=${view}`, { scroll: false });
  };
  /*
   * On a wide screen the panel and the page scroll on their own — a long tab
   * no longer carries the list of sections away with it. So a new tab starts
   * at its top, rather than wherever the last one was left.
   */
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [tab]);
  /** Set when a person is clicked on the Usage tab: the Activity tab opens filtered to them. */
  const [activityPerson, setActivityPerson] = useState('');
  const [config, setConfig] = useState<OrgConfig | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [team, setTeam] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  /*
   * What the key can actually call.
   *
   * The model was a text box with a default picked from memory, and Google had
   * already retired that name — so the assistant's first answer to anybody was
   * a 404 telling them to change a setting they had no way of knowing the
   * right value for. Asking the key is the only honest source: availability
   * varies by key, by region and by month.
   */
  const [models, setModels] = useState<string[] | null>(null);
  /*
   * Which providers exist, from the server.
   *
   * Fetched rather than written in here so this dropdown and the adapters
   * cannot disagree — adding one should not mean editing a list in two places.
   */
  const [providers, setProviders] = useState<
    { id: string; label: string; defaultModel: string; defaultBaseUrl: string; needsBaseUrl: boolean }[]
  >([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  /*
   * Counts saves that carried a new key. The list belongs to the key, and
   * replacing a refused key with a working one changes neither of the other
   * things the list is keyed on — so without this the Model field stayed a
   * text box until the page was reloaded.
   */
  const [keySaves, setKeySaves] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const cfg = await api.config.get();
      const o = cfg.organization;
      setConfig(cfg);
      setForm({
        name: o.name,
        website: o.website ?? '',
        phone: o.phone ?? '',
        address: o.address ?? '',
        state: o.state ?? '',
        gstNumber: o.gstNumber ?? '',
        currency: o.currency,
        timezone: o.timezone,
        locale: o.locale,
        // These arrive only for setup.admin — the same people who can reach
        // this form at all. The fallbacks are for the type, not for a case
        // anybody sees.
        documentPrefix: o.documentPrefix ?? '',
        fiscalYearStart: String(o.fiscalYearStart),
        mailFromName: o.mailFromName ?? '',
        mailFromEmail: o.mailFromEmail ?? '',
        allowPasswordLogin: o.allowPasswordLogin ?? true,
        workingHoursStart: o.workingHoursStart ?? '10:00',
        workingHoursEnd: o.workingHoursEnd ?? '19:00',
        workingDays: o.workingDays ?? [1, 2, 3, 4, 5, 6],
        holidays: o.holidays ?? [],
        aiProvider: o.aiProvider ?? 'GEMINI',
        // Never prefilled: the server does not send it back, and an empty
        // box that saves as "keep what you have" is the honest shape.
        aiApiKey: '',
        aiModel: o.aiModel ?? '',
        aiBaseUrl: o.aiBaseUrl ?? '',
        zenMonthlyQuestionLimit: o.zenMonthlyQuestionLimit == null ? '' : String(o.zenMonthlyQuestionLimit),
        aiPriceInputPerMillion: o.aiPriceInputPerMillion == null ? '' : String(o.aiPriceInputPerMillion),
        aiPriceOutputPerMillion: o.aiPriceOutputPerMillion == null ? '' : String(o.aiPriceOutputPerMillion),
        stageProbProposalSent: String(o.stageProbabilities?.PROPOSAL_SENT ?? 30),
        stageProbInNegotiation: String(o.stageProbabilities?.IN_NEGOTIATION ?? 60),
        stageProbProformaIssued: String(o.stageProbabilities?.PROFORMA_ISSUED ?? 85),
        stageProbVerbalYes: String(o.stageProbabilities?.VERBAL_YES ?? 90),
        dealStaleDays: String(o.dealStaleDays ?? 25),
        outreachStaleDays: String(o.outreachStaleDays ?? 10),
        usdInrRate: o.usdInrRate === null || o.usdInrRate === undefined ? '' : String(o.usdInrRate),
        uploadQuotaMb: String(o.uploadQuotaMb ?? 2048),
      });
      setError(null);
      // Admin-only, so a refusal is expected for anyone below and is not worth
      // showing as an error. The activity log loads itself, when its tab opens.
      void api.users.list().then(setTeam).catch(() => {});
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load settings');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The switch the API enforces on every one of these saves, not a rung on the
  // old role ladder — ACCOUNTS maps to ADMIN there while holding no
  // setup.admin, which offered them fields that every save would refuse.
  // Not gated on a key: the list is what you choose FROM, so it has to be
  // there before there is anything configured.
  useEffect(() => {
    let cancelled = false;
    void api.assistant
      .providers()
      .then((r) => {
        if (!cancelled) setProviders(r.providers);
      })
      .catch(() => {
        // Only MANAGEMENT may ask. Below that the dropdown falls back to
        // showing whatever is stored, which is all they could do anyway.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!config?.organization.aiConfigured) {
      setModels(null);
      return;
    }
    let cancelled = false;
    setModelsError(null);
    void api.assistant
      .models()
      .then((r) => {
        if (!cancelled) setModels(r.models);
      })
      .catch((e) => {
        // Not fatal: the field falls back to free text, which is still usable.
        if (!cancelled) setModelsError(e instanceof Error ? e.message : 'Could not list models');
      });
    return () => {
      cancelled = true;
    };
  }, [config?.organization.aiConfigured, config?.organization.aiProvider, keySaves]);

  const canEdit = Boolean(config?.me.permissions?.includes('setup.admin'));
  const chosen = providers.find((p) => p.id === form?.aiProvider);

  const set = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => (f ? { ...f, [key]: value } : f));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await api.config.update({
        name: form.name,
        website: form.website || null,
        phone: form.phone || null,
        address: form.address || null,
        state: form.state || null,
        gstNumber: form.gstNumber || null,
        currency: form.currency,
        timezone: form.timezone,
        locale: form.locale,
        documentPrefix: form.documentPrefix,
        fiscalYearStart: Number(form.fiscalYearStart),
        mailFromName: form.mailFromName || null,
        mailFromEmail: form.mailFromEmail || null,
        allowPasswordLogin: form.allowPasswordLogin,
        workingHoursStart: form.workingHoursStart,
        workingHoursEnd: form.workingHoursEnd,
        workingDays: form.workingDays,
        // Already a list, and already trimmed and de-duplicated by the control
        // that collected it. The server sorts and de-duplicates again — it
        // cannot assume a browser sent it.
        holidays: form.holidays,
        /*
         * Only sent when something was typed. An untouched field is blank, and
         * blank means "leave the stored key alone" — sending it would clear the
         * key every time anybody saved any other setting on this page.
         */
        ...(form.aiApiKey.trim() ? { aiApiKey: form.aiApiKey.trim() } : {}),
        aiProvider: form.aiProvider,
        ...(form.aiModel.trim() ? { aiModel: form.aiModel.trim() } : {}),
        aiBaseUrl: form.aiBaseUrl.trim(),
        // Blank clears each: no limit, no cost estimate.
        zenMonthlyQuestionLimit: form.zenMonthlyQuestionLimit.trim() ? Number(form.zenMonthlyQuestionLimit) : null,
        aiPriceInputPerMillion: form.aiPriceInputPerMillion.trim() ? Number(form.aiPriceInputPerMillion) : null,
        aiPriceOutputPerMillion: form.aiPriceOutputPerMillion.trim() ? Number(form.aiPriceOutputPerMillion) : null,
        stageProbProposalSent: Number(form.stageProbProposalSent),
        stageProbInNegotiation: Number(form.stageProbInNegotiation),
        stageProbProformaIssued: Number(form.stageProbProformaIssued),
        stageProbVerbalYes: Number(form.stageProbVerbalYes),
        dealStaleDays: Number(form.dealStaleDays),
        outreachStaleDays: Number(form.outreachStaleDays),
        // Blank clears the rate: dollar invoices then need their INR charged.
        usdInrRate: form.usdInrRate.trim() ? Number(form.usdInrRate) : null,
        uploadQuotaMb: Number(form.uploadQuotaMb),
      });
      // The org config is cached for an hour and read across the app. Without
      // this the other screens would show the old settings for the rest of the
      // session — the one place a long staleTime needs an explicit nudge.
      await queryClient.invalidateQueries({ queryKey: qk.config });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
      await load();
      if (form.aiApiKey.trim()) setKeySaves((n) => n + 1);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  };

  if (loading || !form || !config) return <PageSkeleton />;

  const tz = config.organization.timezone;
  const locale = config.organization.locale;

  // What this person may open. Integrations only when the server has Google or
  // phone-notification keys to offer; Usage and prices are Management's. API is
  // everyone's — each person has their own connected apps to see and revoke;
  // the keys on it are setup.admin's, like the routes behind them.
  const visible = (t: TabDef) =>
    (t.key !== 'integrations' || config.organization.googleCalendarConfigured || config.organization.pushConfigured) &&
    (t.key !== 'usage' || config.me.preset === 'MANAGEMENT') &&
    (t.key !== 'feedback' || config.me.preset === 'MANAGEMENT') &&
    // Management's, and shown even when the keys are wrong — that is when it is needed.
    (t.key !== 'notifications' || config.me.preset === 'MANAGEMENT') &&
    (t.key !== 'pricing' || config.me.preset === 'MANAGEMENT');
  const groups = GROUPS.map((g) => ({ label: g.label, tabs: g.tabs.filter(visible) })).filter((g) => g.tabs.length);
  const current = ALL_TABS.find((t) => t.key === tab) ?? ALL_TABS[0];

  const open = (key: TabKey) => {
    setTab(key);
    setActivityPerson('');
  };

  return (
    <div className="page-shell">
      <PageHeader title="Settings" subtitle={config.organization.name} />

      {/*
        Wide screens: the window's height less the top bar and the page's own
        padding (4rem + 2 × 2rem), so the window itself never scrolls here and
        each side scrolls on its own.
      */}
      <div className="grid gap-6 lg:h-[calc(100vh-8rem)] lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-0">
        {/*
          A side panel on a wide screen, a single scrolling strip on a narrow
          one. Wrapping was the problem with a row of buttons: it reflowed as
          the window changed and moved the thing you were about to click.
        */}
        <nav
          aria-label="Settings sections"
          className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 lg:mx-0 lg:block lg:h-full lg:overflow-x-hidden lg:overflow-y-auto lg:overscroll-contain lg:border-r lg:border-line lg:pb-6 lg:pl-1 lg:pr-5"
        >
          <p className="hidden px-3 pb-5 pt-1 text-lg font-semibold tracking-tight text-primary lg:block">Settings</p>
          {groups.map((group) => (
            <div key={group.label} className="flex shrink-0 gap-1.5 lg:mb-6 lg:block">
              <p className="hidden px-3 pb-1.5 text-xs font-semibold text-secondary lg:block">{group.label}</p>
              {group.tabs.map((t) => {
                const on = tab === t.key;
                const Icon = t.icon;
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => open(t.key)}
                    aria-current={on ? 'page' : undefined}
                    className={`flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-lg px-3 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 lg:w-full ${
                      on
                        ? 'bg-primary/[0.07] font-medium text-primary'
                        : 'text-body-soft hover:bg-subtle hover:text-primary'
                    }`}
                  >
                    <Icon className={`h-4 w-4 shrink-0 ${on ? 'text-primary' : 'text-secondary'}`} />
                    {t.label}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div ref={contentRef} className="min-w-0 lg:h-full lg:overflow-y-auto lg:overscroll-contain lg:pb-6 lg:pl-10 lg:pr-3">
          <div className="mx-auto max-w-4xl lg:mx-0">
            <header className="mb-8 lg:pt-1">
              <h1 className="text-2xl font-semibold tracking-tight text-primary">{current.label}</h1>
              <p className="mt-1 text-sm text-secondary">{current.caption}</p>
            </header>

            <div className="mb-8 space-y-3 empty:hidden">
              {error && <ErrorNote onDismiss={() => setError(null)}>{error}</ErrorNote>}
              {/*
                The one setting whose absence stops work. Shown on every tab, not
                just the one it belongs to — quotations refuse without it, which is
                correct and unhelpful if nothing says which setting is missing.
              */}
              {!config.organization.state && (
                <Note tone="warn">
                  No state is set, so quotations and invoices cannot work out the tax.{' '}
                  <button onClick={() => open('documents')} className="font-medium underline">
                    Set it under Tax &amp; numbering
                  </button>
                  .
                </Note>
              )}
            </div>

            <div className="space-y-10">

        {tab === 'organisation' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard title="Who you are" description="Printed on every document you send out.">
                <Field
                  label="Organisation name"
                  value={form.name}
                  onChange={(v) => set('name', v)}
                  required
                  disabled={!canEdit}
                />
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Website" value={form.website} onChange={(v) => set('website', v)} disabled={!canEdit} />
                  <Field label="Phone" value={form.phone} onChange={(v) => set('phone', v)} disabled={!canEdit} />
                </div>
                <Field
                  label="Address"
                  value={form.address}
                  onChange={(v) => set('address', v)}
                  textarea
                  rows={3}
                  disabled={!canEdit}
                />
            </SectionCard>

            {/* Rows, like a settings list: what it is on the left, the control on the right. */}
            <SectionCard title="Signing in" description="How people reach the app." flush>
              {/*
                No "Password sign-in" switch (12 Nov). Nothing read it — turning
                it off changed nothing — and with no other way to sign in yet, a
                switch that worked would lock everybody out. It comes back with
                Google Workspace sign-in, if that is ever built.
              */}
              <SettingRow
                icon={Mail}
                title="Outgoing email"
                description="The mail server that sends quotations, invitations and alerts."
                action={
                  <Button type="button" size="sm" onClick={() => setTab('email')}>
                    {config.mailConfigured ? 'Manage' : 'Set up'}
                  </Button>
                }
              />
            </SectionCard>

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {tab === 'calendar' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard
              title="Working calendar"
              description="What counts as working time. Every elapsed figure in the app is measured against this: how long a task took, your average close, and the medians the aging alert compares against."
            >
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label="Day starts"
                    value={form.workingHoursStart}
                    onChange={(v) => set('workingHoursStart', v)}
                    type="time"
                    disabled={!canEdit}
                  />
                  <Field
                    label="Day ends"
                    value={form.workingHoursEnd}
                    onChange={(v) => set('workingHoursEnd', v)}
                    type="time"
                    disabled={!canEdit}
                  />
                </div>
                <div>
                  <span className="eyebrow mb-1.25 block">Days worked</span>
                  <div className="flex flex-wrap gap-2">
                    {[
                      [1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun'],
                    ].map(([day, label]) => {
                      const on = form.workingDays.includes(day as number);
                      return (
                        <button
                          key={String(day)}
                          type="button"
                          disabled={!canEdit}
                          aria-pressed={on}
                          onClick={() =>
                            set(
                              'workingDays',
                              on
                                ? form.workingDays.filter((d) => d !== day)
                                : [...form.workingDays, day as number].sort(),
                            )
                          }
                          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                            on
                              ? 'border-primary/30 bg-primary/5 text-primary'
                              : 'border-border text-secondary hover:bg-subtle'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <ListField
                  label="Public holidays"
                  values={form.holidays}
                  onChange={(v) => set('holidays', v)}
                  type="date"
                  addLabel="Add a holiday"
                  disabled={!canEdit}
                  empty="No holidays yet, only the days off above."
                  format={(d) => formatDate(d, tz, locale)}
                  hint="A day here is not counted as working time, the same way a Sunday is not."
                />
            </SectionCard>

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {/*
          §14 makes both of these settings — "All configurable in Setup" —
          and until now neither had anywhere to be set. The stage
          probabilities were compiled into three different files that
          disagreed.
        */}
        {tab === 'pipeline' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard
              title="Stage probabilities"
              description={
                <>
                  How likely a deal at each stage is to land. Weighted pipeline is the deal&apos;s value multiplied by
                  this, so it decides what the Pipeline board and the Forecast both report. A single deal can still be
                  overridden on its own card.
                </>
              }
            >
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Proposal sent (%)" value={form.stageProbProposalSent} onChange={(v) => set('stageProbProposalSent', v)} type="number" disabled={!canEdit} />
                  <Field label="In negotiation (%)" value={form.stageProbInNegotiation} onChange={(v) => set('stageProbInNegotiation', v)} type="number" disabled={!canEdit} />
                  <Field label="Proforma issued (%)" value={form.stageProbProformaIssued} onChange={(v) => set('stageProbProformaIssued', v)} type="number" disabled={!canEdit} />
                  <Field label="Verbal yes (%)" value={form.stageProbVerbalYes} onChange={(v) => set('stageProbVerbalYes', v)} type="number" disabled={!canEdit} />
                </div>
                <p className="text-micro text-secondary">
                  Won is always 100% and lost is always nothing. Neither is a prediction.
                </p>
            </SectionCard>
            <SectionCard
              title="Going stale"
              description={
                <>
                  How long since the last real contact (a logged call or message, a version sent, a stage
                  change) before something counts as going stale. Deals feed the Pipeline board&apos;s
                  &ldquo;Going stale&rdquo; count; leads in follow-up, meeting or interested are flagged on the
                  Outreach list.
                </>
              }
            >
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Deals (days)" value={form.dealStaleDays} onChange={(v) => set('dealStaleDays', v)} type="number" min="1" max="365" disabled={!canEdit} />
                  <Field label="Outreach leads (days)" value={form.outreachStaleDays} onChange={(v) => set('outreachStaleDays', v)} type="number" min="1" max="365" disabled={!canEdit} />
                </div>
            </SectionCard>

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {tab === 'money' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard
              title="Subscriptions"
              description={
                <>
                  Money → Subscriptions keeps each platform&apos;s invoices in their own currency. Until the INR actually
                  charged is entered on a dollar invoice, its rupee figure is estimated from this rate and marked
                  &ldquo;(estimated)&rdquo; wherever it shows.
                </>
              }
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="USD → INR rate"
                  value={form.usdInrRate}
                  onChange={(v) => set('usdInrRate', v)}
                  type="number"
                  min="0"
                  step="any"
                  placeholder="e.g. 84.50"
                  hint="Rupees per dollar. Blank means no estimate: a dollar invoice then needs its INR charged before it can be saved."
                  disabled={!canEdit}
                />
                <Field
                  label="Upload space (MB)"
                  value={form.uploadQuotaMb}
                  onChange={(v) => set('uploadQuotaMb', v)}
                  type="number"
                  min="100"
                  max="102400"
                  hint="How much room uploaded invoices may take. Uploads also stop when the server has under 2 GB free."
                  disabled={!canEdit}
                />
              </div>
            </SectionCard>

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {tab === 'zen' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard
              title="Provider and key"
              description={
                <>
                  A key turns on Zen. It is asked with the studio&apos;s real records (client names, fees,
                  costs, margins, the pipeline and who is carrying what), so those are sent to whichever
                  provider you choose in order to answer a question. Salaries never are. Management and team
                  leaders can ask it; a team leader&apos;s Zen sees only what their own access shows. Every
                  question is recorded in the activity log.
                </>
              }
            >
                <div className="grid gap-4 sm:grid-cols-2">
                  <FieldSelect
                    label="Provider"
                    value={form.aiProvider}
                    onChange={(v) => {
                      /*
                       * Changing provider changes what a model name means, so
                       * the model comes with it. Keeping the old one would
                       * offer `gemini-2.5-flash` to OpenAI and produce a 404
                       * at the moment somebody asks a question.
                       */
                      const picked = providers.find((p) => p.id === v);
                      setForm((f) =>
                        f
                          ? {
                              ...f,
                              aiProvider: v,
                              aiModel: picked?.defaultModel ?? '',
                              aiBaseUrl: picked?.needsBaseUrl ? f.aiBaseUrl : '',
                            }
                          : f,
                      );
                      // The list belongs to the old key and the old provider.
                      setModels(null);
                      setModelsError(null);
                    }}
                    options={
                      providers.length
                        ? providers.map((p) => ({ value: p.id, label: p.label }))
                        : [{ value: form.aiProvider, label: form.aiProvider }]
                    }
                    disabled={!canEdit}
                  />
                  <Field
                    label="API key"
                    type="password"
                    value={form.aiApiKey}
                    onChange={(v) => set('aiApiKey', v)}
                    placeholder={config?.organization.aiConfigured ? '•••••••• (a key is set)' : 'Paste a key to turn it on'}
                    hint={
                      config?.organization.aiConfigured
                        ? 'A key is on file. Type a new one to replace it, or leave this blank to keep the one you have.'
                        : `${chosen?.label ?? 'The provider'}'s key. Stored on the server, never sent to the browser.`
                    }
                    disabled={!canEdit}
                  />
                  {/*
                    * Only for the compatible option, where the provider IS the
                    * address: OpenRouter, Groq, a local server. The named three
                    * know where they live.
                    */}
                  {chosen?.needsBaseUrl && (
                    <Field
                      label="API address"
                      value={form.aiBaseUrl}
                      onChange={(v) => set('aiBaseUrl', v)}
                      placeholder="https://openrouter.ai/api/v1"
                      hint="The base URL of an OpenAI-compatible endpoint, up to and including /v1."
                      disabled={!canEdit}
                    />
                  )}
                  {models && models.length > 0 ? (
                    <FieldSelect
                      label="Model"
                      value={form.aiModel}
                      onChange={(v) => set('aiModel', v)}
                      options={
                        // Whatever is stored stays selectable even if the key
                        // can no longer call it — otherwise the dropdown would
                        // silently show something other than what is saved.
                        (models.includes(form.aiModel)
                          ? models
                          : [form.aiModel, ...models].filter(Boolean)
                        ).map((m) => ({ value: m, label: m }))
                      }
                      disabled={!canEdit}
                    />
                  ) : (
                    <Field
                      label="Model"
                      value={form.aiModel}
                      onChange={(v) => set('aiModel', v)}
                      placeholder={chosen?.defaultModel || 'Name the model'}
                      hint={
                        modelsError
                          ? `Couldn't list models: ${modelsError} Once a working key is saved, this becomes a list to choose from.`
                          : 'Save a key and this becomes a list of what that key can call.'
                      }
                      disabled={!canEdit}
                    />
                  )}
                </div>
            </SectionCard>

            <SectionCard
              title="Limit and cost"
              description={
                <>
                  Every question is counted, by person and by month, on Usage → AI. A limit stops a person&apos;s
                  questions for the rest of the month once they reach it; Management is never held to it. With
                  the provider&apos;s prices filled in, Usage also estimates the bill.
                </>
              }
            >
              <div className="grid gap-4 sm:grid-cols-3">
                <Field
                  label="Questions per person per month"
                  value={form.zenMonthlyQuestionLimit}
                  onChange={(v) => set('zenMonthlyQuestionLimit', v)}
                  type="number"
                  min="1"
                  placeholder="No limit"
                  hint="Blank means no limit. Starts again on the 1st."
                  disabled={!canEdit}
                />
                <Field
                  label="Input price ($ per million tokens)"
                  value={form.aiPriceInputPerMillion}
                  onChange={(v) => set('aiPriceInputPerMillion', v)}
                  type="number"
                  min="0"
                  step="any"
                  placeholder="e.g. 0.30"
                  hint="From your provider's pricing page, for the model you use."
                  disabled={!canEdit}
                />
                <Field
                  label="Output price ($ per million tokens)"
                  value={form.aiPriceOutputPerMillion}
                  onChange={(v) => set('aiPriceOutputPerMillion', v)}
                  type="number"
                  min="0"
                  step="any"
                  placeholder="e.g. 2.50"
                  hint="Blank leaves the estimate out; the tokens still show."
                  disabled={!canEdit}
                />
              </div>
            </SectionCard>

            <ZenMemorySection />

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {tab === 'documents' && (
          <form onSubmit={save} className="space-y-10">
            <SectionCard
              title="Tax identity"
              description="Decides which tax applies on every quotation and invoice."
            >
                <div className="grid gap-4 sm:grid-cols-2">
                  <FieldSelect
                    label="State"
                    value={form.state}
                    onChange={(v) => set('state', v)}
                    disabled={!canEdit}
                    placeholder="Not set"
                    options={STATES}
                  />
                  <Field
                    label="GSTIN"
                    value={form.gstNumber}
                    onChange={(v) => set('gstNumber', v.toUpperCase())}
                    placeholder="33ABCDE1234F1Z5"
                    disabled={!canEdit}
                  />
                </div>
                <p className="text-xs text-secondary">
                  Compared with each document&apos;s place of supply: same state means CGST+SGST,
                  anywhere else means IGST. The place of supply is set per document and defaults
                  to the client&apos;s state.
                </p>
            </SectionCard>

            <SectionCard
              title="Numbering"
              description="What every quotation and invoice is called."
            >
                {/*
                  What the next ones will actually look like — the rule lives in
                  the API's documentNumber.ts. A quotation carries the day it was
                  raised; a tax invoice keeps the financial year, because GST
                  caps an invoice number at sixteen characters.
                */}
                {(() => {
                  const prefix = (form.documentPrefix || 'EL/PI').replace(/\/$/, '');
                  const invPrefix = /\/PI$/i.test(prefix) ? prefix.replace(/\/PI$/i, '/INV') : `${prefix}/INV`;
                  const now = new Date();
                  const dd = String(now.getDate()).padStart(2, '0');
                  const mm = String(now.getMonth() + 1).padStart(2, '0');
                  const start = Number(form.fiscalYearStart) || 4;
                  const fyStart = now.getMonth() + 1 < start ? now.getFullYear() - 1 : now.getFullYear();
                  const fy = `${String(fyStart).slice(-2)}-${String(fyStart + 1).slice(-2)}`;
                  return (
                    <dl className="grid gap-1 text-xs sm:grid-cols-[auto_1fr] sm:gap-x-4">
                      <dt className="text-secondary">Quotation</dt>
                      <dd className="font-mono text-primary">
                        {prefix}/{dd}-{mm}-{now.getFullYear()}/001
                      </dd>
                      <dt className="text-secondary">Tax invoice</dt>
                      <dd className="font-mono text-primary">
                        {invPrefix}/{fy}/001
                      </dd>
                    </dl>
                  );
                })()}
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field
                    label="Prefix"
                    value={form.documentPrefix}
                    onChange={(v) => set('documentPrefix', v.toUpperCase())}
                    required
                    disabled={!canEdit}
                  />
                  <FieldSelect
                    label="Financial year starts"
                    value={form.fiscalYearStart}
                    onChange={(v) => set('fiscalYearStart', v)}
                    disabled={!canEdit}
                    options={MONTHS}
                    hint="Tax invoice numbers count from 001 again from this month. Quotations keep one running count."
                  />
                </div>
                {/*
                  Counters only ever go forward. Saying so stops somebody
                  "tidying up" a gap and handing out a number already taken.
                */}
                <Note>
                  Numbers are never reused. A gap means a document was created and removed, which is
                  expected.
                </Note>
            </SectionCard>

            <SectionCard
              title="Dates and money"
              description="Every due date and day boundary is worked out here, never in the browser."
            >
                <div className="grid gap-4 sm:grid-cols-3">
                  {/* "IST" is a valid identifier meaning India, Israel AND Ireland. */}
                  <Field
                    label="Timezone"
                    value={form.timezone}
                    onChange={(v) => set('timezone', v)}
                    placeholder="Asia/Kolkata"
                    hint="Full name, e.g. Asia/Kolkata."
                    disabled={!canEdit}
                  />
                  <Field
                    label="Currency"
                    value={form.currency}
                    onChange={(v) => set('currency', v.toUpperCase())}
                    disabled={!canEdit}
                  />
                  <Field
                    label="Number format"
                    value={form.locale}
                    onChange={(v) => set('locale', v)}
                    placeholder="en-IN"
                    disabled={!canEdit}
                  />
                </div>
            </SectionCard>

            {canEdit && <SaveBar saving={saving} saved={saved} />}
          </form>
        )}

        {tab === 'proforma' && <DocumentSettingsTab canEdit={canEdit} />}

        {tab === 'pricing' && config.me.preset === 'MANAGEMENT' && <PricingSetupTab />}

        {tab === 'email' && (
          <MailTab
            canEdit={canEdit}
            orgName={config.organization.name}
            // Reloads the page's own config, so `mailConfigured` is current
            // everywhere else the moment sending is switched on.
            onChanged={() => void load()}
          />
        )}

        {tab === 'team' && (
          <SectionCard
            title="The people here"
            description="Read-only. Inviting somebody, resending an invitation, switching somebody back on, editing their details and changing what they can reach all happen on the Team screen."
            aside={
              <Link href="/members">
                <Button size="sm">Open Team</Button>
              </Link>
            }
            flush
          >
            <ul className="divide-y divide-border">
              {team.map((m) => (
                <li key={m.id} className="flex flex-wrap items-center gap-2 px-5 py-3 sm:px-6">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-primary">{m.name}</p>
                    {/*
                      The job, not the access level. This row used to carry a
                      badge reading "super admin" — a rung of an old generic
                      ladder, printed where a person's job belongs; see
                      `lib/people.ts`. What they are called and which team they
                      sit in is what a list of "the people here" is for.
                    */}
                    <p className="truncate text-xs text-secondary">
                      {[m.designation, m.department?.name].filter(Boolean).join(' · ') || m.email}
                    </p>
                  </div>
                  <Badge
                    tone={m.status === 'ACTIVE' ? 'good' : m.status === 'PENDING' ? 'warn' : 'neutral'}
                  >
                    {m.status.toLowerCase()}
                  </Badge>
                </li>
              ))}
              {team.length === 0 && (
                <li className="px-5 py-4 text-sm text-secondary sm:px-6">Just you so far.</li>
              )}
            </ul>
          </SectionCard>
        )}


        {tab === 'onboarding' && (
          <OnboardingTab config={config} onSaved={() => void load()} />
        )}

        {tab === 'assets' && (
          <AssetsTab
            canEdit={canEdit}
            tagPrefix={config.organization.assetTagPrefix ?? 'EL'}
            financialYearStart={config.organization.fiscalYearStart ?? 4}
            onSaved={() => void load()}
          />
        )}

        {tab === 'trash' && <TrashTab />}


        {tab === 'departments' && <DepartmentsTab canEdit={canEdit} />}

        {tab === 'integrations' &&
          (config.organization.googleCalendarConfigured || config.organization.pushConfigured) && (
            <IntegrationsTab
              googleConfigured={Boolean(config.organization.googleCalendarConfigured)}
              enabled={Boolean(config.organization.googleCalendarEnabled)}
              pushConfigured={Boolean(config.organization.pushConfigured)}
              pushEnabled={Boolean(config.organization.pushEnabled)}
              canEdit={canEdit}
              onChanged={() => void load()}
            />
          )}

        {tab === 'api' && <ApiTab tz={tz} locale={locale} admin={config.me.preset === 'MANAGEMENT'} />}

        {tab === 'activity' && (
          <ActivityTab key={activityPerson} tz={tz} locale={locale} initialPerson={activityPerson} />
        )}

        {tab === 'usage' && config.me.preset === 'MANAGEMENT' && (
          <div className="space-y-5">
            <Tabs<UsageView>
              tabs={[
                { key: 'people', label: 'People' },
                { key: 'screens', label: 'Screens' },
                { key: 'ai', label: 'AI' },
              ]}
              active={usageView}
              onChange={setUsageView}
            />
            {usageView === 'screens' ? (
              <UsageScreensView />
            ) : usageView === 'ai' ? (
              <UsageAiView onOpenZenSettings={() => setTab('zen')} />
            ) : (
              <UsageTab
                tz={tz}
                locale={locale}
                onOpenPerson={(id) => {
                  setActivityPerson(id);
                  setTab('activity');
                }}
              />
            )}
          </div>
        )}

        {tab === 'feedback' && config.me.preset === 'MANAGEMENT' && <FeedbackTab tz={tz} locale={locale} />}
        {tab === 'notifications' && config.me.preset === 'MANAGEMENT' && <NotificationsTab />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Save, kept in reach.
 *
 * The button sat at the very bottom of a form five cards long, so changing the
 * working hours meant scrolling past the assistant's API key to commit them —
 * and nothing on the way down said there was anything to save. Sticky, it is
 * where the change is.
 */
function SaveBar({ saving, saved }: { saving: boolean; saved: boolean }) {
  return (
    /* Above the phone's tab bar, which is fixed to the bottom under `md`. */
    <div className="sticky bottom-[4.75rem] z-10 flex items-center justify-end gap-3 rounded-card border border-line bg-white/95 px-5 py-3 shadow-overlay backdrop-blur md:bottom-4">
      <span className="mr-auto text-micro text-secondary">
        These settings apply to everybody in the agency.
      </span>
      {saved && (
        <span className="inline-flex items-center gap-1 text-xs text-success">
          <Check className="h-3.5 w-3.5" /> Saved
        </span>
      )}
      <Button type="submit" variant="primary" loading={saving}>
        Save
      </Button>
    </div>
  );
}
