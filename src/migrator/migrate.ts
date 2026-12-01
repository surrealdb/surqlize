import { Clock, Effect } from "effect";
import { RecordId } from "surrealdb";
import type { QueryConnection } from "../query/request";
import type { DefinableSchema } from "../schema/ddl/define";
import type { DatabaseEntity } from "../schema/ddl/entities";
import { type Diff, type DiffOptions, diff } from "./diff";
import {
	attempt,
	IrreversibleMigrationError,
	type MigrateFailure,
	MigrationModifiedError,
	type MigratorOrmError,
	migratorOrmError,
	type RollbackFailure,
	type Send,
	sendThrough,
} from "./errors";
import { introspectWith, MIGRATIONS_TABLE } from "./introspect";
import { unrestorableAccess } from "./secrets";

/** A migration that has been applied, as recorded in the database. */
export interface AppliedMigration {
	/** When it ran, and what makes it unique: the record SurrealDB stored it as. */
	id: RecordId | string;
	appliedAt: string;
	/**
	 * The statements that were run, in the form `plan()` reports as `display`: a
	 * signing key is replaced by a placeholder, never recorded.
	 */
	up: string[];
	/** The statements that undo them. */
	down: string[];
	/** A digest of `up` as recorded, so a tampered history can be detected. */
	checksum: string;
}

/** What `plan()` worked out needs doing. */
export interface MigrationPlan extends Diff {
	/** Whether there is anything to apply. */
	hasChanges: boolean;
}

/**
 * Work out what a schema would change, without changing anything.
 *
 * @param surreal - A session pointed at the target namespace and database
 * @param schemas - The tables and edges the schema declares
 * @param options - How to treat undeclared tables and fields
 */
export function plan(
	surreal: QueryConnection,
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Promise<MigrationPlan> {
	return Effect.runPromise(planWith(sendThrough(surreal), schemas, options));
}

/**
 * Bring the database in line with the schema, recording what was done.
 *
 * Statements run in one query so SurrealDB applies them together — a failure
 * part-way leaves the earlier statements applied, which is why `plan()` exists
 * and why the CLI shows the plan before running it.
 *
 * @param surreal - A session pointed at the target namespace and database
 * @param schemas - The tables and edges the schema declares
 * @param options - How to treat undeclared tables and fields
 * @returns The migration that was recorded, or null when nothing needed doing
 */
export function migrate(
	surreal: QueryConnection,
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Promise<AppliedMigration | null> {
	return Effect.runPromise(migrateWith(sendThrough(surreal), schemas, options));
}

/**
 * Undo the most recent migration.
 *
 * Refuses when undoing it would restore an access method whose key the database
 * hid: the key cannot be recovered, and restoring the text the database reports
 * would set it to a value anyone can sign a token with.
 *
 * @param surreal - A session pointed at the target namespace and database
 * @returns The migration that was undone, or null when there is no history
 */
export function rollback(
	surreal: QueryConnection,
): Promise<AppliedMigration | null> {
	return Effect.runPromise(rollbackWith(sendThrough(surreal)));
}

/**
 * Every migration that has been applied, oldest first.
 *
 * @param surreal - A session pointed at the target namespace and database
 */
export function applied(surreal: QueryConnection): Promise<AppliedMigration[]> {
	return Effect.runPromise(appliedWith(sendThrough(surreal)));
}

/** {@link plan}, sending through `send`. */
export const planWith = (
	send: Send,
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Effect.Effect<MigrationPlan, MigrateFailure> =>
	Effect.gen(function* () {
		const current = yield* introspectWith(send);
		const result = yield* attempt(() => diff(schemas, current, options));

		return { ...result, hasChanges: result.up.length > 0 };
	});

/** {@link migrate}, sending through `send`. */
export const migrateWith = (
	send: Send,
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Effect.Effect<AppliedMigration | null, MigrateFailure> =>
	Effect.gen(function* () {
		const pending = yield* planWith(send, schemas, options);
		if (!pending.hasChanges) return null;

		yield* ensureMigrationsTable(send);
		yield* send(pending.up.join("\n"));

		return yield* record(send, pending);
	});

/** {@link rollback}, sending through `send`. */
export const rollbackWith = (
	send: Send,
): Effect.Effect<AppliedMigration | null, RollbackFailure> =>
	Effect.gen(function* () {
		const history = yield* appliedWith(send);
		const last = history.at(-1);
		if (!last) return null;

		yield* rollbackable(last);

		if (last.down.length) yield* send(last.down.join("\n"));
		yield* send(`DELETE ${MIGRATIONS_TABLE} WHERE id = $id;`, { id: last.id });

		return last;
	});

/** {@link applied}, sending through `send`. */
export const appliedWith = (
	send: Send,
): Effect.Effect<AppliedMigration[], MigrateFailure> =>
	Effect.gen(function* () {
		yield* ensureMigrationsTable(send);

		const [rows] = yield* send(
			`SELECT * FROM ${MIGRATIONS_TABLE} ORDER BY appliedAt ASC;`,
		);

		return rows === undefined || rows === null
			? []
			: yield* appliedMigrations(rows);
	});

/**
 * A digest of the statements a migration applied.
 *
 * Recorded so a rollback can tell that the history it is about to reverse is
 * the history that was written — an edited `up` means the `down` no longer
 * undoes it.
 */
export function checksum(statements: string[]): string {
	const input = statements.join("\n");
	// FNV-1a: enough to catch an edited record, and needs no crypto import, which
	// would make this module unusable in a browser.
	let hash = 0x811c9dc5;

	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}

	return hash.toString(16).padStart(8, "0");
}

/** Create the migrations table if it is not there yet. */
const ensureMigrationsTable = (send: Send) =>
	send(`DEFINE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} SCHEMALESS;`);

/** Write a migration into the history. */
const record = (
	send: Send,
	pending: MigrationPlan,
): Effect.Effect<AppliedMigration, MigrateFailure> =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const migration: Omit<AppliedMigration, "id"> = {
			appliedAt: new Date(now).toISOString(),
			// What is recorded is what can be shown, so the history never holds a
			// key, and the checksum is over that text, which a rollback can recompute.
			up: pending.display,
			down: pending.down,
			checksum: checksum(pending.display),
		};

		const [created] = yield* send(
			`CREATE ${MIGRATIONS_TABLE} CONTENT $migration;`,
			{ migration },
		);

		const [record] = yield* appliedMigrations(created);
		if (!record) {
			return yield* Effect.fail(
				migratorOrmError(
					`Recording the migration in ${MIGRATIONS_TABLE} gave no record`,
				),
			);
		}
		return record;
	});

/**
 * Throw if a recorded migration cannot be rolled back as it stands.
 *
 * Exported for the CLI, which checks before it shows what a rollback would run.
 *
 * @throws {MigrationModifiedError} If its statements no longer match its checksum
 * @throws {IrreversibleMigrationError} If it would restore a hidden access key
 */
export function assertRollbackable(migration: AppliedMigration): void {
	const refused = refusal(migration);
	if (refused !== undefined) throw refused;
}

/**
 * Succeed if a recorded migration can be rolled back as it stands, and fail
 * with the reason it cannot otherwise.
 */
export const rollbackable = (
	migration: AppliedMigration,
): Effect.Effect<void, MigrationModifiedError | IrreversibleMigrationError> =>
	Effect.suspend(() => {
		const refused = refusal(migration);
		return refused === undefined ? Effect.void : Effect.fail(refused);
	});

/** Why a recorded migration cannot be rolled back, if it cannot. */
function refusal(
	migration: AppliedMigration,
): MigrationModifiedError | IrreversibleMigrationError | undefined {
	const actual = checksum(migration.up);
	if (actual !== migration.checksum) {
		return new MigrationModifiedError({
			message:
				`Migration ${migration.id} has been modified since it was applied ` +
				`(expected checksum ${migration.checksum}, got ${actual}). ` +
				"Rolling it back would not undo what actually ran.",
			migration,
			actual,
		});
	}

	// Read from `down` whatever the migration's age: one written before keys were
	// hidden holds the text the database reports, one written since holds a note.
	const hidden = unrestorableAccess(migration.down);
	if (hidden === undefined) return undefined;

	return new IrreversibleMigrationError({
		message:
			`Migration ${migration.id} cannot be rolled back: it would restore the ` +
			`access method ${hidden}, and its keys cannot be read from the database. ` +
			"Restoring it from what the database reports would set its key to the " +
			"text [REDACTED], which anyone can sign a token with. Recreate it by " +
			`hand with a key of your own, then delete this migration from ${MIGRATIONS_TABLE}.`,
		migration,
		access: hidden,
	});
}

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Read the rows of the migrations table, refusing one that is not a recorded
 * migration rather than handing on a wrong shape.
 */
const appliedMigrations = (
	rows: unknown,
): Effect.Effect<AppliedMigration[], MigratorOrmError> =>
	Effect.suspend(() => {
		if (!Array.isArray(rows)) {
			return Effect.fail(
				migratorOrmError(
					`Expected the rows of ${MIGRATIONS_TABLE}, got ${typeof rows}`,
				),
			);
		}
		const read: AppliedMigration[] = [];
		for (const [index, row] of rows.entries()) {
			const { id, appliedAt, up, down, checksum } = (row ?? {}) as Record<
				string,
				unknown
			>;
			if (
				!(id instanceof RecordId || typeof id === "string") ||
				typeof appliedAt !== "string" ||
				!isStrings(up) ||
				!isStrings(down) ||
				typeof checksum !== "string"
			) {
				return Effect.fail(
					migratorOrmError(
						`Row ${index} of ${MIGRATIONS_TABLE} is not a recorded migration`,
					),
				);
			}
			read.push({ id, appliedAt, up, down, checksum });
		}
		return Effect.succeed(read);
	});
