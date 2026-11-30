import { OrmError } from "../../error";
import { type AnyTable, type Orm, ormOver } from "../orm";
import type { DefinableSchema, DefineOptions } from "./define";
import { ident } from "./syntax";

/** A computed field's `DEFINE FIELD … COMPUTED` statement, by field name. */
export interface ComputedField {
	/** The field, as `INFO FOR TABLE` reports it. */
	name: string;
	/** The statement, ending with a semicolon. */
	sql: string;
}

/**
 * The connection of the ORM a computed expression is rendered against. A
 * schema statement is text and sends nothing, so it refuses whatever would.
 */
const unsent = new Proxy(
	{},
	{
		get: (_, key) =>
			// Not a thenable, so nothing mistakes it for a promise.
			key === "then"
				? undefined
				: () => {
						throw new OrmError(
							`A computed field's expression is rendered into its DEFINE FIELD statement and cannot run a query (it called ${String(key)}).`,
						);
					},
	},
) as Parameters<typeof ormOver>[0];

/**
 * Each computed field of `schema` (`TableSchema.computed()`) as the statement
 * that defines it, `OVERWRITE` when `options.overwrite` says so.
 *
 * A raw `expr()` needs nothing to render. An expression of the query builder is
 * rendered against `options.orm`, or else an ORM over `options.tables` and
 * `schema`, so it can reach the tables it queries.
 */
export function computedFields(
	schema: DefinableSchema,
	options: DefineOptions = {},
): ComputedField[] {
	if (
		!("computedExpressions" in schema) ||
		schema.computedFields.length === 0
	) {
		return [];
	}
	const orm = options.orm ?? renderingOrm(schema, options);
	return schema.computedExpressions(orm).map(([name, expression]) => ({
		name,
		sql: defineComputedField(schema.tb, name, expression, options.overwrite),
	}));
}

/** A `DEFINE FIELD … COMPUTED` statement. */
export function defineComputedField(
	tb: string,
	name: string,
	expression: string,
	overwrite = false,
): string {
	return `DEFINE FIELD ${overwrite ? "OVERWRITE " : ""}${ident(name)} ON TABLE ${ident(tb)} COMPUTED ${expression};`;
}

/** An ORM over the tables a schema is rendered with, its own included. */
function renderingOrm(
	schema: DefinableSchema,
	options: DefineOptions,
	// biome-ignore lint/suspicious/noExplicitAny: an ORM over any tables
): Orm<any> {
	return renderingOrmOver(
		Object.values({ ...(options.tables ?? {}), [schema.tb]: schema }).filter(
			(table): table is AnyTable => "fields" in table,
		),
	);
}

/**
 * An ORM that renders computed expressions against `tables` and sends nothing,
 * for {@link DefineOptions.orm}.
 */
// biome-ignore lint/suspicious/noExplicitAny: an ORM over any tables
export function renderingOrmOver(tables: AnyTable[]): Orm<any> {
	return ormOver(unsent, tables);
}
