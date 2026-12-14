// `bun run db:generate` writes ./drizzle from the schema; no database needed. Applied to Merdika
// Base with `bun run db:migrate` (scripts/base.ts).
import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "postgresql",
	schema: "./src/lib/server/schema.ts",
	out: "./drizzle",
});
