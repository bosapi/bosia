import type { RequestEvent } from "bosia";
import { SEO } from "../../features/seo/config";
import { appPath, siteUrl } from "../../features/seo/url";

export function GET({ request }: RequestEvent) {
	// block everything outside production so staging never gets indexed
	const isProd = process.env.NODE_ENV === "production";
	const body = isProd
		? [
				"User-agent: *",
				...SEO.privatePrefixes.map((p) => `Disallow: ${appPath(p)}`),
				`Allow: ${appPath("/")}`,
				"",
				`Sitemap: ${siteUrl(request, "/sitemap.xml")}`,
			].join("\n")
		: "User-agent: *\nDisallow: /";

	return new Response(body, {
		headers: { "content-type": "text/plain; charset=utf-8" },
	});
}
