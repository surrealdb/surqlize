import { Effect } from "effect";
import type { QueryConnection } from "../query/request";
import type { EntityKind } from "../schema/ddl/entities";
import {
	type IntrospectFailure,
	type MigratorOrmError,
	migratorOrmError,
	type Send,
	sendThrough,
} from "./errors";

/** A table as the database currently has it, with its definitions verbatim. */
export interface CurrentTable {
	name: string;
	/** The `DEFINE TABLE` statement SurrealDB reports. */
	definition: string;
	/** Each field's `DEFINE FIELD` statement, keyed by field path. */
	fields: Record<string, string>;
	/** Each index's `DEFINE INDEX` statement, keyed by index name. */
	indexes: Record<string, string>;
	/** Each event's `DEFINE EVENT` statement, keyed by event name. */
	events: Record<string, string>;
}

/** The database's current schema, as statements rather than parsed structures. */
export interface CurrentSchema {
	tables: Record<string, CurrentTable>;
	/** Database-level definitions, keyed by kind and then by name. */
	entities: Record<EntityKind, Record<string, string>>;
}

/** The shape `INFO FOR DB` returns. */
interface DbInfo {
	tables?: Record<string, string>;
	analyzers?: Record<string, string>;
	params?: Record<string, string>;
	functions?: Record<string, string>;
	sequences?: Record<string, string>;
	accesses?: Record<string, string>;
	configs?: Record<string, string>;
}

/** Which `INFO FOR DB` key holds each kind of definition. */
const ENTITY_KEYS: Record<EntityKind, keyof DbInfo> = {
	analyzer: "analyzers",
	param: "params",
	function: "functions",
	sequence: "sequences",
	access: "accesses",
	config: "configs",
};

/** The keys of `INFO FOR DB` that are read. */
const DB_KEYS: readonly (keyof DbInfo)[] = [
	"tables",
	...Object.values(ENTITY_KEYS),
];

/** The shape `INFO FOR TABLE` returns. */
interface TableInfo {
	fields?: Record<string, string>;
	indexes?: Record<string, string>;
	events?: Record<string, string>;
}

/** The keys of `INFO FOR TABLE` that are read. */
const TABLE_KEYS: readonly (keyof TableInfo)[] = [
	"fields",
	"indexes",
	"events",
];

/**
 * The table migrations are recorded in. Excluded from introspection so it never
 * shows up as drift against a schema that does not declare it.
 */
export const MIGRATIONS_TABLE = "_migrations";

/**
 * Read the database's current schema.
 *
 * Definitions are kept as the statements SurrealDB reports rather than being
 * parsed into properties. Comparison happens through {@link canonicalise}, so
 * there is nothing to gain from taking them apart — and a parser would be one
 * more thing to keep in step with SurrealDB's output.
 *
 * @param surreal - A session already pointed at the target namespace and database
 * @returns Every table, with its fields, indexes and events
 */
export function introspect(surreal: QueryConnection): Promise<CurrentSchema> {
	return Effect.runPromise(introspectWith(sendThrough(surreal)));
}

/** Read the database's current schema, sending through `send`. */
export const introspectWith = (
	send: Send,
): Effect.Effect<CurrentSchema, IntrospectFailure> =>
	Effect.gen(function* () {
		const [dbAnswer] = yield* send("INFO FOR DB;");
		const dbInfo: DbInfo = yield* definitions(dbAnswer, "INFO FOR DB", DB_KEYS);
		const tableNames = Object.keys(dbInfo?.tables ?? {}).filter(
			(name) => name !== MIGRATIONS_TABLE,
		);

		const tables: Record<string, CurrentTable> = {};

		for (const name of tableNames) {
			const [tableAnswer] = yield* send(`INFO FOR TABLE ${name};`);
			const info: TableInfo = yield* definitions(
				tableAnswer,
				`INFO FOR TABLE ${name}`,
				TABLE_KEYS,
			);

			tables[name] = {
				name,
				definition: dbInfo?.tables?.[name] ?? "",
				fields: info?.fields ?? {},
				indexes: info?.indexes ?? {},
				events: info?.events ?? {},
			};
		}

		const entities = {} as CurrentSchema["entities"];
		for (const [kind, key] of Object.entries(ENTITY_KEYS)) {
			entities[kind as EntityKind] =
				(dbInfo?.[key] as Record<string, string>) ?? {};
		}

		return { tables, entities };
	});

/**
 * Read an `INFO FOR` answer: each of `keys` that holds an object maps names to
 * the statements that define them. Every other key is left out, such as a
 * count, or the `migrations` state that SurrealDB 4.0 reports for a table.
 */
const definitions = (
	answer: unknown,
	statement: string,
	keys: readonly string[],
): Effect.Effect<Record<string, Record<string, string>>, MigratorOrmError> =>
	Effect.gen(function* () {
		if (answer === undefined || answer === null) return {};
		if (typeof answer !== "object" || Array.isArray(answer)) {
			return yield* Effect.fail(
				migratorOrmError(`${statement} did not answer an object`),
			);
		}
		const read: Record<string, Record<string, string>> = {};
		for (const key of keys) {
			const value: unknown = (answer as Record<string, unknown>)[key];
			if (typeof value !== "object" || value === null || Array.isArray(value)) {
				continue;
			}
			read[key] = yield* statements(value, statement, key);
		}
		return read;
	});

/** The statements under one key of an `INFO FOR` answer, keyed by name. */
const statements = (
	value: object,
	statement: string,
	key: string,
): Effect.Effect<Record<string, string>, MigratorOrmError> => {
	const entries: Record<string, string> = {};
	for (const [name, definition] of Object.entries(value)) {
		if (typeof definition !== "string") {
			return Effect.fail(
				migratorOrmError(
					`${statement} answered a definition of ${key}.${name} that is not a statement`,
				),
			);
		}
		entries[name] = definition;
	}
	return Effect.succeed(entries);
};
