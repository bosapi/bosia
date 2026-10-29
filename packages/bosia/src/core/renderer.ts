import { render } from "svelte/server";

import { findMatch } from "./matcher.ts";
import { serverRoutes, errorPage } from "bosia:routes";
import type { RouteMatch } from "./types.ts";
import { makeSetHeaders } from "./hooks.ts";
import type { Cookies, LoaderDeps } from "./hooks.ts";
import { CSP_ENABLED } from "./csp.ts";
import {
	CACHE_ENABLED,
	bodyFitsCache,
	buildCompressedVariants,
	cacheGet,
	cacheSet,
	claimMiss,
	type MissLead,
	releaseSharing,
	collectTags,
	depsReadIgnoredParams,
	markWholeQueryRead,
	markQueryAware,
	LOAD_TIMEOUT,
	METADATA_TIMEOUT,
	stripIgnoredParams,
	computeCacheKey,
	deferCacheWrite,
	loaderOptsOut,
	serveCached,
} from "./cache.ts";
import type { CookieJar } from "./cookies.ts";
import { HttpError, Redirect, isHttpError, isRedirect } from "./errors.ts";
import { pickErrorPage, type ErrorOrigin } from "./errorMatch.ts";
import App from "./client/App.svelte";
import { router } from "./client/router.svelte.ts";
import { withBase } from "./basePath.ts";
import { currentBase } from "./appBase.ts";
import {
	buildHtml,
	buildHtmlShellOpen,
	buildMetadataChunk,
	buildHtmlTail,
	compress,
	compressBytes,
	encodeForRequest,
	appHtmlHasTitle,
	isDev,
	withPreloadLink,
	type Encoded,
	missLeaders,
} from "./html.ts";
import type { Metadata } from "./hooks.ts";
import { loadPlugins } from "./config.ts";
import { getPlatform, warmingUp } from "./platform.ts";
import { reportDevErrorFromCatch } from "./devErrorReport.ts";
import { dev500Response } from "./dev-500.ts";
import type { BosiaPlugin, RenderContext } from "./types/plugin.ts";
import { getAppHtmlSegments } from "./appHtml.ts";
import { errorTitle, hasTitle } from "./headScan.ts";
import type { AppHtmlSegments } from "./appHtml.ts";

// Shared, stateless — one instance instead of a fresh allocation per stream.
const enc = new TextEncoder();

// ─── Per-request seed for `page` ──────────────────────────
// `page` (bosia/client) is imported directly by user components, so per-request
// values cannot reach it as props the way pageData/layoutData do — see the rule
// stated in App.svelte and appState.svelte.ts. The singletons it reads from are
// therefore seeded per request, which is a deliberate exception to that rule.
//
// This is safe only because bosia consumes render() synchronously: every call
// site destructures `{ body, head }` straight off the return value. That is
// bosia's own commitment, not svelte's guarantee — the declared type is
// `SyncRenderOutput & PromiseLike<SyncRenderOutput>` and svelte's server
// renderer has an await path. If async SSR is ever enabled, the existing
// destructuring and this seeding break together, and must be fixed together.
// Seeding lives in this wrapper so that stays true by construction: nothing can
// assign here and then await before rendering, which would make two concurrent
// requests render each other's URLs — a bug that reads as a flaky cache.
//
// `url` is app-space (server.ts strips BASE_PATH exactly once, at the top of
// handleRequest), but every value the client half writes to these fields is
// browser-space: hydrate.ts assigns locationPath() (the address bar), and
// clientRoutes are generated with the prefix already in them. So the base goes
// back on before seeding, or a mounted app server-renders `/admin/audit` and
// hydration flips it to `/sso/admin/audit`.
//
// Assigning unconditionally is the point. Seeding only the success paths would
// let an error render inherit the previous request's URL — real cross-request
// leakage, strictly worse than a wrong-but-deterministic default.
//
// Two limits worth knowing before leaning on this:
//
// 1. The seed lands here, at render time — after every `load()` and
//    `metadata()` has already run. `page` still holds the previous request's
//    values throughout those, and the only reason that is not a live bug is
//    that they live in `+page.server.ts` / `+layout.server.ts`, where
//    `bosia/client` is not importable (see the header of lib/client.ts). Server
//    loaders get the real URL as the `url` argument; they must never read
//    `page`.
// 2. `url.origin` is the public origin only when TRUST_PROXY=true —
//    server.ts rebuilds host/proto from X-Forwarded-* under that flag alone,
//    because the headers are client-spoofable otherwise. Behind an untrusted
//    proxy the seeded origin is the inner hop (http://localhost:PORT) while the
//    browser hydrates with the public https:// origin, so `page.url.origin`
//    disagrees across the boundary. `page.url.pathname` is unaffected.
//
// `render`'s own signature is conditional on the component's prop type, so it
// collapses to `never` behind a generic wrapper — hence `any` on both, matching
// how the call sites already type `pageMod.default` / `layoutMods`.
function renderWithPageContext(component: any, options: { props?: Record<string, any> }, url: URL) {
	router.origin = url.origin;
	router.currentRoute = withBase(currentBase(), url.pathname) + url.search + url.hash;
	return render(component, options as any);
}

// Plugins are loaded once per process at module init via top-level await elsewhere
// (server.ts), but renderer is also reachable from build/prerender contexts where
// loadPlugins() may not have been called yet. The function is cached, so awaiting
// per request is cheap (Map hit on second call).
async function pluginRenderFragments(
	hook: "head" | "bodyEnd",
	ctx: RenderContext,
): Promise<string[]> {
	const plugins = await loadPlugins();
	const out: string[] = [];
	for (const p of plugins as BosiaPlugin[]) {
		const fn = p.render?.[hook];
		if (!fn) continue;
		try {
			const fragment = await fn(ctx);
			if (fragment) out.push(fragment);
		} catch (err) {
			if (isDev) console.error(`Plugin "${p.name}" render.${hook} failed:`, err);
			else console.error(`Plugin "${p.name}" render.${hook} failed:`, (err as Error).message);
			if (isDev) reportDevErrorFromCatch(err);
		}
	}
	return out;
}

// ─── Timeout Helpers ─────────────────────────────────────

class LoadTimeoutError extends Error {
	constructor(label: string, ms: number) {
		super(`${label} timed out after ${ms}ms`);
		this.name = "LoadTimeoutError";
	}
}

// A plain-function load() hands back a value, not a promise; wrap it first.
function withTimeout<T>(value: T | Promise<T>, ms: number, label: string): Promise<T> {
	const promise = Promise.resolve(value);
	if (ms <= 0) return promise;
	let timer: Timer;
	return Promise.race([
		promise.finally(() => clearTimeout(timer)),
		new Promise<never>(
			(_, reject) => (timer = setTimeout(() => reject(new LoadTimeoutError(label, ms)), ms)),
		),
	]);
}

// ─── Internal-Host Allowlist ─────────────────────────────
// Origins that share the user's session cookie. Cookie is auto-forwarded
// to same-origin requests AND to any origin in this set. Anything else
// (third-party APIs) gets no Cookie header by default.

const INTERNAL_HOSTS: Set<string> = (() => {
	const raw =
		process.env.INTERNAL_HOSTS?.split(",")
			.map((s) => s.trim())
			.filter(Boolean) ?? [];
	const valid = new Set<string>();
	for (const entry of raw) {
		try {
			valid.add(new URL(entry).origin);
		} catch {
			console.warn(`⚠️  INTERNAL_HOSTS: ignoring invalid origin "${entry}"`);
		}
	}
	return valid;
})();

if (INTERNAL_HOSTS.size > 0) {
	console.log(`🍪 Internal hosts (cookies forwarded): ${[...INTERNAL_HOSTS].join(", ")}`);
}

// ─── App HTML Template ───────────────────────────────────
// Required; loaded once per process; cached singleton with invalidation for HMR

const appHtmlSegments: AppHtmlSegments = getAppHtmlSegments();

// ─── Session-Aware Fetch ─────────────────────────────────
// Passed to load() functions so they can call internal APIs with the
// current user's cookies automatically forwarded. Cookie is attached
// only on same-origin requests or to origins in INTERNAL_HOSTS — never
// to arbitrary third-party hosts (which would leak the session token).

function makeFetch(req: Request, url: URL) {
	const cookie = req.headers.get("cookie") ?? "";
	const sameOrigin = url.origin;

	return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		let targetOrigin: string | null = null;
		let resolved: RequestInfo | URL = input;

		try {
			if (typeof input === "string") {
				const parsed = new URL(input, sameOrigin);
				targetOrigin = parsed.origin;
				resolved = parsed.href;
			} else if (input instanceof URL) {
				targetOrigin = input.origin;
			} else {
				targetOrigin = new URL(input.url).origin;
			}
		} catch {
			targetOrigin = null;
		}

		const headers = new Headers(init?.headers);
		const trusted =
			targetOrigin !== null && (targetOrigin === sameOrigin || INTERNAL_HOSTS.has(targetOrigin));
		if (cookie && trusted && !headers.has("cookie")) headers.set("cookie", cookie);

		return globalThis.fetch(resolved, { ...init, headers });
	};
}

// ─── Error Context Stamping ──────────────────────────────
// Annotate an HttpError with the layout depth and origin where it was
// thrown, plus the partial layoutData accumulated so far. The data
// endpoint forwards this to the client; the SSR catch sites use it to
// render the right nested boundary inside the right layout chain.

function stampErrorContext(
	err: HttpError,
	depth: number,
	origin: ErrorOrigin,
	partialLayoutData: Record<string, any>[],
): void {
	const e = err as HttpError & {
		errorDepth?: number;
		errorOrigin?: ErrorOrigin;
		partialLayoutData?: Record<string, any>[];
	};
	e.errorDepth ??= depth;
	e.errorOrigin ??= origin;
	e.partialLayoutData ??= [...partialLayoutData];
}

type WithLoaderHeaders = { loaderHeaders?: Record<string, string> };

/**
 * This request's stand-in for an error a loader threw, carrying what the
 * loaders setHeaders()'d, so every request joined to the same dedup() run can
 * still tell a `private` or `Vary` page from one it may share. Its prototype
 * is the error (brand, status, message, location all read through), and the
 * user's object is never written to: a module-level error constant thrown by
 * two requests at once would otherwise carry one's headers into the other.
 */
function ownError<T extends object>(err: T, headers: Record<string, string>): T {
	const own = Object.create(err) as T & WithLoaderHeaders;
	own.loaderHeaders = headers;
	return own;
}

export function thrownLoaderHeaders(err: unknown): Record<string, string> | undefined {
	return (err as WithLoaderHeaders | null)?.loaderHeaders;
}

// A module that fails to import isn't cached; the loader path imports it
// again and turns the failure into the error page.
const uncached = () => ({ cache: false });

/** A page route's `export const cache`: `false` in +page.svelte, +page.server.ts,
 *  or any layout above it (+layout.svelte / +layout.server.ts) opts it out. Read
 *  from the real modules each time, so no export form or later `cache = false`
 *  is missed. Cheap because the generated `once()` wrapper (routeFile.ts) hands
 *  back the settled import promise. */
export async function routeCacheFlag(route: {
	pageModule: () => Promise<any>;
	pageServer: (() => Promise<any>) | null;
	layoutModules: (() => Promise<any>)[];
	layoutServers: { loader: () => Promise<any> }[];
}): Promise<boolean> {
	const mods = await Promise.all(
		[
			route.pageModule,
			route.pageServer,
			...route.layoutModules,
			...route.layoutServers.map((ls) => ls.loader),
		].map((load) => load?.().catch(uncached)),
	);
	return mods.every((mod) => mod?.cache !== false);
}

// ─── Per-Loader Dependency Tracking ──────────────────────
// Wraps `params`, `url`, `cookies`, and `fetch` with proxies/closures
// that record every key read during a single loader run. The client
// cache uses these records to skip re-runs on subsequent navigations
// when none of the tracked inputs changed.

export function emptyDeps(): LoaderDeps {
	return {
		keys: [],
		urls: [],
		params: [],
		searchParams: [],
		cookies: [],
		uses_url: false,
	};
}

function trackedParams(params: Record<string, string>, deps: LoaderDeps): Record<string, string> {
	return new Proxy(params, {
		get(target, prop) {
			if (typeof prop === "string") {
				if (!deps.params.includes(prop)) deps.params.push(prop);
			}
			return Reflect.get(target, prop);
		},
	});
}

const URL_TRACKED_PROPS = new Set([
	"pathname",
	"origin",
	"hash",
	"href",
	"host",
	"hostname",
	"toString",
	"toJSON",
]);

function trackedUrl(url: URL, deps: LoaderDeps): URL {
	const trackedSearch = new Proxy(url.searchParams, {
		get(target, prop) {
			if (prop === "get" || prop === "has" || prop === "getAll") {
				// All arguments: `has(name, value)` checks the value too.
				return (key: string, ...rest: unknown[]) => {
					if (typeof key === "string" && !deps.searchParams.includes(key)) {
						deps.searchParams.push(key);
					}
					return (target as any)[prop](key, ...rest);
				};
			}
			// entries(), size, toString(), iteration…: may depend on any param.
			markWholeQueryRead(deps);
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Proxy(url, {
		get(target, prop) {
			if (prop === "searchParams") return trackedSearch;
			if (prop === "search") {
				// Whole search string read → treat as broad searchParams dep
				deps.uses_url = true;
				markWholeQueryRead(deps);
				return target.search;
			}
			// Known cost: `new URL("/api/x", url)` reads `toString` too, so a loader that
			// only needs the origin re-runs on every query change. Accepted: a full-URL
			// read can depend on the query, and stale data is worse than an extra run.
			// Use `url.origin` in such loaders to keep them cached.
			if (prop === "href" || prop === "toString" || prop === "toJSON") {
				markWholeQueryRead(deps);
			}
			if (typeof prop === "string" && URL_TRACKED_PROPS.has(prop)) {
				deps.uses_url = true;
			}
			const value = Reflect.get(target, prop);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function trackedCookies(cookies: Cookies, deps: LoaderDeps): Cookies {
	return {
		get(name: string) {
			if (!deps.cookies.includes(name)) deps.cookies.push(name);
			return cookies.get(name);
		},
		getAll() {
			// Broad read — treat as wildcard; record empty marker so any cookie
			// invalidation triggers re-run. Use a sentinel "*" to mean "all".
			if (!deps.cookies.includes("*")) deps.cookies.push("*");
			return cookies.getAll();
		},
		set(name, value, options) {
			cookies.set(name, value, options);
		},
		delete(name, options) {
			cookies.delete(name, options);
		},
	};
}

function trackedFetch(
	fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
	origin: string,
	deps: LoaderDeps,
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
	return (input, init) => {
		let href: string | null = null;
		try {
			if (typeof input === "string") href = new URL(input, origin).href;
			else if (input instanceof URL) href = input.href;
			else href = new URL(input.url, origin).href;
		} catch {
			href = null;
		}
		if (href && !deps.urls.includes(href)) deps.urls.push(href);
		return fetch(input, init);
	};
}

/** Adds `from`'s reads to `into`. */
function mergeDeps(into: LoaderDeps, from: LoaderDeps): void {
	for (const k of ["keys", "urls", "params", "searchParams", "cookies"] as const) {
		for (const v of from[k]) if (!into[k].includes(v)) into[k].push(v);
	}
	into.uses_url ||= from.uses_url;
}

function makeDepends(deps: LoaderDeps): (...keys: string[]) => void {
	return (...keys: string[]) => {
		for (const k of keys) {
			if (typeof k === "string" && !deps.keys.includes(k)) deps.keys.push(k);
		}
	};
}

// Dev only: a layout threw redirect() or error(401/403) — a guard — while
// loaders below it (nested layouts, page load(), metadata()) had already
// started, since they all run in parallel. Their data is dropped; anything they
// wrote is not. This warns about where the guard lives, not about what the
// code below did: telling a read from a write, or an auth guard from a locale
// redirect, isn't possible from here. Hooks run before any loader.
// Once per route, depth and guard, so a guarded page doesn't flood the console.
const warnedGuards = new Set<string>();

// "redirect()" / "error(403)" when `err` is a guard, else null.
function guardLabel(err: unknown): string | null {
	if (isRedirect(err)) return "redirect()";
	if (isHttpError(err) && (err.status === 401 || err.status === 403)) return `error(${err.status})`;
	return null;
}

function warnLayoutGuard(routeId: string, depth: number, thrown: string) {
	const key = `${routeId}|${depth}|${thrown}`;
	if (warnedGuards.has(key)) return;
	warnedGuards.add(key);
	console.warn(
		`⚠️  ${routeId}: a layout (depth ${depth}) threw ${thrown} as a guard, but the loaders below it\n` +
			`   (nested layouts, page load(), metadata()) start in parallel and ran anyway.\n` +
			`   Their data is dropped; any writes they made are not. For an auth guard, use src/hooks.server.ts.`,
	);
}

// ─── Route Data Loader ───────────────────────────────────
// Runs layout + page server loaders for a given URL.
// Used by both SSR and the /__bosia/data JSON endpoint.
//
// Every loader starts at once (SvelteKit's model). `parent()` is what orders
// them: it waits for the layers above and returns their merged data, so only a
// loader that asks for it waits. Results are still settled root → leaf, so the
// root-most failure decides the response, exactly as when they ran in turn.
// The cost: page code that runs before `await parent()` runs even when a layout
// guard redirects — its output never ships, but its side effects happen. Guard
// in hooks, or `await parent()` first.
//
// `mask` controls which layers' data the client data endpoint sends back:
//   - undefined → send everything (SSR, first nav)
//   - layouts[i] === false → the layout still RUNS, but its slot is emitted as
//     null (the client renders that layer from its loader cache)
//   - page === false → page loader is skipped, emit null
//
// Layout loaders are never skipped on the server. They are where apps gate a
// route group (`if (!locals.user) throw redirect(...)`), and the mask comes from
// the client — honouring it would let any caller switch a guard off with
// `?_invalidated=…`. Their output also feeds `parent()` for the loaders below,
// so it has to be the server's own, never data the client sends.

export type LoaderMask = {
	page: boolean;
	layouts: boolean[];
};

type LayerResult = { data: Record<string, any>; deps: LoaderDeps };

export async function loadRouteData(
	url: URL,
	locals: Record<string, any>,
	req: Request,
	cookies: Cookies,
	metadataData: Record<string, any> | null | Promise<Record<string, any> | null> = null,
	match?: RouteMatch<(typeof serverRoutes)[number]> | null,
	mask?: LoaderMask,
	/** What `metadata()` read; folded into the page's deps when load() reads `metadata`. */
	metaDeps?: LoaderDeps,
) {
	match ??= findMatch(serverRoutes, url.pathname);
	if (!match) return null;

	const { route, params } = match;
	const fetch = makeFetch(req, url);
	const origin = url.origin;
	const layoutData: (Record<string, any> | null)[] = [];
	const layoutDeps: (LoaderDeps | null)[] = [];
	// Shared across layout + page loaders so cross-loader duplicate
	// setHeaders() calls throw. Keys stored lowercased.
	const loaderHeaders: Record<string, string> = {};
	const setHeaders = makeSetHeaders(loaderHeaders);

	// Merged data of the first `n` layout layers. A fresh object per call, so
	// loaders cannot mutate what the others see.
	const layers: Promise<LayerResult>[] = [];
	const parentOf = (n: number, deps: LoaderDeps) => async () => {
		deps.uses_parent = true;
		const above = await Promise.all(layers.slice(0, n));
		return Object.assign({}, ...above.map((l) => l.data));
	};

	for (const ls of route.layoutServers) {
		const depth = layers.length;
		const layer = (async (): Promise<LayerResult> => {
			const mod = await ls.loader();
			if (typeof mod.load !== "function" || warmingUp) return { data: {}, deps: emptyDeps() };
			const deps = emptyDeps();
			const data =
				(await withTimeout(
					mod.load({
						params: trackedParams(params, deps),
						route: { id: route.id },
						url: trackedUrl(url, deps),
						locals,
						cookies: trackedCookies(cookies, deps),
						parent: parentOf(depth, deps),
						fetch: trackedFetch(fetch, origin, deps),
						metadata: null,
						depends: makeDepends(deps),
						platform: getPlatform(),
						setHeaders,
					}),
					LOAD_TIMEOUT,
					`layout load (depth=${ls.depth}, ${url.pathname})`,
				)) ?? {};
			return { data, deps };
		})();
		// Settled in order below; a rejection must not be reported as unhandled
		// while an earlier layer is still being awaited.
		layer.catch(() => {});
		layers.push(layer);
	}

	const skipPage = mask && mask.page === false;
	const pageP = route.pageServer
		? (async () => {
				const mod = await route.pageServer!();
				const flags = { csr: mod.csr !== false, ssr: mod.ssr !== false };
				if (skipPage) return { ...flags, data: null, deps: null };
				if (typeof mod.load !== "function" || warmingUp)
					return { ...flags, data: {}, deps: emptyDeps() };
				const deps = emptyDeps();
				const metadata = await metadataData;
				const data =
					(await withTimeout(
						mod.load({
							params: trackedParams(params, deps),
							route: { id: route.id },
							url: trackedUrl(url, deps),
							locals,
							cookies: trackedCookies(cookies, deps),
							parent: parentOf(layers.length, deps),
							fetch: trackedFetch(fetch, origin, deps),
							// metadata() ran before load() did, so its deps are complete:
							// a load() that reads its data re-runs when they change.
							get metadata() {
								if (metaDeps) mergeDeps(deps, metaDeps);
								return metadata;
							},
							depends: makeDepends(deps),
							platform: getPlatform(),
							setHeaders,
						}),
						LOAD_TIMEOUT,
						`page load (${url.pathname})`,
					)) ?? {};
				return {
					...flags,
					data: data as Record<string, any> | null,
					deps: deps as LoaderDeps | null,
				};
			})()
		: null;
	pageP?.catch(() => {});

	// Dev only: does any loader below layer i run user code on this request?
	// Asked of the modules (cached imports), not the route's shape: a page
	// server with only `actions` runs nothing, while a masked page still runs
	// metadata() when the caller started it.
	const userCodeBelow = async (i: number) => {
		for (const below of route.layoutServers.slice(i + 1)) {
			if (typeof (await below.loader()).load === "function") return true;
		}
		if (!route.pageServer) return false;
		const mod = await route.pageServer();
		return (
			(!skipPage && typeof mod.load === "function") ||
			(metadataData !== null && typeof mod.metadata === "function")
		);
	};

	// Settle root → leaf. The first failure wins, carrying the data of the
	// layers above it — the same error a serial run would have produced.
	let omittedReadIgnored = false;
	for (let i = 0; i < route.layoutServers.length; i++) {
		const ls = route.layoutServers[i]!;
		// Runs regardless of the mask — see the trust note above loadRouteData.
		const omit = mask && mask.layouts[ls.depth] === false;
		try {
			const { data, deps } = await layers[i]!;
			layoutData[ls.depth] = omit ? null : data;
			layoutDeps[ls.depth] = omit ? null : deps;
			// A left-out layout still feeds the layers below it via parent(): its
			// ignored-param reads count for every one that is sent.
			if (omit && depsReadIgnoredParams(null, deps)) omittedReadIgnored = true;
			else if (!omit && omittedReadIgnored) markQueryAware(deps);
		} catch (err) {
			// Loaders below this one already started; dev warns about the guard.
			const thrown = isDev ? guardLabel(err) : null;
			if (thrown) {
				const depth = ls.depth;
				userCodeBelow(i).then(
					(ran) => ran && warnLayoutGuard(route.id, depth, thrown),
					() => {},
				);
			}
			if (isRedirect(err)) throw ownError(err, loaderHeaders);
			if (isHttpError(err)) {
				const own = ownError(err, loaderHeaders);
				stampErrorContext(
					own,
					ls.depth,
					"layout",
					layoutData.map((d) => d ?? {}),
				);
				throw own;
			}
			if (isDev) console.error("Layout server load error:", err);
			else console.error("Layout server load error:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
			// Made here, not the user's: carries the headers itself.
			const wrapped = Object.assign(new HttpError(500, "Internal Server Error"), { loaderHeaders });
			stampErrorContext(
				wrapped,
				ls.depth,
				"layout",
				layoutData.map((d) => d ?? {}),
			);
			throw wrapped;
		}
	}

	let pageData: Record<string, any> | null = {};
	let pageDeps: LoaderDeps | null = emptyDeps();
	let csr = true;
	let ssr = true;
	if (pageP) {
		try {
			({ data: pageData, deps: pageDeps, csr, ssr } = await pageP);
		} catch (err) {
			if (isRedirect(err)) throw ownError(err, loaderHeaders);
			if (isHttpError(err)) {
				const own = ownError(err, loaderHeaders);
				stampErrorContext(
					own,
					route.layoutModules.length,
					"page",
					layoutData.map((d) => d ?? {}),
				);
				throw own;
			}
			if (isDev) console.error("Page server load error:", err);
			else console.error("Page server load error:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
			// Made here, not the user's: carries the headers itself.
			const wrapped = Object.assign(new HttpError(500, "Internal Server Error"), { loaderHeaders });
			stampErrorContext(
				wrapped,
				route.layoutModules.length,
				"page",
				layoutData.map((d) => d ?? {}),
			);
			throw wrapped;
		}
	}

	if (omittedReadIgnored && pageDeps) markQueryAware(pageDeps);

	// `params` are always attached to pageData for client-side router consumption.
	// When pageData is skipped, the client merges its cached pageData with current
	// route params separately, so we keep the `null` sentinel here.
	const pageOut = pageData === null ? null : { ...pageData, params };
	return { pageData: pageOut, layoutData, csr, ssr, pageDeps, layoutDeps, loaderHeaders };
}

// ─── Metadata Loader ─────────────────────────────────────

/** metadata() calls that failed or timed out (keyed by their deps): the page
 *  still renders, without title/meta/canonical, but isn't cached that way. */
const failedMetadata = new WeakSet<LoaderDeps>();

export function metadataFailed(deps: LoaderDeps): boolean {
	return failedMetadata.has(deps);
}

export async function loadMetadata(
	route: any,
	params: Record<string, string>,
	url: URL,
	locals: Record<string, any>,
	cookies: Cookies,
	req: Request,
	/** Records what metadata() read: query params for the response cache, and
	 *  everything for a page load() that reads `metadata` (see loadRouteData). */
	deps: LoaderDeps,
): Promise<Metadata | null> {
	if (!route.pageServer) return null;
	try {
		const mod = await route.pageServer();
		if (typeof mod.metadata === "function" && !warmingUp) {
			const fetch = makeFetch(req, url);
			return (
				(await withTimeout(
					mod.metadata({
						params: trackedParams(params, deps),
						route: { id: route.id },
						url: trackedUrl(url, deps),
						locals,
						cookies: trackedCookies(cookies, deps),
						fetch: trackedFetch(fetch, url.origin, deps),
						platform: getPlatform(),
					}),
					METADATA_TIMEOUT,
					`metadata (${url.pathname})`,
				)) ?? null
			);
		}
	} catch (err) {
		// Control flow thrown from metadata() is intent, not failure — swallowing it
		// here made every caller's Redirect/HttpError branch dead code.
		// Also marked for control flow: the data endpoint swallows it and must
		// not cache the 200 it sends instead.
		failedMetadata.add(deps);
		if (isRedirect(err) || isHttpError(err)) throw err;
		if (isDev) console.error("Metadata load error:", err);
		else console.error("Metadata load error:", (err as Error).message ?? err);
		if (isDev) reportDevErrorFromCatch(err);
	}
	return null;
}

// ─── Streaming SSR Renderer ──────────────────────────────

export async function renderSSRStream(
	url: URL,
	locals: Record<string, any>,
	req: Request,
	cookies: Cookies,
	match?: RouteMatch<(typeof serverRoutes)[number]> | null,
): Promise<Response | null> {
	match ??= findMatch(serverRoutes, url.pathname);
	if (!match) return null;

	const { route, params } = match;
	const nonce = CSP_ENABLED && typeof locals.nonce === "string" ? locals.nonce : undefined;

	// ── Response cache: short-circuit on hit ──
	// Look up cached HTML before doing anything expensive (metadata, load,
	// render, compress). Key includes URL + identity hash (cookies/headers
	// from CACHE_KEYS), so per-user pages stay isolated. Routes opt out via
	// `export const cache = false`. See cache.ts and docs/guides/response-cache.md.
	const cacheBypass = url.searchParams.has("_invalidated");
	// CSP is incompatible with response cache — the per-request nonce is baked
	// into the cached HTML but the CSP header is re-derived each request, so a
	// cached page would ship with a dead nonce and the browser would block its
	// inline scripts. Operators who turn on CSP_DIRECTIVES forfeit the cache.
	// HEAD reads the GET entry but never coalesces or writes: it isn't a leader
	// that fills it.
	const cacheRead =
		CACHE_ENABLED &&
		!CSP_ENABLED &&
		!warmingUp &&
		(req.method === "GET" || req.method === "HEAD") &&
		(await routeCacheFlag(route));
	const cacheable = cacheRead && req.method === "GET";
	let cacheKey: string | null = null;
	let missLead: MissLead | null = null;
	// What the loaders setHeaders()'d, also when one threw after: a `private`
	// or `Vary` page isn't handed to waiters.
	let loaderHeaders: Record<string, string> | undefined;
	if (cacheRead) {
		cacheKey = computeCacheKey(url, req, cookies as CookieJar);
		if (!cacheBypass) {
			// Tracking params (CACHE_IGNORE_PARAMS): the plain URL's entry first,
			// then this URL's own, as before — see cache.ts.
			const plainUrl = stripIgnoredParams(url);
			if (plainUrl !== url) {
				const plain = cacheGet(computeCacheKey(plainUrl, req, cookies as CookieJar));
				if (plain && !plain.queryAware) return serveCached(plain, req);
			}
			const hit = cacheGet(cacheKey);
			if (hit) return serveCached(hit, req);
		}
		if (cacheable && !cacheBypass) {
			// Miss coalescing: the first miss leads the build; concurrent misses
			// wait, then re-check the cache — see claimMiss().
			const claim = await claimMiss(cacheKey, req.signal, req.headers.get("accept-encoding") ?? "");
			if (claim.hit) return serveCached(claim.hit, req);
			if (claim.shared) return claim.shared;
			// The client left while waiting: nobody reads this. 499 (nginx's
			// "client closed request"), so logs don't count it as a server error.
			if (claim.aborted) return new Response(null, { status: 499 });
			if (claim.lead) {
				missLead = claim.lead;
				missLeaders.add(req);
			}
		}
	}

	// INVARIANT: missLead.release must fire exactly once — a missed release() hangs
	// coalesced waiters for the process lifetime. build() runs inside the try
	// below; the cache-write path hands the release off to its deferred
	// cacheSet by nulling missLead first. Any other response (an error page,
	// a failed metadata()) goes to the waiters via releaseSharing().
	const build = async (): Promise<Response> => {
		// ── Pre-stream phase: metadata(), loaders, module imports and plugin
		// fragments all start together, and all settle before committing to a 200,
		// so a Redirect/HttpError from any of them still gets a proper response.
		// The page load() alone waits for metadata.data (see loadRouteData).
		const metaDeps = emptyDeps();
		const metadataP = loadMetadata(route, params, url, locals, cookies, req, metaDeps).then(
			(value) => ({ ok: true as const, value }),
			(err: unknown) => ({ ok: false as const, err }),
		);
		const dataP = Promise.all([
			loadRouteData(
				url,
				locals,
				req,
				cookies,
				// A failed metadata() hands load() null, as before — and when the
				// failure ends the request, the result below is never read.
				metadataP.then((m) => (m.ok ? (m.value?.data ?? null) : null)),
				match,
				undefined,
				metaDeps,
			),
			Promise.all(route.layoutModules.map((l: () => Promise<any>) => l())),
			route.pageModule(),
		]);
		// Settled by the early returns below without being read.
		dataP.catch(() => {});
		const fragmentsP = metadataP.then((m) => {
			const renderCtx: RenderContext = {
				request: req,
				url,
				route: { pattern: route.pattern },
				metadata: m.ok ? m.value : null,
			};
			return Promise.all([
				pluginRenderFragments("head", renderCtx),
				pluginRenderFragments("bodyEnd", renderCtx),
			]);
		});
		fragmentsP.catch(() => {});

		// Metadata errors return a proper error response with correct status code.
		let metadata: Metadata | null = null;
		const meta = await metadataP;
		if (meta.ok) {
			metadata = meta.value;
		} else {
			const err = meta.err;
			if (isRedirect(err)) {
				// Not Response.redirect(): it rejects relative URLs on Workers.
				return new Response(null, { status: err.status, headers: { Location: err.location } });
			}
			if (isHttpError(err)) {
				return renderErrorPage(
					err.status,
					err.message,
					url,
					req,
					route,
					undefined,
					undefined,
					undefined,
					nonce,
				);
			}
			if (isDev) console.error("Metadata load error:", err);
			else console.error("Metadata load error:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
			// Continue with null metadata — don't break the page for a metadata failure
		}

		let data: Awaited<ReturnType<typeof loadRouteData>>;
		let layoutMods: any[];
		let pageMod: any;

		try {
			[data, layoutMods, pageMod] = await dataP;
		} catch (err) {
			loaderHeaders = thrownLoaderHeaders(err);
			if (isRedirect(err))
				return new Response(null, { status: err.status, headers: { Location: err.location } });
			if (isHttpError(err)) {
				const e = err as HttpError & {
					errorDepth?: number;
					errorOrigin?: ErrorOrigin;
					partialLayoutData?: Record<string, any>[];
				};
				return renderErrorPage(
					err.status,
					err.message,
					url,
					req,
					route,
					e.errorDepth,
					e.errorOrigin,
					e.partialLayoutData,
					nonce,
				);
			}
			if (isDev) console.error("SSR load error:", err);
			else console.error("SSR load error:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
			return renderErrorPage(
				500,
				"Internal Server Error",
				url,
				req,
				route,
				undefined,
				undefined,
				undefined,
				nonce,
			);
		}

		if (!data)
			return renderErrorPage(
				404,
				"Not Found",
				url,
				req,
				undefined,
				undefined,
				undefined,
				undefined,
				nonce,
			);
		loaderHeaders = data.loaderHeaders;

		const [headExtras, bodyEndExtras] = await fragmentsP;

		// SSR always runs every loader, so coerce types from the optional sparse shape.
		const layoutDataFull = (data.layoutData as Record<string, any>[]).map((d) => d ?? {});
		const pageDataFull = data.pageData ?? {};

		// ssr=false → no render() needed; ship shell + hydration as a single response.
		// ssr=false && csr=false is meaningless (nothing renders) — force csr=true.
		if (!data.ssr) {
			if (!data.csr && isDev) {
				console.warn(
					`⚠️  ${url.pathname}: ssr=false && csr=false renders nothing — forcing csr=true`,
				);
			}
			const html =
				buildHtmlShellOpen(metadata?.lang, nonce, appHtmlSegments, route.pattern) +
				buildMetadataChunk(metadata, { headExtras, segments: appHtmlSegments, nonce }) +
				buildHtmlTail(
					"",
					pageDataFull,
					layoutDataFull,
					true,
					null,
					false,
					bodyEndExtras,
					nonce,
					data.pageDeps,
					data.layoutDeps,
					appHtmlSegments,
					metadata?.title,
				);
			return compress(
				html,
				"text/html; charset=utf-8",
				req,
				200,
				withPreloadLink(data.loaderHeaders, route.pattern, true),
			);
		}

		// Render-first: run render() before committing to a 200. Failure → proper error page
		// with correct status code, instead of a bare <p> mixed into an already-flushed shell.
		let body: string, head: string;
		try {
			({ body, head } = renderWithPageContext(
				App,
				{
					props: {
						ssrMode: true,
						ssrPageComponent: pageMod.default,
						ssrLayoutComponents: layoutMods.map((m: any) => m.default),
						ssrPageData: pageDataFull,
						ssrLayoutData: layoutDataFull,
					},
				},
				url,
			));
		} catch (err) {
			if (isDev) console.error("SSR render error:", err);
			else console.error("SSR render error:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
			// Render-phase errors fall through to deepest boundary like a page error.
			return renderErrorPage(
				500,
				"Internal Server Error",
				url,
				req,
				route,
				route.layoutModules.length,
				"page",
				layoutDataFull,
				nonce,
			);
		}

		// Every chunk is built before the first byte, so the body goes out whole and
		// compressed — a stream here never streamed, it only skipped compression.
		// Truly progressive SSR (ROADMAP) would pipe a stream through
		// CompressionStream instead.
		// One string, encoded once: three encodes plus a concat copied every byte twice.
		const fullBody = enc.encode(
			buildHtmlShellOpen(
				metadata?.lang,
				nonce,
				appHtmlSegments,
				data.csr ? route.pattern : undefined,
			) +
				buildMetadataChunk(metadata, { headExtras, segments: appHtmlSegments, head, nonce }) +
				buildHtmlTail(
					body,
					pageDataFull,
					layoutDataFull,
					data.csr,
					null,
					true,
					bodyEndExtras,
					nonce,
					data.pageDeps,
					data.layoutDeps,
					appHtmlSegments,
					metadata?.title,
				),
		) as Uint8Array<ArrayBuffer>;
		// Stored with the cache entry too, so hits carry the same Link header.
		const headers = withPreloadLink(data.loaderHeaders, route.pattern, data.csr) ?? {};
		// Set only on a cache write: the client's variant, encoded once at cache
		// quality and shared by the response and the cache entry.
		let sent: Encoded | null | undefined;

		// ── Response cache: write after the response has gone out ──
		// Skip if the handler set cookies — cached response can't reproduce
		// per-request Set-Cookie headers. deferCacheWrite runs the variant
		// compression after this response is flushed, not ahead of it.
		// A loader that said not to store its response is taken at its word, as
		// on the data endpoint: a `private` page must not be replayed from cache.
		const loaderOptOut = loaderOptsOut(data.loaderHeaders) || metadataFailed(metaDeps);
		if (cacheable && cacheKey && !loaderOptOut && (cookies as any).outgoing?.length === 0) {
			// Oversized bodies skip early so they never pay compression; cacheSet
			// re-checks as the authoritative guard.
			if (bodyFitsCache(fullBody.length)) {
				// metadata() reads count like a layout's: tags and query-awareness.
				const aboveDeps = [...(data.layoutDeps ?? []), metaDeps];
				const tags = collectTags(aboveDeps, data.pageDeps ?? null);
				const queryAware = depsReadIgnoredParams(aboveDeps, data.pageDeps ?? null);
				const keyForWrite = cacheKey;
				// Encoded before the handoff: if it throws, the finally still
				// releases the gate.
				const encoded = encodeForRequest(fullBody, req, "cache");
				sent = encoded;
				// Hand the gate release to the deferred write: waiters resume only
				// after cacheSet ran, so their re-check hits.
				const rel = missLead?.release;
				missLead = null;
				// Nothing will share this response: don't keep its plain bytes.
				missLeaders.delete(req);
				deferCacheWrite(() => {
					try {
						const { gzip, brotli } = buildCompressedVariants(
							fullBody,
							encoded?.enc === "br"
								? { brotli: encoded.encoded }
								: encoded
									? { gzip: encoded.encoded }
									: {},
						);
						cacheSet(
							keyForWrite,
							{
								raw: fullBody,
								gzip,
								brotli,
								contentType: "text/html; charset=utf-8",
								status: 200,
								extraHeaders: headers,
								tags,
								queryAware,
							},
							cookies,
						);
					} finally {
						rel?.();
					}
				});
			}
		}

		return compressBytes(fullBody, "text/html; charset=utf-8", req, 200, headers, sent);
	};
	try {
		const res = await build();
		if (missLead) {
			releaseSharing(missLead, res, {
				cookies,
				signal: req.signal,
				optOut: loaderOptsOut(loaderHeaders),
			});
			missLead = null;
		}
		return res;
	} finally {
		missLead?.release();
		missLeaders.delete(req);
	}
}

// ─── Form Action Page Renderer ───────────────────────────
// Re-runs load functions after a form action, renders with form data.
// Uses non-streaming buildHtml so we can control the status code. Resolves
// metadata() here too — the GET path's title, meta/link tags, lang and
// metadata.data must survive a submit, or the page changes under the user.

export async function renderPageWithFormData(
	url: URL,
	locals: Record<string, any>,
	req: Request,
	cookies: Cookies,
	formData: any,
	status: number,
	match?: RouteMatch<(typeof serverRoutes)[number]> | null,
): Promise<Response> {
	const nonce = CSP_ENABLED && typeof locals.nonce === "string" ? locals.nonce : undefined;
	match ??= findMatch(serverRoutes, url.pathname);
	if (!match)
		return renderErrorPage(
			404,
			"Not Found",
			url,
			req,
			undefined,
			undefined,
			undefined,
			undefined,
			nonce,
		);

	const { route, params } = match;

	// Same overlap as the GET path: metadata() and the loaders start together,
	// and only the page load() waits for metadata.data. A metadata redirect or
	// error() still answers first.
	const metaDeps = emptyDeps();
	const metadataP = loadMetadata(route, params, url, locals, cookies, req, metaDeps).then(
		(value) => ({ ok: true as const, value }),
		(err: unknown) => ({ ok: false as const, err }),
	);
	const loadP = Promise.all([
		loadRouteData(
			url,
			locals,
			req,
			cookies,
			metadataP.then((m) => (m.ok ? (m.value?.data ?? null) : null)),
			match,
			undefined,
			metaDeps,
		),
		route.pageModule(),
		Promise.all(route.layoutModules.map((l: () => Promise<any>) => l())),
	]);
	// Settled by the early returns below without being read.
	loadP.catch(() => {});

	let metadata: Metadata | null = null;
	const meta = await metadataP;
	if (meta.ok) {
		metadata = meta.value;
	} else {
		const err = meta.err;
		if (isRedirect(err))
			return new Response(null, { status: err.status, headers: { Location: err.location } });
		if (isHttpError(err)) {
			return renderErrorPage(
				err.status,
				err.message,
				url,
				req,
				route,
				undefined,
				undefined,
				undefined,
				nonce,
			);
		}
		if (isDev) console.error("Metadata load error:", err);
		else console.error("Metadata load error:", (err as Error).message ?? err);
		if (isDev) reportDevErrorFromCatch(err);
		// Continue with null metadata — don't break the page for a metadata failure
	}

	const [data, pageMod, layoutMods] = await loadP;

	if (!data)
		return renderErrorPage(
			404,
			"Not Found",
			url,
			req,
			undefined,
			undefined,
			undefined,
			undefined,
			nonce,
		);

	const renderCtx: RenderContext = {
		request: req,
		url,
		route: { pattern: route.pattern },
		metadata,
	};
	const [headExtras, bodyEndExtras] = await Promise.all([
		pluginRenderFragments("head", renderCtx),
		pluginRenderFragments("bodyEnd", renderCtx),
	]);
	// Form-action re-render always runs every loader (no client mask).
	const layoutDataFull = (data.layoutData as Record<string, any>[]).map((d) => d ?? {});
	const pageDataFull = data.pageData ?? {};

	if (!data.ssr) {
		if (!data.csr && isDev) {
			console.warn(
				`⚠️  ${url.pathname}: ssr=false && csr=false renders nothing — forcing csr=true`,
			);
		}
		const html = buildHtml(
			"",
			"",
			pageDataFull,
			layoutDataFull,
			true,
			formData,
			metadata?.lang,
			false,
			nonce,
			data.pageDeps,
			data.layoutDeps,
			bodyEndExtras,
			appHtmlSegments,
			metadata,
			route.pattern,
			headExtras,
		);
		return compress(html, "text/html; charset=utf-8", req, status, data.loaderHeaders);
	}

	const { body, head } = renderWithPageContext(
		App,
		{
			props: {
				ssrMode: true,
				ssrPageComponent: pageMod.default,
				ssrLayoutComponents: layoutMods.map((m: any) => m.default),
				ssrPageData: pageDataFull,
				ssrLayoutData: layoutDataFull,
				ssrFormData: formData,
			},
		},
		url,
	);

	const html = buildHtml(
		body,
		head,
		pageDataFull,
		layoutDataFull,
		data.csr,
		formData,
		metadata?.lang,
		true,
		nonce,
		data.pageDeps,
		data.layoutDeps,
		bodyEndExtras,
		appHtmlSegments,
		metadata,
		route.pattern,
		headExtras,
	);
	return compress(html, "text/html; charset=utf-8", req, status, data.loaderHeaders);
}

// ─── Error Page Renderer ──────────────────────────────────
// 1. If a route is known, try the nearest nested +error.svelte and render
//    it inside the matching prefix of the layout chain.
// 2. Otherwise fall back to the global root +error.svelte.
// 3. Otherwise return a plain-text response.

export async function renderErrorPage(
	status: number,
	message: string,
	url: URL,
	req: Request,
	route?: any,
	errorDepth?: number,
	errorOrigin?: ErrorOrigin,
	partialLayoutData?: (Record<string, any> | null)[],
	nonce?: string,
): Promise<Response> {
	// Strip the nonce from emitted scripts when CSP is off — the attribute
	// is dead bytes without a matching policy header.
	if (!CSP_ENABLED) nonce = undefined;

	// The route's own metadata() is deliberately NOT run here — the route may be
	// what failed, and a 404 has no route at all. Synthesize a status title only
	// when the error component didn't set one, so <svelte:head><title> in a custom
	// +error.svelte still wins. It is the late fallback (after the component's
	// head, so a real title hasTitle misses still comes first), except when
	// app.html has its own <title>: that would come first, so the status title
	// takes the metadata slot ahead of it instead.
	const statusTitle = errorTitle(status, message);
	const errMeta = (head: string): Metadata | null =>
		appHtmlHasTitle(appHtmlSegments) && !hasTitle(head) ? { title: statusTitle } : null;

	// Inspector overlay and other plugin bodyEnd fragments must be injected
	// on error pages too — otherwise SSE never connects and runtime errors
	// from the failing render are invisible in the UI.
	const renderCtx: RenderContext = {
		request: req,
		url,
		route: route ? { pattern: route.pattern } : { pattern: "" },
		metadata: { title: statusTitle },
	};
	const bodyEndExtras = await pluginRenderFragments("bodyEnd", renderCtx);

	// The failing route's own params, so +error.svelte (and the layouts wrapping
	// a nested one) under /blog/[slug] get `params.slug`. A 404 matches nothing
	// and yields {}.
	const errorParams = findMatch(serverRoutes, url.pathname)?.params ?? {};

	// 1. Nested boundary
	if (route && errorDepth !== undefined && route.errorPages?.length) {
		const origin = errorOrigin ?? "page";
		const picked = pickErrorPage<() => Promise<any>>(
			route.errorPages as { loader: () => Promise<any>; depth: number }[],
			errorDepth,
			origin,
		);
		if (picked) {
			try {
				const K = picked.depth;
				const [errorMod, layoutMods] = await Promise.all([
					picked.loader(),
					Promise.all(route.layoutModules.slice(0, K).map((l: () => Promise<any>) => l())),
				]);
				const layoutData: Record<string, any>[] = [];
				for (let i = 0; i < K; i++) layoutData.push(partialLayoutData?.[i] ?? {});
				const { body, head } = renderWithPageContext(
					App,
					{
						props: {
							ssrMode: true,
							ssrLayoutComponents: layoutMods.map((m: any) => m.default),
							ssrLayoutData: layoutData,
							ssrErrorComponent: errorMod.default,
							ssrErrorProps: { error: { status, message } },
							ssrErrorDepth: K,
							ssrPageData: { params: errorParams },
						},
					},
					url,
				);
				// csr=false: no client hydration on the error page itself.
				const html = buildHtml(
					body,
					head,
					{ status, message },
					layoutData,
					false,
					null,
					undefined,
					true,
					nonce,
					null,
					null,
					bodyEndExtras,
					appHtmlSegments,
					errMeta(head),
					undefined,
					undefined,
					statusTitle,
				);
				return compress(html, "text/html; charset=utf-8", req, status);
			} catch (err) {
				if (isDev) console.error("Nested error page render failed:", err);
				else console.error("Nested error page render failed:", (err as Error).message ?? err);
				if (isDev) reportDevErrorFromCatch(err);
				// fall through to global / text fallback
			}
		}
	}

	// 2. Global root error page
	if (errorPage) {
		try {
			const mod = await errorPage();
			// Render the error component directly — NOT through App.svelte.
			// App.svelte remaps ssrPageData to a `data` prop, but +error.svelte
			// expects `error` as a direct prop: `let { error } = $props()`.
			const { body, head } = renderWithPageContext(
				mod.default,
				{ props: { error: { status, message }, params: errorParams } },
				url,
			);
			const html = buildHtml(
				body,
				head,
				{ status, message },
				[],
				false,
				null,
				undefined,
				true,
				nonce,
				null,
				null,
				bodyEndExtras,
				appHtmlSegments,
				errMeta(head),
				undefined,
				undefined,
				statusTitle,
			);
			return compress(html, "text/html; charset=utf-8", req, status);
		} catch (err) {
			if (isDev) console.error("Error page render failed:", err);
			else console.error("Error page render failed:", (err as Error).message ?? err);
			if (isDev) reportDevErrorFromCatch(err);
		}
	}
	// Dev: render an HTML 500 page that subscribes to /__bosia/sse so the browser
	// auto-reloads the moment the next build succeeds. Without this the user stares
	// at "Internal Server Error" forever even after fixing the source. Pass the
	// already-computed bodyEndExtras so the inspector overlay (red error badge,
	// pre-seeded buffered errors) stays attached even on this bare-fallback path.
	if (isDev) {
		return dev500Response({ request: req, status, message, bodyEndExtras });
	}
	// Through compress(): a miss leader's bytes are recorded, so its waiters
	// get this page too (releaseSharing).
	return compress(message, "text/plain; charset=utf-8", req, status);
}
