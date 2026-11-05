// ─── Client Router ────────────────────────────────────────
// Svelte 5 rune-based reactive router.
// Singleton used by App.svelte and hydrate.ts.

import { findMatch, canonicalPathname } from "../matcher.ts";
import { clientRoutes } from "bosia:routes";
import { fireBeforeNavigate, type Navigation } from "./navListeners.ts";
import { base } from "./base.ts";
import { toRouterPath, withBase } from "../basePath.ts";

// Everything here is a real browser path, base and all. Under a BASE_PATH mount
// the generated `clientRoutes` carry the prefix too, so an anchor's href, the
// address bar and the route table are all already in the same space — a click
// pushes exactly the URL that was in the link, untouched.

export type NavType = "link" | "goto" | "popstate" | "form" | "enter";
/** What `router.navigate()` did: started a client nav, found the URL already current,
 *  was cancelled by `beforeNavigate`, or handed off to a full page load. */
export type NavResult = "started" | "same" | "cancelled" | "left";

/** `path` with the trailing slash its route wants (matches the server's 308);
 *  a path no route matches is left as is. */
function canonicalRoute(
	path: string,
	pathname = path.split("?")[0].split("#")[0],
	match = findMatch(clientRoutes, pathname),
): string {
	const canonical =
		match && canonicalPathname(pathname, (match.route as any).trailingSlash ?? "never");
	return canonical ? canonical + path.slice(pathname.length) : path;
}

function buildTarget(path: string): { url: URL; params: Record<string, string> } | null {
	if (typeof window === "undefined") return null;
	// From the URL, not a string split: the route may be a full URL (`http://host//x`).
	const url = new URL(path, window.location.href);
	const match = findMatch(clientRoutes, url.pathname);
	return { url, params: match?.params ?? {} };
}

// ─── Scroll restoration ───
// Positions keyed by a per-entry index stamped into `history.state.bosiaIndex`.
// `scrollRestoration = "manual"` because the browser restores at popstate time,
// before the SPA has rendered the destination page — it clamps against the
// wrong document height. We restore ourselves after the nav settles (App.svelte).
// Persisted to sessionStorage on unload so reload / back-into-app still restores.
const SCROLL_KEY = "bosia:scroll";
let scrollPositions: Record<number, { x: number; y: number }> = {};
let historyIndex = 0;

function saveScroll() {
	scrollPositions[historyIndex] = { x: window.scrollX, y: window.scrollY };
}

// ─── Page snapshots ───
// `export const snapshot = { capture, restore }` in +page.svelte. Captured
// alongside scroll on every history mutation, keyed by the same bosiaIndex,
// restored post-tick by App.svelte. Values must be JSON-serializable — raw in
// memory, stringified only at the unload flush.
// page-only; layout snapshots need per-depth instance refs — add if asked.
const SNAPSHOT_KEY = "bosia:snapshot";
let pageSnapshots: Record<number, unknown> = {};

function savePageSnapshot() {
	try {
		const s = router.getPageSnapshot?.();
		if (s?.capture) pageSnapshots[historyIndex] = s.capture();
	} catch {
		// user capture() threw — never break navigation
	}
}

export function scrollToHash(hash: string): boolean {
	if (typeof document === "undefined" || !hash) return false;
	const raw = hash.startsWith("#") ? hash.slice(1) : hash;
	if (!raw) return false;
	let id = raw;
	try {
		id = decodeURIComponent(raw);
	} catch {
		// Fallback to raw if URI sequence is malformed.
	}
	const el = document.getElementById(id) ?? document.getElementById(raw);
	if (!el) return false;
	el.scrollIntoView();
	return true;
}

/** The address bar as a router path. Never raw `location.pathname`: a `//evil.com` path
 *  would read as a host wherever the route is used as a URL; toRouterPath keeps it a full URL. */
export function locationPath(): string {
	return toRouterPath(window.location.href, window.location.href);
}

/** The router path an `<a>` goes to, or null when the browser should follow it: `target`,
 *  `download`, `rel="external"`, or anything toRouterPath doesn't call ours (another
 *  scheme or host, no host like `file:`, a `//x` path, a `javascript:` href).
 *  The click handler and hover prefetch both use it, so they can't disagree. */
export function appLinkPath(anchor: HTMLAnchorElement): string | null {
	// No href (`<a role="button">`) is not a link: `anchor.href` "" would read as this page.
	if (!anchor.hasAttribute("href")) return null;
	if (anchor.target || anchor.hasAttribute("download")) return null;
	// HTML splits `rel` on ASCII whitespace only, and ignores case.
	if (/(^|[\t\n\f\r ])external([\t\n\f\r ]|$)/i.test(anchor.rel)) return null;
	try {
		const path = toRouterPath(anchor.href, window.location.href);
		return path.startsWith("/") ? path : null;
	} catch {
		return null; // a dangerous scheme: the browser handles it, as on any page
	}
}

export const router = new (class Router {
	currentRoute = $state(typeof window !== "undefined" ? locationPath() : "/");
	/** Base `page.url` resolves the route against. Empty on the server until the renderer
	 *  seeds it per request — see `renderWithPageContext` in core/renderer.ts. The href on the
	 *  client: `location.origin` can be "null" (app shell, sandboxed iframe), not a valid base. */
	origin = $state(typeof window !== "undefined" ? window.location.href : "");
	/** True when navigation was triggered by a link click / navigate() call, false on popstate (back/forward). */
	isPush = $state(true);
	/** Source of the most recent navigation — feeds the Navigation object passed to lifecycle hooks. */
	lastNavType: NavType = "enter";
	/** Set by `goto({ noScroll: true })`; consumed once by App.svelte after the next nav settles. */
	suppressScroll = false;
	/** Saved scroll position for the entry a popstate landed on; consumed once by App.svelte after the nav settles. */
	pendingScroll: { x: number; y: number } | null = null;
	/** Set by App.svelte; returns the mounted page's `export const snapshot` (if any) at capture time. */
	getPageSnapshot:
		(() => { capture: () => unknown; restore: (v: any) => void } | undefined) | null = null;
	/** Captured snapshot for the entry a popstate/reload landed on; consumed once by App.svelte. `undefined` = nothing to restore. */
	pendingSnapshot: unknown = undefined;

	/** The route the server rendered (canonical), recorded by hydrate.ts before App mounts. */
	hydratedRoute = "";
	/** True while App's nav effect is loading a run; `goto()` to the current URL waits on it. */
	loading = false;

	/** True when navigate(to) on route `on` would find nothing to do ("same"), the
	 *  #hash aside. Throws where navigate() would (a dangerous or unparseable URL). */
	sameRoute(to: string, on: string): boolean {
		const path = toRouterPath(to, window.location.href).split("#")[0];
		on = on.split("#")[0];
		return path === on || canonicalRoute(path) === on;
	}

	navigate(path: string, opts: { replace?: boolean; source?: NavType } = {}): NavResult {
		// goto, use:enhance and loader redirects may hand over `?page=2` or a full URL.
		path = toRouterPath(path, window.location.href);
		if (this.currentRoute === path) return "same";
		// Unknown route — let the server handle it (renders +error.svelte with 404)
		const pathname = path.split("?")[0].split("#")[0];
		const match = findMatch(clientRoutes, pathname);
		if (!match) {
			// Every nav — goto, link, form — falls through here before leaving the
			// app. Under a mount, a path that would have matched *with* the prefix is
			// an app-space path handed to goto(); warn instead of rewriting, since the
			// shipped design is that the router converts nothing.
			if (
				process.env.NODE_ENV !== "production" &&
				base &&
				findMatch(clientRoutes, withBase(base, pathname))
			) {
				console.warn(
					`[bosia] "${path}" matched no route and is leaving the app — it is mounted at "${base}". Use "${withBase(base, path)}".`,
				);
			}
			// A replace (loader redirect) must not leave a Back-button trap behind.
			if (opts.replace) window.location.replace(path);
			else window.location.href = path;
			return "left";
		}
		const finalPath = canonicalRoute(path, pathname, match);
		// `/about/` on `/about`: nothing to do, and no duplicate history entry.
		if (this.currentRoute === finalPath) return "same";

		const navType: NavType = opts.source ?? "link";
		const fromTarget = buildTarget(this.currentRoute);
		const toTarget = buildTarget(finalPath);
		const nav: Navigation = {
			from: fromTarget,
			to: toTarget,
			type: navType,
			willUnload: false,
			cancel: () => {},
		};
		if (!fireBeforeNavigate(nav)) return "cancelled";

		this.lastNavType = navType;
		this.isPush = true;
		this.pendingScroll = null;
		this.suppressScroll = false; // a superseded noScroll goto's flag; go() re-sets its own after
		this.pendingSnapshot = undefined;
		this.currentRoute = finalPath;
		if (typeof history !== "undefined") {
			if (opts.replace) {
				history.replaceState({ bosiaIndex: historyIndex }, "", finalPath);
			} else {
				saveScroll();
				savePageSnapshot();
				historyIndex++;
				history.pushState({ bosiaIndex: historyIndex }, "", finalPath);
			}
		}
		// Set now, not when App's effect runs a microtask later: a same-tick goto() to
		// this URL must already see it loading.
		this.loading = true;
		return "started";
	}

	init() {
		if (typeof window === "undefined") return;

		history.scrollRestoration = "manual";
		try {
			scrollPositions = JSON.parse(sessionStorage.getItem(SCROLL_KEY) ?? "{}");
		} catch {
			scrollPositions = {};
		}
		try {
			pageSnapshots = JSON.parse(sessionStorage.getItem(SNAPSHOT_KEY) ?? "{}");
		} catch {
			pageSnapshots = {};
		}
		const stamped = history.state?.bosiaIndex != null;
		historyIndex = stamped ? history.state.bosiaIndex : 0;
		this.pendingSnapshot = stamped ? pageSnapshots[historyIndex] : undefined;
		history.replaceState({ ...history.state, bosiaIndex: historyIndex }, "");
		// Restore after a reload — manual mode means the browser won't. Only for
		// entries we stamped before (a fresh visit has no bosiaIndex in state).
		const initial = scrollPositions[historyIndex];
		if (stamped && initial) {
			requestAnimationFrame(() => window.scrollTo(initial.x, initial.y));
		}

		// Intercept <a> clicks for client-side navigation
		window.addEventListener("click", (e) => {
			// Let browser handle non-primary buttons, modifier-clicks, already-handled events
			if (e.button !== 0) return;
			if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			if (e.defaultPrevented) return;

			const anchor = (e.target as HTMLElement).closest("a");
			if (!anchor) return;
			const path = appLinkPath(anchor);
			if (path === null) return;

			// Same-page hash navigation: skip page reload, just update URL and scroll
			// to the target element. Mirrors browser default for in-page anchors.
			const samePage = path.split("#")[0] === locationPath().split("#")[0];
			if (samePage && anchor.hash) {
				e.preventDefault();
				const finalPath = path;
				if (this.currentRoute !== finalPath) {
					saveScroll();
					savePageSnapshot();
					historyIndex++;
					history.pushState({ bosiaIndex: historyIndex }, "", finalPath);
					this.suppressScroll = false;
					this.currentRoute = finalPath;
				}
				scrollToHash(anchor.hash);
				return;
			}

			e.preventDefault();
			this.navigate(path, { source: "link" });
		});

		// Browser back/forward
		window.addEventListener("popstate", (e) => {
			const finalPath = locationPath();
			// Save the position of the entry we're leaving (historyIndex is still
			// the old entry's), then look up where the landed-on entry was.
			saveScroll();
			savePageSnapshot();
			historyIndex = e.state?.bosiaIndex ?? 0;
			this.pendingScroll = scrollPositions[historyIndex] ?? null;
			this.pendingSnapshot = pageSnapshots[historyIndex];
			// Fire beforeNavigate listeners; popstate can't be reliably cancelled
			// (browser history already advanced), so we surface the event for
			// observation only — `cancel()` is a no-op for this source.
			const fromTarget = buildTarget(this.currentRoute);
			const toTarget = buildTarget(finalPath);
			const nav: Navigation = {
				from: fromTarget,
				to: toTarget,
				type: "popstate",
				willUnload: false,
				cancel: () => {},
			};
			fireBeforeNavigate(nav);

			this.lastNavType = "popstate";
			this.isPush = false;
			this.suppressScroll = false;
			this.currentRoute = finalPath;
		});

		// Full-page unload — fire beforeNavigate with willUnload=true so
		// listeners can warn-on-leave (return value ignored; cancellation here
		// requires `beforeunload`, not in scope).
		window.addEventListener("beforeunload", () => {
			// beforeunload can be skipped on mobile page-discard; add a
			// visibilitychange persist if restore-after-reload proves flaky there.
			saveScroll();
			savePageSnapshot();
			try {
				sessionStorage.setItem(SCROLL_KEY, JSON.stringify(scrollPositions));
			} catch {
				// sessionStorage unavailable (private mode / quota) — skip persistence.
			}
			try {
				// Separate try: a non-JSON-serializable snapshot must not kill scroll persistence.
				sessionStorage.setItem(SNAPSHOT_KEY, JSON.stringify(pageSnapshots));
			} catch {
				// sessionStorage unavailable or snapshot not serializable — skip persistence.
			}
			const fromTarget = buildTarget(this.currentRoute);
			const nav: Navigation = {
				from: fromTarget,
				to: null,
				type: "link",
				willUnload: true,
				cancel: () => {},
			};
			fireBeforeNavigate(nav);
		});
	}
})();
