// Merdika Base: the app's Postgres over HTTP (drizzle's pg-proxy driver), when the Worker has
// BASE_URL (a var in wrangler.jsonc) and BASE_KEY (`wrangler secret put BASE_KEY`). Without them
// it is null and pages read the dummy rows in ./seed.ts.
import { drizzle } from "drizzle-orm/pg-proxy";
import * as schema from "./schema";

export function db() {
	const url = process.env.BASE_URL?.replace(/\/$/, "");
	const key = process.env.BASE_KEY;
	if (!url || !key) return null;
	return drizzle(
		async (sql, params, method) => {
			const res = await fetch(`${url}/api/v1/query`, {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({ sql, params, method }),
			});
			const body = (await res.json().catch(() => ({}))) as { rows?: unknown[]; error?: string };
			if (!res.ok) throw new Error(body.error ?? `Merdika Base answered ${res.status}`);
			return { rows: body.rows ?? [] };
		},
		{ schema },
	);
}
