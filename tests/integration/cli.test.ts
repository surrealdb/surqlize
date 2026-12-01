import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Schedule, Schema } from "effect";
import { Database, isWebSocketUrl, Namespace } from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { rootCredentials } from "../helpers/db";
import { ENGINE_LACKS, serverDescribe } from "./setup";

/**
 * The `surqlize` binary, driven as a user drives it.
 *
 * Everything else tests the functions the CLI calls. These test the CLI: that
 * it parses its flags, exits non-zero when it should, and prints something a
 * person can act on. A subprocess is the only way to check an exit code, and
 * this is the one place it is the right tool.
 *
 * The binary has to be built first — `bun run build`. The suite says so rather
 * than failing obscurely if it is missing.
 */

const CLI = resolve(import.meta.dir, "../../dist/cli.js");
const URL_ = process.env.SURREAL_URL ?? "ws://localhost:8000";

/** The answer of `INFO FOR DB`, as far as these tests read it. */
const DbInfo = Schema.Tuple([
	Schema.Struct({ tables: Schema.Record(Schema.String, Schema.String) }),
]);

/** Result of running the CLI. */
interface Run {
	code: number;
	stdout: string;
	stderr: string;
	/** Both streams, for asserting on output without caring which it went to. */
	output: string;
}

let dir: string;
let namespace: string;

beforeAll(async () => {
	if (!existsSync(CLI)) {
		throw new Error(
			`${CLI} is missing. Run \`bun run build\` before the CLI suite.`,
		);
	}

	dir = await mkdtemp(join(tmpdir(), "surqlize-cli-"));
	namespace = `cli_${Date.now()}`;

	await writeFile(
		join(dir, "schema.ts"),
		`import { t, table } from "${resolve(import.meta.dir, "../../src")}";

export const user = table("user", {
  name: t.string(),
  email: t.string(),
});
`,
		"utf-8",
	);
});

/** Run `surqlize` with `args` in the temp directory. */
function sur(...args: string[]): Promise<Run> {
	return surIn("cli", ...args);
}

/** Run `surqlize` against the database `database` of the test namespace. */
async function surIn(database: string, ...args: string[]): Promise<Run> {
	const proc = Bun.spawn(["bun", CLI, ...args], {
		cwd: dir,
		env: {
			...process.env,
			SURREAL_URL: URL_,
			SURREAL_NAMESPACE: namespace,
			SURREAL_DATABASE: database,
		},
		stdout: "pipe",
		stderr: "pipe",
	});

	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	return { code, stdout, stderr, output: stdout + stderr };
}

describe("Reporting for itself", () => {
	test("prints usage and succeeds with --help", async () => {
		const run = await sur("--help");

		expect(run.code).toBe(0);
		expect(run.output).toContain("surqlize");
		expect(run.output).toContain("migrate");
	});

	test("is installed as surqlize", async () => {
		const pkg = JSON.parse(await readFile("package.json", "utf-8")) as {
			bin: Record<string, string>;
		};

		expect(Object.keys(pkg.bin)).toEqual(["surqlize"]);
	});

	test("prints usage with no arguments", async () => {
		expect((await sur()).output).toContain("migrate");
	});

	test("fails on an unknown command, naming it", async () => {
		const run = await sur("frobnicate");

		expect(run.code).not.toBe(0);
		expect(run.output).toContain("frobnicate");
	});
});

describe("Commands that need no database", () => {
	test("validate reports what the schema declares", async () => {
		const run = await sur("validate");

		expect(run.code).toBe(0);
		expect(run.output).toContain("user");
	});

	test("reports a missing schema file rather than crashing", async () => {
		const run = await sur("validate", "--schema", "./nope.ts");

		expect(run.code).not.toBe(0);
		expect(run.output).toContain("nope.ts");
	});
});

serverDescribe(ENGINE_LACKS.cli)("Typed permissions", () => {
	test("a plan after a migration finds nothing to do", async () => {
		await writeFile(
			join(dir, "guarded.ts"),
			`import { authenticatedAs, or, t, table, where } from "${resolve(import.meta.dir, "../../dist/index.js")}";

const user = table("user", { role: t.string() });
const { where: asUser } = authenticatedAs(user);

export const post = table("post", {
  owner: t.record("user"),
  secret: t.string().permissions({
    select: where((row, { auth }) => row.owner.eq(auth.id)),
    update: where((_row, { value }) => value.ne("forbidden")),
  }),
}).permissions({
  select: "full",
  update: asUser((row, { auth }) => or(row.owner.eq(auth.id), auth.role.eq("admin"))),
  delete: "none",
});
export { user };
`,
			"utf-8",
		);

		const planned = await surIn(
			"permissions",
			"plan",
			"--schema",
			"./guarded.ts",
		);
		expect(planned.output).toContain(
			"FOR update WHERE $this.owner = $auth.id OR $auth.role = 'admin'",
		);

		const applied = await surIn(
			"permissions",
			"migrate",
			"--schema",
			"./guarded.ts",
		);
		expect(applied.code).toBe(0);

		const again = await surIn(
			"permissions",
			"plan",
			"--schema",
			"./guarded.ts",
		);
		expect(again.code).toBe(0);
		expect(again.output).toContain("nothing to do");
	});
});

serverDescribe(ENGINE_LACKS.cli)("The migration lifecycle", () => {
	test("plan shows the statements without applying them", async () => {
		const run = await sur("plan");

		expect(run.code).toBe(0);
		expect(run.output).toContain("DEFINE TABLE user");
	});

	test("plan changes nothing, so a second plan says the same", async () => {
		const first = await sur("plan");
		const second = await sur("plan");

		expect(second.output).toContain("DEFINE TABLE user");
		expect(second.output).toBe(first.output);
	});

	test("migrate applies the schema", async () => {
		const run = await sur("migrate");

		expect(run.code).toBe(0);
		expect(run.output).toContain("user");
	});

	test("plan has nothing left to do afterwards", async () => {
		const run = await sur("plan");

		expect(run.code).toBe(0);
		expect(run.output).not.toContain("DEFINE TABLE user");
	});

	test("migrate is a no-op the second time", async () => {
		expect((await sur("migrate")).code).toBe(0);
	});

	test("status lists the applied migration", async () => {
		const run = await sur("status");

		expect(run.code).toBe(0);
		expect(run.output).toMatch(/\d{4}-\d{2}-\d{2}/);
	});

	test("rollback refuses without a terminal to confirm on", async () => {
		// Destructive, so it will not proceed on a guess
		const run = await sur("rollback");

		expect(run.code).toBe(1);
		expect(run.output).toContain("--yes");
	});

	test("rollback undoes the migration when told to proceed", async () => {
		expect((await sur("rollback", "--yes")).code).toBe(0);

		// The table is gone, so the schema has work to do again
		expect((await sur("plan")).output).toContain("DEFINE TABLE user");
	});

	test("rollback with no history succeeds and says so", async () => {
		const run = await sur("rollback", "--yes");

		expect(run.code).toBe(0);
		expect(run.output.toLowerCase()).toMatch(/nothing|no migration/);
	});

	test("gives up on an unreachable server instead of hanging", async () => {
		// The driver retries a WebSocket forever, which would leave a mistyped
		// URL hanging with nothing on screen
		const proc = Bun.spawn(["bun", CLI, "plan"], {
			cwd: dir,
			env: { ...process.env, SURREAL_URL: "ws://127.0.0.1:1" },
			stdout: "pipe",
			stderr: "pipe",
		});

		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(code).not.toBe(0);
		expect(stdout + stderr).toContain("127.0.0.1:1");
	}, 20_000);
});

serverDescribe(ENGINE_LACKS.cli)("Access keys", () => {
	const KEY = "cli-signing-key-9120";

	test("plan and migrate never print the key", async () => {
		await writeFile(
			join(dir, "keyed.ts"),
			`import { access } from "${resolve(import.meta.dir, "../../src")}";

export const jw = access("jw", { type: "JWT", key: "${KEY}" });
export const grants = access("grants", { type: "BEARER", for: "USER" });
`,
			"utf-8",
		);
		await writeFile(
			join(dir, "bearer.ts"),
			`import { access } from "${resolve(import.meta.dir, "../../src")}";

export const grants = access("grants", { type: "BEARER", for: "USER" });
`,
			"utf-8",
		);

		const planned = await surIn("keys", "plan", "--schema", "./keyed.ts");
		expect(planned.code).toBe(0);
		expect(planned.output).toContain("DEFINE ACCESS jw");
		expect(planned.output).not.toContain(KEY);

		const applied = await surIn("keys", "migrate", "--schema", "./keyed.ts");
		expect(applied.code).toBe(0);
		expect(applied.output).not.toContain(KEY);
	});

	test("a rollback of its removal is refused", async () => {
		// Dropping the access from the schema removes it from the database
		const removed = await surIn(
			"keys",
			"migrate",
			"--schema",
			"./bearer.ts",
			"--remove-missing",
			"--yes",
		);
		expect(removed.code).toBe(0);

		// The way back would recreate it under a key anyone could sign for
		const rolledBack = await surIn(
			"keys",
			"rollback",
			"--schema",
			"./bearer.ts",
			"--yes",
		);
		expect(rolledBack.code).toBe(1);
		expect(rolledBack.output).toContain("jw");
		expect(rolledBack.output).not.toContain("Statements to apply");
		expect(rolledBack.output).not.toContain(KEY);
	});
});

describe("init", () => {
	test("writes a schema that validates", async () => {
		const fresh = await mkdtemp(join(tmpdir(), "surqlize-init-"));

		const proc = Bun.spawn(["bun", CLI, "init"], {
			cwd: fresh,
			env: process.env,
			stdout: "pipe",
			stderr: "pipe",
		});
		await proc.exited;

		expect(existsSync(join(fresh, "schema.ts"))).toBe(true);

		// Both templates have to open with a comment. `.ts` is claimed by
		// TypeScript and by Qt Linguist, and TypeScript is only recognised by
		// magic at offset 0 — `/*`, `//`, `class` or `function`. Lead with
		// `import` instead and a file manager shows a Linguist icon.
		for (const name of ["schema.ts", "surqlize.config.ts"]) {
			const contents = await readFile(join(fresh, name), "utf-8");
			expect(
				contents.startsWith("/*"),
				`${name} must open with a comment`,
			).toBe(true);
		}

		await rm(fresh, { recursive: true, force: true });
	});
});

/**
 * `--env` against two servers.
 *
 * Asserting on printed configuration would pass even if the flag were wired to
 * nothing, so this stands up a second SurrealDB and checks that the migration
 * lands on that one and not the default. Two servers is the only way to tell
 * the difference between selecting an environment and merely reporting one.
 */
serverDescribe(ENGINE_LACKS.cli)("Named environments", () => {
	const SECOND_PORT = 18098;
	const second = `ws://127.0.0.1:${SECOND_PORT}`;

	let server: { kill: () => void } | undefined;
	let envDir: string;
	let envNamespace: string;

	beforeAll(async () => {
		server = Bun.spawn(
			[
				"surreal",
				"start",
				"--user",
				"root",
				"--pass",
				"root",
				"--bind",
				`127.0.0.1:${SECOND_PORT}`,
				"memory",
			],
			{ stdout: "ignore", stderr: "ignore" },
		);

		await waitForHealth(SECOND_PORT);

		envDir = await mkdtemp(join(tmpdir(), "surqlize-env-"));
		// The servers outlive a single run, so each run needs its own namespace
		// or the previous run's tables look like this one's.
		envNamespace = `envtest_${Date.now()}`;

		await writeFile(
			join(envDir, "schema.ts"),
			`import { t, table } from "${resolve(import.meta.dir, "../../src")}";

export const widget = table("widget", { name: t.string() });
`,
			"utf-8",
		);

		await writeFile(
			join(envDir, "surqlize.config.ts"),
			`export default {
  schema: "./schema.ts",
  url: "${URL_}",
  namespace: "${envNamespace}",
  database: "primary",
  environments: {
    secondary: { url: "${second}", database: "secondary" },
  },
};`,
			"utf-8",
		);
	});

	afterAll(async () => {
		server?.kill();
		await rm(envDir, { recursive: true, force: true });
	});

	/** Wait for a SurrealDB instance to answer on `port`. */
	async function waitForHealth(port: number): Promise<void> {
		for (let attempt = 0; attempt < 60; attempt++) {
			try {
				const response = await fetch(`http://127.0.0.1:${port}/health`);
				if (response.ok) return;
			} catch {
				// Not up yet
			}
			await Bun.sleep(150);
		}

		throw new Error(`SurrealDB did not start on port ${port}`);
	}

	/** Run `surqlize` in the environment fixture directory, with no SURREAL_* set. */
	async function run(...args: string[]): Promise<Run> {
		const env = { ...process.env };
		for (const key of Object.keys(env)) {
			if (key.startsWith("SURREAL_")) delete env[key];
		}

		const proc = Bun.spawn(["bun", CLI, ...args], {
			cwd: envDir,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});

		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		return { code, stdout, stderr, output: stdout + stderr };
	}

	/** Whether `url` has the widget table in `database`. */
	async function hasWidget(url: string, database: string): Promise<boolean> {
		if (!isWebSocketUrl(url)) {
			throw new Error(`Not a WebSocket address: ${url}`);
		}
		const surreal = await SurrealClient.connect(url, {
			auth: rootCredentials,
			// Never reconnect: a second server that went away is a failure here
			reconnect: Schedule.recurs(0),
		});
		try {
			// `use` creates a namespace and database the migration never reached, which a
			// namespace and database given to `connect` must already be.
			await surreal.use({
				namespace: Namespace(envNamespace),
				database: Database(database),
			});
			const [info] = await surreal.query("INFO FOR DB;", { decoder: DbInfo });
			return "widget" in info.tables;
		} finally {
			await surreal.close();
		}
	}

	test("config reports the environments the file defines", async () => {
		const listed = await run("config");

		expect(listed.code).toBe(0);
		expect(listed.output).toContain("secondary");
	});

	test("config resolves the named one, and never prints the password", async () => {
		const resolved = await run("config", "--env", "secondary");

		expect(resolved.output).toContain(second);
		expect(resolved.output).toContain("secondary");
		expect(resolved.output).toMatch(/password\s+\*+$/m);
		expect(resolved.output).not.toMatch(/password\s+root/);
	});

	test("an unknown environment is refused, listing the ones that exist", async () => {
		const bad = await run("config", "--env", "nope");

		expect(bad.code).toBe(1);
		expect(bad.output).toContain("secondary");
	});

	test("migrate lands on the named server, not the default", async () => {
		const applied = await run("migrate", "--env", "secondary");
		expect(applied.code).toBe(0);

		expect(await hasWidget(second, "secondary")).toBe(true);
		expect(await hasWidget(URL_, "primary")).toBe(false);
	});

	test("and without the flag it lands on the default", async () => {
		const applied = await run("migrate");
		expect(applied.code).toBe(0);

		expect(await hasWidget(URL_, "primary")).toBe(true);
	});
});
