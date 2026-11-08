---
name: bosia-hooks
description: Bosia hooks.server.ts signature — handle({ event, resolve }) NOT SvelteKit's ({ request, cookies }). Cookies live on event.cookies, locals on event.locals. Covers sequence(), redirect/error from "bosia", typical session-resolver wiring.
triggers:
  - hooks.server.ts
  - hooks.server
  - handle hook
  - event.cookies
  - event.locals
  - sequence
  - session resolver hook
od:
  mode: convention
  category: framework
bosia:
  design: false
  requires:
    blocks: []
    themes: []
    components: []
    feats: []
  targets:
    routes:
      - "src/hooks.server.ts"
  stack: [elysia-routes]
---

# bosia-hooks

`src/hooks.server.ts` runs on every page and API request (static files are served before it; `event.params` is already filled). The ONLY correct signature is `{ event, resolve }` — NOT `{ request, cookies }`:

```ts
import { sequence, redirect, error, fail, type Handle } from "bosia";

export const handle: Handle = async ({ event, resolve }) => {
	// read/write event.cookies, set event.locals, short-circuit with redirect/error
	return resolve(event);
};
```

Import `redirect`/`error`/`fail`/`sequence`/`Handle` from `"bosia"`, never `"@sveltejs/kit"` (not installed).

## `event`

`{ request: Request, url: URL, locals: Record<string, any> & { nonce? }, params: Record<string, string>, route: { id: string | null }, cookies: Cookies, isDataRequest: boolean }`. `locals` is per-request scratch (write `event.locals.user`; loaders read it). `params` and `route` are already filled: `route.id` is the route folder with groups kept (`/(private)/dashboard/[id]`), `null` when nothing matched; components read the same id from `page.route.id` (`bosia/client`). `cookies` → [[bosia-cookies]].

`url` is ALWAYS the page URL — the same value whether the browser loaded the document or the client router fetched that page's loader data. `isDataRequest` distinguishes the two (bosia ≥ 0.9.5); never branch authorization on it.

## Route protection

```ts
import { redirect, type Handle } from "bosia";

const guard: Handle = async ({ event, resolve }) => {
	if (event.route.id?.startsWith("/(private)") && !event.locals.user) {
		throw redirect(303, "/login");
	}
	return resolve(event);
};
```

This hook IS the auth gate: signed-in pages live under `(private)`, and one `route.id` check covers page loads, client navs, form POSTs and API routes before `metadata()`/loaders run. Match on `route.id`, never `url.pathname` (groups aren't in the URL). NEVER gate in `+layout.server.ts` — `metadata()` and page code can start before it.

Prefer `throw redirect(303, …)` over `return Response.redirect(…)`: it is converted correctly for both request kinds and rebases `BASE_PATH` for you. A returned `Response.redirect` works too, but its `Location` ships verbatim — under a base path you write the prefix yourself, and only client navs check it: a `javascript:` or unparseable `Location` makes them a 500; a page load sends it as is. A redirect to the URL being loaded is fetched once more on a client nav (a rotated cookie may change the answer); a second self-redirect is a loop: a nav does a full page load, an `invalidate()` keeps the page, so NEVER redirect data requests to their own URL (an empty `Location` is one). Past 20 redirects in a row (`/a → /b → /a`), the last hop loads fully. Pass on the `event.request` you were given; a fabricated `Request` detaches the event from its per-request state.

## `sequence()` — compose hooks

```ts
import { sequence } from "bosia";
export const handle = sequence(authHandle, guardHandle); // each resolve calls the next
```

Access logs: NEVER `console.log` per request in a hook (a syscall per request on a piped stdout). Use the proxy's log or `accessLog()` from `bosia/plugins/access-log` in `bosia.config.ts`.

## ❌ Wrong

```ts
async ({ request, cookies }) => {}; // SvelteKit signature — event undefined
async ({ event, resolve, cookies }) => {}; // cookies isn't a top-level arg
return resolve(event.request); // resolve takes the event, not the request
```

## Session-resolver wiring

```ts
// src/features/auth/auth-handle.ts
import type { Handle } from "bosia";
export const authHandle: Handle = async ({ event, resolve }) => {
	const token = event.cookies.get("session");
	if (token) {
		const user = await resolveSession(token);
		if (user) {
			event.locals.user = user;
			event.locals.can = buildPermissions(user);
		}
	}
	return resolve(event);
};
```

Loaders then read `event.locals.user` / `event.locals.can`.

Related: [[bosia-cookies]] (`Secure` semantics), [[bosia-auth-flow]], [[bosia-clean-architecture]] (hooks call services, not the DB directly).
