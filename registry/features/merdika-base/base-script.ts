// Merdika Base from the machine that builds the app (never the Worker): `bun run db:pull`,
// `db:migrate`, `db:seed`. Needs BASE_URL and BASE_MIGRATE_KEY (8 hours; a Merdika AI job of a
// Base app has both in its env). The migrate key acts as the database's owner.
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import { migrate } from "drizzle-orm/pg-proxy/migrator";
import * as schema from "../src/lib/server/schema";
import { seed } from "../src/lib/server/seed";

const url = process.env.BASE_URL?.replace(/\/$/, "");
const key = process.env.BASE_MIGRATE_KEY;
if (!url || !key) {
	console.error("BASE_URL and BASE_MIGRATE_KEY are needed (a Base app's Merdika AI job has them)");
	process.exit(1);
}

// Base allows 10 requests a second per app; over it (429) this waits and tries again.
async function call(path: string, body?: unknown, tries = 5): Promise<Record<string, any>> {
	const res = await fetch(url + path, {
		method: body === undefined ? "GET" : "POST",
		headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	if (res.status === 429 && tries > 1) {
		await Bun.sleep(1100);
		return call(path, body, tries - 1);
	}
	const out = (await res.json().catch(() => ({}))) as Record<string, any>;
	if (!res.ok) throw new Error(out.error ?? `Merdika Base answered ${res.status}`);
	return out;
}

const db = drizzle((q, params, method) => call("/api/v1/query", { sql: q, params, method }) as any);

const tables = schema as unknown as Record<string, PgTable>;

switch (process.argv[2]) {
	// Tables and columns people added in the Base sheet come back too: merge them into
	// src/lib/server/schema.ts, never drop or rename them.
	case "pull":
		await Bun.write(".base/schema.ts", (await call("/api/v1/schema")).schema);
		console.log("Live schema in .base/schema.ts: merge what's new into src/lib/server/schema.ts");
		break;
	// ./drizzle in order, each once, all or nothing.
	case "migrate":
		await migrate(db, (queries) => call("/api/v1/migrate", { queries }).then(() => {}), {
			migrationsFolder: "./drizzle",
		});
		console.log("Migrated");
		break;
	// Only into empty tables; a serial `id` then goes on after the seeded ones.
	case "seed":
		for (const [name, rows] of Object.entries(seed)) {
			const table = tables[name];
			if (!table) throw new Error(`seed.${name}: no such table in schema.ts`);
			const t = getTableName(table);
			const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(table);
			if (n) {
				console.log(`${t}: has ${n} rows, left alone`);
				continue;
			}
			if (rows.length) await db.insert(table).values(rows as any[]);
			if (rows.length && getTableColumns(table).id)
				await db.execute(
					sql`select setval(pg_get_serial_sequence(${t}, 'id'), (select max(id) from ${sql.identifier(t)}))`,
				);
			console.log(`${t}: ${rows.length} rows`);
		}
		break;
	default:
		console.error("bun scripts/base.ts pull | migrate | seed");
		process.exit(1);
}
