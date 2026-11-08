import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { join } from "path";

import { getEphemeralPort } from "../../../packages/bosia/src/core/prerender.ts";

// Drives the demo in a real headless browser (Bun.WebView), in prod and dev.
// Run with `bun run test:ui` from apps/demo. The `.e2e.ts` name keeps it out of
// plain `bun test`, so CI and the package suite never pick it up.
//
// WebKit backend only, so macOS only: the constructor throws elsewhere. Pass
// `backend: "chrome"` if this ever moves to CI.
// Uncaught page exceptions don't reach the `console` capture (WebView has no
// init-script hook), so broken hydration shows up as the `hydrated` wait
// timing out instead of as a console error.

const DEMO = join(import.meta.dir, "..");

// Longer than waitFor's 10s: a test that times out mid-poll leaves an evaluate()
// in flight, and the next test's evaluate() then throws ERR_INVALID_STATE.
setDefaultTimeout(15_000);

async function run(cmd: string[], env: Record<string, string> = {}) {
	const proc = Bun.spawn(cmd, {
		cwd: DEMO,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code})\n${out}\n${err}`);
}

describe.each(["prod", "dev"] as const)("%s", (mode) => {
	let server: Bun.Subprocess | null = null;
	let view: Bun.WebView;
	let origin: string;
	const errors: string[] = [];

	beforeAll(async () => {
		if (mode === "prod") await run(["bun", "run", "build"], { NODE_ENV: "production" });

		// Dev also takes PORT+1 for its internal app server; a collision there is rare.
		const port = await getEphemeralPort();
		origin = `http://localhost:${port}`;
		// Spawn the server itself, not `bun run start`: the script wrapper doesn't
		// pass SIGTERM through, so teardown hung and left the server orphaned.
		const entry = mode === "prod" ? "dist/server/index.js" : "../../packages/bosia/src/core/dev.ts";
		server = Bun.spawn(["bun", "run", entry], {
			cwd: DEMO,
			env: {
				...process.env,
				PORT: String(port),
				NODE_ENV: mode === "prod" ? "production" : "development",
			},
			stdout: "ignore",
			stderr: "ignore",
		});

		const deadline = Date.now() + 90_000;
		while (true) {
			try {
				if ((await fetch(`${origin}/_health`)).ok) break;
			} catch {
				/* not up yet */
			}
			if (Date.now() > deadline) throw new Error(`${mode} server never became ready`);
			await Bun.sleep(100);
		}

		view = new Bun.WebView({
			width: 1280,
			height: 800,
			console: (type, ...args) => {
				if (type === "error") errors.push(args.map(String).join(" "));
			},
		});
	}, 180_000);

	afterAll(async () => {
		view?.close();
		server?.kill();
		await server?.exited;
	});

	/** Poll a page expression until it's truthy. Evaluate can throw mid-navigation. */
	async function waitFor(expr: string, ms = 10_000) {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			try {
				if (await view.evaluate(expr)) return;
			} catch {
				/* navigating */
			}
			await Bun.sleep(50);
		}
		throw new Error(`timed out waiting for: ${expr}`);
	}

	async function open(path: string) {
		errors.length = 0;
		await view.navigate(origin + path);
		await waitFor("'hydrated' in document.documentElement.dataset");
	}

	const pathIs = (path: string) => `location.pathname === ${JSON.stringify(path)}`;
	const hasText = (text: string) => `document.body.innerText.includes(${JSON.stringify(text)})`;

	// A window global survives client navigation and dies on a full reload.
	const markSpa = () => view.evaluate("window.__spa = 1");
	const stillSpa = async () => expect(await view.evaluate("window.__spa === 1")).toBe(true);

	for (const path of ["/", "/about", "/blog", "/nav-test", "/actions-test"]) {
		test(`${path} hydrates with no console errors`, async () => {
			await open(path);
			expect(errors).toEqual([]);
		});
	}

	test("link click navigates client-side and syncs the title", async () => {
		await open("/nav-test");
		await markSpa();
		await view.click('a[href="/about"]');
		await waitFor(pathIs("/about"));
		await waitFor(`document.title === "About | Bosia Demo"`);
		await stillSpa();

		await view.evaluate("history.back()");
		await waitFor(pathIs("/nav-test"));
		await waitFor(hasText("Navigation patterns"));
		await stillSpa();
		expect(errors).toEqual([]);
	});

	// /page-url-test and /guard-test set no title, so a hard load calls them
	// "Bosia App". Client navigation used to keep the previous page's title.
	test("a page with no title gets the default title on client navigation", async () => {
		await open("/loading-test");
		await waitFor(`document.title === "Loading Test | Bosia Demo"`);
		await markSpa();
		await view.click('nav a[href="/page-url-test"]');
		await waitFor(pathIs("/page-url-test"));
		await waitFor(`document.title === "Bosia App"`);

		// A <svelte:head> title still wins, and leaving it falls back again.
		await view.click('nav a[href="/about"]');
		await waitFor(`document.title === "About | Bosia Demo"`);
		await view.click('nav a[href="/guard-test"]');
		await waitFor(pathIs("/guard-test"));
		await waitFor(`document.title === "Bosia App"`);
		await stillSpa();
		expect(errors).toEqual([]);
	});

	// A child component like <Seo> sets the title from inside the page, which no
	// scan sees. Svelte won't set it again while the page stays mounted, so
	// navigating to the same page must not replace it with the default.
	test("the same page keeps a title a child component set", async () => {
		await open("/page-url-test");
		await waitFor(`document.title === "Bosia App"`);
		await view.evaluate(`document.title = "Set by a child"`);
		await view.click('a[href="/page-url-test?tab=roles"]');
		// page.url moves at the click; the bar's "done" state means the data came
		// back and the title code ran.
		await waitFor(
			`location.search === "?tab=roles" && !!document.querySelector(".bosia-bar.done")`,
		);
		expect(await view.evaluate("document.title")).toBe("Set by a child");
		expect(errors).toEqual([]);
	});

	// /title-test's layout writes a static <svelte:head><title>. It stays
	// mounted, so Svelte never writes it again: navigation has to put it back.
	const LAYOUT_TITLE = "Title Test · Bosia Demo";
	const settled = (path: string) =>
		`${pathIs(path)} && !!document.querySelector(".bosia-bar.done")`;

	// The layout wraps its children in {#key}, so its probe remounts each time;
	// the title is remembered by layout, not by probe.
	test("a layout's static title comes back after a page's own title", async () => {
		await open("/title-test/named");
		await waitFor(`document.title === "Named | Title Test"`);
		for (const _ of [1, 2]) {
			await view.click('[data-title-nav] a[href="/title-test"]');
			await waitFor(settled("/title-test"));
			expect(await view.evaluate("document.title")).toBe(LAYOUT_TITLE);
			await view.click('[data-title-nav] a[href="/title-test/named"]');
			await waitFor(`${settled("/title-test/named")} && document.title === "Named | Title Test"`);
		}
		expect(errors).toEqual([]);
	});

	// The layout's afterNavigate writes the title before Svelte flushes; the root
	// layout must not take that for its own, or every untitled page gets it.
	test("a title written by afterNavigate isn't taken for a layout's", async () => {
		await open("/title-test/named");
		await waitFor(`document.title === "Named | Title Test"`);
		await view.click('[data-title-nav] a[href="/title-test"]');
		await waitFor(settled("/title-test"));
		await view.click('[data-title-nav] a[href="/page-url-test"]');
		await waitFor(settled("/page-url-test"));
		expect(await view.evaluate("document.title")).toBe("Bosia App");
		expect(errors).toEqual([]);
	});

	test("a page title that doesn't render leaves the layout's", async () => {
		await open("/title-test/named");
		await waitFor(`document.title === "Named | Title Test"`);
		await view.click('[data-title-nav] a[href="/title-test/cond"]');
		await waitFor(settled("/title-test/cond"));
		expect(await view.evaluate("document.title")).toBe(LAYOUT_TITLE);
		expect(errors).toEqual([]);
	});

	// Titles the build can't read — an expression, a child component — are
	// remembered at run time from what the layout wrote.
	test("a dynamic layout title comes back, not the last page's", async () => {
		await open("/title-live/named");
		await waitFor(`document.title === "Named | Live Title"`);
		await view.click('[data-title-live-nav] a[href="/title-live"]');
		await waitFor(settled("/title-live"));
		expect(await view.evaluate("document.title")).toBe("Live · Bosia Demo");
		expect(errors).toEqual([]);
	});

	test("a layout title from a child component comes back", async () => {
		await open("/title-seo/named");
		await waitFor(`document.title === "Named | Seo Title"`);
		await view.click('[data-title-seo-nav] a[href="/title-seo"]');
		await waitFor(settled("/title-seo"));
		expect(await view.evaluate("document.title")).toBe("Seo · Bosia Demo");
		await view.click('[data-title-seo-nav] a[href="/title-seo/named"]');
		await waitFor(`${settled("/title-seo/named")} && document.title === "Named | Seo Title"`);
		expect(errors).toEqual([]);
	});

	// The redirect leaves /title-seo's layout mounted; it must still count as kept.
	test("a redirect keeps the layout title of what stays mounted", async () => {
		await open("/title-seo/named");
		await waitFor(`document.title === "Named | Seo Title"`);
		await view.click('[data-title-seo-nav] a[href="/title-redirect"]');
		await waitFor(settled("/title-seo"));
		expect(await view.evaluate("document.title")).toBe("Seo · Bosia Demo");
		expect(errors).toEqual([]);
	});

	test("the first same-page navigation drops the metadata title of a hard load", async () => {
		await open("/title-meta");
		await waitFor(`document.title === "Named by metadata"`);
		await view.click("a[data-quiet]");
		await waitFor(`${settled("/title-meta")} && location.search === "?quiet"`);
		expect(await view.evaluate("document.title")).toBe("Bosia App");
		expect(errors).toEqual([]);
	});

	// The error page leaves the old page component in place, so going back to
	// it used to look like "same page" and kept the error's title.
	test("leaving an error page back to the same page drops the error title", async () => {
		await open("/title-error");
		await waitFor(`document.title === "Bosia App"`);
		await view.click('[data-title-error-nav] a[href="/title-error/broken"]');
		await waitFor(`document.title === "Oops 404"`);
		await view.click("a[data-back]");
		await waitFor(settled("/title-error"));
		await waitFor(hasText("No title of its own"));
		expect(await view.evaluate("document.title")).toBe("Bosia App");
		expect(errors).toEqual([]);
	});

	test("enhanced form action shows its success data", async () => {
		await open("/actions-test");
		await markSpa();
		await view.click("#name");
		await view.type("Jeki");
		await view.click("#email");
		await view.type("jeki@bosia.dev");
		await view.click('form:not([action]) button[type="submit"]');
		await waitFor(hasText("Welcome, Jeki (jeki@bosia.dev)!"));
		await stillSpa();
		expect(errors).toEqual([]);
	});

	test("enhanced form action shows fail() errors", async () => {
		await open("/actions-test");
		await view.click('form:not([action]) button[type="submit"]');
		await waitFor(hasText("Name is required"));
		expect(errors).toEqual([]);
	});

	test("named action runs", async () => {
		await open("/actions-test");
		await view.click('form[action="?/reset"] button');
		await waitFor(hasText("Form cleared."));
		expect(errors).toEqual([]);
	});

	test("guarded link click lands on the login page", async () => {
		await open("/guard-test");
		await view.click('a[href="/guard-test/panel"]:not([rel])');
		await waitFor(pathIs("/guard-test/login"));
		expect(errors).toEqual([]);
	});

	/** Poll the captured console errors until one contains `text`. */
	async function waitForError(text: string, ms = 10_000) {
		const deadline = Date.now() + ms;
		while (!errors.some((e) => e.includes(text))) {
			if (Date.now() > deadline) throw new Error(`no console error with: ${text}`);
			await Bun.sleep(50);
		}
	}

	test("a self-redirect that rotates a cookie renders after one retry, client-side", async () => {
		await open("/redirect-test");
		await view.evaluate(`document.cookie = "rotated=; Path=/; Max-Age=0"`);
		await markSpa();
		await view.click('a[href="/redirect-test/rotate"]');
		await waitFor(`${pathIs("/redirect-test/rotate")} && ${hasText("Rotated")}`);
		await stillSpa();
		expect(errors).toEqual([]);
	});

	test("a nav that keeps redirecting to itself loads the page fully", async () => {
		await open("/redirect-test");
		await markSpa();
		await view.click('a[href="/redirect-test/loop"]');
		await waitForError("keeps redirecting to itself");
		await waitFor(
			`${pathIs("/redirect-test/loop")} && window.__spa === undefined && ` +
				`'hydrated' in document.documentElement.dataset && ${hasText("Refresh data")}`,
		);
	});

	test("an invalidate() that keeps redirecting to itself keeps the page", async () => {
		await open("/redirect-test/loop");
		await markSpa();
		await view.click("button");
		await waitForError("keeps redirecting to itself");
		expect(await view.evaluate(pathIs("/redirect-test/loop"))).toBe(true);
		expect(await view.evaluate(hasText("Refresh data"))).toBe(true);
		await stillSpa();
	});

	test("an empty hook Location counts as a self-redirect", async () => {
		await open("/redirect-test");
		await markSpa();
		await view.click('a[href="/redirect-test/empty"]');
		await waitForError("keeps redirecting to itself");
		await waitFor(
			`${pathIs("/redirect-test/empty")} && window.__spa === undefined && ` +
				`'hydrated' in document.documentElement.dataset && ${hasText("Empty redirect")}`,
		);
	});

	test("a nav redirecting between two pages loads fully after 20 hops", async () => {
		await open("/redirect-test");
		await markSpa();
		await view.click('a[href="/redirect-test/hop/a"]');
		await waitForError("redirected more than 20 times");
		await waitFor(
			`(${pathIs("/redirect-test/hop/a")} || ${pathIs("/redirect-test/hop/b")}) && ` +
				`window.__spa === undefined && 'hydrated' in document.documentElement.dataset && ` +
				`${hasText("Hop")}`,
		);
	});

	test("refreshes that each redirect once never add up to the hop limit", async () => {
		await open("/redirect-test/step/0");
		await view.evaluate(`document.cookie = "advance=; Path=/; Max-Age=0"`);
		await markSpa();
		for (let i = 1; i <= 25; i++) {
			await view.click("button");
			await waitFor(`${pathIs(`/redirect-test/step/${i}`)} && ${hasText(`Step ${i}`)}`);
		}
		await stillSpa();
		expect(errors).toEqual([]);
	});

	test("a hook redirect to a javascript: URL shows the error page", async () => {
		await open("/redirect-test");
		await markSpa();
		await view.click('a[href="/redirect-test/bad"]');
		await waitFor(`${pathIs("/redirect-test/bad")} && ${hasText("500")}`);
		await stillSpa();
	});

	test("catch-all route shows its segments", async () => {
		await open("/all/a/b");
		await waitFor(`${hasText("[0] a")} && ${hasText("[1] b")}`);
		expect(errors).toEqual([]);
	});
});
