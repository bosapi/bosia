// Cloudflare Workers entry. Same app as server.bun.ts, minus what an isolate
// doesn't have: no port to bind, no signals, no filesystem. User hooks and
// config arrive as static imports (workersCodegen.ts), static files are served
// by Workers Static Assets before the worker runs.

import { config, handle } from "bosia:workers-runtime";
import { twMerge } from "tailwind-merge";

import { currentBase } from "./appBase.ts";
import { setBosiaConfig } from "./config.ts";
import type { PlatformEnv } from "./hooks.ts";
import { disableCompression } from "./html.ts";
import { getPlatform, setPlatform, setWarmingUp } from "./platform.ts";
import { createApp } from "./server.ts";

setBosiaConfig(config);
disableCompression();
// tailwind-merge builds its class map on the first cn() call (~5ms). Pay it at
// isolate startup, which has its own CPU budget, not in the first request.
twMerge("");

const app = await createApp({ handle });

// The first request in an isolate paid ~5ms of V8 compiling the render path, on a
// 10ms CPU budget. Render the app root once now instead — startup CPU is budgeted apart.
// The page renders before fetch() resolves; its body is never read, since
// startup can't do stream I/O. Any failure only means less is warm, so it's
// swallowed, and console is muted so it doesn't look like a real request.
const quiet = { log: console.log, warn: console.warn, error: console.error };
console.log = console.warn = console.error = () => {};
setWarmingUp(true);
try {
	// Under BASE_PATH, `/` is outside the mount and would 404 before rendering.
	await app.fetchUnobserved(new Request(`http://localhost${currentBase() || "/"}`));
} catch {
	// best effort
} finally {
	setWarmingUp(false);
	Object.assign(console, quiet);
}

export default {
	fetch(request: Request, env: PlatformEnv): Response | Promise<Response> {
		// Bindings are one object per isolate — capture on the first request.
		if (!getPlatform()) setPlatform({ env });
		// No `server` passed, so nothing is ever upgraded and a Response always comes back.
		return app.fetch(request) as Promise<Response>;
	},
};
