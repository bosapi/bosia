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

| Path                                | Fungsi                                                |
| ----------------------------------- | ----------------------------------------------------- |
| `src/features/seo/config.ts`        | Data situsmu: judul, path, entri feed                 |
| `src/features/seo/url.ts`           | Helper URL (origin, base); diganti saat install ulang |
| `src/routes/sitemap.xml/+server.ts` | Sitemap dibangun dari `publicPaths`                   |
| `src/routes/robots.txt/+server.ts`  | Mengizinkan path publik, memblokir `privatePrefixes`  |
| `src/routes/rss.xml/+server.ts`     | Feed RSS 2.0 dibangun dari `rssItems`                 |

## Konfigurasi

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

Set `PUBLIC_STATIC_SITE_ORIGIN=https://example.com` di `.env.production`, dan nilai dev seperti
`http://localhost:9000` di `.env`. Nilainya di-inline saat build, jadi set di tempat `bosia build`
berjalan (`.env.production`, shell, variabel build CI) — `vars` Workers datang terlambat. Instalasi juga
menambahkan namanya ke `.env.example` (bosia 1.2.18+), yang dibutuhkan clone baru untuk build — commit file itu.
`url.ts` hanya menyimpan scheme + host (path diabaikan dengan peringatan — pakai `BASE_PATH`). Saat
kosong, bukan URL, atau host dev (localhost, `lvh.me`, IP LAN) di production, route memakai host
request dan server mencatat peringatan. Dipasang sebelum docs 0.8.40? `PUBLIC_BASE_URL` lama tidak dibaca lagi — ganti namanya. Install ulang
mempertahankan `config.ts`-mu (hanya ditulis kalau belum ada); di file dari sebelum 0.8.40, hapus
field `baseUrl` dan `siteOrigin()` yang sudah tidak dipakai.
Di luar production
(`NODE_ENV !== "production"`), `robots.txt` melarang semuanya sehingga staging tidak pernah
terindeks.

Tulis path di `config.ts` relatif ke aplikasi (`/blog`; `${base}/blog` tetap jalan). Satu catatan: path
yang diawali base itu sendiri (route `/blog` di `BASE_PATH=/blog`) dianggap sudah ber-prefix, jadi
tulis sebagai `${base}/blog`. Jika aplikasi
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
