---
name: bosia-base
description: "Merdika Base — an app’s own Postgres on base.merdika.com, reached over HTTP with drizzle’s pg-proxy driver (Bun or Cloudflare Workers). `bosia feat merdika-base`, BASE_URL/BASE_KEY at runtime, `db:pull | db:generate | db:migrate | db:seed` with BASE_MIGRATE_KEY, and keeping the schema in step with the Base sheet."
triggers:
  - merdika base
  - base.merdika.com
  - BASE_KEY
  - BASE_MIGRATE_KEY
  - pg-proxy
  - real database for the demo
od:
  mode: convention
  category: data
bosia:
  design: false
  requires:
    blocks: []
    themes: []
    components: []
    feats: [merdika-base]
  targets:
    routes: []
  stack: [cloudflare]
---

# bosia-base

## What it covers

An app whose data lives in Merdika Base: one Postgres database per app per tenant (`<tenant>_<app>`), never reached directly. Every query is an HTTPS call with a key; tenant members see and edit the same rows in the Base sheet. Works on Bun and on Cloudflare Workers (no TCP, no `Bun.SQL`).

## When to use

- The env has `BASE_URL` and `BASE_MIGRATE_KEY` (a Merdika AI job of an app with Base switched on).
- The user asks to move a demo from dummy data to a real database on Merdika Base.
- Not for an app with its own Postgres/SQLite (`DATABASE_URL`): that is [[bosia-database-setup]].

## Keys

| Name               | Where                                            | Can                                               |
| ------------------ | ------------------------------------------------ | ------------------------------------------------- |
| `BASE_URL`         | Worker `vars` in `wrangler.jsonc`; the build env | —                                                 |
| `BASE_KEY`         | `bunx wrangler secret put BASE_KEY`              | rows only (select/insert/update/delete)           |
| `BASE_MIGRATE_KEY` | the build machine's env only, 8 hours            | the database's owner: schema changes, seeds, pull |

## Rules

### R1 — Install the client once

`bunx bosia@latest feat merdika-base` adds (never overwriting): `src/lib/server/db.ts` (`db()` → drizzle over `/api/v1/query`, `null` without BASE_URL/BASE_KEY), `schema.ts`, `seed.ts`, `scripts/base.ts`, `drizzle.config.ts`, and the `db:*` scripts. Merdika's demo template already has them.

### R2 — Pages read through one data module

`load()` calls functions in `src/lib/server/data.ts`; each uses `db()` when it is set and the dummy rows in `seed.ts` otherwise, with the same return shape. Read `process.env` inside the call, never at module level (Workers fill it per request).

```ts
export async function listItems(): Promise<Item[]> {
	const d = db();
	return d ? d.select().from(items).orderBy(asc(items.id)) : seed.items;
}
```

### R3 — Pull before you change the schema

People add tables and columns in the Base sheet. `bun run db:pull` writes the live schema to `.base/schema.ts` (gitignored). Merge what is new into `src/lib/server/schema.ts`; never drop or rename a sheet-made table or column. Base refuses nothing here, so this is on you.

### R4 — Schema changes only through migrations

Edit `schema.ts` → `bun run db:generate` (commit `drizzle/`) → `bun run db:migrate` (all statements or none). A generated statement for something the pull brought in (already in the database) gets `IF NOT EXISTS` (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`); otherwise the migration fails on it. Never run DDL through `db()`: `BASE_KEY` can't, by design.

### R5 — Seed only empty tables

`seed.ts` holds one list per table, keyed like the table’s export. `bun run db:seed` fills a table only when it has no rows and moves a serial `id` past the seeded ones. Real data comes from people in the sheet or the app, not from seeds.

### R6 — Limits

10 requests a second per app (429 over it; `scripts/base.ts` waits and retries, the app does not), 500 MB (over it the database turns read-only), 5 s per statement. `db.transaction()` does not hold across HTTP calls: keep a write to one statement (`insert … returning`, `update … where`), or accept that two calls can half-succeed. Tables without a primary key are read-only in the sheet.

## Anti-patterns

- `BASE_MIGRATE_KEY` in `wrangler.jsonc`, a secret, `.env`, or a committed file.
- `BASE_KEY` in `vars` instead of `wrangler secret put`.
- Importing `seed` straight into a page, so it never switches to the database.
- Hand-written `ALTER TABLE` in app code, or dropping a column the sheet added.
- `drizzle-orm/postgres-js`, `pg` or `Bun.SQL` against Base: there is no TCP access.

## Checklist gate

P0:

- [ ] `db:pull` run and merged before `db:generate`.
- [ ] `db:migrate` succeeded; `db:seed` only filled empty tables.
- [ ] Worker has BASE_URL (`vars`) and BASE_KEY (secret); no migrate key anywhere in the repo.
- [ ] Every page reads through `data.ts`; `bun run check && bun run build` pass.

P1:

- [ ] Pages that show just-written rows set `export const cache = false`.

## Cross-references

- [[bosia-cloudflare]] — vars, secrets and the Workers build guard.
- [[bosia-drizzle-usage]] — query style; here `db()` replaces the shared `db`.
- [[bosia-database-setup]] — an app's own database instead of Base.
