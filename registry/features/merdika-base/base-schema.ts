// The app's tables, in drizzle: the Merdika Base database (`bun run db:generate` + `db:migrate`).
// `bun run db:pull` shows what is live, sheet-made tables and columns too.
import { pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const notes = pgTable("notes", {
	id: serial("id").primaryKey(),
	title: text("title").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
