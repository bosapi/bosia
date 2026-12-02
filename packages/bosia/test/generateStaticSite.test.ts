import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resetBaseCache } from "../src/core/appBase.ts";
import { generateStaticSite } from "../src/core/prerender.ts";

let workdir: string;
let cwdBefore: string;

function touch(path: string, body = "") {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, body);
}

beforeEach(() => {
	workdir = realpathSync(mkdtempSync(join(tmpdir(), "bosia-genstatic-")));
	cwdBefore = process.cwd();
	// `generateStaticSite` resolves `./public` and OUT_DIR (`./dist`) relative to cwd.
	process.chdir(workdir);
});

afterEach(() => {
	process.chdir(cwdBefore);
	rmSync(workdir, { recursive: true, force: true });
});

describe("generateStaticSite", () => {
	test("mirrors ./public → ./dist/static even with zero prerendered routes", () => {
		// Pure-SSR app: user assets in public/ (plus a stale pre-0.8.5 bosia-tw.css),
		// no prerender output.
		touch(join(workdir, "public", "bosia-tw.css"), "body{}");
		touch(join(workdir, "public", "favicon.svg"), "<svg/>");

		generateStaticSite("bun");

		expect(existsSync(join(workdir, "dist", "static", "bosia-tw.css"))).toBe(true);
		expect(existsSync(join(workdir, "dist", "static", "favicon.svg"))).toBe(true);
		expect(readFileSync(join(workdir, "dist", "static", "bosia-tw.css"), "utf8")).toBe("body{}");
	});

	test("SSG build still copies prerendered HTML + client bundles", () => {
		touch(join(workdir, "public", "bosia-tw.css"), "body{}");
		touch(join(workdir, "dist", "prerendered", "about.html"), "<html/>");
		touch(join(workdir, "dist", "client", "hydrate.js"), "// js");
		touch(join(workdir, "dist", "client", "bosia-tw-abcdef1234.css"), "body{}");

		generateStaticSite("bun");

		expect(existsSync(join(workdir, "dist", "static", "bosia-tw.css"))).toBe(true);
		expect(existsSync(join(workdir, "dist", "static", "about.html"))).toBe(true);
		expect(existsSync(join(workdir, "dist", "static", "dist", "client", "hydrate.js"))).toBe(true);
		expect(
			existsSync(join(workdir, "dist", "static", "dist", "client", "bosia-tw-abcdef1234.css")),
		).toBe(true);
	});

	// Workers uploads only dist/static; the Bun server serves dist/client from disk.
	test("workers target copies client bundles with zero prerendered routes", () => {
		touch(join(workdir, "public", "favicon.svg"), "<svg/>");
		touch(join(workdir, "dist", "client", "hydrate.js"), "// js");
		touch(join(workdir, "dist", "client", "bosia-tw-abcdef1234.css"), "body{}");

		generateStaticSite("workers");

		expect(
			existsSync(join(workdir, "dist", "static", "dist", "client", "bosia-tw-abcdef1234.css")),
		).toBe(true);
		expect(existsSync(join(workdir, "dist", "static", "dist", "client", "hydrate.js"))).toBe(true);
	});

	test("bun target leaves client bundles out with zero prerendered routes", () => {
		touch(join(workdir, "public", "favicon.svg"), "<svg/>");
		touch(join(workdir, "dist", "client", "hydrate.js"), "// js");

		generateStaticSite("bun");

		expect(existsSync(join(workdir, "dist", "static", "favicon.svg"))).toBe(true);
		expect(existsSync(join(workdir, "dist", "static", "dist", "client"))).toBe(false);
	});

	test("workers target writes dist/static even without public/", () => {
		touch(join(workdir, "dist", "client", "hydrate.js"), "// js");
		generateStaticSite("workers");
		expect(existsSync(join(workdir, "dist", "static", "dist", "client", "hydrate.js"))).toBe(true);
	});

	// Cloudflare's asset server matches the full URL; Bun strips the base before looking.
	test("workers target puts files under BASE_PATH; bun target doesn't", () => {
		touch(join(workdir, "public", "favicon.svg"), "<svg/>");
		touch(join(workdir, "dist", "prerendered", "about.html"), "<html/>");
		touch(join(workdir, "dist", "client", "bosia-tw-abcdef1234.css"), "body{}");
		for (const name of ["_headers", "_redirects", ".assetsignore", "sub/_headers"]) {
			touch(join(workdir, "public", name), "x");
		}
		const baseBefore = process.env.BASE_PATH;
		process.env.BASE_PATH = "/sso";
		resetBaseCache();
		try {
			generateStaticSite("workers");
			const sso = join(workdir, "dist", "static", "sso");
			expect(existsSync(join(sso, "favicon.svg"))).toBe(true);
			expect(existsSync(join(sso, "about.html"))).toBe(true);
			expect(existsSync(join(sso, "dist", "client", "bosia-tw-abcdef1234.css"))).toBe(true);
			expect(existsSync(join(workdir, "dist", "static", "dist"))).toBe(false);
			// Cloudflare reads these only at the assets root; a nested one keeps its URL.
			for (const name of ["_headers", "_redirects", ".assetsignore"]) {
				expect(existsSync(join(workdir, "dist", "static", name))).toBe(true);
				expect(existsSync(join(sso, name))).toBe(false);
			}
			expect(existsSync(join(sso, "sub", "_headers"))).toBe(true);

			rmSync(join(workdir, "dist", "static"), { recursive: true });
			generateStaticSite("bun");
			expect(existsSync(join(workdir, "dist", "static", "about.html"))).toBe(true);
			expect(existsSync(join(workdir, "dist", "static", "sso"))).toBe(false);
		} finally {
			if (baseBefore === undefined) delete process.env.BASE_PATH;
			else process.env.BASE_PATH = baseBefore;
			resetBaseCache();
		}
	});

	test("skips entirely when neither public/ nor prerendered/ exists", () => {
		generateStaticSite("bun");
		expect(existsSync(join(workdir, "dist", "static"))).toBe(false);
	});
});
