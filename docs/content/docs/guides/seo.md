---
title: SEO Routes
description: Ready-made /sitemap.xml, /robots.txt and /rss.xml routes served from one small config file.
---

The `seo` feature installs three crawler-facing routes — `/sitemap.xml`, `/robots.txt` and
`/rss.xml` — all fed by one config file you fill in. No database, no external services.

## Install

```bash
bun x bosia@latest feat seo
```

## What you get

| Path                                | Purpose                                        |
| ----------------------------------- | ---------------------------------------------- |
| `src/features/seo/config.ts`        | One config object: origin, paths, feed entries |
| `src/routes/sitemap.xml/+server.ts` | Sitemap built from `publicPaths`               |
| `src/routes/robots.txt/+server.ts`  | Allows public paths, blocks `privatePrefixes`  |
| `src/routes/rss.xml/+server.ts`     | RSS 2.0 feed built from `rssItems`             |

## Configure

Edit `src/features/seo/config.ts`:

```ts
export const SEO = {
	origin: process.env.PUBLIC_STATIC_SITE_ORIGIN ?? "",
	title: "My Site",
	description: "What this site is about.",
	publicPaths: ["/", "/blog", "/contact"],
	privatePrefixes: ["/api", "/dashboard"],
	rssItems: [],
};
```

Set `PUBLIC_STATIC_SITE_ORIGIN=https://example.com` in `.env.production` (or your host's env
settings) and leave it empty in `.env` for dev. When empty, the routes use the request host and a
production server logs a warning — a proxy or preview host would end up in the sitemap. Outside
production
(`NODE_ENV !== "production"`), `robots.txt` disallows everything so staging never gets indexed.

Write paths in `config.ts` app-relative (`/blog`; `${base}/blog` still works). If the app is
[mounted under a sub-path](/reference/deployment/#mounting-under-a-sub-path), the routes add the
prefix for you. Crawlers only read `robots.txt` at the host root, so under a sub-path copy its
rules into the root site's `robots.txt`.

## Feeding the RSS feed

`rssItems` is a static list of `{ title, link, description?, pubDate? }`. If you installed the
[`blog` feature](/guides/blog/), map your posts into it inside `config.ts` — or replace the list
with a `PostRepository` call in `src/routes/rss.xml/+server.ts`.

## Meta tags are separate

These routes cover crawler plumbing only. Per-page `<title>`, descriptions, Open Graph and
Twitter cards come from `metadata()` in your `+page.server.ts` files — see the
[server metadata guide](/guides/server-metadata/).
