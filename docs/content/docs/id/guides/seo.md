---
title: Route SEO
description: Route /sitemap.xml, /robots.txt, dan /rss.xml siap pakai, dilayani dari satu file konfigurasi kecil.
---

Feature `seo` memasang tiga route untuk crawler — `/sitemap.xml`, `/robots.txt`, dan `/rss.xml` —
semuanya diberi data dari satu file konfigurasi yang kamu isi. Tanpa database, tanpa layanan
eksternal.

## Install

```bash
bun x bosia@latest feat seo
```

## Yang kamu dapat

| Path                                | Fungsi                                               |
| ----------------------------------- | ---------------------------------------------------- |
| `src/features/seo/config.ts`        | Satu objek konfigurasi: origin, path, entri feed     |
| `src/routes/sitemap.xml/+server.ts` | Sitemap dibangun dari `publicPaths`                  |
| `src/routes/robots.txt/+server.ts`  | Mengizinkan path publik, memblokir `privatePrefixes` |
| `src/routes/rss.xml/+server.ts`     | Feed RSS 2.0 dibangun dari `rssItems`                |

## Konfigurasi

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

Set `PUBLIC_STATIC_SITE_ORIGIN=https://example.com` di `.env.production` (atau pengaturan env
host-mu) dan biarkan kosong di `.env` untuk dev. Saat kosong, route memakai host request dan
server production mencatat peringatan — host proxy atau preview bisa masuk ke sitemap. Di luar
production
(`NODE_ENV !== "production"`), `robots.txt` melarang semuanya sehingga staging tidak pernah
terindeks.

Tulis path di `config.ts` relatif ke aplikasi (`/blog`; `${base}/blog` tetap jalan). Jika aplikasi
[dipasang di sub-path](/id/reference/deployment/#memasang-di-sub-path), route menambahkan
prefix-nya sendiri. Crawler hanya membaca `robots.txt` di akar host, jadi di sub-path salin
aturannya ke `robots.txt` situs akar.

## Mengisi feed RSS

`rssItems` adalah daftar statis `{ title, link, description?, pubDate? }`. Jika kamu memasang
[feature `blog`](/id/guides/blog/), petakan post-mu ke dalamnya di `config.ts` — atau ganti daftarnya
dengan panggilan `PostRepository` di `src/routes/rss.xml/+server.ts`.

## Meta tag itu terpisah

Route ini hanya mengurus keperluan crawler. `<title>`, deskripsi, Open Graph, dan Twitter card
per halaman berasal dari `metadata()` di file `+page.server.ts`-mu — lihat
[panduan server metadata](/id/guides/server-metadata/).
