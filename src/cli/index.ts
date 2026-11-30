import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Redacted, Schedule } from "effect";
import {
	type Capability,
	Database,
	isHttpUrl,
	isWebSocketUrl,
	Namespace,
	SurrealAuthenticationError,
} from "surrealdb";
import { SurrealClient } from "surrealdb/promise";
import { applied, migrate, plan, rollback } from "../migrator";
import { assertRollbackable } from "../migrator/migrate";
import { availableEnvironments, type CliConfig, loadConfig } from "./config";
import { fail, info, printStatements, style, success, warn } from "./output";
import { type Definition, loadDefinitions } from "./schema";

const USAGE = `
${style.bold("surqlize")} — schema migrations for SurrealDB

${style.bold("Usage")}
  surqlize <command> [options]

${style.bold("Commands")}
  init        Create a schema file and a config file
  plan        Show what would change, without changing it
  migrate     Apply the schema to the database
  status      List the migrations that have been applied
  rollback    Undo the most recent migration
  validate    Load the schema and report what it declares, without connecting
  config      Show the settings in force, and the environments available

${style.bold("Options")}
  -u, --url <url>              SurrealDB address
  -n, --namespace <name>       Namespace
  -d, --database <name>        Database
  -U, --username <name>        Username
  -p, --password <pass>        Password
  -s, --schema <path>          Path to the schema module
  -e, --env <name>             Use a named environment from the config file
      --remove-missing         Drop tables and fields the schema no longer declares
      --yes                    Do not ask for confirmation
  -h, --help                   Show this message

Settings are read from surqlize.config.ts, then SURREAL_* environment
variables, then these flags.
`.trim();

const OPTIONS = {
	url: { type: "string", short: "u" },
	namespace: { type: "string", short: "n" },
	database: { type: "string", short: "d" },
	username: { type: "string", short: "U" },
	password: { type: "string", short: "p" },
	schema: { type: "string", short: "s" },
	env: { type: "string", short: "e" },
	level: { type: "string" },
	output: { type: "string", short: "o" },
	stdout: { type: "boolean" },
	"remove-missing": { type: "boolean" },
	yes: { type: "boolean" },
	help: { type: "boolean", short: "h" },
} as const;

/**
 * Run the CLI.
 *
 * @param argv - Arguments after the executable and script name
 * @returns The process exit code
 */
export async function run(
	argv: string[] = process.argv.slice(2),
): Promise<number> {
	let parsed: {
		values: Record<string, string | boolean | undefined>;
		positionals: string[];
	};

	try {
		parsed = parseArgs({
			args: argv,
			options: OPTIONS,
			allowPositionals: true,
		});
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
		return 1;
	}

	const command = parsed.positionals[0];
	const flags = parsed.values;

	if (flags.help || !command) {
		info(USAGE);
		// Asking for help is a successful invocation; being given nothing is not.
		return flags.help ? 0 : 1;
	}

	try {
		return await dispatch(command, flags);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

/** Route a command to its handler. */
async function dispatch(
	command: string,
	flags: Record<string, string | boolean | undefined>,
): Promise<number> {
	const overrides = {
		url: flags.url as string | undefined,
		namespace: flags.namespace as string | undefined,
		database: flags.database as string | undefined,
		username: flags.username as string | undefined,
		password: flags.password as string | undefined,
		schema: flags.schema as string | undefined,
	};

	const environment = flags.env as string | undefined;

	const options = {
		removeMissing: flags["remove-missing"] === true,
		assumeYes: flags.yes === true,
	};

	switch (command) {
		case "init":
			return initCommand();
		case "config":
			return configCommand(
				await loadConfig(overrides, process.cwd(), environment),
				environment,
			);
		case "validate":
			return validateCommand(
				await loadConfig(overrides, process.cwd(), environment),
			);
		case "plan":
		case "diff":
			return planCommand(
				await loadConfig(overrides, process.cwd(), environment),
				options,
			);
		case "migrate":
			return migrateCommand(
				await loadConfig(overrides, process.cwd(), environment),
				options,
			);
		case "status":
			return statusCommand(
				await loadConfig(overrides, process.cwd(), environment),
			);
		case "rollback":
			return rollbackCommand(
				await loadConfig(overrides, process.cwd(), environment),
				options,
			);
		default:
			fail(`Unknown command: ${command}`);
			info(USAGE);
			return 1;
	}
}

/** How long to wait for a connection before giving up. */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * What an error says. A failed dial carries no message of its own, only the
 * socket's event as its cause, so that is read next, then the error's tag.
 */
function reasonOf(error: unknown): string {
	if (error instanceof Error && error.message) return error.message;
	if (typeof error !== "object" || error === null) return String(error);

	const cause = "cause" in error ? error.cause : undefined;
	if (
		typeof cause === "object" &&
		cause !== null &&
		"message" in cause &&
		typeof cause.message === "string" &&
		cause.message
	)
		return cause.message;

	return "_tag" in error ? String(error._tag) : String(error);
}

/**
 * Open a client at the configured address, signed in, making one attempt
 * within the deadline.
 *
 * The address is typed by its scheme, so a URL from configuration is checked
 * here. A WebSocket client would retry a refused connection on its own
 * schedule, which is right for a long-running app and wrong for a command: a
 * mistyped URL would hang with nothing on screen. `Schedule.recurs(0)` makes
 * one attempt. HTTP has no connection to retry.
 *
 * The credentials go to `connect` rather than to a `signin` after it, so the
 * session is authenticated as it is made and a refused sign-in rejects here.
 */
function open(config: CliConfig): Promise<Client> {
	const options = {
		timeout: CONNECT_TIMEOUT_MS,
		auth: () => ({
			username: config.username,
			password: Redacted.make(config.password),
		}),
	};
	const { url } = config;

	if (isWebSocketUrl(url))
		return SurrealClient.connect(url, {
			...options,
			reconnect: Schedule.recurs(0),
		});
	// An HTTP client has neither sessions, live queries nor interactive
	// transactions. The migrator sends only `query`, which it has, so the CLI
	// keeps taking an HTTP address.
	if (isHttpUrl(url)) return SurrealClient.connect(url, options);

	return Promise.reject(
		new Error("the address must start with ws://, wss://, http:// or https://"),
	);
}

/** A client the CLI opened: the type a WebSocket or an HTTP address gives. */
type Client =
	| SurrealClient<Capability.All>
	| SurrealClient<Capability.Endpoints | Capability.Transfer>;

/** The name of each definition, for reporting what a schema declares. */
function names(definitions: Definition[]): string[] {
	return definitions.map((definition) =>
		"tb" in definition ? definition.tb : definition.name,
	);
}

/**
 * Connect a client, signed in and pointed at the configured namespace and
 * database.
 *
 * The selection is made with `use` once connected, not in `connect`'s
 * options: over WebSocket the server defines the namespace and database a
 * `use` names, as 2.x's `use` did, while a selection given to `connect` must
 * already exist. A connect that fails or runs out of time has already released
 * what it opened, so there is nothing to close then.
 */
async function connect(config: CliConfig): Promise<Client> {
	const surreal = await open(config).catch((error: unknown) => {
		// A refused sign-in is the server's answer, not a failure to connect.
		if (error instanceof SurrealAuthenticationError) throw error;
		if (error instanceof DOMException && error.name === "TimeoutError")
			throw new Error(
				`Could not reach ${config.url} within ${CONNECT_TIMEOUT_MS / 1000}s.`,
				{ cause: error },
			);
		// The address goes in the message: the driver reports a refused
		// connection without saying where it was trying to reach.
		throw new Error(`Could not connect to ${config.url}: ${reasonOf(error)}`, {
			cause: error,
		});
	});

	try {
		await surreal.use({
			namespace: Namespace(config.namespace),
			database: Database(config.database),
		});
	} catch (error) {
		// An open socket keeps the process alive, so a failure that is
		// reported but not closed would hang instead of exiting.
		await surreal.close().catch(() => {});
		throw error;
	}

	return surreal;
}

/** Load the schema and connect, running `body` with both. */
async function withSchema<T>(
	config: CliConfig,
	body: (surreal: Client, definitions: Definition[]) => Promise<T>,
): Promise<T> {
	const definitions = await loadDefinitions(config.schema);
	const surreal = await connect(config);

	try {
		return await body(surreal, definitions);
	} finally {
		await surreal.close();
	}
}

async function initCommand(): Promise<number> {
	const files: [string, string][] = [
		["schema.ts", SCHEMA_TEMPLATE],
		["surqlize.config.ts", CONFIG_TEMPLATE],
	];

	for (const [name, contents] of files) {
		if (existsSync(name)) {
			warn(`${name} already exists — leaving it alone`);
			continue;
		}
		await writeFile(name, contents, "utf-8");
		success(`Created ${name}`);
	}

	info("");
	info(
		`Next: edit ${style.bold("schema.ts")}, then run ${style.bold("surqlize plan")}`,
	);
	return 0;
}

async function validateCommand(config: CliConfig): Promise<number> {
	const definitions = await loadDefinitions(config.schema);

	const tables = definitions.filter((d) => "tb" in d);
	const entities = definitions.filter((d) => "kind" in d);

	success(`${config.schema} is valid`);
	info(`  Tables and edges: ${names(tables).join(", ") || "none"}`);
	if (entities.length)
		info(`  Other definitions: ${names(entities).join(", ")}`);

	return 0;
}

/**
 * Report the settings in force and the environments available.
 *
 * Chiefly a way to check that `--env production` resolves to what you think it
 * does before running anything against it.
 */
async function configCommand(
	config: CliConfig,
	environment: string | undefined,
): Promise<number> {
	if (environment) success(`Environment: ${environment}`);

	for (const [key, value] of Object.entries(config)) {
		// Never print a password, even one that came from a checked-in file.
		info(`  ${key.padEnd(10)} ${key === "password" ? "********" : value}`);
	}

	const environments = await availableEnvironments();
	info(
		environments.length
			? `\n  Environments: ${environments.join(", ")}`
			: "\n  No environments defined",
	);

	return 0;
}

async function planCommand(
	config: CliConfig,
	options: { removeMissing: boolean },
): Promise<number> {
	return withSchema(config, async (surreal, definitions) => {
		const pending = await plan(surreal, definitions, options);

		if (!pending.hasChanges) {
			success("The database matches the schema — nothing to do");
			return 0;
		}

		info(style.bold(`${pending.changes.length} change(s):`));
		for (const change of pending.changes) {
			info(`  ${style.dim(change.kind)} ${change.target}`);
		}

		info("");
		info(style.bold("Statements:"));
		printStatements(pending.display);

		return 0;
	});
}

async function migrateCommand(
	config: CliConfig,
	options: { removeMissing: boolean; assumeYes: boolean },
): Promise<number> {
	return withSchema(config, async (surreal, definitions) => {
		const pending = await plan(surreal, definitions, options);

		if (!pending.hasChanges) {
			success("The database matches the schema — nothing to do");
			return 0;
		}

		info(style.bold("Statements to apply:"));
		printStatements(pending.display);
		info("");

		// Dropping things is the only destructive path, so it is the only one
		// that stops to ask.
		if (options.removeMissing && !options.assumeYes) {
			const destructive = pending.changes.filter((c) =>
				c.kind.endsWith("remove"),
			);

			if (destructive.length && !(await confirm(destructive.length))) {
				warn("Cancelled");
				return 1;
			}
		}

		const result = await migrate(surreal, definitions, options);
		success(`Applied ${result?.up.length ?? 0} statement(s)`);
		return 0;
	});
}

async function statusCommand(config: CliConfig): Promise<number> {
	const surreal = await connect(config);

	try {
		const history = await applied(surreal);

		if (!history.length) {
			info("No migrations have been applied");
			return 0;
		}

		info(style.bold(`${history.length} migration(s):`));
		for (const migration of history) {
			info(
				`  ${style.dim(migration.appliedAt)}  ${migration.up.length} statement(s)  ${style.dim(migration.checksum)}`,
			);
		}

		return 0;
	} finally {
		await surreal.close();
	}
}

async function rollbackCommand(
	config: CliConfig,
	options: { assumeYes: boolean },
): Promise<number> {
	const surreal = await connect(config);

	try {
		const history = await applied(surreal);
		const last = history.at(-1);

		if (!last) {
			warn("No migrations to roll back");
			return 0;
		}

		// Refused here rather than after the prompt: there is nothing to confirm
		assertRollbackable(last);

		info(style.bold("Statements to apply:"));
		printStatements(last.down);
		info("");

		if (!options.assumeYes && !(await confirm(last.down.length))) {
			warn("Cancelled");
			return 1;
		}

		await rollback(surreal);
		success("Rolled back");
		return 0;
	} finally {
		await surreal.close();
	}
}

/** Ask before doing something that removes data. */
async function confirm(count: number): Promise<boolean> {
	if (!process.stdin.isTTY) {
		fail("Refusing to continue without a terminal to confirm on. Pass --yes.");
		return false;
	}

	process.stdout.write(
		`${style.yellow("!")} ${count} statement(s) will remove things. Continue? [y/N] `,
	);

	const answer = await new Promise<string>((resolve) => {
		process.stdin.once("data", (data) => resolve(data.toString().trim()));
	});

	return /^y(es)?$/i.test(answer);
}

// Both templates open with a comment on purpose. `.ts` is claimed by both
// TypeScript and Qt Linguist, and shared-mime-info only recognises TypeScript by
// magic at offset 0 — `/*`, `//`, `class` or `function`. Without one of those the
// glob decides, and TypeScript's carries weight 40 against Linguist's 50, so a
// file leading with `import` gets a Linguist icon in a file manager.
const SCHEMA_TEMPLATE = `/**
 * Your database schema.
 *
 * Every table and edge exported here is one Surqlize will manage. Run
 * \`surqlize plan\` to see what it would change, then \`surqlize migrate\` to apply it.
 */
import { expr, t, table } from "surqlize";

export const user = table("user", {
  name: t.string().assert("string::len($value) > 0"),
  email: t.string().assert("string::is_email($value)"),
  createdAt: t.date().default(expr("time::now()")).readonly(),
})
  .index("email_idx", { fields: ["email"], unique: true });
`;

const CONFIG_TEMPLATE = `/**
 * Where Surqlize connects, and which file describes the schema.
 *
 * Add an \`environments\` block to describe more than one deployment, then
 * select one with \`--env <name>\`.
 */
export default {
  schema: "./schema.ts",

  url: "ws://localhost:8000",
  namespace: "test",
  database: "test",
  username: "root",
  password: "root",
};
`;
