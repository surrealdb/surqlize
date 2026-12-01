/**
 * Tests of the pure parts of `bun run package-ref`: the names a package ref may have, its
 * arguments, and the check of the manifest it packs. The ref itself is made from a clean clone,
 * which takes an install and a build.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	isRefName,
	manifestProblems,
	parseArgs,
	refManifest,
	refNames,
} from "../../../scripts/package-ref.ts";

const root = resolve(import.meta.dir, "../../..");
const commit = "a30e44c5f2d1b0e9c8a7f6e5d4c3b2a1f0e9d8c7";

describe("a package ref is named by its version", () => {
	test("a released alpha by its version, a commit not yet released by twelve hex digits too", () => {
		expect(refNames("1.0.0-alpha.1", commit)).toEqual({
			released: "surqlize-1.0.0-alpha.1",
			unreleased: "surqlize-1.0.0-alpha.1-a30e44c5f2d1",
		});
	});

	test("only those two names are taken", () => {
		expect(isRefName("surqlize-1.0.0-alpha.1", "1.0.0-alpha.1", commit)).toBe(
			true,
		);
		expect(
			isRefName("surqlize-1.0.0-alpha.1-a30e44c5f2d1", "1.0.0-alpha.1", commit),
		).toBe(true);
		expect(isRefName("surqlize-1.0.0-alpha.0", "1.0.0-alpha.1", commit)).toBe(
			false,
		);
		expect(
			isRefName("surqlize-1.0.0-alpha.1-a30e44c5", "1.0.0-alpha.1", commit),
		).toBe(false);
		expect(isRefName("v1.0.0-alpha.1", "1.0.0-alpha.1", commit)).toBe(false);
		expect(isRefName("surrealdb-1.0.0-alpha.1", "1.0.0-alpha.1", commit)).toBe(
			false,
		);
		expect(isRefName("surqlize-1.0.0-alpha.1", "1.0.0-alpha.1", "HEAD")).toBe(
			false,
		);
	});
});

describe("its arguments are a commit and an optional tag", () => {
	test("a commit, with or without a tag on either side", () => {
		expect(parseArgs(["HEAD"])).toEqual({ ref: "HEAD", tag: undefined });
		expect(parseArgs(["HEAD", "--tag", "surqlize-1.0.0-alpha.1"])).toEqual({
			ref: "HEAD",
			tag: "surqlize-1.0.0-alpha.1",
		});
		expect(parseArgs(["--tag", "surqlize-1.0.0-alpha.1", "HEAD"])).toEqual({
			ref: "HEAD",
			tag: "surqlize-1.0.0-alpha.1",
		});
	});

	test("no commit, two commits, or a tag with no name is refused", () => {
		expect(parseArgs([])).toBeUndefined();
		expect(parseArgs(["HEAD", "main"])).toBeUndefined();
		expect(parseArgs(["HEAD", "--tag"])).toBeUndefined();
		expect(parseArgs(["--tag", "--push", "HEAD"])).toBeUndefined();
		expect(parseArgs(["HEAD", "--push"])).toBeUndefined();
	});
});

describe("the manifest of a package ref installs with no build", () => {
	test("a script of any kind is refused, by name", () => {
		expect(manifestProblems({ scripts: { prepare: "tsup" } })).toEqual([
			"scripts.prepare is kept",
		]);
		expect(
			manifestProblems({
				scripts: { postinstall: "node x.js", test: "bun test" },
			}),
		).toEqual(["scripts.postinstall is kept", "scripts.test is kept"]);
	});

	test("development dependencies are refused", () => {
		expect(manifestProblems({ devDependencies: { tsup: "^8.5.1" } })).toEqual([
			"devDependencies are kept",
		]);
	});

	test("a dependency that does not resolve from npm is refused", () => {
		expect(
			manifestProblems({
				dependencies: { local: "workspace:^", ok: "^1.0.0" },
				peerDependencies: { there: "file:../there" },
				optionalDependencies: { here: "../here" },
			}),
		).toEqual([
			"dependencies.local is workspace:^, not from npm",
			"peerDependencies.there is file:../there, not from npm",
			"optionalDependencies.here is ../here, not from npm",
		]);
	});

	test("surqlize's own manifest is refused as it is, and taken once its scripts and development dependencies are gone", () => {
		const manifest = JSON.parse(
			readFileSync(resolve(root, "package.json"), "utf8"),
		);
		expect(manifestProblems(manifest)).toContain("scripts.prepare is kept");
		expect(manifestProblems(manifest)).toContain("devDependencies are kept");
		const packed = refManifest(manifest);
		expect(manifestProblems(packed)).toEqual([]);
		expect(packed).not.toHaveProperty("scripts");
		expect(packed).not.toHaveProperty("devDependencies");
		expect(packed).toHaveProperty(
			"peerDependencies",
			manifest.peerDependencies,
		);
		expect(packed).toHaveProperty("exports", manifest.exports);
		expect(packed).toHaveProperty("bin", manifest.bin);
	});
});
