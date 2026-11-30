import { Data, Effect } from "effect";
import type { CallFailure, Queryable } from "surrealdb";
import { OrmError } from "../error";
import type { QueryConnection } from "../query/request";

/**
 * An {@link OrmError} of no more particular kind, its `_tag` `"OrmError"`: an
 * answer of the database that is not the shape the migrator reads, such as a
 * row of the migrations table that is not a recorded migration.
 */
export type MigratorOrmError = OrmError & { readonly _tag: "OrmError" };

/** A new {@link MigratorOrmError}. */
export const migratorOrmError = (message: string): MigratorOrmError =>
	new OrmError(message) as MigratorOrmError;

/**
 * A recorded migration whose statements no longer match the checksum recorded
 * with them, so its `down` may not undo what ran. A rollback refuses it.
 */
export class MigrationModifiedError extends Data.TaggedError(
	"MigrationModifiedError",
)<{
	readonly message: string;
	/** The record of the migration, as the migrations table holds it. */
	readonly migration: { readonly id: unknown; readonly checksum: string };
	/** The checksum of its `up` as it reads now. */
	readonly actual: string;
}> {}

/**
 * A recorded migration whose rollback would restore an access method whose key
 * the database hid. Its key cannot be recovered, so a rollback refuses it.
 */
export class IrreversibleMigrationError extends Data.TaggedError(
	"IrreversibleMigrationError",
)<{
	readonly message: string;
	/** The record of the migration, as the migrations table holds it. */
	readonly migration: { readonly id: unknown };
	/** The access method the rollback would restore. */
	readonly access: string;
}> {}

/** What reading the database's schema can fail with. */
export type IntrospectFailure = CallFailure | MigratorOrmError;

/**
 * What planning, applying or listing migrations can fail with: the SDK's
 * failures of a call, and an `OrmError` when the database answers a shape the
 * migrator does not read, or the schema cannot be rendered.
 */
export type MigrateFailure = CallFailure | MigratorOrmError;

/** What a rollback can fail with: those of a migration, and its two refusals. */
export type RollbackFailure =
	| MigrateFailure
	| MigrationModifiedError
	| IrreversibleMigrationError;

/**
 * How the migrator sends SurrealQL: a text and its bindings, answered with one
 * entry per statement. The Effect API sends through the SDK's `Surreal`
 * service; the Promise API through the connection it is given.
 */
export type Send = (
	text: string,
	bindings?: Record<string, unknown>,
) => Effect.Effect<readonly unknown[], CallFailure>;

/** Sending through the SDK's `Surreal` service, or any of its queryables. */
export const sendOn =
	(db: Queryable): Send =>
	(text, bindings) =>
		bindings === undefined ? db.query(text) : db.query(text, { bindings });

/**
 * Sending through a connection of the Promise API. What it rejects with is
 * kept as it is, so the Promise functions reject with the same errors as the
 * connection.
 */
export const sendThrough =
	(connection: QueryConnection): Send =>
	(text, bindings) =>
		Effect.tryPromise({
			try: () =>
				bindings === undefined
					? connection.query(text)
					: connection.query(text, { bindings }),
			catch: (error) => error as CallFailure,
		});

/**
 * Run synchronous work of the migrator, such as rendering a schema: an
 * `OrmError` it throws is a failure, and anything else a defect.
 */
export const attempt = <A>(work: () => A): Effect.Effect<A, MigratorOrmError> =>
	Effect.suspend(() => {
		try {
			return Effect.succeed(work());
		} catch (error) {
			return error instanceof OrmError && error._tag === "OrmError"
				? Effect.fail(error as MigratorOrmError)
				: Effect.die(error);
		}
	});
