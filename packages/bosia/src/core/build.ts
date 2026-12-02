import {
	writeFileSync,
	readFileSync,
	rmSync,
	mkdirSync,
	existsSync,
	readdirSync,
	unlinkSync,
	rmdirSync,
} from "fs";
import { basename, join, relative, resolve } from "path";
import type { RouteManifest } from "./types.ts";

import { scanRoutes, RouteConflictError } from "./scanner.ts";
import { analyseRoutes, RouteAnalyseError } from "./analyse.ts";
import { generateRoutesFile } from "./routeFile.ts";
import { generateRouteTypes, ensureRootDirs } from "./routeTypes.ts";
import { makeBosiaPlugin } from "./plugin.ts";
import { makeBosiaSvelteCompiler, svelteMapCache } from "./svelteCompiler.ts";
import { finalizeComponentCss } from "./componentCss.ts";
import { buildPreloadMap } from "./preloadMap.ts";
import {
	flagPostScanRoutes,
	type ScannedRoute,
	prerenderStaticRoutes,
	generateStaticSite,
	PrerenderEntriesError,
} from "./prerender.ts";
import { precompressDir } from "./precompress.ts";
import { loadEnv, classifyEnvVars } from "./env.ts";
import { generateEnvModules } from "./envCodegen.ts";
import { BOSIA_NODE_PATH, OUT_DIR, resolveBosiaBin, toPosix } from "./paths.ts";
import { currentBase } from "./appBase.ts";
import { finalizeTailwindCss, TW_TEMP_BASENAME } from "./twHash.ts";
import { loadBosiaConfig, loadPlugins } from "./config.ts";
import type { BuildContext, RuntimeTarget } from "./types/plugin.ts";
import { clientDefaultTitle, loadAppHtmlTemplate, writeAppHtmlSegments } from "./appHtml.ts";
import {
	generateArtifactsModule,
	generateWorkersRuntime,
	generateWranglerConfig,
} from "./workersCodegen.ts";
import { workersGuardReport } from "./workersGuard.ts";

// Resolved from this file's location inside the bosia package
const CORE_DIR = import.meta.dir;

// Runtime externals: never bundled into dist/hooks.server.js or dist/bosia.config.js
const BOSIA_RUNTIME_EXTERNALS = ["bosia", "bun", "svelte", "svelte/server"];

// ─── Entry Point ─────────────────────────────────────────

const isProduction = process.env.NODE_ENV === "production";

const buildStart = performance.now();
console.log("🏗️  Starting Bosia build...\n");

// 0. Load plugins from bosia.config.ts
const userPlugins = await loadPlugins(process.cwd());
if (userPlugins.length > 0) {
	console.log(`🔌 Plugins: ${userPlugins.map((p) => p.name).join(", ")}`);
}

const buildCtx: BuildContext = {
	mode: isProduction ? "production" : "development",
	cwd: process.cwd(),
};

// 0-bis. Runtime target: `bosia build --target=` (BOSIA_TARGET) beats bosia.config.
const target = (process.env.BOSIA_TARGET ||
	(await loadBosiaConfig()).target ||
	"bun") as RuntimeTarget;
if (target !== "bun" && target !== "workers") {
	console.error(`❌ Unknown target "${target}". Use "bun" or "workers".`);
	process.exit(1);
}
if (target !== "bun") console.log(`🎯 Target: ${target}`);
if (target === "workers") {
	const guard = workersGuardReport();
	if (guard) {
		console.error(`❌ ${guard}`);
		process.exit(1);
	}
}

for (const p of userPlugins) {
	if (p.build?.preBuild) {
		await p.build.preBuild(buildCtx);
	}
}

// 0a. Load .env files (before cleaning .bosia so loadEnv can set process.env early)
const envMode = isProduction ? "production" : "development";
const envVars = loadEnv(envMode);
const classifiedEnv = classifyEnvVars(envVars);

// 0b-pre. Dev fast path: when the dev watcher knows no route file changed
// (BOSIA_SKIP_ROUTE_SCAN=1), reuse the previous build's route manifest instead
// of re-walking src/routes. Read before the cleanup below deletes it. Missing
// or corrupt (e.g. the previous build failed before writing it) → real scan.
let cachedManifest: RouteManifest | null = null;
// Dev only: a production build must run the analyse step (prerender needs it).
if (process.env.BOSIA_SKIP_ROUTE_SCAN === "1" && process.env.BOSIA_DEV_BUILD === "1") {
	try {
		cachedManifest = JSON.parse(readFileSync(join(OUT_DIR, "route-manifest.json"), "utf-8"));
	} catch {}
}

// 0b. Clean generated output. Only OUT_DIR (this build's artifacts) and the
// codegen files inside .bosia/ that this build owns. A blanket wipe of .bosia/
// would clobber a concurrently-running `bosia dev` whose compiled server lives
// at .bosia/dev/ — the codegen files (routes*.ts, env.*.ts, types/) are the
// only things this build needs to clear to avoid stale entries on route renames.
// Windows won't delete a file another process holds open (a running `bosia
// start`, an editor, antivirus scanning fresh files); warn instead of silently
// building over stale output. rmSync is only a first try: on Windows, Bun 1.4.2
// threw ENOENT for an existing "./dist" (and with `force` hid it, deleting
// nothing). So resolve the path, check what's left, and finish entry by entry —
// a real failure then names the exact file.
function clearOutput(path: string): void {
	const abs = resolve(path);
	if (!existsSync(abs)) return;
	try {
		rmSync(abs, { recursive: true, maxRetries: 5, retryDelay: 100 });
	} catch {}
	if (!existsSync(abs)) return;
	try {
		removeTree(abs);
	} catch (err) {
		const e = err as NodeJS.ErrnoException;
		console.warn(
			`⚠️  Could not delete ${e.path ?? path} (${e.code ?? String(err)}) — stop whatever is using it and rebuild.`,
		);
	}
}
function removeTree(path: string): void {
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const child = join(path, entry.name);
		if (entry.isDirectory()) removeTree(child);
		else unlinkSync(child);
	}
	rmdirSync(path);
}
clearOutput(OUT_DIR);
// A Bun build must not ship a leftover Workers bundle from an earlier target.
if (target !== "workers" && existsSync(`${OUT_DIR}/worker`)) clearOutput(`${OUT_DIR}/worker`);
for (const p of [
	".bosia/routes.ts",
	".bosia/routes.client.ts",
	".bosia/env.server.ts",
	".bosia/env.client.ts",
	".bosia/artifacts.ts",
	".bosia/runtime.workers.ts",
	".bosia/types",
]) {
	clearOutput(p);
}

// 1. Scan routes (or reuse the cached manifest — see 0b-pre)
let manifest: RouteManifest;
try {
	manifest = cachedManifest ?? scanRoutes();
} catch (err) {
	if (!(err instanceof RouteConflictError)) throw err;
	console.error(`❌ ${err.message}`);
	process.exit(1);
}

// 1a. $env must exist before the analyse step bundles the route modules.
generateEnvModules(classifiedEnv);

// Collect Bun build plugins contributed by user plugins, per target.
const userClientBunPlugins = userPlugins.flatMap((p) => p.build?.bunPlugins?.("browser") ?? []);
const userServerBunPlugins = userPlugins.flatMap((p) => p.build?.bunPlugins?.("bun") ?? []);

// 1b. Start Tailwind CSS (async — runs concurrently with the analyse step and
// the client+server builds; it doesn't read the route manifest). Killed on any
// exit, so a failed build doesn't leave it writing into dist/client.
// Output goes to a temp name in dist/client; after the build we content-hash it
// and rename to bosia-tw-<hash>.css so it gets immutable caching and rebuilds
// bust browser caches only when the CSS actually changed. mkdir up front —
// Bun.build writes the same dir concurrently and mkdir is idempotent.
mkdirSync(join(OUT_DIR, "client"), { recursive: true });
const tailwindBin = resolveBosiaBin("tailwindcss");
const tailwindTempPath = join(OUT_DIR, "client", TW_TEMP_BASENAME);
const tailwindProc = Bun.spawn(
	[
		tailwindBin,
		"-i",
		"./src/app.css",
		"-o",
		tailwindTempPath,
		...(isProduction ? ["--minify"] : []),
	],
	{
		cwd: process.cwd(),
		env: { ...process.env, NODE_PATH: BOSIA_NODE_PATH },
		stderr: "pipe",
	},
);
const tailwindPromise = tailwindProc.exited;
process.on("exit", () => tailwindProc.kill());
// A signal's default action skips "exit" hooks; exit instead so Tailwind stops
// with us (`bosia dev` stops a running build with SIGTERM). Dev builds only: a
// full build's prerender has its own handler that stops its server first.
if (process.env.BOSIA_DEV_BUILD === "1")
	for (const sig of ["SIGINT", "SIGTERM"] as const)
		process.on(sig, () => process.exit(sig === "SIGINT" ? 130 : 143));

// 1c. Read prerender/ssr/actions/trailingSlash from the real route exports.
// Before postScan: a plugin sees the real flags and may change them. Routes it
// adds aren't analysed: flagPostScanRoutes() reads their source. A cached manifest
// already holds them: no route file changed since.
if (!cachedManifest) {
	try {
		await analyseRoutes(
			manifest,
			userServerBunPlugins,
			process.env.BOSIA_DEV_BUILD === "1",
			process.env.BOSIA_ANALYSE_FRESH === "1",
		);
	} catch (err) {
		if (!(err instanceof RouteAnalyseError)) throw err;
		console.error(err.message);
		process.exit(1);
	}
}
// After analyse (its own hook names the file): a route's top-level
// `db.connect()` can reject once its import has already returned. Dev warns,
// as analyse does; a build fails at the next check (before prerender, postBuild
// and the end), not mid-step, so prerender still stops its server.
let lateRejection = false;
function failOnLateRejection() {
	if (!lateRejection) return;
	console.error("\n❌ Build failed: an unhandled rejection (above).");
	process.exit(1);
}
process.on("unhandledRejection", (err) => {
	// Not attributed by stack: Bun's own fetch/socket errors carry no user frame.
	// What the build awaits still finished, so dev can go on (a local DB down).
	const msg = `Unhandled rejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
	if (process.env.BOSIA_DEV_BUILD === "1") return console.warn(`⚠️  ${msg}`);
	console.error(`❌ ${msg}`);
	lateRejection = true;
});

buildCtx.manifest = manifest;
console.log(
	`📂 Found ${manifest.pages.length} page route(s)${cachedManifest ? " (cached scan)" : ""}:`,
);
for (const r of manifest.pages) {
	console.log(`   ${r.pattern} → ${r.page}${r.pageServer ? " (server)" : ""}`);
}
if (manifest.apis.length > 0) {
	console.log(`📡 Found ${manifest.apis.length} API route(s):`);
	for (const r of manifest.apis) {
		console.log(`   ${r.pattern} → ${r.server}`);
	}
}

// 1d. Load & validate src/app.html template (required)
let appHtml: any;
try {
	appHtml = loadAppHtmlTemplate(process.cwd());
	console.log(
		"📄 Loaded src/app.html (favicon override: " + (appHtml.hasCustomFavicon ? "yes" : "no") + ")",
	);
} catch (err) {
	console.error(`❌ src/app.html validation failed:\n${(err as Error).message}`);
	process.exit(1);
}

const scannedRoutes = new Map<object, ScannedRoute>([
	...manifest.pages.map((r) => [r, { prerender: r.prerender, file: r.pageServer }] as const),
	...manifest.apis.map((r) => [r, { prerender: r.prerender, file: r.server }] as const),
]);
for (const p of userPlugins) {
	if (p.build?.postScan) {
		await p.build.postScan(manifest, buildCtx);
	}
}
flagPostScanRoutes(manifest, scannedRoutes, process.env.BOSIA_DEV_BUILD === "1");

// 2. Generate .bosia/routes.ts (single file replaces all old code generators).
// The client names a page with no title after app.html, as SSR does.
generateRoutesFile(manifest, clientDefaultTitle(appHtml));

// 2b. Generate .bosia/types/src/routes/**/$types.d.ts for IDE type inference
generateRouteTypes(manifest);

// 2c. Ensure tsconfig.json has rootDirs pointing at .bosia/types
ensureRootDirs();

// Separate plugin instances per build target ($env resolves differently)
const clientPlugin = makeBosiaPlugin("browser");
const serverPlugin = makeBosiaPlugin("bun");

// Build-time defines: inline PUBLIC_STATIC_* and STATIC_* vars
const staticDefines: Record<string, string> = {};
for (const [key, value] of Object.entries(classifiedEnv.publicStatic)) {
	staticDefines[`import.meta.env.${key}`] = JSON.stringify(value);
}
for (const [key, value] of Object.entries(classifiedEnv.privateStatic)) {
	staticDefines[`import.meta.env.${key}`] = JSON.stringify(value);
}

// 5. Build Tailwind + client + server bundles in parallel
console.log("\n📦 Building Tailwind + client + server...");
const clientPromise = Bun.build({
	entrypoints: [join(CORE_DIR, "client", "hydrate.ts")],
	outdir: `${OUT_DIR}/client`,
	target: "browser",
	conditions: ["svelte"],
	splitting: true,
	// Chunks are named after their source, which for routes is `+page` — and
	// Cloudflare's asset server answers a `+` in the path with a redirect.
	naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
	// Read below to map each route to the chunks it needs (see preloadMap.ts).
	metafile: true,
	minify: isProduction,
	sourcemap: isProduction ? "none" : "linked",
	define: {
		"process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"),
		...staticDefines,
	},
	plugins: [clientPlugin, ...userClientBunPlugins, makeBosiaSvelteCompiler("browser")],
});

const serverPromise = Bun.build({
	entrypoints: [join(CORE_DIR, "server.bun.ts")],
	outdir: `${OUT_DIR}/server`,
	target: "bun",
	conditions: ["svelte"],
	splitting: true,
	naming: { entry: "index.[ext]", chunk: "[name]-[hash].[ext]" },
	minify: isProduction,
	sourcemap: isProduction ? "none" : "linked",
	plugins: [serverPlugin, ...userServerBunPlugins, makeBosiaSvelteCompiler("bun")],
});

const [tailwindExitCode, clientResult, serverResult] = await Promise.all([
	tailwindPromise,
	clientPromise,
	serverPromise,
]);

if (tailwindExitCode !== 0) {
	const stderr = await new Response(tailwindProc.stderr).text();
	console.error("❌ Tailwind CSS build failed:\n" + stderr);
	process.exit(1);
}
const twFile = finalizeTailwindCss(tailwindTempPath);
console.log(`✅ Tailwind CSS built: ${OUT_DIR}/client/${twFile}`);

if (!clientResult.success) {
	console.error("❌ Client build failed:");
	for (const msg of clientResult.logs) console.error(msg);
	process.exit(1);
}

if (!serverResult.success) {
	console.error("❌ Server build failed:");
	for (const msg of serverResult.logs) console.error(msg);
	process.exit(1);
}

// Persist the per-file Svelte compile maps so the inspector's runtime stack
// resolver can chain bundle-map → svelte-map to land on original source. We
// cannot chain at bundle time because Bun's bundle maps reference intermediate
// JS positions that are mostly absent from Svelte's sparse compile map —
// post-build remapping nukes mappings. Instead we keep both maps separate and
// do a two-stage lookup with `bias` interpolation in the resolver.
if (!isProduction && svelteMapCache.size > 0) {
	const entries: Record<string, unknown> = {};
	for (const [k, v] of svelteMapCache) entries[k] = v;
	writeFileSync(`${OUT_DIR}/svelte-maps.json`, JSON.stringify(entries));
}

// 6. Collect output files for dist/manifest.json
const jsFiles: string[] = [];
const cssFiles: string[] = [];
// 0.6.19 hashed the entry filename; the old `f === "hydrate.js"` exact-match
// no longer hits, and the fallback `startsWith("hydrate")` picks the first
// hydrate-* chunk by array order — which can be a small leaf module (e.g.
// `src/lib/version.ts`) that sorts before the real entry. Use Bun's
// `output.kind === "entry-point"` instead so we pin the actual entry.
let clientEntry: string | null = null;
for (const output of clientResult.outputs) {
	const rel = toPosix(relative(`${OUT_DIR}/client`, output.path)); // URL path, not fs path
	if (output.path.endsWith(".js")) jsFiles.push(rel);
	if (output.path.endsWith(".css")) cssFiles.push(rel);
	if (output.kind === "entry-point" && output.path.endsWith(".js")) {
		clientEntry = rel;
	}
}

// Scoped component `<style>` blocks, harvested during the client compile and
// written as one stylesheet the head can link. Before this they rode inside the
// JS bundle, so every SSR'd page painted unstyled until hydration. Must land
// before the manifest write below: prerenderStaticRoutes() boots the built
// server, which reads manifest.json once at startup.
const componentCssFile = finalizeComponentCss(`${OUT_DIR}/client`);
if (componentCssFile) {
	cssFiles.push(componentCssFile);
	console.log(`✅ Component CSS built: ${OUT_DIR}/client/${componentCssFile}`);
}

// Entry is always "index.js" due to naming: { entry: "index.[ext]" }
const serverEntryOutput = serverResult.outputs.find((o) => o.path.endsWith("index.js"));
const serverEntry = serverEntryOutput ? basename(serverEntryOutput.path) : "index.js";

// 8. Write dist/manifest.json
mkdirSync(OUT_DIR, { recursive: true });
const entryFile =
	clientEntry ??
	jsFiles.find((f) => f === "hydrate.js") ??
	jsFiles.find((f) => f.startsWith("hydrate")) ??
	"hydrate.js";
const distManifest = {
	js: jsFiles,
	css: cssFiles,
	entry: entryFile,
	// Per-route modulepreload list, so a page's code downloads with the entry
	// instead of after it.
	preload: clientResult.metafile
		? buildPreloadMap(clientResult.metafile, manifest.pages, entryFile)
		: {},
	serverEntry,
	target,
	tw: twFile,
	// The CSS urls and the client route table are baked in with this prefix.
	// Stamped so the server can warn when it boots with a different one.
	basePath: currentBase(),
	// Names of PUBLIC_* runtime vars the page may expose to the browser. The
	// server is its own process, so it can't see which names loadEnv() declared.
	publicEnv: Object.keys(classifiedEnv.publicDynamic),
};
writeFileSync(`${OUT_DIR}/manifest.json`, JSON.stringify(distManifest, null, 2));
console.log(`✅ Client bundle: ${jsFiles.join(", ")}`);
console.log(`✅ Server entry:  ${OUT_DIR}/server/${serverEntry}`);

// 8b. Persist route manifest for runtime plugins (backend.after consumers like OpenAPI).
writeFileSync(`${OUT_DIR}/route-manifest.json`, JSON.stringify(manifest, null, 2));

// 8c. Persist parsed app.html segments so the production runtime doesn't need
// `src/app.html` in the image. Renderer reads `${OUT_DIR}/app-html.json` first,
// falls back to parsing `src/app.html` for dev.
writeAppHtmlSegments(appHtml);

// 8d. Bundle user `src/hooks.server.ts` and `bosia.config.{ts,js,mjs}` into
// `dist/` so production images can copy only `dist/` + `node_modules/` —
// `src/` is never required at runtime. The runtime (server.ts, config.ts)
// prefers these artifacts over the source files. npm packages stay external
// so they resolve against the app's node_modules at runtime.
await bundleRuntimeUserFiles(process.cwd());

// `bosia dev` builds for its own server only, which serves neither prerendered
// pages nor dist/static (server.ts reads both from disk in prod only). Skipping
// them saves booting a second server to crawl routes on every rebuild.
const devBuild = process.env.BOSIA_DEV_BUILD === "1";

// 9. Prerender static routes
failOnLateRejection();
if (!devBuild) {
	try {
		await prerenderStaticRoutes(manifest, target);
	} catch (err) {
		if (!(err instanceof PrerenderEntriesError)) throw err;
		console.error(err.message);
		process.exit(1);
	}
}

// 10. Generate static site output (HTML + client assets + public → dist/static/)
if (!devBuild) generateStaticSite(target);

// 10b. Precompress client assets + prerendered HTML (.br/.gz siblings) for the
// Bun server. Runs after the static mirror so dist/static — the Workers upload
// and static-host output — stays free of them; Workers' edge compresses itself.
// public/ is left raw: mostly already-compressed images, and it is the app's
// source dir. Precompress into dist/static and serve from there if that bites.
if (isProduction && target !== "workers") {
	const t0 = performance.now();
	const results = await Promise.all([
		precompressDir(join(OUT_DIR, "client")),
		precompressDir(join(OUT_DIR, "prerendered")),
	]);
	const files = results.reduce((n, r) => n + r.files, 0);
	const raw = results.reduce((n, r) => n + r.rawBytes, 0);
	const br = results.reduce((n, r) => n + r.brBytes, 0);
	console.log(
		`✅ Precompressed ${files} files: ${Math.round(raw / 1024)}KB → ${Math.round(br / 1024)}KB br (${Math.round(performance.now() - t0)}ms)`,
	);
}

// 11. Workers target: a second server bundle for Cloudflare. The Bun one above
// still exists — prerender just booted it to crawl static routes.
if (target === "workers") await buildWorker();

failOnLateRejection();
for (const p of userPlugins) {
	if (p.build?.postBuild) {
		await p.build.postBuild(buildCtx);
	}
}

failOnLateRejection();
console.log(`\n🎉 Build complete in ${Math.round(performance.now() - buildStart)}ms!`);
// The analyse and prerender steps import user route modules; an open DB pool or
// timer in one would otherwise keep the build running after it finished.
process.exit(0);

// ─── Helpers ─────────────────────────────────────────────

// Dev-only plugins in bosia.config.ts (the inspector) import svelte/compiler, which
// would put ~820KB of never-run code in the worker, 60% of the demo's bundle.
// Nothing compiles Svelte at runtime, so every export becomes a function that throws.
function stubSvelteCompiler(): import("bun").BunPlugin {
	return {
		name: "bosia-stub-svelte-compiler",
		setup(build) {
			build.onResolve({ filter: /^svelte\/compiler$/ }, () => ({
				path: "svelte/compiler",
				namespace: "bosia-stub",
			}));
			build.onLoad({ filter: /.*/, namespace: "bosia-stub" }, async () => {
				const names = Object.keys(await import("svelte/compiler"));
				const fail = `() => { throw new Error("The Svelte compiler isn't available on Cloudflare Workers"); }`;
				return {
					loader: "js",
					contents: names.map((n) => `export const ${n} = ${fail};`).join("\n"),
				};
			});
		},
	};
}

async function buildWorker(): Promise<void> {
	// The isolate has no filesystem: inline the artifacts and static-import the
	// user's hooks + config instead of reading them off disk at boot.
	generateArtifactsModule();
	generateWorkersRuntime();
	// target "node" would emit createRequire(import.meta.url), and import.meta.url
	// is undefined in workerd. Node builtins stay `node:` imports (nodejs_compat).
	const result = await Bun.build({
		entrypoints: [join(CORE_DIR, "server.workers.ts")],
		outdir: `${OUT_DIR}/worker`,
		target: "browser",
		format: "esm",
		conditions: ["workerd", "worker", "svelte"],
		naming: { entry: "index.[ext]" },
		minify: isProduction,
		external: ["node:*"],
		// BASE_PATH is baked in: the worker can't read .env, and the CSS, links and
		// route table were already built with this value (Next/SvelteKit do the same).
		define: {
			"process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"),
			"process.env.BASE_PATH": JSON.stringify(currentBase()),
		},
		plugins: [
			stubSvelteCompiler(),
			makeBosiaPlugin("bun", "workers"),
			...userServerBunPlugins,
			makeBosiaSvelteCompiler("bun"),
		],
	});
	if (!result.success) {
		console.error("❌ Worker build failed:");
		for (const msg of result.logs) console.error(msg);
		process.exit(1);
	}
	const kb = Math.round((result.outputs[0]?.size ?? 0) / 1024);
	console.log(`✅ Worker entry:  ${OUT_DIR}/worker/index.js (${kb}KB)`);
	if (generateWranglerConfig()) console.log("☁️  Wrote wrangler.jsonc");
}

async function readUserDependencyNames(cwd: string): Promise<string[]> {
	try {
		const pkg = (await Bun.file(join(cwd, "package.json")).json()) as {
			dependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
		};
		return Array.from(
			new Set([
				...Object.keys(pkg.dependencies ?? {}),
				...Object.keys(pkg.peerDependencies ?? {}),
				...Object.keys(pkg.optionalDependencies ?? {}),
			]),
		);
	} catch {
		return [];
	}
}

async function bundleRuntimeUserFiles(cwd: string): Promise<void> {
	const userDeps = await readUserDependencyNames(cwd);
	// Externalize every npm package + every subpath (e.g. `bosia/plugins/inspector`).
	// Bun.build's `external` accepts globs.
	const externalNames = Array.from(new Set([...BOSIA_RUNTIME_EXTERNALS, ...userDeps]));
	const external = externalNames.flatMap((n) => [n, `${n}/*`]);

	// 1) src/hooks.server.ts → dist/hooks.server.js
	const hooksSrc = join(cwd, "src", "hooks.server.ts");
	if (existsSync(hooksSrc)) {
		const result = await Bun.build({
			entrypoints: [hooksSrc],
			outdir: OUT_DIR,
			target: "bun",
			format: "esm",
			naming: { entry: "hooks.server.[ext]" },
			minify: isProduction,
			sourcemap: isProduction ? "none" : "linked",
			external,
		});
		if (!result.success) {
			console.error("❌ hooks.server bundle failed:");
			for (const msg of result.logs) console.error(msg);
			process.exit(1);
		}
		console.log("🪝 Bundled hooks.server → " + OUT_DIR + "/hooks.server.js");
	}

	// 2) bosia.config.{ts,js,mjs} → dist/bosia.config.js
	const configCandidates = ["bosia.config.ts", "bosia.config.js", "bosia.config.mjs"];
	const configSrc = configCandidates.map((n) => join(cwd, n)).find((p) => existsSync(p));
	if (configSrc) {
		const result = await Bun.build({
			entrypoints: [configSrc],
			outdir: OUT_DIR,
			target: "bun",
			format: "esm",
			naming: { entry: "bosia.config.[ext]" },
			minify: isProduction,
			sourcemap: isProduction ? "none" : "linked",
			external,
		});
		if (!result.success) {
			console.error("❌ bosia.config bundle failed:");
			for (const msg of result.logs) console.error(msg);
			process.exit(1);
		}
		console.log("⚙️  Bundled bosia.config → " + OUT_DIR + "/bosia.config.js");
	}
}
