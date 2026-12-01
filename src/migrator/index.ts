// Schema migrations.
//
// Node-only: reads a schema file and talks to a database. Kept out of the root
// entry point so importing the ORM in a browser does not pull it in.

export { canonicalise, equivalent } from "./canonical";
export type { Change, Diff, DiffOptions } from "./diff";
export { diff } from "./diff";
export * as Migrator from "./effect";
export type {
	IntrospectFailure,
	MigrateFailure,
	MigratorOrmError,
	RollbackFailure,
} from "./errors";
export { IrreversibleMigrationError, MigrationModifiedError } from "./errors";
export type { CurrentSchema, CurrentTable } from "./introspect";
export { introspect, MIGRATIONS_TABLE } from "./introspect";
export type { AppliedMigration, MigrationPlan } from "./migrate";
export { applied, checksum, migrate, plan, rollback } from "./migrate";
