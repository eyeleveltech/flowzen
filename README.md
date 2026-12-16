# Flowzen

Flowzen is EyeLevel Growth Studio's internal operating system. It runs the
studio from the first cold contact to a paid invoice: sales, delivery, money,
management views and an AI assistant, on one record per company.

The product is specified in [docs/PROJECT_BRIEF.md](docs/PROJECT_BRIEF.md).
Read it before changing how anything works.

## How the product is shaped

Everything hangs off one spine: **Company → Work → Task**.

- **Company:** one record for its whole life. Its status (prospect, client,
  past) follows from what happens to it and is never typed in.
- **Work:** a **Retainer** (monthly, with one **Month card** created
  automatically each month) or a **Project** (one-time, with a quoted value and
  milestones). The studio's own work is an **Internal project**.
- **Task:** the smallest unit of work, measured in working hours.

Around the spine:

- **Sales:** outreach entries (cold names), proposals with versions, and
  GST-ready proformas.
- **Money:** invoices (a mirror of Tally) and payments, costs (direct, company
  or capital), monthly time splits, and profit per job.
- **Management:** an hourly alert scanner, the Monday brief, a 3-month
  forecast and the Founder page.
- **Zen:** an AI assistant for Management and team leaders. It sees only what
  the person asking can see. Zen's knowledge of the product lives in
  [apps/api/src/services/zen/flowzen-guide.md](apps/api/src/services/zen/flowzen-guide.md).
- **API:** a public REST API, webhooks, and an MCP endpoint for Claude and
  ChatGPT, all under Settings → API.

Rules the code holds to:

- A status follows from other records. Nobody sets it by hand.
- Money is shown only to people allowed to see it. The server enforces this,
  and hidden figures come back as `null`, never `0`.
- Records are soft-deleted, and changes go to an append-only activity log.
- Alerts are plain arithmetic. AI drafts things; a person sends them.

## Access

Access is per person, per permission (`work.own`, `work.team`, `work.all`,
`company.read`, `pipeline.read`, `money.figures`, `setup.admin` and others).
A preset sets the starting switches: **Employee**, **Head**, **BD**,
**Accounts** or **Management**. Any switch can then be changed for one person
under Team → Access. Hiding something in the web app is presentation only;
the API is what enforces access.

## Repository layout

```text
apps/
  api/       Express 4 REST API, Prisma schema and migrations, background jobs
  web/       Next.js 16 web app (React 19)
packages/
  shared/    Types, permission presets and constants used by both apps
docs/        PROJECT_BRIEF.md: the product specification
scripts/     Database baseline, migration and restore helpers
```

- **API:** Node.js 20+, TypeScript, Express 4, Prisma 6 on PostgreSQL 16, Zod.
  Background jobs run inside the API process on cron schedules.
- **Web:** Next.js 16, React 19, Tailwind CSS 4, TanStack Query, Zustand.
- **Tooling:** npm workspaces and Turborepo. Tests use Vitest; the web app also
  has Playwright end-to-end tests.

## Running it locally

You need Node.js 20+, npm 10+ and PostgreSQL 16. Docker is the easiest way to
get the database.

1. Install and create your environment file:

   ```bash
   npm ci
   cp .env.example .env
   ```

   In `.env`, set at least `JWT_SECRET` (32+ random characters),
   `POSTGRES_PASSWORD` and `DATABASE_URL`. The comments in `.env.example`
   explain every setting. Never commit `.env`.

2. Start PostgreSQL. With Docker:

   ```bash
   docker compose up -d postgres
   ```

   Compose publishes PostgreSQL on `localhost:5433`, so point `DATABASE_URL`
   at port `5433`.

3. Create the database and seed it:

   ```bash
   npm run db:generate
   npm run db:migrate
   npm run db:seed
   ```

   `db:migrate` runs `prisma migrate dev`. Use it only on a local database you
   can throw away.

4. Run both apps:

   ```bash
   npm run dev
   ```

   The web app is on http://localhost:3000 and the API on
   http://localhost:4000/api (health check: `/api/health`).

Optional features stay off until their settings are filled in: email (SMTP),
Google Calendar, phone notifications (VAPID keys), API keys
(`API_KEY_PEPPER`) and the Logins vault (`CREDENTIALS_KEY`). Zen's AI provider
and key are set inside the app, under Settings → Zen assistant.

## Checks

```bash
npm run typecheck
npm run lint
npm run test        # API and web unit tests
npm run test:e2e    # web end-to-end tests (Playwright)
```

CI runs install, Prisma generate, lint, build and tests on every push and
pull request to `main`, and checks that both Docker images build.

If many test files fail to load after the repository has been moved to a new
folder, run `npm install` at the root: the workspace links in `node_modules`
still point to the old folder.

## Deploying

Production runs with Docker Compose on a VPS. The API container backs up the
database, applies pending migrations and then starts. Follow
[DEPLOY.md](DEPLOY.md) for each deploy, and [MIGRATIONS.md](MIGRATIONS.md)
before you change the schema. Never run `prisma db push` against production.

In production, set `NEXT_PUBLIC_APP_URL` (or `CORS_ORIGIN`) to the real app
address. The API accepts browser requests only from there.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it covers the words the product
uses and the guide Zen reads, which must change whenever a screen or a rule
does.

## License

No license has been granted. All rights reserved by EyeLevel.
