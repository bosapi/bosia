---
title: CLI Reference
description: All bosia CLI commands — create, dev, build, start, test, add, feat.
---

## bosia create

Scaffold a new Bosia project.

```bash
bosia create [name] [--template <template>]
```

| Option       | Description                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `[name]`     | Project directory name. Use `.` or omit it to scaffold into the current folder (must be empty) |
| `--template` | Skip the picker: `default`, `demo`, `shop`, or `store`                                         |

**Templates:**

- **default** — Minimal starter with home page, about page, and one server loader
- **demo** — Full-featured example with blog, API routes, form actions, hooks, and catch-all routes
- **shop** — Online store starter on SQLite (auto-installs `auth`, `rbac`, `file-upload`, and `shop` features)
- **store** — Online store starter on Postgres + MinIO/S3 (same features as `shop`, production-shaped stack)

After scaffolding, `bun install` runs automatically (pass `--no-install` to skip it).

**Fast scaffolding (prebuilt templates).** Heavy templates like `shop` would normally fetch
150+ files from the registry one by one. Instead, `bosia create` downloads a single prebuilt,
version-locked archive published with each release and extracts it — no per-file fetches. The
archive is regenerated from the live registry on every publish, so it always matches the CLI
version you ran. If the download is unavailable (offline, or a release without the asset), it
transparently falls back to installing from the registry. `--local` always uses the registry.

## bosia dev

Start the development server with hot reload.

```bash
bosia dev
```

- Dev server runs at **http://localhost:9000**
- File changes trigger automatic browser reload via SSE
- Uses a proxy architecture: dev proxy on `:9000`, app server on `:9001`
- **Auto-restart on crash** — if the app process exits unexpectedly, it restarts automatically. After 3 rapid crashes within 5 seconds, it stops retrying and waits for a file change.

## bosia build

Build the project for production.

```bash
bosia build
```

This runs:

1. Route scanning and manifest generation
2. Environment variable module generation (`$env`)
3. Route analyse: imports each route server module to read `prerender`, `ssr`, `actions` and `trailingSlash` (top-level code runs; a throw, or a load still pending after 30s, fails the build)
4. Type generation (`$types.d.ts` files)
5. Client bundle (JavaScript + CSS via Tailwind)
6. Server entry bundle
7. Static prerendering (routes with `export const prerender = true`)

Output goes to `dist/`.

`--target=workers` also builds a Cloudflare Worker (`dist/worker/index.js`) and, if missing, a `wrangler.jsonc`. It overrides `target` in `bosia.config.ts`. See [Deployment › Cloudflare Workers](/reference/deployment/#cloudflare-workers).

## bosia start

Run the production server.

```bash
bosia start
```

Runs the built server from `dist/`. Requires `bosia build` to have been run first. For a Workers build it runs `wrangler dev` instead.

Refuses to start when something else already listens on `PORT` — it prints the offending pid and
exits non-zero, instead of quietly sharing the port and serving a mix of two builds. Set
`BOSIA_REUSE_PORT=1` if you really do want several processes on one port.

## bosia test

Run tests with `bun test`, framework-aware.

```bash
bosia test [args]
```

- Auto-loads `.env`, `.env.local`, `.env.test`, `.env.test.local` (later files override earlier; system env wins)
- Sets `BOSIA_ENV=test` and `NODE_ENV=test` (only if not already set)
- Forwards `NODE_PATH` so framework dependencies resolve in tests
- Passes all flags through to `bun test` (`--watch`, `--coverage`, `--bail`, `--timeout`, file/dir filters)
- Forwards Bun's exit code

Examples:

```bash
bosia test
bosia test --watch
bosia test --coverage
bosia test src/lib/foo.test.ts
```

Place test files anywhere Bun discovers them (default: `*.test.ts` / `*.test.tsx` / `*.spec.ts` / files inside `__tests__/`).

## bosia add

Install one or more UI components from the registry.

```bash
bun x bosia@latest add <component...> [-y] [--local]
```

- Accepts **multiple component names** in a single call — installs each (and its dependencies) in order
- Downloads component files to `src/lib/components/ui/<component>/`
- Supports **path-based names** — `bun x bosia@latest add shop/cart` installs to `src/lib/components/shop/cart/`
- Components without a path prefix default to `ui/` — `bun x bosia@latest add button` → `src/lib/components/ui/button/`
- If a component already exists, prompts to **replace** or **skip**
- `-y`, `--yes` — auto-confirm overwrites without prompting (for CI / scripts)
- Automatically installs component dependencies (other components it depends on)
- Installs required npm packages via `bun add`
- Registry hosted on GitHub: `bosapi/bosia/main/registry/components/`

Example:

```bash
bun x bosia@latest add button              # → src/lib/components/ui/button/
bun x bosia@latest add card                # → src/lib/components/ui/card/
bun x bosia@latest add button card input   # install multiple at once
bun x bosia@latest add -y button card      # auto-confirm overwrites
bun x bosia@latest add shop/cart           # → src/lib/components/shop/cart/
bun x bosia@latest add dashboard/widgets   # → src/lib/components/dashboard/widgets/
```

## bosia add list

List components and blocks recorded in `bosia.json`.

```bash
bosia add list
```

Reads the `bosia.json` install manifest at the project root and prints every component and block the CLI installed, with the install date.

## bosia feat

Scaffold a feature (routes + components + server files).

```bash
bosia feat <feature>
```

- Installs required UI components first via `bosia add`
- Copies feature files to the appropriate locations in your project
- Installs required npm packages
- Adds the feature's env vars to `.env`, and their names (no values) to `.env.example`
- Records the install in `bosia.json` at the project root (see [Install manifest](#install-manifest))
- Registry hosted on GitHub: `bosapi/bosia/main/registry/features/`

Example:

```bash
bosia feat login
```

## bosia feat list

List features recorded in `bosia.json`.

```bash
bosia feat list
```

Prints each installed feature with its install date and the option values that were chosen (e.g. `drizzle.dialect=sqlite`).

## Install manifest

Every `bosia feat`, `bosia add`, and `bosia add block` run writes an entry to **`bosia.json`** at the project root. The file is committed to git so the team and the CLI share a single source of truth about which features, components, and blocks are present.

```json
{
	"version": 1,
	"features": {
		"shop": {
			"installedAt": "2026-06-02T10:00:00.000Z",
			"options": {},
			"files": [{ "target": "src/routes/(public)/products/+page.svelte", "strategy": "write" }],
			"npmDeps": [],
			"deps": { "features": ["auth", "rbac", "file-upload"], "components": ["button"] }
		}
	},
	"components": {
		"ui/button": {
			"installedAt": "2026-06-02T10:00:00.000Z",
			"files": ["button.svelte", "index.ts"]
		}
	},
	"blocks": {}
}
```

The manifest is created lazily on the first install — projects scaffolded before `0.6.14` get a manifest on their next `feat` / `add` call.
