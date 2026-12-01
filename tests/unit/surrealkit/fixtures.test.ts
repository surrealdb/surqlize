/**
 * The modules in `tests/fixtures/surrealkit` are what the installed
 * effect-surrealkit generates from the schema document beside them, so the
 * surrealkit tests run on the code a project on that release has. Moving
 * effect-surrealkit to a release that generates something else fails here,
 * with the command that regenerates the fixture.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(import.meta.dir, "..", "..", "..");
const cli = join(
	dirname(fileURLToPath(import.meta.resolve("effect-surrealkit/emitter"))),
	"cli.js",
);

const fixtures = [
	{ name: "example", document: "example.v2.json", store: "corpus" },
	{ name: "members", document: "members.v2.json", store: "members" },
] as const;

describe("the surrealkit fixtures", () => {
	for (const fixture of fixtures) {
		test(`${fixture.name} is what the installed effect-surrealkit generates`, () => {
			const dir = join(root, "tests", "fixtures", "surrealkit", fixture.name);
			const args = [
				"--input",
				relative(root, join(dir, fixture.document)),
				"--out",
				relative(root, dir),
				"--store",
				fixture.store,
			];
			const check = spawnSync(process.execPath, [cli, ...args, "--check"], {
				cwd: root,
				encoding: "utf8",
			});
			if (check.status !== 0)
				throw new Error(
					`${check.stderr.trim()}\nRegenerate it: bunx effect-surrealkit ${args.join(" ")}`,
				);
			expect(check.status).toBe(0);
		});
	}
});
