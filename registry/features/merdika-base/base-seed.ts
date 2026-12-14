// Starting rows, one list per table in ./schema.ts (same key as its export). `bun run db:seed`
// puts them in an empty table only.
import type { notes } from "./schema";

export const seed: { notes: (typeof notes.$inferInsert)[] } = {
	notes: [],
};
