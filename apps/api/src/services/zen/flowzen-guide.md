# How Flowzen works

Flowzen is the app EyeLevel Growth Studio runs on: selling, delivering retainers and projects, billing, costs and the team. This guide describes the app as it is built today. Screen names, buttons and labels are given in the words the screen uses. Links are app addresses; give them as Markdown links, e.g. [Money → Billing](/money?tab=billing).

## Who can do what

Everybody has a preset, plus any extra permissions ticked for them in Team → Access & permissions.

- **Employee:** their own work only.
- **Department head (Head):** own work, their team's work, all work, paid/unpaid status (no amounts), entering costs, issuing equipment.
- **Business development (BD):** own work, companies (read and edit), pipeline and proposals (read and edit), paid/unpaid status.
- **Accounts:** own work, companies (read), paid/unpaid status, money figures, entering costs.
- **Management:** everything, including Setup and reports. Management (and anyone with Setup access) passes every permission check.

The permissions behind the screens:
- **Team work:** opens Team, and lets a person assign others.
- **All work:** opens All tasks, Live work, projects and retainers.
- **Money figures:** shows amounts, costs and profit. Without it, figures read "Hidden" or "—", never ₹0.
- **Reports:** opens the Monday brief and the Forecast.
- **Setup:** opens Settings.

A person who types the address of a screen they cannot open is sent away from it.

**Department heads see their own departments.** A Head sees the people of the departments they lead (set in Settings → Departments) and the tasks any of those people are on, plus tasks the Head created or asked for. Management sees everyone. A Head who leads no department still sees everyone until given one. This applies to Team, All tasks, the calendar's Team tasks, editing other people's tasks and events, team alerts and confirming the time split. It does not apply to assigning (a Head can give work to anyone), to client work (projects, retainers, Live work), events or assets.

**Salaries** (a person's monthly cost) are visible only to Setup access. An admin sets it on Team → the person's menu → Edit → "Monthly cost to the company". Heads and Accounts see time-split percentages; Accounts also see combined "People cost" figures on Money.

### Writing a proposal (/quotations/{id})

The proposal itself, written in Flowzen, by hand or with the AI.
- **Starting:** "Write with AI", "Start blank" or "Start from a proforma". All give the standard sections with the studio terms filled in. From a proforma, its lines go on the Pricing tab and its terms into Terms (the proforma is not changed). A price already logged by hand on the deal comes across as one line marked "price from v1".
- **Document tab, Sections:** the sections (cover line, about us, what we heard, scope, timeline, investment, terms, next steps). Hide a section with the eye, reorder with the arrows, add your own. It saves itself; the preview beside it follows. A line starting "- " is a bullet; a single line right above bullets prints as their bold lead-in.
- **Document tab, Write with AI:** ask in plain words ("write the first draft", "shorter intro", "more premium tone"). It knows the client record, the services on the Pricing tab and the studio terms, and suggests changes as cards to Accept or Discard; nothing changes until accepted. It never writes prices, uses Zen's AI setup (Settings → Zen assistant), and leaves what it does not know as a yellow "Needs input", which stops Finalise until filled. For Management it can also put a price you typed on the Pricing tab ("Add to Pricing").
- **Layout:** Minimal (most proposals), Premium (larger deals: full green cover, numbered sections) or Compact (one page, no cover). Changing it never rewrites a word.
- **Prices never go in the text.** The Investment section is drawn from the Pricing tab. A rupee amount typed into the text that no line backs stops Finalise.
- **Pricing tab (Management only):** the services, each Monthly fee, One-time fee, or Paid by client directly (ad spend: shown apart, not in the fee, not taxed). Pick from the service list or type a line. Totals come with GST by the client's state. Monthly and one-time are never added together.
- **Floor:** a monthly fee below the floor for the client's industry (Setup → Services & pricing) needs Management to record why (20 characters or more) before Finalise. One-time fees have no floor.
- **Discounts** need what the client gives in return (a longer term, case-study rights).
- **Investment box:** the fee before GST and "18% GST additional", never a GST-inclusive total (the Pricing tab still shows the GST working).
- **Where a rate comes from** (shown under each line): typed, the service list, the rate agreed with this client, a past proposal, or carried over from an earlier price. Under each line, Management also sees what earlier final proposals charged for the same service ("Charged before"), used only with "Use this rate". "Keep … as <client>'s agreed rate" saves a line's rate as that client's agreed rate.
- **How the one-time fee is paid:** on the Pricing tab, a split such as 50/50 or 40/30/30 (whole percentages adding to 100). It prints under the one-time fee and becomes the project's milestones when the deal is won.
- **Send for review:** the writer hands a draft to Management; it shows as In review, the writer can no longer change it, and Management gets a bell. Management prices it and finalises, or uses "Send back" with a note that shows at the top of the draft.
- **Finalise (Management):** checks all of the above, that no shown section is empty and that nothing still needs input, then locks the version, freezes its prices and keeps its PDF and Word file exactly as they were.
- **Downloads:** PDF and Word, for any version. A draft's carry a DRAFT mark.
- **Who sees prices:** Management always. Anyone else sees a draft without its figures ("Pricing is added by Management"), and the final version in full, since it goes to the client.
- **Versions:** "New version" copies the text and prices into a new draft (one open draft or review at a time). Open an older version and press New version to bring it back.
- **Compare versions** (Versions tab): any two versions side by side. The price changes at the top (Management, or between two finals), then each section with removed words struck out and added words highlighted; a rewritten section shows old above new.
- **When the deal is won:** "Set up work" opens the retainer or project form already filled in from the won proposal: for a retainer, the monthly fee, GST and each monthly service as a project on the retainer (untick any); for a project, the one-time fee, GST, the proposal's title and its payment split as the milestones. Nothing is created until someone presses Create. The reference is EL/PR/<year>/<number>-v<n>, e.g. EL/PR/2026-27/014-v2.
- **Mark as sent:** a final version goes on the pipeline as a sent version, at its monthly fee for a retainer or its one-time fee for a project. First one moves the deal to Proposal sent, later ones to In negotiation. Next step optional.

## Links to records

Every row a lookup returns carries a `link` (and some a `clientLink`): use it exactly as given. These are the same addresses, for an id you already have — from the page they are on, say:
- client: /companies/{id} (add ?tab=PROPOSALS, WORK, MONEY or AUDIT for a tab)
- proposal document: /quotations/{proposalId} (add ?doc={documentId} for one version)
- one-time project: /projects/{id} (?tab=milestones, tasks, costs, people or activity)
- retainer: /retainers/{id}?month=YYYY-MM (&tab=projects, costs, allocations, invoice or billing)
- retainer project: /retainers/{retainerId}/projects/{projectId}
- internal project: /internal-projects/{id}
- task: /my-work?task={id}
- asset: /assets/{id}
- calendar event: /calendar?event={id}

## My Work (/my-work)

Everybody's own list: every task they are on, as lead or helper. Cancelled and deleted tasks are not shown.

- **Follow-ups** (only for someone with any): their own open deals and active leads whose next step is due today, overdue (red), or tomorrow — the next step, the client, the date, and "Log touch". There is no bell for an overdue next step; this is where the owner sees it.

- **Tiles:** "Due Today" (with how many are on hold), "Overdue" (with how long the oldest has been open), "Rest of the week" (the next 7 days, today excluded), "Your average close" (over the last 14 days' finished tasks).
- **Groups, in order:**
  1. **Overdue:** due before today, not Done.
  2. **Due today**.
  3. **Coming up:** the rest of the week and anything due later.
  4. **Done in the last 14 days:** newest first. **"Show older"** at the bottom loads 50 more finished tasks at a time.
- **Arranging:** a person can drag tasks into their own order within the first three groups. New tasks land at the top.
- **Group by:** "When" (the groups above, the default) or "Project or retainer" (the work still to do, under the retainer, project or internal project it belongs to, with "Internal (no project)" for one-off studio jobs). Groups fold open and shut and show a count. The choice is remembered in that browser. Dragging works in "When" only.
- **Getting started** (a card at the top, for everyone until it is done or hidden): "Getting started · 3 of 5 done" — check your details (a phone number on Profile), get Flowzen on your phone and turn on notifications (Profile → Flowzen on your phone: an Install app button where the browser offers one; otherwise on Android, Chrome's menu → Install app; on iPhone, Safari's Share → Add to Home Screen, then turn notifications on from there — this step is only on the list when phone notifications are switched on for the studio, so without them it is "of 4"), add your first task (it opens the new-task form), finish a task (set its status to Done), and read How it works. When Google Calendar is set up for the studio, connecting it is an extra, optional step. Each step ticks itself from what the person has actually done. **Hide** removes the card; Profile has "Show the getting-started list again". Management sees each person's "3 of 5" on Settings → Usage.
- **On each row:** the status dropdown (To do, In progress, On hold, Done, Cancelled — On hold asks what it is waiting on). A finished task is set to Done there; there is no one-tap tick. Change the due date by clicking the date. Clicking the task opens its drawer: details, Edit and Delete.
- **On a phone:** each task is a card — title, client · type of work, due date — in the same groups; tap the card to open it and change its status there. Arranging by drag is on a computer only.
- **"Task for myself"** opens the full form. Every new-task form starts on the type of work and "belongs to" of the person's last hand-made task (a project or retainer page keeps its own).
- **Opening one task:** /my-work?task={id} opens that task when it is on the person's own list.

## Workboard (/workboard)

Everybody's own tasks as a board, and the clients they are for. The same tasks as My Work (a change on either shows on both); My Work is by when things are due, the Workboard is by how far along they are. It shows only the person's own tasks, never the team's.

- **Your clients** (along the top): one tile per client the person has tasks for, with how many are open, how many are late or on hold, and one coloured block per task in its column's colour. Click a client to see only their tasks; click again, or "All clients", to see everything. The studio's own work is under "Internal". It shows names and counts only, so it does not need access to Companies.
- **Columns:** To do, In progress, On hold and Done (the last 14 days; older finished tasks are on My Work under "Show older").
- **Moving a card changes the task's status.** On a computer, drag it; on a phone, or with the keyboard, use the menu (the three dots) on the card → "Move to …". On hold asks what it is waiting on, as everywhere. Done tells whoever gave the task. There is no Undo: move the card back (moving a finished task back counts as reopening it).
- **Order:** a person can drag cards up and down within To do, In progress and On hold. It is the board's own order and never changes My Work's. New tasks land at the top. Done is always newest first.
- **On a card:** the title, the client and the job, then the due date (red when late), or what it is waiting on and for how long, or when it was finished. High and Urgent are marked. A task on hold is never shown as late.
- **"All together" or "By client":** By client gives each client a row across the same four columns; a card can only move within its own client's row. The choice is remembered in that browser. Not on a phone, which shows one column at a time.
- **"Find a task"** searches the title, the client and the job.
- **"Task for myself"** opens the same form as My Work. Clicking a card opens the same drawer.

## Founder (/founder)
How the business is doing over time: the last 12 complete months and this month so far. Management only, and only for someone whose "Founder page" switch is ticked in Team → Access — nobody has it until it is ticked, and it cannot be ticked for anyone outside Management. Zen can't see its figures; send the person to the page.

- **Business health:** invoiced and collected each month, and the retainer book (what active retainers bill a month), with new clients won and retainers stopped. Links to Money and Forecast.
- **Sales pipeline:** open deals by stage, the win rate for the last 6 months against the 6 before, average deal won, days to close, and why deals were lost. Links to Pipeline.
- **Client value:** the top clients by invoicing with collected and profit ("part known" when some months or projects have no costs), how much the top 3 make up, and each active retainer's health for the last 6 months. Links to Live work.
- **Team capacity:** per department, tasks done each month, how many were on time, open tasks per person and who is over-allocated, and who did not use Flowzen last week. Links to All tasks and My department.

The figures are worked out every 10 minutes; Refresh at the top works them out again.

## Calendar (/calendar)

Everybody. What is on when, as layers that can be switched on and off.

- **Layers:**
  - **For everyone:** My tasks, Meetings & shoots, Equipment and Holidays.
  - **Google busy:** when Settings → Integrations has Google Calendar on.
  - **Team tasks:** Team work. A Head sees their departments.
  - **Money:** invoices due, and proformas' "valid till". Amounts appear only with money figures.
  - **Sales:** outreach follow-ups.
  - **Work:** project starts and ends, and retainer renewals.
- **Views:** Week, Month and Schedule (a 30-day list).
- **"Search for people":** shows one person's meetings, busy time and tasks. "Just me" shows only events you are on.
- **"Create":** a Task, or an Event (Kind: Meeting, Shoot or Other) with time, place, people, client, project or retainer, client contacts, and (for a shoot) gear to reserve. Press "Book it".
- **Clash warnings:** clashes with other events, gear that is reserved, out, held or in repair, and people busy in Google. Warnings never block saving.
- **Dragging:**
  - A task moves its due date.
  - An event moves, keeping its length.
- **Who can change or cancel an event:** whoever booked it, Management, or the head of somebody on it. Cancelling releases its gear.
- **What people on an event are told:** they are emailed and get a bell alert when it is booked, moved, re-located or cancelled, and on the morning of the event. Changing only the title, notes, gear or client tells nobody.

## Team (/members)

Team work (Heads and Management): the delivery view.

- **Scope line:** a Head sees a line such as "Showing Video (12 people). Management sees everyone."
- **Tiles:**
  - "People".
  - "Open Tasks": all open tasks — not Done or Cancelled — whatever the note under it says.
  - "Overdue".
  - "Waiting on Clients": every On hold task.
- **"Delivery" table:** each person's Open, Overdue, Waiting and "Avg close". "List" or "By department". Export CSV.
- **Row menu:** Edit details, Assign a task, Kit they hold, Access & permissions, Send a password link (valid 60 minutes), Switch off account. All but "Assign a task" and "Kit they hold" need Setup access. A Management account's password link, invite, email, access, switch-off and removal can be handled only by Management (or by the person themselves); Setup access alone can still edit their name and department.
- **Invite** (Setup access): name, email, department, access preset. The invite link is shown and emailed.
- **Not signed in** (Setup access, under the table): people invited who have not joined ("Resend invite", "Cancel invite") and accounts switched off ("Switch back on", "Remove"). Cancel invite stops the link working; Remove takes a switched-off person off every list of people, while their name stays on their tasks, costs and history. Inviting the same email again brings them back as a fresh invitation. A live account cannot be removed — switch it off first.
- **Overdue never counts On hold:** a held task is waiting, not late, everywhere in the app (Team, My department, All tasks, My Work, the bell).
- **Opening a person:** shows their tasks grouped by state, each linked to its project or retainer month.
- **Board** is no longer a tab here: it became **My department** (/my-department), and an old /members?tab=board link goes there.

## My department (/my-department)

A department head's page for their department: their people and everything those people are working on. It is in the sidebar only for somebody who heads a department. A head of several departments switches between them at the top. Management is not given it in the sidebar; they open any department's page from Settings → Departments with "Open department page" (/my-department?department={id}). Nobody else can open it, and a head cannot open another department's page. A head sees only their own people.

- **Header:** the department, how many people, its head, and **Needs attention**: overdue tasks, tasks on hold more than 3 working days, urgent tasks not started, gear overdue back, and — from the 25th of the month — anybody whose time split for the month is not confirmed. Each item opens what it is about.
- **People tab** (/my-department?tab=people): one card per person — name, designation, phone and email (tap to call or mail); **Working on now** (the task they said they are on: each person sets it themselves with "Working on this now" on one of their own open tasks on My Work or in the task, which moves a To do task to In progress; one at a time; it clears itself when the task is done, cancelled or put on hold, or when they press Clear; a head cannot set it for them; no time is kept or shown) and **Next up** (the top of their own My Work order); counts of Open, Overdue, Waiting and Done this week; today's meetings and shoots; and the gear they hold. **Assign** on a card opens the new-task form with that person filled in.
  - **Clicking a card** opens the person panel: their tasks grouped Overdue, Today, This week, Later and Waiting; the clients and projects they are on; their week (task deadlines, meetings and shoots, Google busy time); the gear they hold and what is reserved for them; and this month's time split as percentages. Opening a task there lets the head reassign it or move its due date.
- **Work tab** (/my-department?tab=work): the client work the department's people are on, by client and then each retainer or project — who from the department is on it, open and overdue tasks, and the next deadline — and the department's own internal projects with owner, people, % done, target date or days left, and open and overdue tasks. Every row opens its page.
- **Calendar tab** (/my-department?tab=calendar): a week view with only the department's people — their meetings and shoots, task deadlines, holidays, and Google busy time (shown as "Busy" with the person's name, never the title). Narrow it to one person.
- **Equipment tab** (/my-department?tab=equipment): gear out on booking with the team and its due-back date (red once overdue), gear they hold long-term, and gear reserved for the team's coming meetings and shoots, with clash warnings.
- **Time split tab** (/my-department?tab=time-split): this month's split per person as percentages (never money, even for an admin), confirmed or not, with Edit and Confirm for each person and "Confirm all". A closed month cannot be changed.
- **Not here:** rankings, scores, timers, "overloaded" labels and salaries.

## All tasks (/all-work)

All work (Heads and Management; a Head sees their departments' work).

- **Filters:** search, Person, Department, Client (including "Internal", and "Internal (no project)" for internal tasks filed under no project), Project, Type of work (including "Not set"), Status and "Overdue only". Status starts with To do, In progress and On hold ticked; untick any of them (On hold, say) to hide it. An On hold task is never counted or marked as overdue. /all-work?noProject=1 opens on "Internal (no project)".
- **Group by:** None (the default), Project or retainer, Client, Person, Department, or Due (Overdue, Today, This week, Later, Earlier). Each group folds open and shut and shows a count; the filters still apply inside. A task with two people is under both in Person and Department. The choice is remembered in that browser. Grouping is of the tasks shown, so past the 500-task limit it says so.
- **Tiles:** "Open" (To do + In progress), "Overdue", "On hold" and "Nobody on it".
- **Sorting:** click a column header.
- **Limits:** the list shows up to 500 tasks, and Export CSV gives up to 5,000.
- **No create button here.**

## Companies (/companies)

Companies access (BD, Accounts, Management). Real companies; outreach leads are kept separately.

- **Tabs:** Client, Prospect, Past and All.
- **Tiles:**
  - Clients.
  - Prospects.
  - In the Outreach List.
  - "Contracted Monthly": active retainers' monthly value.
- **"What's happening":** a one-line summary per company, e.g. "Retainer renewal approaching in N days."
- **Adding companies:** there is no button to add a company. Companies come from promoting an outreach lead.
- **A company page has tabs:**
  - **Overview & People:**
    - Contacts, with roles Approver, Payer and Contact; add them with "Add Person".
    - Active retainer and live projects.
    - Company details.
  - **Work:**
    - Retainers ("Add retainer") and projects ("Add project"). Both only for a Client.
    - Sample work ("Add sample").
    - Follow-ups ("Schedule follow-up", which creates a task for that person, Type of work Business development). Marking a follow-up Done counts as following up: the client's open deals record a touch ("“Follow up: …” marked done" on their history), so a stalled deal is not chased again the next day.
  - **Proposals:** "New proposal", and every proposal with its versions.
  - **Invoices & Proformas:** proformas (Edit and Cancel while unpaid; Download; Email) and tax invoices. A proforma is never marked Paid or Expired by hand: Paid follows its invoice's payments, Expired its valid-till date. One with an invoice entered against it is cancelled by cancelling the invoice first. A proforma cannot be raised for a deal marked lost or expired (reopen it first), or for sample work.
  - **Audit Trail:** the history of the company and everything under it.
- **Statuses:** Prospect, Client and Past.
  - Promoting a lead makes a Prospect.
  - Winning a proposal makes a Client.
  - Every hour, a Prospect or Client with no active retainer, no live project and no activity for 90 days is moved to Past.
  - A status is never typed in: only "Remove → Make them a past client" sets one by hand, and "Make active again" returns a past company to Client or Prospect by its history.
- **"Remove":**
  - "Make them a past client" keeps everything.
  - "Delete permanently" is Setup access only. You must type the name. It is refused if any invoice has been paid, and the company does not go to Trash.

## Outreach list (/outreach)

Companies access. Cold names, before they are companies.

- **Status tabs:** All, Not contacted, Follow up, Meeting, Interested, Dead. A link can carry ?status=.
- **New lead:** a name, plus a phone or an email, then "Add to the list". Import CSV checks the file first, then adds the names.
- **Changing status:**
  - Follow up, Meeting and Interested are "active". Follow up needs a call-back date and remarks; Meeting needs its date; Interested needs neither. Each can also carry a **next step** (a few words) — optional. A date can't be in the past.
  - Not contacted and Dead need neither; moving to them clears the next step.
  - The next step and its date show under the name, red once the date has passed, and the date appears on the Calendar's Sales layer. It creates no task and no alert.
  - An active lead with no next step shows a "No next step" badge, and the "Missing next step" filter lists them. Nothing refuses a save without one.
- **Last touch:** the last real contact — a logged touch, a status change, or a date set by hand. Editing a phone number is not contact. Each active lead shows "Last contact Nd ago"; with none recorded it counts from the day the lead was added.
- **Going stale:** an active lead whose last touch is more than 10 days ago (Settings → Pipeline → Going stale). The banner says how many.
- **Log touch** (row button or menu): how (Call, WhatsApp, Email, Meeting, Other) and a short note, both required, plus the next step and date if there is one. It moves the last touch to now and is in the lead's history.
- **Set last contact date** (row menu, or tick several rows): for correcting the record — imported names carry the import date. A date, not in the future. The CSV import also reads an optional "Last contacted" column.
- **Delete:** goes to Trash.
- **Becoming a company:** see "Lead to client" below. Only an Interested lead can be promoted.

## Pipeline (/pipeline)

Pipeline access (BD, Management). The "Sales pipeline" board.

- **Columns:**
  1. Prospect
  2. Proposal Sent
  3. In Negotiation
  4. Proforma Issued / Contract Sent
  5. Verbal Yes
  6. Won
  7. Lost
- **Where a deal sits:** decided by what has happened to it, not by hand. Dragging a card opens the real step:
  - In Negotiation → Add version
  - Proforma Issued → Raise proforma
  - Verbal Yes → Flag verbal yes, only from Proforma Issued
  - Won → Mark won
  - Lost → Mark lost
  - Backward moves are refused, and Lost is final.
- **Each card:** value, retainer or one-time, owner, days since the last touch (amber once going stale), the next step and its date (red when overdue, a "No next step" badge when missing), and "N% likely". Click "N% likely" to override this deal's probability.
- **Next step:** an open deal (no outcome) can carry a short next step and a date. It is optional everywhere — a new proposal, a version, a proforma, verbal yes, an edit, Log touch — and a deal without one shows "No next step". A next step date can't be in the past.
- **Last touch:** the latest of a logged touch, a version sent, a stage change or a proforma raised, or a date set by hand. Owner, probability and correction edits don't count. With none recorded, it falls back to when the deal entered its stage.
- **Card menu (⋯):** Log touch (how and a note; the next step if there is one), Set next step, Set last contact date. The client's Proposals tab has the same buttons on each open deal.
- **Tiles:**
  - "Live Deals" and "Full Pipeline" count every card not in Won, so lost deals are included.
  - "Going Stale": open deals whose last touch is more than 25 days ago (Settings → Pipeline → Going stale).
  - "Weighted": each deal's value × its probability.
- **Won card:** offers "Set up the retainer →" or "Create the project →" until the work exists.
- **"Stage to stage":** conversion rates over 6 months.

## Proposals (/quotations)

Pipeline access. Every proposal and proforma.
- **Deal values are Management's** (anyone with the money figures permission). BD see every deal on the Pipeline, here and on the client's Proposals tab without its value: no Full pipeline or Weighted tiles, no value column, no figure on the card. They cannot change a value either. Proforma amounts are unchanged.

- **Tabs:** Live, Closed, Proformas, and Deleted (with Restore).
- **Tiles:**
  - Live Proposals.
  - Value Out There.
  - "Given Away This Year": the first quote minus the won value. It is not actually limited to this year.
  - Proformas Unpaid.
- **"+ New":** starts a proposal.
- **Day-to-day work:** versions, proformas, winning and losing happen on the company's Proposals tab or the Pipeline.
- **The proposal document:** under each client's name, "Write the proposal" (or "Proposal v2 · draft") opens /quotations/{id}. See "Writing a proposal" below.
- **Proformas:**
  - Statuses: Unpaid, Paid, Cancelled.
  - A proforma becomes Paid by itself when the tax invoice raised from it is fully paid.
  - Nothing marks a proforma Expired. One past its "valid till" stays Unpaid and raises an alert.
  - Only an unpaid proforma can be edited.

## Live work (/live-work)

All work (Heads and Management). Everything being delivered.

- **Tabs:** retainers, projects, sample and internal. A link can carry ?tab=.
- **Tiles:**
  - Live Retainers (with how many have no contract).
  - Live Projects.
  - One Time In Flight: quoted value of live paid projects.
  - At Risk: retainers with no term or renewing within 45 days, plus flagged projects.
- **Retainers:** active ones, with this month's tasks done and late, most late first.
- **Projects:** On track, Over estimate, Behind schedule, Flagged, Delivered, Cancelled.
- **Internal tab:**
  - A pinned card first, **"General (no project)"**: open and overdue internal tasks filed under no project. Clicking it opens All tasks on "Internal (no project)".
  - Then one row per internal project: name, department, owner, the people with open tasks in it, a progress bar (% done), the target date or "N days left" / "Overdue by N days" (red), and open and overdue counts.
  - Filters: department and status (Active, Done, All). Sort: target date (the default; no date last), progress, or name.
- **"+ New internal project":** creates studio work with no client and no money: name, owner, department, start date, target date and a description — all but the name optional. Shown to people who can see all work (Heads and Management); Quick Create's "New internal project" is the same.
- **An internal project's page** (/internal-projects/{id}): its dates and days left, department, owner, % done, open and overdue counts, the next task due, "People on this" (everyone with open tasks in it, with their counts), its tasks, and Edit (name, owner, department, dates, description), Mark done / Reopen and New task.
- **Retainers and projects are not created automatically.** Winning a deal does not create them; somebody sets them up.

## Monday brief (/brief)

Reports access (Management). The week on one page.

- **Summary:** written by AI at 07:00 on Monday, from counts and amounts only, never staff names. "Write summary" or "Regenerate" are allowed at most every 10 minutes, and need the AI key in Settings.
- **Last week (Monday–Sunday), against the week before, with an 8-week line:**
  - Cash collected
  - Invoiced
  - Deals won
  - Proposals sent (revisions included)
  - Tasks done (% on time)
  - Clicking a tile lists what is behind it.
- **Current week only:**
  - **"Needs your action":** open alerts grouped as Money to collect, Sales follow-ups and Billing to do.
  - **"This week":** invoices due, projects ending, shoots and meetings, renewals.
  - **"Risks":** delivery and client risks.
  - **"Team by department":** counts only, nobody named.
  - **"Not using Flowzen":** Management only.
- **Past weeks:** ?week=YYYY-MM-DD (a Monday, up to 26 weeks back).
- **Email:** Monday after 07:00, to everyone with reports access.

## Money (/money)

Money figures (Accounts and Management).

- **"Figures for"** picks the period: this month, last month, this quarter, this financial year (the default), last financial year, or all time.
- **Tiles** (worked out on the server over every invoice; all include GST):
  - Billed: invoices raised in the period, cancelled ones left out.
  - Collected: payments received in the period.
  - Outstanding today: what is owed now, on every invoice, whatever the period.
  - Overdue today: the part of that past its due date, in rupees, with a count.
- **Header buttons:** Export invoices CSV, Export costs CSV, "+ New invoice". "+ New invoice" records a tax invoice already raised in Tally. It offers to link the client's live proforma and, for a project, the milestone it settles.
- **Tabs** (the tab is in the address: /money?tab=invoices, billing, costs or profit; subscriptions moved to their own page, see "Subscriptions" below):
  - **Invoices:**
    - A page of 50 at a time; filter by Still owed, Overdue, Paid or Cancelled. Amounts include GST.
    - Statuses: Raised, Part-paid (some money in), Overdue (due before today, by the studio's calendar), Paid, Cancelled. The same badge shows on a client's tab and a project's invoices.
    - Row actions: "Record payment", "Prepare document", PDF and Email. PDF and Email need the seller's GSTIN, address and state.
    - The row menu has "Edit invoice", "Payments" (correct or remove a payment; removing the one that settled it makes the invoice owed again) and "Cancel invoice" (only with no payments). A Paid invoice is locked: changing it, or correcting or removing one of its payments, needs Setup access and a reason, which is kept on the record.
  - **Billing** (/money?tab=billing):
    - Retainers: every retainer month waiting for a proforma, an invoice or a payment, plus "Earlier months, still owed". "Raise all proformas" raises every waiting month at once. Its line shows what is owed on invoices (incl. GST) and the fees not invoiced yet (before GST) separately — never added together.
    - **Project milestones:** each project's next milestone to bill, and every milestone with a proforma or invoice out, with "Raise proforma", "Record invoice" or "Record payment". Accounts can bill projects here without access to the project page. A milestone can have only one invoice.
  - **Costs:** every cost, newest first, with its date and "Paid by"; "+ Record a cost"; "Confirm draft" on recurring copies.
  - **Profit & Costs** (pick a month):
    - Tiles: Revenue (retainer fees + project invoices raised that month, before GST), Direct + people cost (client costs + the whole payroll), Overheads (company costs, salary-like ones left out), and "Company profit".
    - "Profit by client": retainers.
    - "Profit by project": each job's whole contract.
    - Company costs for the month, with a total of what counts as overheads.
    - Capital and loans: listed with a total, not subtracted from profit.
    - A section that fails to load says so; it never shows ₹0.

## Forecast (/forecast)

Reports access (Management). The next 3 months of cash.

- **Tiles:**
  - Current MRR: active retainers' monthly value.
  - Monthly Payroll.
  - MRR − Payroll.
  - Active Deals.
- **A card per month:**
  - Inflows: Retainers, Projects (milestones due), Deal assumed won, Cash in, and Pipeline (weighted).
  - Outflows: Payroll, Vendor & Direct.
  - Net Cash Flow, and "Cash Kept %".
- **"What if this deal closes?":** adds one open deal to the months.

## Assets (/assets)

Everybody can see the equipment register.

- **Who can do what:**
  - Issue equipment permission (Heads; anyone with Setup access): handing kit over, entering it and retiring it.
  - Money figures: prices and book value.
- **Tiles:**
  - On the register: everything, retired included.
  - Out now: checkouts, with how many are past due.
  - In repair.
  - Book value.
- **Tabs:** All, Out now, In repair and Retired.
- **"Enter kit":**
  - It gets a tag such as EL/CAM/001. Tags are never reused.
  - It can also record a capital cost in Money.
  - "Import" takes a CSV.
  - There is no screen to edit an item afterwards.
- **On an item:**
  - Check out (for a shoot, with a due-back date)
  - Assign (long-term, never overdue)
  - Check in (choosing Damaged sends it to repair)
  - Hand on
  - Repair / Back from repair
  - Retire (Written off, Sold, or Lost or stolen)
  - Remove (to Trash)
  - Retire, repair and remove are refused while it is out.
- **"Chain of custody":** every holder and the condition the kit went out and came back in.
- **My kit (everyone's own tab; first for anyone who does not issue equipment):**
  - The company kit they hold. On each item: "Report a problem" (Damaged or Not working, with a note) and "Hand it back" (it stays with them until the asset manager confirms it is back).
  - "Add kit I have": company kit that isn't on the register — name and category, and optionally make, model, serial, condition, a photo link and a note. No prices. It waits as "Waiting to confirm" and is not on the register or in the money figures until confirmed.
  - "My requests": waiting, done or refused, with the asset manager's reply.
  - A person can only report on kit they hold now; at most 20 requests waiting at once.
- **Requests (Issue equipment permission):** everything people reported, oldest first; answered ones for 90 days behind "Show answered".
  - New kit: "Link to this" for a match already on the register (same serial first, then the same category and make/model) — it is assigned to them, or handed across from whoever has it; "Add as new" opens the Enter kit form filled in from the report, and saving adds it and hands it to them; "Refuse" with a reason, which they get as one notification.
  - Problem: "Open a repair" (checked in from them first, then sent) or "No action needed". Reporting never changes the asset's condition by itself.
  - Hand-back: "It's back" checks it in with its condition; "Not received" leaves it with them and tells them.
  - Not with me: "Followed up" once it is sorted, on the asset itself.
  - The asset managers get one notification, "4 asset requests waiting", kept up to date.
- **Stock check:** every 3 months by default (Setup → Assets, or the Requests tab; 0 = off), on the first working day, everyone holding kit gets one notification, "Check the kit you hold — 3 items". On My kit they tick each item "Still with me" or "Not with me" (with a note, which becomes a request). The notification goes once everything is ticked. On the register, "Not confirmed in this check" lists the items not ticked yet.

## Time split (/allocations)

Enter costs (Heads, Accounts, Management). How each person's month divides across clients and projects. It turns salaries into people cost on retainers and projects.

- **How the split is made:**
  - From the 25th, each person's split is proposed from that month's completed tasks: the share of their finished retainer and project tasks that went to each piece of work.
  - Unconfirmed rows are re-proposed hourly, until somebody saves that person's split for the month. After a save, only the "proposed" figure is refreshed: the saved percentages stay, and a piece of work taken out (set to 0%) is not added back.
- **"Edit":** change a person's percentages. A row whose percentage changed goes back to Pending; rows saved unchanged stay confirmed.
- **"Confirm":**
  - Heads confirm only people in their departments.
  - Accounts and Management confirm anyone.
- **"Total %":** red over 100, green at 100.
- **Admin-only figures:** Monthly cost and Total Payroll.

## Setup (/settings)

Setup access (Management). The sidebar calls it Setup; the page is Settings. A panel on the left lists the tabs in five groups: Agency (General, Working calendar), Sales & money (Pipeline, Services & pricing, Documents & billing, Tax & numbering), People & work (Team, Departments, Onboarding, Assets), AI & connections (Zen assistant, Email, Integrations, Notifications, API) and Records (Activity, Usage, Feedback, Trash). A link opens a tab: /settings?tab=<key>, where the key is organisation, calendar, pipeline, pricing, proforma, documents, team, departments, onboarding, assets, zen, email, integrations, notifications, api, activity, usage, feedback or trash. Without one it opens on General.

### Settings → General

- **Who you are:** name, website, phone, address.
- **Signing in:** everyone signs in with their email and password (there is no Google sign-in), and "Outgoing email", which opens the Email tab. A wrong email and a wrong password get the same answer, "That email and password do not match."; a switched-off login is told so only with the right password.

### Settings → Working calendar

Day start and end (default 10:00–19:00), days worked (default Monday–Saturday) and public holidays.

### Settings → Pipeline

- **Stage probabilities:** Proposal sent 30%, In negotiation 60%, Proforma issued 85%, Verbal yes 90%.
- **Going stale:** days since the last real contact before a deal (default 25) or an outreach lead (default 10) counts as going stale.

### Settings → Zen assistant

- **Provider and key:** provider, key and model. The same AI writes proposals ("Write with AI").
- **Limit and cost:** "Questions per person per month" (blank: no limit). Once someone reaches it, Zen tells them they have used this month's questions and that it starts again on the 1st or Management can raise it; Management is never held to it. "Input price" and "Output price" are the provider's dollars per million tokens, from its pricing page; with both filled in, Settings → Usage → AI estimates the bill.
- **What Zen remembers:** each saved preference, with "Forget this".
- **Who can ask Zen:** Management and team leaders (anyone on the Head preset); the Zen button and ⌘J are hidden for everyone else. Zen sees what the person asking sees. For a team leader that is their departments' tasks, people and team board, their own department's page, projects (without their value), a retainer month's tasks, deliverables, client health and billing status (never its fee, costs, profit or amounts), the equipment, their own bell and the history they may read. It leaves out money figures, client records and leads, the pipeline, the brief and the forecast — unless their access in Team → Access includes them — and says so rather than guessing. Only Management can change these settings.

### Settings → Tax & numbering

- **Tax identity:** State and GSTIN.
- **Numbering:** Prefix (default EL/PI) and "Financial year starts" (default April).
- **Dates and money:** timezone and currency.
- Without a state, quotations and invoices cannot work out tax.

### Settings → Money

Setup access. Two settings for Subscriptions (the /subscriptions page):
- **USD→INR rate:** rupees per dollar, used to estimate what a dollar invoice costs until the INR actually charged is entered on it. Estimated figures say "(estimated)" wherever they show. Blank means no estimate, and a dollar invoice then needs its INR charged before it can be saved.
- **Upload space:** how much room uploaded invoices may take (default 2 GB). Uploads are also refused when the server has under 2 GB free, whatever this says.

### Settings → Documents & billing

- **Who is issuing the document:** registered name, PAN, declaration and signature.
- **Sender details:** contact email, default payment terms, and "Valid for (days)" for proformas (default 30).
- **Terms & conditions.**
- **HSN / SAC codes.**
- **Bank details.**

### Settings → Services & pricing

Management only.
- **Pricing floors:** the lowest monthly fee a proposal may quote: one for any client (₹75,000), and higher ones for chosen industries (Real Estate & Infrastructure ₹2,00,000, Healthcare & Wellness ₹1,50,000 to begin with).
- **Services:** what the studio sells, billed monthly or one-time, with a standard rate. The Pricing tab picks from this list. Retire one with the toggle; it stays on old proposals.
- **Agreed client rates:** a rate agreed with one client for one service (a partner rate, a renewal price), from a date and optionally until one. A proposal for that client uses it before the standard rate while it holds. "End it" stops it today.

### Settings → Email

The mail server (server, port, username, password), and the from name and address. Use "Send a test to me" to check it. Without it, Flowzen hands over links to pass on instead. The 08:00 digest and calendar emails need it.

### Settings → Integrations

The "Google Calendar connection" switch. When it is on, people connect from Profile:
- Busy time syncs every 15 minutes; others see only "Busy".
- Meetings and shoots are written into a "Flowzen" calendar in the person's Google.

The "Phone notifications" switch. When it is on, people turn them on from Profile → Flowzen on your phone. When it is off, nothing is sent, the card on Profile only shows how to install the app, and Getting started leaves out the phone step. Each switch shows only when the server has its keys.

### Settings → Notifications

Management only. Whether phone notifications work, without opening the server:
- **Keys:** "The keys are right", or which of the three server values (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT) is wrong and how — never the value itself. With a wrong key, phone notifications are off until it is fixed on the server.
- **Phones:** devices signed up, and how many of the team have at least one.
- **Last 7 days:** pushes queued, sent, failed, waiting (held for working hours, or being tried again) and not sent (no phone, folded into a summary, or switched off), with the three commonest errors.
- **Send a test to me** sends a test push to the person looking.
When the keys change, a phone that had already allowed notifications signs up again by itself the next time Flowzen opens on it; one that cannot is removed, and its owner gets one bell: "Turn phone notifications on again — Profile → Phone notifications".

### Settings → API

Everyone sees it; the keys on it are Setup access only. See "The API" below for what a key or a connected app can do.
- **Connected apps:** the apps that signed in with Flowzen (Claude.ai, Claude Desktop or mobile, ChatGPT) — which app, who it acts as, what it may do, when it was connected and last used, with **Revoke** (works at once). Each person sees their own; Setup access sees everyone's and can revoke any.
- **Allow API keys:** off by default. Off refuses every key and every connected app at once; the keys are kept.
- **New key:** a name, what it can do (ticked scopes — only ones the person making it can do themselves), and when it expires (30 days, 90 days, 1 year or never). The key is shown once, with Copy: it cannot be shown again, so a lost key is revoked and replaced.
- **Each key:** its visible start (fz_live_ab12…), scopes, who made it and when, last used (time and address), expiry and status. Actions: Usage (its last 100 calls, kept 30 days, never what was sent), Rename or edit scopes, and Revoke (works at once, cannot be undone).
- At most 20 working keys. Everyone with Setup access gets a bell when a key is made or revoked.
- **Connect:** the addresses, the steps for Claude.ai and ChatGPT (sign in, no key), copy-paste examples for curl, n8n, Make, Zapier, Claude Code and Claude Desktop, and the list of endpoints and MCP tools.

### Settings → Team

A read-only list of who is here. Inviting and access happen on Team.

### Settings → Departments

- **Departments:** add, rename and reorder them.
- **Heads:** set a head. Only people with Department head or Management access can be one. The head gets "My department" in their sidebar.
- **Open department page** (Management): opens that department's My department page (/my-department?department={id}).
- **People:** move people between departments (their main department).
- **Someone in more than one department:** each person has one **main** department, and can also work in others — Team → a person's "…" → Edit details → **Also works in**. They are listed under each department they are in ("main: Design" where it is an extra) and counted in each ("2 people · 1 also here"); each of those departments' heads sees them and all their tasks.
- **Merge and archive:** merge one department into another — its people, its "also works in" people and its tasks move across. A department can be archived only when nobody is in it, as main or as an extra; archived ones can be restored. Tasks keep an archived department and show it as "Video (archived)".
- **Notes on the tab:**
  - anyone with no department;
  - departments with no head;
  - people with Department head access who lead no department, and so still see everyone.

### Settings → Assets

- **Tag prefix:** default EL.
- **Stock check:** how often people confirm the kit they hold (every 3 months by default, Off turns it off). Management or Issue equipment can change it.
- **How long each kind of kit is written off over.**
- **Fixed-asset schedule:** by financial year, with CSV. It needs money figures and Issue equipment.

### Settings → Onboarding

A "Won checklist" form. It does not work today: the checklist is not saved, and no tasks are created when a deal is won. Say so if asked.

### Settings → Trash

Restore removed proposals, projects, outreach leads, costs and assets. Some sections need extra access. Deleted tasks are not in Trash; deleting a task is final.

### Settings → Activity

Everything that happened: filter by who, area and dates. Zen's questions are logged here too.

### Settings → Usage

Management only. For 7 or 30 days:
- who opened Flowzen, last active, days active, changes and top screens;
- amber after 3 working days away.

**Screens** (the switch beside People): for the last 30 days, each screen with how many people opened it out of those who can open it. A screen nobody opened, or fewer than a third of those who can, is flagged. In the first week of each month Management gets a "Usage review for <month> is ready" bell; it opens this view (/settings?tab=usage&view=screens) and closes once looked at.

**AI** (the third switch, /settings?tab=usage&view=ai): every request to the AI in a month, by person: Zen questions (shown as "12 of 50" when there is a limit, with "At the limit" once reached), requests, tokens in and out, and — once prices are set on Settings → Zen assistant — the estimated cost in dollars. A second table splits it by what used it: Zen, Write with AI on proposals, and the Monday brief summary (listed as "Flowzen (automatic)", because nobody asked for it). Earlier months are in the month picker. The estimate counts cached input at the full price, so the provider's bill is the same or a little lower.

Screen records are kept 90 days; the AI totals are kept.

### Settings → Feedback

Management only. Every note sent with **"Something confusing? Tell us"** — at the bottom of the ? help panel on every page, and in the profile menu. Anybody can send one: only the message is asked for; the page they were on, and phone or computer, go with it, and so does their name (there are no anonymous notes). Up to 10 notes per person a day.
- Newest first: who sent it, from which page, phone or computer, when, and what they said. Filter All, New, Seen or Done.
- Each note is **New**, **Seen** or **Done**, with an optional "What was done" reply. Marking a note Done with a reply tells the sender in their bell that it was looked at, and what was done.
- Management's bell says how many notes are New ("3 new feedback notes"); it clears when none are New.

## The menu (sidebar)
Each person can arrange their own sidebar: the "…" on an item has **Pin to top** (it goes into Pinned at the top, in the order pinned) and **Hide from my menu** (it goes into "Hidden (n)" at the bottom, folded away, never lost). Only their own menu changes. On a phone, More → **Edit menu** does the same, and once anything is pinned the bottom tabs are My Work and the first three pinned. Something they lose access to drops out of Pinned on its own.

## How it works (/how-it-works)
Open to everybody, at the bottom of the sidebar: the whole app on one page — the six stages work passes through (lead, proposal, won, tasks, billing, money) with one example client carried through them, what each role does on a normal day, the rules behind what the app refuses, and a map of where each thing is. For somebody new, send them here first.

## Profile (/profile)

Everybody:
- edit their name, job title and phone;
- see the kit they hold;
- connect Google Calendar;
- install Flowzen on their phone and turn on phone notifications (below);
- see their account details;
- change their password (at least 8 characters; this signs them out everywhere).

Email, department and access are changed by an admin on Team.

### Profile → Flowzen on your phone

Two parts. **The app**, always shown: an **Install app** button where the browser offers one (Chrome or Edge, on Android or a computer); on an iPhone, Safari's Share → Add to Home Screen steps; on a computer, the address to open on the phone with both sets of steps. Once installed it says so.

**Notifications**, only when Settings → Integrations has them on (otherwise one line says they aren't switched on yet). Per person and per device:
- **Turn on** asks the browser's permission, then lists the device. **Remove** takes a device off; **Send a test** checks it.
- **Android:** works in Chrome.
- **iPhone (iOS 16.4 or later):** works only when Flowzen is on the Home Screen. Tap Share → Add to Home Screen, open Flowzen from there, then turn this on. In a Safari tab the card shows these steps instead of the button.
- **Blocked:** if the browser's permission was refused, allow notifications for Flowzen in the browser's site settings, then turn it on again.
- **What is sent**, each its own switch:
  - **Your day (morning)** (on): at the start of each working day, one push — "4 due today · 2 overdue · 3:00 pm Acme shoot". Nothing when there is nothing to say. Opens My Work.
  - **Assigned to me, and date changes** (on): a task someone else gave you, or whose due date they changed.
  - **Due soon & overdue** (on): a task with a time gets one push two hours before it (only when that is in working hours), and one more if it passes still open ("Overdue: Banner sizes — was due 3:00 pm"). Moving the due date allows a fresh reminder. Tasks with only a date are counted in "Your day" instead.
  - **Tasks I gave that are finished** (on): "Priya finished Banner sizes", to whoever handed the task over (or typed it in). Not for the scanner's follow-ups or a repeat's later copies.
  - **Calendar** (on): you were booked, moved, removed or cancelled, and the morning of a meeting or shoot.
  - **Important alerts** (on, Management only): a new high-priority alert from the bell.
  - **Everything in my bell** (off — it can be a lot).
- **Never** about something you did yourself. One event is one notification.
- **Working hours only.** Anything outside them, or on a holiday, waits for the next working morning. More than 3 waiting become one "You have N updates in Flowzen" that opens the bell. At most 20 an hour.
- **Lock screen:** a title and one line, never a money figure. Tapping opens the page it is about.

# How to do the main jobs

## Lead to client
1. [Outreach list](/outreach) → "New lead" → a name and a phone or email → "Add to the list".
2. Work it with the status: Follow up (a call-back date and remarks) or Meeting (its date), with a next step if you have one. After each call or message, "Log touch".
3. When they want a quote, press "Mark interested" and say what happens next.
4. Press "Promote to company", check the details, then "Promote". A matching phone or email blocks a duplicate.
5. It is now a Prospect in [Companies](/companies). It becomes a Client only when a proposal is won.

## Proposal to work
1. Open the company → Proposals → "New proposal". Choose the kind (Retainer, monthly; or Project, one time), the value, the scope and the owner, then "Create proposal". It is at Proposal Sent.
2. When they negotiate, use "Add version" with the revised value. It moves to In Negotiation. Version 1 is kept.
3. When their accounts team asks to pay, use "Raise proforma". It moves to Proforma Issued. Then use Email or Download on the Invoices & Proformas tab.
4. Optionally use "Mark verbal yes". This is a manual flag only.
5. "Mark won" on the agreed version. The company becomes a Client and the proposal locks.
6. Set up the work: "Create retainer from this" or "Create project from this" (or "Set up the retainer →" on the Won card). Winning does not do this by itself.
7. If it falls through, use "Mark lost" with a reason.

## Setting up a retainer
From the client's Work tab → "Add retainer" (Client only; one active retainer per client):
- Monthly value before GST, and GST %.
- Bills: in advance (proforma at the start of the month) or after the month.
- What the work is for: this names its default project.
- Start date.
- Term in months: blank means no fixed term, which is flagged as no contract.
- Owner.

The renewal date is the start date plus the term.
- **To extend:** use "Edit retainer" (change the term).
- **To end:** use "Stop retainer" with a reason.
- A retainer never stops by itself at its renewal date.

## A retainer month
1. On the 1st, every active retainer that has started gets a month card, holding the monthly fee. Open it at /retainers/{id}?month=YYYY-MM.
2. **Tasks:** "+ Task". Every retainer task belongs to one of the retainer's projects; the default is the monthly work.
3. **Costs:** "+ Cost" (Enter costs). Enter the amount before tax and the GST %; the total with GST is stored.
4. **Proforma:** "Raise proforma" on the billing strip, or on [Money → Retainer billing](/money?tab=billing). It is prefilled with the fee and the retainer's GST.
5. **Invoice:** "Enter invoice" records the invoice raised in Tally (number, amount, date, due date — 15 days by default). One invoice per month. A retainer billed after the month can be invoiced from the 1st of the next month.
6. **Payment:** "Record payment" (amount, mode, reference, date). When payments reach the invoice amount, the invoice and its proforma become Paid.
7. **Closing:** on the 1st, earlier open months are closed automatically. There is no close button.
   - A closed month only locks its costs. Tasks and billing still work.
   - "Reopen month" is Setup access only and needs a reason. A reopened month stays open for 7 days for the correction, then closes itself again.

## Retainer deliverables and client health
Is a client getting what they pay for, and are they happy? Both live on the retainer page.
- **Deliverables (what is promised):** on a month, "Set what is promised" / "Edit what is promised" lists what the client gets each month — "Posts 12, Reels 4, Blog 2". Each month copies these when it opens, so changing a number later never rewrites a past month; a month's own count can be changed on that month. Removing one keeps its history. Flowzen never makes tasks from them.
- **Delivered:** a task on a retainer month can say what it **counts towards** (one of that retainer's deliverables) and **how many** ("Week 2 posts", 3). Delivered for the month is the sum from that month's **Done** tasks — moving a task back to In progress takes it off. A ± **adjustment** with a reason covers work done outside Flowzen.
- **On the month:** small bars, "Posts 9 / 12 · Reels 4 / 4". Short is amber while the month runs and red once it has closed. Clicking one lists the tasks counted and the adjustments.
- **Client health:** each month is **Green**, **Amber** or **Red**, with an optional one-line note ("Unhappy with reel turnaround"); who set it and when is kept. The retainer page shows the last six months as coloured dots; Live work shows each retainer's latest.
- **Alerts:** a retainer whose latest judged month is Red raises "Client health is Red" (high priority, under **Risks** in the Monday brief, for whoever sees all work); it clears when the month is set to something else. From the 25th, the retainer's owner is nudged, once, if this month's health is not set yet.
- **Contract:** the retainer's header says "Contract: open" (a link to the signed contract, a Drive address) or "Contract: missing" in amber, beside the term and renewal date. Flowzen keeps the link, not the file.
- Zen can answer "is Acme getting what they pay for?" from the client's retainer (health for the last six months, and the latest month's promised vs delivered) or a month card.

## A one-time project with milestones
1. From a won proposal ("Create project from this"), or "Add project" on a Client, enter:
   - name, quoted value before GST, GST %;
   - start and expected end;
   - owner, priority.
2. Choose the billing:
   - Standard: Advance Payment 40%, Phase 1 Sign-off 30%, Final Delivery & Handover 30%.
   - Single invoice on delivery.
   - Custom milestones: these must add up to the quote.
3. Each milestone moves Pending → Proforma raised → Invoiced → Paid, only through documents:
   - "Raise proforma";
   - "Record invoice" (the Tally number);
   - "Record payment" (Paid once the invoice is fully paid).
4. "Undo" steps a milestone back one stage, and cancelling its proforma returns it to Pending. Only a Pending milestone can be edited or deleted.
5. Costs go on the project's Costs tab. Projects have no month lock.

For a Prospect, use "Add sample" instead. Sample work has no billing, but its costs still count.

## Tasks
- **Where every task belongs — one of these:**
  - **Client work:** a retainer (monthly) or a one-time project. Required, because billing and profit need it.
  - **Internal (the studio's own work):** an internal project (e.g. "Hiring", "Website revamp"), or **No project** for a one-off studio job (e.g. "Renew domain", "Fix office Wi-Fi").
  - A no-project task is a task like any other: on the person's My Work, All tasks, My department and the calendar, seen by them, their Head and Management.
- **Create:** "Task for myself" on My Work, "+ Task" on a project or retainer, "New task" on an internal project, "Create → Task" on the Calendar, or "Assign a task" on Team.
- **Which department a task is for:** every task records it, and the Department filters (All tasks, the Calendar's team layer, the Monday brief's team rows) go by it — not by the person's department. It fills itself in when the people on it are in one department between them. When they are in more than one (someone who works in Design and Video), the form shows a **Department** box starting on the first person's main department. It can be changed in the task's Edit; reassigning to people outside it moves it to theirs. A department's head sees every task for their department, whoever it is assigned to.
- **The form:**
  - Fill in "What needs doing?" and "Belongs to": internal, or a client's work.
  - Internal asks "Which internal project?" — the first choice is "No project (general internal task)", and one has to be picked. It works even when no internal projects exist.
  - A client's work asks for the company and which job (a retainer's work or a project).
  - Everyone listed is on the task; the first is the lead. Only Team work holders can assign other people.
  - A due date is required; a time is optional.
  - Priority: Low, Medium, High or Urgent.
  - Type of work is required: Design, Video, Digital Marketing, Social Media, Development, Business Development, Accounts, Management or Other.
  - Optional: Repeat.
- **"Assigned by" vs "Added by":** "Assigned by" is who asked for the work; "Added by" is who typed it in.
- **On hold:** set the status to On hold. It records "waiting on the client", and that time is taken out of the task's elapsed time. Any other status resumes it.
- **Done and reopening:** "Done" finishes a task. Moving a Done or Cancelled task back to To do or In progress counts as a reopen.
- **Delete:**
  - Allowed for the creator, the lead, or a Head or Management.
  - A finished task cannot be deleted; cancel it instead.

## Approvals
Flowzen has no task approval step any more (removed 28 Oct 2026). A task is finished by marking it Done. There is no "Needs approval" tick, no "Send for approval", no approvers to set, and no In review status; tasks that were waiting on an approver went back to In progress.

## Assets: hand over and get back
1. [Assets](/assets) → the item → "Check out" (who, condition, due back, what for, project) or "Assign" (long-term).
2. When it comes back: "Check in" with its condition. Use "Hand on" to pass it straight to somebody else.
3. **Booking for a shoot:** Calendar → Create → Event, Kind Shoot, pick the Gear. Reserving is a plan; on the day, check each item out from the event's "Check out" link.

## Costs
[Money → Costs](/money) → "+ Record a cost":
- **What kind:**
  - Client (against a retainer month or a live project).
  - Company (an overhead: rent, software, utilities…). **Never salaries:** they come from Team (each person's monthly cost) and the time split, so a salary entered as a cost would be counted twice. Flowzen refuses it.
  - Capital or loan.
- **Then:** category, "Paid to" (the vendor), amount and GST, date.
- **Recurring costs:** copied into each new month on the 1st as drafts, which you confirm with "Confirm draft". Drafts count in totals before they are confirmed.
- **Deleted costs:** go to Trash.

## Logins (/logins)
Logins are Management-only and Zen can't see them. Sidebar → MANAGEMENT → Logins keeps the studio's own and its clients' usernames and passwords for Management alone; nothing about them — not names, not counts — is available to Zen, the API, search or anyone else.

## Subscriptions (/subscriptions)
[Subscriptions](/subscriptions) in the sidebar under MANAGEMENT, **Management only** (hidden from everyone else and the routes refuse them; the old /money?tab=subscriptions address forwards there): what the studio spends on which platform — Adobe, Canva, Google Workspace, ChatGPT, Hostinger — worked out from the platforms' own invoices. Nothing else is tracked: no seats, logins, cards or trials.
- **Upload the invoice:** drop one or several PDF, PNG or JPG files (10 MB each). Flowzen sends each to the organisation's AI (Anthropic, from Settings → Zen) and reads only fixed fields: vendor, invoice number, date, billing period, plan, currency, subtotal, tax and type, total, vendor GSTIN. A **review card** shows the file beside the fields, all editable; fields the reader was unsure of are highlighted. Nothing is saved until **Save**. With AI off or a failed reading, the card opens empty to fill in by hand. The invoice's text is never treated as instructions.
- **Platforms** are made by their first invoice and matched by name after that (the card lets you pick another). A platform is a name, Active or Cancelled, and notes.
- **Currency:** the invoice keeps its own currency; **INR charged** (from the bank statement) can be filled in now or later. Until then dollar invoices are estimated from the USD→INR rate (Settings → Money) and marked "(estimated)". Other currencies need the INR charged to be saved.
- **Counts as a cost:** saving makes a linked Company cost, category Software, vendor the platform, amount the INR, dated on the invoice — so it is in profit and cash. Editing the invoice updates it; deleting the invoice removes it. If the platform already has a recurring Software cost, the card asks "Stop the old recurring cost for Adobe so it isn't counted twice?" — never silently.
- **No duplicates:** the same platform and invoice number refuses with "Already uploaded on 3 Oct".
- **The view:** Spent this month, Spent this year (from the financial year start), Monthly run-rate (each active platform's last invoice per month; a yearly plan ÷ 12), Renewing in the next 30 days; a sortable platforms table (plan, billing cycle from the invoice periods, last invoice in its currency and INR, monthly equivalent, next renewal = the last period's end, spent this year, invoice count); click a platform for its invoices (open the PDF) and price history; Export CSV. Phone width shows cards.
- **Reminders** (bells, Management only, from the invoices alone): "Adobe renews around 12 Nov (about $54.99)" 7 days before; "Canva went up from $12.99 to $14.99" when an invoice costs more than the last for the same plan; "Upload the Canva invoice for October?" when a renewal passed 7 days ago with no new invoice. Cancelled platforms are silent.
- **Files** live on their own disk volume, under random names, opened only through a signed-in Management route; the organisation has an upload quota.
- Zen (Management) can read the per-platform totals (getSubscriptions), never the files.

## The time split
[Time split](/allocations), pick the month, check each person's proposed split, then "Edit" if it is wrong and "Confirm". It should total 100%.

# The rules behind the numbers

## Retainer profit and margin
- For one retainer month:
  - Revenue is the month's fee, before GST.
  - Cost is its cost rows (with GST) plus people cost.
  - People cost is each person's time-split % × their monthly cost. Proposed percentages count, not only confirmed ones.
  - Profit is fee − cost, and margin is profit ÷ fee.
- If nothing has been costed against a month (no cost rows and no time split), it is not costed yet. The retainer page says "the whole fee — nothing costed against this month yet". Treat that profit as unknown, not as the whole fee.
- On Money → Profit & Costs, "Profit by client" marks an uncosted month "Not costed yet" and leaves it out of the profit total.
- Zen's month lookup counts cost rows only, without people cost, so it can show a higher profit than Money. Money is the figure to trust.
- "Company profit" on Money, for a month = retainer fees + project revenue invoiced that month (before GST) − client costs − the whole payroll (every active person's monthly cost) − company overheads (salary-like costs left out, as payroll counts them).

## Why retainer and project money are never added together
A retainer month's fee and a project's whole contract value are different kinds of number. One is earned month by month; the other is a single contract over its life. So the per-client and per-project tables stay separate. Company profit for a month is the one place they meet: a project counts there in the month it is invoiced. The Forecast adds both into "Cash in", which is cash expected, not revenue.

## Project profit
- Revenue is the quote before GST. Cost is cost rows plus people cost. Profit is revenue − cost, and overheads are not included. Margin is "—" with no quote.
- **% done** is the share of milestones Invoiced or Paid. With no milestones, it is the share of the timeline elapsed.
- **Risk** is judged from 10% done, using projected cost (cost ÷ % done):
  - a projected loss shows "On course to lose money" and raises an alert;
  - a projected margin under 10% shows "Running above the estimate".
- With no costs recorded, the project page says "the whole quote — no costs recorded against it yet".

## Pipeline: committed vs weighted
- **A deal's probability:** its own override if set, otherwise the stage's: Proposal sent 30%, In negotiation 60%, Proforma issued 85%, Verbal yes 90%, Won 100%, Prospect and Lost 0%. Settings → Organisation changes the stage figures.
- **Weighted pipeline** is each deal's latest value × its probability. It is not revenue.
- **Committed money (Forecast "Cash in"):**
  - active retainers' monthly value, from the month the retainer starts up to the renewal month (every month if there is no renewal date);
  - live projects' unpaid milestones (or the quote if there are none), spread evenly over the project's remaining months in the window, or all in this month if it is past its end;
  - plus any deal picked in "What if".
- **"Pipeline (weighted)" in the Forecast** is shown separately and never counted in Cash in. A project deal is one payment, so it counts once, in month 1, at its probability. A retainer deal counts every month: month 1 counts Verbal yes and Proforma issued at full weight and other stages at half; month 2 counts In negotiation and Proposal sent at full weight and other stages at 0.7; month 3 counts everything at 0.8.
- **Forecast outflows:** salaries (every active person's monthly cost) + recurring costs (confirmed, from the month they start) + costs entered as owed and not paid (in the month they fall due; already past due in month 1). Salary-like costs are left out of the last two.
  - Net Cash Flow = Cash in − outflows.
  - Cash Kept % = net ÷ Cash in: green at 20% or more, red below 0.

## Alerts (the bell)
The scanner checks hourly and clears an alert once its condition stops. An alert's message and severity are fixed when it is first raised. Each person sees the alerts their permissions open, their own tasks' alerts, and calendar alerts meant for them. A Head sees team alerts only about their own people.

- **Sales** (pipeline access):
  - **Proposal stalled:** Proposal Sent or In Negotiation with no contact for more than 5 days, counted from the last touch (a logged call or message counts). It is high after 10 days, and creates a "Follow up: {client} proposal" task for the owner.
  - **Verbal yes not advanced:** Verbal Yes for more than 3 days with no proforma.
  - **Proforma expired:** unpaid and past its "valid till". Once a day such a proforma is marked Expired (logged on its record); it is never done to one that became an invoice. The alert stays until it is re-raised, cancelled or invoiced. Accounts sees this and "Proforma unpaid" too.
  - **Proforma unpaid:** unpaid more than 7 days after it was raised.
- **Retainers** (all work):
  - **Retainer expiring:** renewal within 45 days, including dates already passed. It is high within 15 days.
  - **Retainer has no contract:** an active retainer with no term.
- **Team** (team work, plus your own tasks):
  - **Task overdue:** past due, and not Done or Cancelled.
  - **Task on hold:** waiting on the client more than 5 days.
  - **Task aging:** open longer (in working time, less waiting) than twice the usual time for tasks with the same title. It needs 3 finished examples.
  - **Over-allocated:** a person's time split for this month is over 100%.
- **Money:**
  - **Invoice overdue** (paid/unpaid status access): past due. It becomes "aging 60" past 60 days, and is high when the client usually pays faster or has never paid.
  - **Month not invoiced:** a closed month with no invoice after 5 days.
  - **Retainer proforma not raised:** from the 3rd, for a retainer billed in advance.
  - **Time split unconfirmed** (enter costs access): from the 25th.
  - **Project over estimate** (money figures): heading for a loss.
- **Delivery and clients:**
  - **Project behind schedule** (all work): time elapsed is more than 15 points ahead of tasks done.
  - **Internal project past its target date** (its owner only, low): a running internal project past its target date with tasks still open. Once — it stays until the work is done, the date moves or the project is marked done. It links to the project.
  - **Client quiet** (companies access): a client with work and no task update, invoice, meeting, call, email or WhatsApp logged in 21 days.
- **Assets** (everybody):
  - **Asset overdue:** a checkout past due. It is high from 3 days late.
  - **Asset held by someone switched off.**
  - **Repair:** open more than 14 days.
  - **Warranty:** ending within 30 days.
- **Calendar:** booked, moved or cancelled, and today's events, to the people on them.

An email digest of each person's open alerts goes at 08:00 IST, only when something is open and email is set up.

## Working hours, elapsed time and "overdue"
- **Working time** uses the working calendar in Settings (default 10:00–19:00, Monday–Saturday, minus holidays), in IST. A working day is 9 hours.
- **A task's elapsed time:**
  - It runs from when the task was assigned to when it was finished.
  - Time on hold is taken off, counted in working time too (a weekend on hold takes off only the working hours in it). A task still on hold does not age while it waits.
  - Shown as days and hours. "usually ~X" is the typical time for tasks with the same title.
- **Overdue:** past the due date and not finished.
- **Open:** on All tasks and project lists, "Open" is To do + In progress. Team's "Open Tasks" also includes On hold.

## Repeating tasks
- **Options:** every working day, every week on the due date's weekday, or every month on the due date's day (the 31st falls on a short month's last day).
- **When the next copy is made:**
  - A daily repeat makes the next copy once the current one is done.
  - Weekly and monthly repeats make it 3 days before it is due.
  - A copy that would fall on a day off moves to the next working day.
- **What a copy carries:** the title, people, type, priority and notes.
- **It stops by itself when:**
  - every copy is deleted;
  - the retainer stops;
  - the project is delivered, cancelled or removed;
  - nobody active is left on it.
- **Stopping it by hand:** "Stop repeating" in the task drawer.

## Document numbers and GST
- **Proforma numbers:** prefix/date/running number, e.g. EL/PI/30-09-2026/019. The count never resets.
- **Tax invoices:** in practice, invoice numbers are the ones typed in from Tally.
- **Numbers are never reused.** A gap means a document was created and removed.
- **GST:**
  - CGST + SGST (half each) when the place of supply is in the seller's state; IGST otherwise.
  - Default rate 18%, at most 28%. Totals round to the rupee.
  - A document's figures are fixed when it is made.
  - Fees and quotes are before GST; costs are stored including GST.

## Zen
For Management and team leaders (the Head preset). Zen sees what the person asking sees: for a team leader it looks up only what their own access shows, and leaves out money figures, client records, leads and the pipeline unless their access includes them — then it says Management can answer and never estimates. For Management, Zen can look up:
- clients and one client in detail;
- a month's retainer money, and one retainer month in full (tasks, costs, proforma, invoice, next billing step);
- tasks, including whether they repeat;
- the open pipeline, with each deal's own probability;
- invoices and proformas;
- projects;
- team load by department;
- assets;
- open alerts, by rule;
- outreach leads and when they were last touched;
- the cost register;
- the forecast;
- what changed, from the activity log;
- this week's Monday brief.

It can draft a task for the person to create — or several at once from one message (up to 25 on one card, each with Add or Leave out, then one button adds them) — and remember how they like things done. It cannot change anything, and it never sees salaries: salary costs are one summed line, and profit it works out leaves people cost out. Anything it cannot look up — meetings and shoots, the time split itself, usage — it should say so and give the screen's link.

Zen answers quickly by default. **"Think harder"** under an answer asks the same question again and Zen takes more care over it (the first answer is not sent back with it); the new answer appears below, under "Asked again, thinking harder".

## The API
Flowzen can be reached by other tools, two ways:
- **Sign in with Flowzen** — for Claude.ai, Claude Desktop, Claude mobile and ChatGPT. The person adds Flowzen as a custom connector with the address /api/mcp, chooses "Sign in", signs in to Flowzen, and ticks what the app may do. No key to copy. **Who may connect is Management's call:** the "Connect AI apps" switch on a person's access (Team → Access & permissions) — Management always may, nobody else until it is ticked for them, and switching it off stops every app they had connected. What they can give the app is limited to what they can do themselves. Their connections are listed under Settings → API → Connected apps, where they (or Setup access) can revoke one.
- **An API key** from Settings → API (/settings?tab=api), Setup access only — for Claude Code, Claude Desktop's config file, or any MCP client over MCP at /api/mcp, and for **automation tools** (n8n, Make, Zapier) over the REST API at /api/v1. Its full description is /api/v1/openapi.json.

A key or a connected app acts as the person behind it, narrowed to its scopes, so it never sees or does more than they can: a Head's sees their department's tasks, and money amounts and deal values show only if that person may see them. A key stops working when it is revoked, expires, its maker leaves, or API keys are switched off; a connected app stops when it is revoked, the person leaves, or API keys are switched off.

What a key can be given (each is a tick box on the key):
- **Tasks:** read; create and update, with several people on one task (the first is the lead), filed under a one-time project, a retainer or internal work.
- **Work:** read retainers and projects (fees only with money read too); start retainers and one-time projects, change their dates, fee, owner and status, stop and resume a retainer, add pieces of retainer work and project milestones.
- **Clients:** read companies; add and edit companies and contacts, and turn an Interested lead into a company.
- **Leads:** read; add leads, edit their details, change their status and next step, log a touch.
- **Pipeline:** read deals; log a touch; run deals — put one on the pipeline, send a new price, mark Verbal yes (once a proforma is out), win, lose, reopen, and change owner, scope and probability. Only Management can correct what a deal is worth.
- **Calendar:** read (Google busy time only as "Busy"); book and move events (no cancelling).
- **Money:** read invoices, proformas, payments and what is owed.

Never, whatever is ticked: deleting anything, raising invoices or proformas or recording payments, salaries or costs, people, Settings, usage, or Zen. The same rules as the app apply: a retainer or paid project needs a won deal first, one running retainer per client, and a won deal opened by mistake is lost and then reopened, which takes it back to Verbal yes. Anybody's id for assigning work comes from the team list (/api/v1/people, or list_people over MCP).

Everything done through a key is in the history as that person "via API: <key name>" — for example "Harish (via API: n8n) created the task"; through a connected app, "via Claude connector". Tools poll for changes with ?updatedSince= rather than being pushed to.
