import { sequence, redirect } from "bosia";
import type { Handle } from "bosia";

// Sets locals that every loader and API handler can read
const authHandle: Handle = async ({ event, resolve }) => {
	event.locals.requestTime = Date.now();
	event.locals.user = null; // replace with real session logic
	return resolve(event);
};

// Route protection. `event.url` is the page the visitor asked for whether the
// browser loaded it or the client router fetched its data, so one check covers
// both — see /guard-test.
const guardHandle: Handle = async ({ event, resolve }) => {
	if (event.url.pathname.startsWith("/guard-test/panel") && !event.locals.user) {
		throw redirect(303, "/guard-test/login");
	}
	return resolve(event);
};

// /redirect-test: data requests answered with a redirect the client router must
// survive. Page loads pass through, so each page still renders on a full load.
const redirectTestHandle: Handle = async ({ event, resolve }) => {
	const path = event.url.pathname;
	if (!event.isDataRequest || !path.startsWith("/redirect-test/")) return resolve(event);
	const to = (location: string, cookie?: string) =>
		new Response(null, {
			status: 302,
			headers: cookie ? { Location: location, "Set-Cookie": cookie } : { Location: location },
		});
	// A token rotation: the first request sets the cookie, the retry carries it.
	if (path === "/redirect-test/rotate" && !event.cookies.get("rotated"))
		return to(path, "rotated=1; Path=/; Max-Age=60");
	if (path === "/redirect-test/loop") return to(path);
	if (path === "/redirect-test/bad") return to("javascript:void(0)");
	if (path === "/redirect-test/empty") return to("");
	// Two pages redirecting to each other: no hop is a self-redirect.
	if (path === "/redirect-test/hop/a") return to("/redirect-test/hop/b");
	if (path === "/redirect-test/hop/b") return to("/redirect-test/hop/a");
	// A refresh that moves on: each step settles before the next redirect.
	const step = path.match(/^\/redirect-test\/step\/(\d+)$/);
	if (step && event.cookies.get("advance"))
		return to(`/redirect-test/step/${+step[1] + 1}`, "advance=; Path=/; Max-Age=0");
	return resolve(event);
};

// The access log comes from the accessLog() plugin in bosia.config.ts.
export const handle = sequence(authHandle, guardHandle, redirectTestHandle);
