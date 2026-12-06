import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendEnvLines, missingEnvLines } from "../src/cli/feat.ts";

describe("missingEnvLines", () => {
	test("skips keys .env already sets", () => {
		expect(missingEnvLines("SESSION_SECRET=x\n", [["SESSION_SECRET", "y"]])).toEqual([]);
	});

	test("adds a key that is only commented out", () => {
		const env = "# CACHE_KEYS=session,sid\n";
		expect(missingEnvLines(env, [["CACHE_KEYS", "session,bosia_session"]])).toEqual([
			"CACHE_KEYS=session,bosia_session",
		]);
	});

	test("KEY = v counts as set", () => {
		expect(missingEnvLines("SESSION_SECRET = b\n", [["SESSION_SECRET", "y"]])).toEqual([]);
	});

	test("a key that ends another key's name is not a match", () => {
		expect(missingEnvLines("MY_CACHE_KEYS=a\n", [["CACHE_KEYS", "b"]])).toEqual(["CACHE_KEYS=b"]);
	});
});

describe("appendEnvLines", () => {
	let dir = "";
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("writes defaults, not blanks, and creates a missing file", () => {
		dir = mkdtempSync(join(tmpdir(), "feat-env-"));
		const path = join(dir, ".env.example");
		expect(appendEnvLines(path, [["CACHE_KEYS", "session,bosia_session"]])).toEqual(["CACHE_KEYS"]);
		expect(readFileSync(path, "utf-8")).toBe("CACHE_KEYS=session,bosia_session\n");
	});

	test("adds a newline before appending and skips keys already set", () => {
		dir = mkdtempSync(join(tmpdir(), "feat-env-"));
		const path = join(dir, ".env");
		writeFileSync(path, "A=1");
		expect(
			appendEnvLines(path, [
				["A", "2"],
				["B", "3"],
			]),
		).toEqual(["B"]);
		expect(readFileSync(path, "utf-8")).toBe("A=1\nB=3\n");
	});
});
