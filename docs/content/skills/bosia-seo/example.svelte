<!--
  Example: root +layout.svelte for a Bosia app (Komba-style).

  The layout `<svelte:head>` is SSR'd into the raw <head>, but it stays mounted
  across client nav and can't see page data. Share-critical meta
  (title/description/canonical/OG/Twitter/robots) therefore lives in each route's
  metadata() in +page.server.ts — see metadata.ts / +page.server.ts below.

  This layout holds ONLY browser/PWA chrome + JSON-LD.
-->

<script lang="ts">
	import "../app.css";
	import { base } from "bosia";
	import { SITE } from "$lib/seo/site.ts";
	import { jsonLd } from "$lib/seo/jsonld.ts";
	import type { Snippet } from "svelte";

	let { children }: { children: Snippet } = $props();

	const orgLd = jsonLd({
		"@context": "https://schema.org",
		"@type": "Organization",
		name: SITE.name,
		url: `${SITE.origin}${base}`,
		logo: `${SITE.origin}${base}/logo-mark.svg`,
		description: SITE.description,
	});

	const siteLd = jsonLd({
		"@context": "https://schema.org",
		"@type": "WebSite",
		name: SITE.name,
		url: `${SITE.origin}${base}`,
		inLanguage: SITE.lang,
	});
</script>

<svelte:head>
	<meta name="application-name" content={SITE.name} />
	<meta name="apple-mobile-web-app-title" content={SITE.name} />
	<meta name="apple-mobile-web-app-capable" content="yes" />
	<meta name="format-detection" content="telephone=no" />
	<meta name="theme-color" content={SITE.themeColor} />

	<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
	<link rel="manifest" href="/site.webmanifest" />

	{@html `<script type="application/ld+json">${orgLd}</script>`}
	{@html `<script type="application/ld+json">${siteLd}</script>`}
</svelte:head>

<!--
  src/lib/seo/site.ts
  ───────────────────
  import { PUBLIC_STATIC_SITE_ORIGIN } from "$env";
  export const SITE = {
    name: "Komba",
    tagline: "Catatan ternak domba untuk peternakan menengah.",
    description: "Catat kelahiran, bobot, dan kesehatan domba dalam satu aplikasi.",
    locale: "id_ID",
    lang: "id",
    themeColor: "#F5F1E8",
    origin: toOrigin(PUBLIC_STATIC_SITE_ORIGIN), // toOrigin: see SKILL.md site.ts
    ogImage: "/og-image.png",
  } as const;

  src/routes/(public)/login/+page.server.ts
  ──────────────────────────────────────────
  import type { MetadataEvent } from "bosia";
  import { buildPageMeta } from "$lib/seo/metadata.ts";
  export function metadata({ url }: MetadataEvent) {
    return buildPageMeta({ title: "Masuk", description: "Masuk ke akun Komba.", path: url.pathname });
  }

  (buildPageMeta lives in metadata.ts — see SKILL.md R1.)
-->

<div class="mx-auto min-h-svh w-full max-w-[420px] bg-background text-foreground">
	{@render children()}
</div>
