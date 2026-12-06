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

| Path                                | Purpose                                            |
| ----------------------------------- | -------------------------------------------------- |
| `src/features/seo/config.ts`        | Your site data: title, paths, feed entries         |
| `src/features/seo/url.ts`           | URL helpers (origin, base); replaced on re-install |
| `src/routes/sitemap.xml/+server.ts` | Sitemap built from `publicPaths`                   |
| `src/routes/robots.txt/+server.ts`  | Allows public paths, blocks `privatePrefixes`      |
| `src/routes/rss.xml/+server.ts`     | RSS 2.0 feed built from `rssItems`                 |

## Configure

Edit `src/features/seo/config.ts`:

```ts
export const SEO = {
	title: "My Site",
	description: "What this site is about.",
	publicPaths: ["/", "/blog", "/contact"],
	privatePrefixes: ["/api", "/dashboard"],
	rssItems: [],
};
```

Set `PUBLIC_STATIC_SITE_ORIGIN=https://example.com` in `.env.production`, and a dev value such as
`http://localhost:9000` in `.env`. The value is inlined at build, so set it wherever `bosia build`
runs (`.env.production`, the shell, a CI build variable) — Workers `vars` come too late. The install also
adds the name to `.env.example` (bosia 1.2.18+), which a fresh clone needs to build — commit it.
`url.ts` keeps scheme + host only (a path is ignored with a warning — use `BASE_PATH`). When empty,
not a URL, or a dev host (localhost, `lvh.me`, LAN IP) in production, the routes use the request
host and the server logs a warning. Installed before docs 0.8.40? The old `PUBLIC_BASE_URL` is no longer read — rename it. Re-installing
keeps your `config.ts` (it is only written when missing); in one from before 0.8.40, delete the
unused `baseUrl` field and `siteOrigin()`.
Outside production
(`NODE_ENV !== "production"`), `robots.txt` disallows everything so staging never gets indexed.

Write paths in `config.ts` app-relative (`/blog`; `${base}/blog` still works). One catch: a path
that starts with the base itself (route `/blog` under `BASE_PATH=/blog`) reads as already prefixed,
so write it as `${base}/blog`. If the app is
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
