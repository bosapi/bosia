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
			".": { browser: "./src/index-client.js", default: "./src/index-server.js" },
			"./internal/init-operations": {
				browser: "./src/internal/init-operations.js",
				default: "./src/internal/server/init-operations.js",
			},
		},
	}),
);
for (const file of ["src/index-client.js", "src/index-server.js"]) {
	mkdirSync(join(svelteDir, "src"), { recursive: true });
	writeFileSync(join(svelteDir, file), "");
}

const cwd = process.cwd();
afterAll(() => {
	process.chdir(cwd);
	rmSync(app, { recursive: true, force: true });
});

function svelteResolver(target: "browser" | "bun") {
	process.chdir(app);
	const resolvers: { filter: RegExp; fn: (args: { path: string }) => any }[] = [];
	makeBosiaPlugin(target).setup({
		onResolve: (opts: { filter: RegExp }, fn: any) => resolvers.push({ filter: opts.filter, fn }),
		onLoad: () => {},
	} as any);
	return (path: string) => resolvers.find((r) => r.filter.test(path))!.fn({ path }).path;
}

test("browser build resolves svelte entries to their browser files", () => {
	const resolve = svelteResolver("browser");
	expect(resolve("svelte")).toBe(join(svelteDir, "src/index-client.js"));
	expect(resolve("svelte/internal/init-operations")).toBe(
		join(svelteDir, "src/internal/init-operations.js"),
	);
});

test("bun build keeps svelte's server files", () => {
	expect(svelteResolver("bun")("svelte")).toBe(join(svelteDir, "src/index-server.js"));
});
