// Fill this in for your site — it feeds /sitemap.xml, /robots.txt and /rss.xml.
// The site origin comes from PUBLIC_STATIC_SITE_ORIGIN (see ./url.ts).
export const SEO = {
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
