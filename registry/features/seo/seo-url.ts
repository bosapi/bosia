import { base } from "bosia";
import { PUBLIC_STATIC_SITE_ORIGIN } from "$env";

// Helpers for the SEO routes. Your site data lives in config.ts; this file is
// replaced on re-install, so don't edit it.

const isProd = process.env.NODE_ENV === "production";

// scheme + host only: a path ("https://x.com/app") would double up with BASE_PATH
function toOrigin(value: string): string {
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" && url.protocol !== "http:") return "";
		if (url.pathname !== "/") {
			console.warn(`seo: PUBLIC_STATIC_SITE_ORIGIN path "${url.pathname}" ignored — use BASE_PATH`);
		}
		return url.origin;
	} catch {
		return "";
	}
}

// dev hosts a production sitemap must never list: loopback, *.localhost, lvh.me
// (previews) and private LAN addresses (phone testing)
function isDevHost(origin: string): boolean {
	const host = new URL(origin).hostname;
	return (
		["localhost", "0.0.0.0", "[::1]", "lvh.me"].includes(host) ||
		/\.(localhost|lvh\.me)$/.test(host) ||
		/^(127|10)(\.\d{1,3}){3}$/.test(host) ||
		/^192\.168(\.\d{1,3}){2}$/.test(host) ||
		/^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(host)
	);
}

// resolved once: the env value is inlined at build. Set it in .env.production so a
// proxy or preview host never leaks into the sitemap; empty or a dev host in production
// falls back to the request origin.
const parsed = toOrigin(PUBLIC_STATIC_SITE_ORIGIN);
const fixedOrigin = parsed && !(isProd && isDevHost(parsed)) ? parsed : "";
if (process.env.PUBLIC_BASE_URL && !parsed) {
	console.warn("seo: PUBLIC_BASE_URL is no longer read — rename it to PUBLIC_STATIC_SITE_ORIGIN");
}
if (isProd && !fixedOrigin) {
	// the raw value: a typo like "example.com" (no scheme) parses to ""
	console.warn(
		`seo: PUBLIC_STATIC_SITE_ORIGIN is "${PUBLIC_STATIC_SITE_ORIGIN}" — using the request host; set it to https://your-host in .env.production`,
	);
}

// adds BASE_PATH unless the path already has it (older configs wrote `${base}/blog`).
// So with BASE_PATH=/blog an in-app route "/blog/x" is taken as already prefixed; write
// it as `${base}/blog/x` in that case.
export function appPath(path: string): string {
	if (!path.startsWith("/")) path = `/${path}`; // "blog" would glue onto the host
	if (!base || path.startsWith("//")) return path;
	return path === base || path.startsWith(`${base}/`) ? path : base + path;
}

// absolute URL for an app path; links with a scheme (https:, mailto:, data:) pass through,
// and "//host/x" gets the origin's protocol
export function siteUrl(request: Request, path: string): string {
	if (/^[a-z][a-z\d+.-]*:/i.test(path)) return path;
	const origin = fixedOrigin || new URL(request.url).origin;
	if (path.startsWith("//")) return new URL(origin).protocol + path;
	return origin + appPath(path);
}

export function escapeXml(s: string): string {
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}
