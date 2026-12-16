# Contributing

## Words

Every word on screen means one thing. Use these, and only these, in labels,
messages, table headers and docs. The full list is in
[docs/PROJECT_BRIEF.md](docs/PROJECT_BRIEF.md), section 4.

| Word | Means | Don't write |
| :--- | :--- | :--- |
| **Company** | Any organisation. One record, forever. Prospect, Client and Past are its statuses, so "client" is fine for a company the studio works for. | account, customer |
| **Person** | A human at a company, tagged Approver, Payer or Contact. | contact, POC |
| **Outreach entry** | A cold name nobody has spoken to yet. Not a company. | lead, cold lead |
| **Proposal** | A live number in front of a company, with versions. | quotation, estimate, deal, opportunity |
| **Proforma** | A request for payment before the tax invoice. | advance invoice |
| **Retainer** / **Month card** | Ongoing monthly work, and one month of it. | monthly project, recurring project |
| **Project** | One-time work with one quoted value. | job, campaign |
| **Task** | The smallest unit of work. | to-do, ticket |
| **Cost** | Money out: Direct, Company or Capital. | expense, spend |
| **Invoice** | The Tally tax invoice, mirrored for tracking. | bill |

Older code still has some of the removed words in identifiers, database
columns and API routes. Leave those as they are unless you are changing them on
purpose, with a migration; just don't show them to people.

## Before you open a pull request

1. Run `npm run typecheck`, `npm run lint` and `npm run test`.
2. Add or update tests for any change in behaviour. Enforce access on the
   server and test it there; hiding something in the web app does not protect it.
3. For a schema change, generate the migration and read the SQL. An
   unexpected drop, rename or new `NOT NULL` on existing data means stop and
   review. See [MIGRATIONS.md](MIGRATIONS.md).
4. Never commit `.env`, real keys, uploads or database dumps.

## Zen's guide

Changed a screen or a business rule? Update
`apps/api/src/services/zen/flowzen-guide.md`. Zen answers questions from it, so
an out-of-date guide means wrong answers.
