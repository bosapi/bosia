import { base } from "bosia";

// Fill this in for your site — it feeds /sitemap.xml, /robots.txt and /rss.xml.
export const SEO = {
	// canonical origin, e.g. "https://example.com"; set it in .env.production so a proxy or
	// preview host never leaks into the sitemap. Empty falls back to the request origin.
	origin: process.env.PUBLIC_STATIC_SITE_ORIGIN ?? "",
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

// adds BASE_PATH unless the path already has it (older configs wrote `${base}/blog`)
export function appPath(path: string): string {
	return base && path !== base && !path.startsWith(`${base}/`) ? base + path : path;
}

let warned = false;

// absolute URL for an app path
export function siteUrl(request: Request, path: string): string {
	if (!SEO.origin && process.env.NODE_ENV === "production" && !warned) {
		warned = true;
		console.warn("seo: PUBLIC_STATIC_SITE_ORIGIN is empty — URLs use the request host");
	}
	const origin = SEO.origin || new URL(request.url).origin;
	return origin + appPath(path);
}
