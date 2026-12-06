import { base } from "bosia";
import { PUBLIC_STATIC_SITE_ORIGIN } from "$env";

// Fill this in for your site — it feeds /sitemap.xml, /robots.txt and /rss.xml.
export const SEO = {
	// canonical origin, e.g. "https://example.com"; set it in .env.production so a proxy or
	// preview host never leaks into the sitemap. Inlined at build (Workers can't read it later).
	// Empty (or loopback in production) falls back to the request origin.
	origin: PUBLIC_STATIC_SITE_ORIGIN.replace(/\/+$/, ""),
	title: "My Site",
	description: "What this site is about.",
	// every genuinely public route, app-relative ("/blog", not "/app/blog")
	publicPaths: ["/"],
	// route prefixes crawlers should skip, app-relative
	privatePrefixes: ["/api"],
	// static feed entries; map your posts here if you install the blog feature
	rssItems: [] as {
		title: string;
		link: string;
		description?: string;
		pubDate?: Date;
	}[],
};

// adds BASE_PATH unless the path already has it (older configs wrote `${base}/blog`).
// So with BASE_PATH=/blog an in-app route "/blog/x" is taken as already prefixed; write
// it as `${base}/blog/x` in that case.
export function appPath(path: string): string {
	if (!path.startsWith("/")) path = `/${path}`; // "blog" would glue onto the host
	if (!base || path.startsWith("//")) return path;
	return path === base || path.startsWith(`${base}/`) ? path : base + path;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]"]);

function isLoopback(origin: string): boolean {
	try {
		return LOOPBACK.has(new URL(origin).hostname);
	} catch {
		return false;
	}
}

let warned = false;

// absolute URL for an app path
export function siteUrl(request: Request, path: string): string {
	const isProd = process.env.NODE_ENV === "production";
	// a dev origin baked into a production build would list localhost to crawlers
	const unset = !SEO.origin || (isProd && isLoopback(SEO.origin));
	if (unset && isProd && !warned) {
		warned = true;
		console.warn(
			`seo: PUBLIC_STATIC_SITE_ORIGIN is "${SEO.origin}" — using the request host; set it in .env.production`,
		);
	}
	const origin = unset ? new URL(request.url).origin : SEO.origin;
	return origin + appPath(path);
}
