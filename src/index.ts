// Public API surface.
//
// Modules whose every export is intended for consumers are re-exported with a
// wildcard. The `./utils` barrel is the one exception: it also contains internal
// plumbing, so it is re-exported explicitly to keep that plumbing private.

export * from "./error";
// Standalone function families (internal builders kept private in ./internal)
export * from "./functions/standalone";
// Query builders
export * from "./query/api";
export * from "./query/batch";
export * from "./query/create";
export * from "./query/delete";
export * from "./query/insert";
export * from "./query/live";
export type { CreateInput } from "./query/modification-methods";
export type {
	FieldCondition,
	OperatorFilter,
	OrderByObject,
	OrderDirection,
	WhereObject,
} from "./query/object-filter";
export * from "./query/relate";
export type {
	AnyConnection,
	MissingCapability,
	Needs,
	OrmCapability,
	QueryConnection,
	RetryOptions,
	RetryValue,
	SurrealConnection,
} from "./query/request";
export * from "./query/select";
export {
	classifyFailure,
	QueryDecodeError,
	type QueryFailure,
	type QueryStatement,
} from "./query/statement";
export * from "./query/transaction";
export * from "./query/update";
export * from "./query/upsert";
// Schema builders (orm, table, edge, fn, api) and their types
export * from "./schema";
// Generating SurrealQL definitions from a schema
export * from "./schema/ddl";
export type {
	StandardIssue,
	StandardSchemaProps,
	StandardSchemaV1,
} from "./standard-schema";
export * from "./store";
// Type system: the `t.*` builders and the `*Type` classes
export * from "./types";
export type {
	DisplayContext,
	IntoWorkable,
	Workable,
	WorkableContext,
} from "./utils";
// Low-level utilities.
//
// The `./utils` barrel additionally exports internal plumbing — `intoWorkable`,
// `isWorkable`, `sanitizeWorkable`, `workableGet`, `createVariableStore` — which
// is deliberately NOT re-exported here. Only the documented escape hatch
// (`displayContext` / `__display`) and the structural types that appear in
// public signatures are part of the surface.
export { __ctx, __display, __type, displayContext } from "./utils";
export type {
	SafeParseResult,
	ValidationMode,
} from "./validation";
