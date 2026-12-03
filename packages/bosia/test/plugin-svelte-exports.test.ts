import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { makeBosiaPlugin } from "../src/core/plugin.ts";

// A fake svelte shaped like 5.60: "browser" runs init_operations(), "default" is an empty server stub.
const app = realpathSync(mkdtempSync(join(tmpdir(), "bosia-svelte-")));
const svelteDir = join(app, "node_modules", "svelte");
mkdirSync(svelteDir, { recursive: true });
writeFileSync(
	join(svelteDir, "package.json"),
	JSON.stringify({
		name: "svelte",
		exports: {
			"./package.json": "./package.json",
			"./internal/init-operations": {
				browser: "./src/internal/init-operations.js",
				default: "./src/internal/server/init-operations.js",
			},
		},
	}),
);

const cwd = process.cwd();
afterAll(() => {
	process.chdir(cwd);
	rmSync(app, { recursive: true, force: true });
});

test("browser build resolves svelte/internal/init-operations to the non-server file", () => {
	process.chdir(app);
	const resolvers: { filter: RegExp; fn: (args: { path: string }) => any }[] = [];
	makeBosiaPlugin("browser").setup({
		onResolve: (opts: { filter: RegExp }, fn: any) => resolvers.push({ filter: opts.filter, fn }),
		onLoad: () => {},
	} as any);

	const path = "svelte/internal/init-operations";
	const resolved = resolvers.find((r) => r.filter.test(path))!.fn({ path });
	expect(resolved.path).toBe(join(svelteDir, "src/internal/init-operations.js"));
});
