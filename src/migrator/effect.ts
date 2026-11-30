/**
 * The migrator as Effects over the SDK's `Surreal` service.
 *
 * Each is the program the Promise function of the same name runs: here it
 * sends through the `Surreal` service a layer provides, and fails with the
 * SDK's tagged errors and the migrator's own.
 *
 * @example
 * ```ts
 * import { Effect } from "effect";
 * import { Surreal } from "surrealdb";
 * import { Migrator } from "surqlize/migrate";
 *
 * const program = Migrator.migrate([user]).pipe(
 *   Effect.catchTag("MigrationModifiedError", () => Effect.succeed(null)),
 * );
 * Effect.runPromise(program.pipe(Effect.provide(Surreal.layerWebSocket(url))));
 * ```
 *
 * @module
 */
import type { Effect } from "effect";
import { Surreal } from "surrealdb";
import type { DefinableSchema } from "../schema/ddl/define";
import type { DatabaseEntity } from "../schema/ddl/entities";
import type { DiffOptions } from "./diff";
import {
	type IntrospectFailure,
	type MigrateFailure,
	type RollbackFailure,
	sendOn,
} from "./errors";
import { type CurrentSchema, introspectWith } from "./introspect";
import {
	type AppliedMigration,
	appliedWith,
	type MigrationPlan,
	migrateWith,
	planWith,
	rollbackWith,
} from "./migrate";

export { rollbackable } from "./migrate";

/**
 * Work out what a schema would change, without changing anything.
 *
 * @param schemas - The tables and edges the schema declares
 * @param options - How to treat undeclared tables and fields
 */
export const plan = (
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Effect.Effect<MigrationPlan, MigrateFailure, Surreal> =>
	Surreal.use((db) => planWith(sendOn(db), schemas, options));

/**
 * Bring the database in line with the schema, recording what was done. It
 * succeeds with the migration recorded, or `null` when nothing needed doing.
 *
 * @param schemas - The tables and edges the schema declares
 * @param options - How to treat undeclared tables and fields
 */
export const migrate = (
	schemas: (DefinableSchema | DatabaseEntity)[],
	options: DiffOptions = {},
): Effect.Effect<AppliedMigration | null, MigrateFailure, Surreal> =>
	Surreal.use((db) => migrateWith(sendOn(db), schemas, options));

/**
 * Undo the most recent migration. It succeeds with the migration undone, or
 * `null` when there is no history, and fails with `MigrationModifiedError` or
 * `IrreversibleMigrationError` when the migration cannot be undone.
 */
export const rollback = (): Effect.Effect<
	AppliedMigration | null,
	RollbackFailure,
	Surreal
> => Surreal.use((db) => rollbackWith(sendOn(db)));

/** Every migration that has been applied, oldest first. */
export const applied = (): Effect.Effect<
	AppliedMigration[],
	MigrateFailure,
	Surreal
> => Surreal.use((db) => appliedWith(sendOn(db)));

/** Read the database's current schema. */
export const introspect = (): Effect.Effect<
	CurrentSchema,
	IntrospectFailure,
	Surreal
> => Surreal.use((db) => introspectWith(sendOn(db)));
