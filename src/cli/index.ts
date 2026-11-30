import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
	Cause,
	Context,
	Data,
	Duration,
	Effect,
	Layer,
	Redacted,
	Schedule,
} from "effect";
import {
	Auth,
	Database,
	isHttpUrl,
	isWebSocketUrl,
	Namespace,
	Surreal,
	SurrealAuthenticationError,
} from "surrealdb";
import { Migrator } from "../migrator";
import { rollbackable } from "../migrator/migrate";
import { type CliConfig, listEnvironments, resolveConfig } from "./config";
import { fail, say, style } from "./output";
import { type Definition, readDefinitions } from "./schema";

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
export function run(argv: string[] = process.argv.slice(2)): Promise<number> {
	return Effect.runPromise(main(argv));
}

/**
 * The CLI, as an Effect program: it succeeds with the process exit code. A
 * failure of a command, or a defect, is reported as its message and exits 1.
 *
 * @param argv - Arguments after the executable and script name
 */
export const main = (argv: string[]): Effect.Effect<number> =>
	Effect.suspend(() => {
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
			return say
				.fail(error instanceof Error ? error.message : String(error))
				.pipe(Effect.as(1));
		}

		const command = parsed.positionals[0];
		const flags = parsed.values;

		if (flags.help || !command) {
			// Asking for help is a successful invocation; being given nothing is not.
			return say.info(USAGE).pipe(Effect.as(flags.help ? 0 : 1));
		}

		return dispatch(command, flags);
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.sync(() => {
				const error = Cause.squash(cause);
				fail(error instanceof Error ? error.message : String(error));
				return 1;
			}),
		),
	);

/** Route a command to its handler. */
function dispatch(
	command: string,
	flags: Record<string, string | boolean | undefined>,
): Effect.Effect<number, unknown> {
	const overrides = {
		url: flags.url as string | undefined,
		namespace: flags.namespace as string | undefined,
		database: flags.database as string | undefined,
		username: flags.username as string | undefined,
		password: flags.password as string | undefined,
		schema: flags.schema as string | undefined,
	};

	const environment = flags.env as string | undefined;
	const config = resolveConfig(overrides, process.cwd(), environment);

	const options = {
		removeMissing: flags["remove-missing"] === true,
		assumeYes: flags.yes === true,
	};

	switch (command) {
		case "init":
			return initCommand();
		case "config":
			return Effect.flatMap(config, (c) => configCommand(c, environment));
		case "validate":
			return Effect.flatMap(config, validateCommand);
		case "plan":
		case "diff":
			return Effect.flatMap(config, (c) => planCommand(c, options));
		case "migrate":
			return Effect.flatMap(config, (c) => migrateCommand(c, options));
		case "status":
			return Effect.flatMap(config, statusCommand);
		case "rollback":
			return Effect.flatMap(config, (c) => rollbackCommand(c, options));
		default:
			return Effect.gen(function* () {
				yield* say.fail(`Unknown command: ${command}`);
				yield* say.info(USAGE);
				return 1;
			});
	}
}

/** How long to wait for a connection before giving up. */
const CONNECT_TIMEOUT = Duration.seconds(10);

/** Why the CLI could not reach the database: what it prints. */
class ConnectError extends Data.TaggedError("ConnectError")<{
	readonly message: string;
	readonly cause: unknown;
}> {}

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
 * The client at the configured address, signed in, making one attempt.
 *
 * The address is typed by its scheme, so a URL from configuration is checked
 * here. A WebSocket client would retry a refused connection on its own
 * schedule, which is right for a long-running app and wrong for a command: a
 * mistyped URL would hang with nothing on screen. `Schedule.recurs(0)` makes
 * one attempt. HTTP has no connection to retry.
 *
 * The credentials are the session's `auth`, so the session is authenticated
 * as it is made and a refused sign-in fails the layer.
 */
function transport(config: CliConfig): Layer.Layer<Surreal, unknown> {
	const auth = Auth.provider(
		Effect.succeed({
			username: config.username,
			password: Redacted.make(config.password),
		}),
	);
	const { url } = config;

	if (isWebSocketUrl(url))
		return Surreal.layerWebSocket(url, {
			auth,
			reconnect: Schedule.recurs(0),
		});
	// An HTTP client has neither sessions, live queries nor interactive
	// transactions. The migrator sends only `query`, which it has, so the CLI
	// keeps taking an HTTP address.
	if (isHttpUrl(url)) return Surreal.layerHttp(url, { auth });

	return Layer.effect(
		Surreal,
		Effect.fail(
			new Error(
				"the address must start with ws://, wss://, http:// or https://",
			),
		),
	);
}

/**
 * The connection, as a scoped layer: the SDK's `Surreal` service, signed in
 * and pointed at the configured namespace and database, and closed when the
 * program it is provided to ends, however it ends.
 *
 * The selection is made with `use` once connected, not in the client's
 * configuration: over WebSocket the server defines the namespace and database
 * a `use` names, as 2.x's `use` did, while a selection given to the client
 * must already exist. A connection that fails or runs out of time has
 * released what it opened by the time the failure is reported.
 */
export function connection(config: CliConfig): Layer.Layer<Surreal, unknown> {
	return Layer.effect(
		Surreal,
		Effect.gen(function* () {
			const services = yield* Layer.build(transport(config)).pipe(
				Effect.timeoutOrElse({
					duration: CONNECT_TIMEOUT,
					orElse: () =>
						Effect.fail(
							new ConnectError({
								message: `Could not reach ${config.url} within ${Duration.toSeconds(CONNECT_TIMEOUT)}s.`,
								cause: undefined,
							}),
						),
				}),
				Effect.mapError((error) =>
					// A refused sign-in is the server's answer, not a failure to
					// connect, and a timeout already says where it was trying.
					error instanceof SurrealAuthenticationError ||
					error instanceof ConnectError
						? error
						: // The address goes in the message: the driver reports a
							// refused connection without saying where it was trying to reach.
							new ConnectError({
								message: `Could not connect to ${config.url}: ${reasonOf(error)}`,
								cause: error,
							}),
				),
			);
			const surreal = Context.get(services, Surreal);

			yield* surreal.use({
				namespace: Namespace(config.namespace),
				database: Database(config.database),
			});

			return surreal;
		}),
	);
}

/** The name of each definition, for reporting what a schema declares. */
function names(definitions: Definition[]): string[] {
	return definitions.map((definition) =>
		"tb" in definition ? definition.tb : definition.name,
	);
}

/** Load the schema, then connect, running `body` with the definitions. */
function withSchema<A, E>(
	config: CliConfig,
	body: (definitions: Definition[]) => Effect.Effect<A, E, Surreal>,
): Effect.Effect<A, unknown> {
	return readDefinitions(config.schema).pipe(
		Effect.flatMap((definitions) =>
			body(definitions).pipe(Effect.provide(connection(config))),
		),
	);
}

function initCommand(): Effect.Effect<number, unknown> {
	const files: [string, string][] = [
		["schema.ts", SCHEMA_TEMPLATE],
		["surqlize.config.ts", CONFIG_TEMPLATE],
	];

	return Effect.gen(function* () {
		for (const [name, contents] of files) {
			if (existsSync(name)) {
				yield* say.warn(`${name} already exists — leaving it alone`);
				continue;
			}
			yield* Effect.tryPromise({
				try: () => writeFile(name, contents, "utf-8"),
				catch: (error) => error,
			});
			yield* say.success(`Created ${name}`);
		}

		yield* say.info("");
		yield* say.info(
			`Next: edit ${style.bold("schema.ts")}, then run ${style.bold("surqlize plan")}`,
		);
		return 0;
	});
}

function validateCommand(config: CliConfig): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		const definitions = yield* readDefinitions(config.schema);

		const tables = definitions.filter((d) => "tb" in d);
		const entities = definitions.filter((d) => "kind" in d);

		yield* say.success(`${config.schema} is valid`);
		yield* say.info(
			`  Tables and edges: ${names(tables).join(", ") || "none"}`,
		);
		if (entities.length)
			yield* say.info(`  Other definitions: ${names(entities).join(", ")}`);

		return 0;
	});
}

/**
 * Report the settings in force and the environments available.
 *
 * Chiefly a way to check that `--env production` resolves to what you think it
 * does before running anything against it.
 */
function configCommand(
	config: CliConfig,
	environment: string | undefined,
): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		if (environment) yield* say.success(`Environment: ${environment}`);

		for (const [key, value] of Object.entries(config)) {
			// Never print a password, even one that came from a checked-in file.
			yield* say.info(
				`  ${key.padEnd(10)} ${key === "password" ? "********" : value}`,
			);
		}

		const environments = yield* listEnvironments();
		yield* say.info(
			environments.length
				? `\n  Environments: ${environments.join(", ")}`
				: "\n  No environments defined",
		);

		return 0;
	});
}

function planCommand(
	config: CliConfig,
	options: { removeMissing: boolean },
): Effect.Effect<number, unknown> {
	return withSchema(config, (definitions) =>
		Effect.gen(function* () {
			const pending = yield* Migrator.plan(definitions, options);

			if (!pending.hasChanges) {
				yield* say.success("The database matches the schema — nothing to do");
				return 0;
			}

			yield* say.info(style.bold(`${pending.changes.length} change(s):`));
			for (const change of pending.changes) {
				yield* say.info(`  ${style.dim(change.kind)} ${change.target}`);
			}

			yield* say.info("");
			yield* say.info(style.bold("Statements:"));
			yield* say.statements(pending.display);

			return 0;
		}),
	);
}

function migrateCommand(
	config: CliConfig,
	options: { removeMissing: boolean; assumeYes: boolean },
): Effect.Effect<number, unknown> {
	return withSchema(config, (definitions) =>
		Effect.gen(function* () {
			const pending = yield* Migrator.plan(definitions, options);

			if (!pending.hasChanges) {
				yield* say.success("The database matches the schema — nothing to do");
				return 0;
			}

			yield* say.info(style.bold("Statements to apply:"));
			yield* say.statements(pending.display);
			yield* say.info("");

			// Dropping things is the only destructive path, so it is the only one
			// that stops to ask.
			if (options.removeMissing && !options.assumeYes) {
				const destructive = pending.changes.filter((c) =>
					c.kind.endsWith("remove"),
				);

				if (destructive.length && !(yield* confirm(destructive.length))) {
					yield* say.warn("Cancelled");
					return 1;
				}
			}

			const result = yield* Migrator.migrate(definitions, options);
			yield* say.success(`Applied ${result?.up.length ?? 0} statement(s)`);
			return 0;
		}),
	);
}

function statusCommand(config: CliConfig): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		const history = yield* Migrator.applied();

		if (!history.length) {
			yield* say.info("No migrations have been applied");
			return 0;
		}

		yield* say.info(style.bold(`${history.length} migration(s):`));
		for (const migration of history) {
			yield* say.info(
				`  ${style.dim(migration.appliedAt)}  ${migration.up.length} statement(s)  ${style.dim(migration.checksum)}`,
			);
		}

		return 0;
	}).pipe(Effect.provide(connection(config)));
}

function rollbackCommand(
	config: CliConfig,
	options: { assumeYes: boolean },
): Effect.Effect<number, unknown> {
	return Effect.gen(function* () {
		const history = yield* Migrator.applied();
		const last = history.at(-1);

		if (!last) {
			yield* say.warn("No migrations to roll back");
			return 0;
		}

		// Refused here rather than after the prompt: there is nothing to confirm
		yield* rollbackable(last);

		yield* say.info(style.bold("Statements to apply:"));
		yield* say.statements(last.down);
		yield* say.info("");

		if (!options.assumeYes && !(yield* confirm(last.down.length))) {
			yield* say.warn("Cancelled");
			return 1;
		}

		yield* Migrator.rollback();
		yield* say.success("Rolled back");
		return 0;
	}).pipe(Effect.provide(connection(config)));
}

/** Ask before doing something that removes data. */
function confirm(count: number): Effect.Effect<boolean> {
	return Effect.gen(function* () {
		if (!process.stdin.isTTY) {
			yield* say.fail(
				"Refusing to continue without a terminal to confirm on. Pass --yes.",
			);
			return false;
		}

		yield* Effect.sync(() =>
			process.stdout.write(
				`${style.yellow("!")} ${count} statement(s) will remove things. Continue? [y/N] `,
			),
		);

		const answer = yield* Effect.callback<string>((resume) => {
			const listener = (data: Buffer) =>
				resume(Effect.succeed(data.toString().trim()));
			process.stdin.once("data", listener);
			return Effect.sync(() => {
				process.stdin.off("data", listener);
			});
		});

		return /^y(es)?$/i.test(answer);
	});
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
