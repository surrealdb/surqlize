/**
 * `surqlize/surrealkit`: surqlize over a module that effect-surrealkit
 * generated from a SurrealKit schema.
 *
 * SurrealKit owns the schema: its `.surql` files are applied to the database
 * and read back as a schema document, from which effect-surrealkit emits a
 * module of table descriptors. This entry turns those descriptors into
 * surqlize tables, typed from the module, so no field is written twice. The
 * ORM's builders, relations, `withFetch()` and computed fields work on them as
 * on tables written with `table()`.
 *
 * Both libraries run on the SDK's `Surreal` service, so one layer serves the
 * two: {@link layer} adds effect-surrealkit's client to the layer that
 * provides `Surreal`. In `db.transaction(body)`, a statement of
 * effect-surrealkit runs on the same transaction as surqlize's queries with
 * `tx.execute(statement, input)`: the two commit together, or neither does.
 */
import { Layer, Schema, type SchemaAST } from "effect";
import type {
	EdgeDescriptor,
	StoreDescriptor,
	TableDescriptor,
} from "effect-surrealkit";
import { layerSurreal, type SurrealClient } from "effect-surrealkit/client";
import type {
	DateTime,
	Decimal,
	Duration,
	RecordId,
	Surreal,
	Uuid,
} from "surrealdb";
import { OrmError } from "../error";
import { type EdgeSchema, edge } from "../schema/edge";
import { type Computed, type TableSchema, table } from "../schema/table";
import {
	type AbstractType,
	type AnyType,
	type ArrayType,
	type BigIntType,
	type BoolType,
	type BytesType,
	type DecimalType,
	type DurationType,
	type HasDefault,
	type NullType,
	type NumberType,
	type ObjectType,
	type ObjectTypeInner,
	type OptionType,
	type RecordType,
	type StringType,
	t,
	type UnionType,
	type UuidType,
} from "../types";

export { SurrealClient } from "effect-surrealkit/client";

// ---------------------------------------------------------------------------
// Types: a generated value type as a surqlize field type
// ---------------------------------------------------------------------------

/**
 * `B`, a surqlize type, holding the values of `T`: the type a generated
 * schema decodes to, brands and literal unions included. `B` gives the
 * operators and functions of the field; `T` is what a row holds and what a
 * write takes.
 */
export type Holding<B extends AbstractType, T> = B & {
	readonly infer: T;
	readonly accept: T;
};

type IsUnion<T, U = T> = T extends unknown
	? [U] extends [T]
		? false
		: true
	: never;

/** A plain object of a generated row: not a value class of the SDK. */
type PlainObject<T> = T extends
	| RecordId
	| DateTime
	| Duration
	| Uuid
	| Decimal
	| Uint8Array
	| ReadonlySet<unknown>
	| ReadonlyMap<unknown, unknown>
	| readonly unknown[]
	| Date
	? false
	: T extends object
		? true
		: false;

/** The surqlize type of a value that is neither NONE nor NULL. */
type Defined<T> = [T] extends [RecordId<infer Tb>]
	? Holding<RecordType<Tb>, T>
	: [T] extends [string]
		? Holding<StringType, T>
		: [T] extends [number]
			? Holding<NumberType, T>
			: [T] extends [boolean]
				? Holding<BoolType, T>
				: [T] extends [bigint]
					? Holding<BigIntType, T>
					: [T] extends [DateTime]
						? // surqlize's `date` holds a `Date`; a generated datetime is the SDK's `DateTime`.
							Holding<AnyType, T>
						: [T] extends [Duration]
							? Holding<DurationType, T>
							: [T] extends [Uuid]
								? Holding<UuidType, T>
								: [T] extends [Decimal]
									? Holding<DecimalType, T>
									: [T] extends [Uint8Array]
										? Holding<BytesType, T>
										: [T] extends [ReadonlyArray<infer E>]
											? FieldOf<E> extends infer X extends AbstractType
												? Holding<ArrayType<X>, T>
												: never
											: IsUnion<T> extends true
												? Holding<AnyType, T>
												: PlainObject<T> extends true
													? ObjectFields<T> extends infer O extends
															ObjectTypeInner
														? Holding<ObjectType<O>, T>
														: never
													: Holding<AnyType, T>;

type ObjectFields<T> = { -readonly [K in keyof T]-?: FieldOf<T[K]> };

/**
 * The surqlize field type of a value a generated schema decodes to. It mirrors
 * {@link fieldOf}, which builds the same type from the schema at runtime.
 */
export type FieldOf<T> = [T] extends [never]
	? AnyType
	: unknown extends T
		? AnyType
		: undefined extends T
			? FieldOf<Exclude<T, undefined>> extends infer X extends AbstractType
				? OptionType<X>
				: never
			: null extends T
				? [Exclude<T, null>] extends [never]
					? NullType
					: Defined<Exclude<T, null>> extends infer X extends AbstractType
						? Holding<UnionType<[NullType, X]>, T>
						: never
				: Defined<T>;

type Presences<D extends TableDescriptor> = D["presence"];

/** A field the database fills on create: required on select, optional on create. */
type DefaultedOnCreate<
	D extends TableDescriptor,
	K,
> = K extends keyof Presences<D>
	? Presences<D>[K]["select"] extends "required"
		? Presences<D>[K]["create"] extends "optional" | "removable"
			? true
			: false
		: false
	: false;

/** A field no write sets: excluded from create, merge and content. */
type ReadOnly<D extends TableDescriptor, K> = K extends keyof Presences<D>
	? K extends "id" | "in" | "out"
		? false
		: Presences<D>[K]["create"] extends "excluded"
			? Presences<D>[K]["merge"] extends "excluded"
				? true
				: false
			: false
	: false;

type Field<D extends TableDescriptor, K extends keyof Row<D>> =
	FieldOf<Row<D>[K]> extends infer X extends AbstractType
		? ReadOnly<D, K> extends true
			? Computed<X>
			: DefaultedOnCreate<D, K> extends true
				? X & HasDefault
				: X
		: never;

/** The row a table's `select` schema decodes. */
type Row<D extends TableDescriptor> = D["select"]["Type"];

/** The surqlize fields of a generated table, `id` included. */
export type FieldsOf<D extends TableDescriptor> = {
	-readonly [K in keyof Row<D> & string]-?: Field<D, K>;
};

type EdgeTables<S extends readonly Schema.Top[]> =
	S[number]["Type"] extends RecordId<infer Tb> ? Tb : string;

/** The surqlize table of a generated table descriptor. */
export type TableOf<D extends TableDescriptor> = D extends {
	readonly type: "relation";
	readonly edge: infer E extends EdgeDescriptor;
}
	? EdgeSchema<
			EdgeTables<E["in"]>,
			D["name"],
			EdgeTables<E["out"]>,
			Omit<FieldsOf<D>, "id" | "in" | "out">
		>
	: TableSchema<D["name"], FieldsOf<D>, unknown>;

/** The surqlize tables of a generated store, by name: a schema map for `orm()`. */
export type TablesOf<S extends StoreDescriptor> = {
	-readonly [K in keyof S["tables"]]: TableOf<S["tables"][K]>;
};

// ---------------------------------------------------------------------------
// Runtime: the same types, built from the schemas
// ---------------------------------------------------------------------------

/** The representation effect-surrealkit gives each of its leaf schemas. */
type Representation = {
	readonly id?: string;
	readonly payload?: { readonly table?: string } | null;
};

const PREFIX = "effect-surrealkit/";

function representationOf(ast: SchemaAST.AST): Representation | undefined {
	const found = ast.annotations?.representation as Representation | undefined;
	return typeof found?.id === "string" && found.id.startsWith(PREFIX)
		? found
		: undefined;
}

/**
 * A leaf: a surqlize type whose values are decoded and checked by the
 * generated schema, so a field keeps its checks (a length, a range) and
 * decodes to what the module says.
 */
function holding<B extends AbstractType>(base: B, ast: SchemaAST.AST): B {
	const schema = Schema.make<Schema.Top>(ast);
	(base as { buildSchema: () => Schema.Top }).buildSchema = () => schema;
	return base;
}

/** The tables of a union of record ids, or `undefined` when it is not one. */
function recordTables(types: readonly SchemaAST.AST[]) {
	const tables: string[] = [];
	for (const member of types) {
		const found = representationOf(member);
		const table = found?.payload?.table;
		if (found?.id !== `${PREFIX}RecordIdFor` || table === undefined)
			return undefined;
		tables.push(table);
	}
	return tables;
}

function leafOf(ast: SchemaAST.AST): AbstractType | undefined {
	const found = representationOf(ast);
	if (found === undefined) return undefined;
	switch (found.id?.slice(PREFIX.length)) {
		case "RecordIdFor":
			return found.payload?.table === undefined
				? t.record()
				: t.record(found.payload.table);
		case "RecordIdAny":
			return t.record();
		case "String":
			return t.string();
		case "Int":
			return t.int();
		case "Float":
			return t.float();
		case "SurrealNumber":
			return t.number();
		case "Int64":
			return t.bigint();
		case "DateTime":
			// The SDK's `DateTime`, which surqlize's `date` (a `Date`) is not.
			return t.any();
		case "Duration":
			return t.duration();
		case "Uuid":
			return t.uuid();
		case "Decimal":
			return t.decimal();
		case "Bytes":
			return t.bytes();
		default:
			return t.any();
	}
}

/**
 * The surqlize type of a generated schema's AST. It mirrors {@link FieldOf}:
 * a record id is a `record<…>`, so links resolve to their table for
 * traversals and `withFetch()`; a struct is an object of its fields; an array
 * an array; a value that may be NONE an `option`; and each leaf takes the
 * generated schema as its own.
 */
export function fieldOf(ast: SchemaAST.AST): AbstractType {
	const leaf = leafOf(ast);
	if (leaf !== undefined) return holding(leaf, ast);
	switch (ast._tag) {
		case "String":
		case "TemplateLiteral":
			return holding(t.string(), ast);
		case "Number":
			return holding(t.number(), ast);
		case "Boolean":
			return holding(t.bool(), ast);
		case "BigInt":
			return holding(t.bigint(), ast);
		case "Null":
			return t.null();
		case "Literal":
			return holding(literalBase(typeof ast.literal), ast);
		case "Objects": {
			const fields: Record<string, AbstractType> = {};
			for (const property of ast.propertySignatures) {
				const type = fieldOf(property.type);
				fields[String(property.name)] = property.type.context?.isOptional
					? optional(type)
					: type;
			}
			return t.object(fields);
		}
		case "Arrays":
			return ast.elements.length === 0 && ast.rest.length === 1
				? t.array(fieldOf(ast.rest[0] as SchemaAST.AST))
				: holding(t.any(), ast);
		case "Union":
			return unionOf(ast);
		case "Suspend":
			return holding(t.any(), ast);
		default:
			return holding(t.any(), ast);
	}
}

function optional(type: AbstractType): AbstractType {
	return type.name === "option" ? type : t.option(type);
}

function literalBase(kind: string): AbstractType {
	switch (kind) {
		case "string":
			return t.string();
		case "number":
			return t.number();
		case "boolean":
			return t.bool();
		case "bigint":
			return t.bigint();
		default:
			return t.any();
	}
}

function unionOf(ast: SchemaAST.Union): AbstractType {
	const defined = ast.types.filter((member) => member._tag !== "Undefined");
	if (defined.length < ast.types.length) {
		// `T | undefined`: a value that may be NONE.
		if (defined.length === 0) return t.none();
		const inner =
			defined.length === 1
				? fieldOf(defined[0] as SchemaAST.AST)
				: unionOf({ ...ast, types: defined } as SchemaAST.Union);
		return optional(inner);
	}
	const nonNull = ast.types.filter((member) => member._tag !== "Null");
	if (nonNull.length < ast.types.length && nonNull.length > 0) {
		const inner =
			nonNull.length === 1
				? fieldOf(nonNull[0] as SchemaAST.AST)
				: unionOf({ ...ast, types: nonNull } as SchemaAST.Union);
		return holding(t.union([t.null(), inner]), ast);
	}
	const tables = recordTables(ast.types);
	if (tables !== undefined) return holding(t.record(tables), ast);
	const kinds = new Set(
		ast.types.map((member) =>
			member._tag === "Literal" ? typeof member.literal : member._tag,
		),
	);
	if (kinds.size === 1) {
		const [kind] = kinds;
		if (kind === "string" || kind === "number" || kind === "boolean")
			return holding(literalBase(kind), ast);
	}
	return holding(t.any(), ast);
}

/** The fields of a table descriptor's row, by name, `in` and `out` included. */
function fieldsOf(descriptor: TableDescriptor): Record<string, AbstractType> {
	const ast = descriptor.select.ast;
	if (ast._tag !== "Objects")
		throw new OrmError(
			`The select schema of table "${descriptor.name}" is not a struct`,
		);
	const fields: Record<string, AbstractType> = {};
	for (const property of ast.propertySignatures) {
		const type = fieldOf(property.type);
		fields[String(property.name)] = property.type.context?.isOptional
			? optional(type)
			: type;
	}
	return fields;
}

function edgeTables(
	schemas: readonly Schema.Top[],
	relation: string,
): string[] {
	const tables = recordTables(schemas.map((schema) => schema.ast));
	if (tables === undefined || tables.length === 0)
		throw new OrmError(
			`The endpoints of relation "${relation}" are not record ids of named tables`,
		);
	return tables;
}

/**
 * The surqlize table of a table descriptor of a generated module: its fields
 * come from the descriptor's `select` schema, so none is written again. A
 * relation table becomes an edge between the tables it relates.
 *
 * @example
 * ```ts
 * import { PersonTable } from "./generated/person.js";
 * const person = fromTable(PersonTable).withFetch("manager");
 * const db = orm(person);
 * ```
 */
export function fromTable<const D extends TableDescriptor>(
	descriptor: D,
): TableOf<D> {
	const fields = fieldsOf(descriptor);
	if (descriptor.type === "relation" && descriptor.edge !== undefined) {
		const { id: _id, in: _in, out: _out, ...rest } = fields;
		return edge(
			edgeTables(descriptor.edge.in, descriptor.name),
			descriptor.name,
			edgeTables(descriptor.edge.out, descriptor.name),
			rest,
		) as unknown as TableOf<D>;
	}
	return table(descriptor.name, fields) as unknown as TableOf<D>;
}

/**
 * The surqlize tables of a generated store, by name, for `orm()`.
 *
 * @example
 * ```ts
 * import { store } from "./generated/index.js";
 * const db = orm(fromStore(store));
 * ```
 */
export function fromStore<const S extends StoreDescriptor>(
	store: S,
): TablesOf<S> {
	const tables: Record<string, unknown> = {};
	for (const [name, descriptor] of Object.entries(store.tables))
		tables[name] = fromTable(descriptor);
	return tables as TablesOf<S>;
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * effect-surrealkit's client over the `Surreal` service: its
 * `SurrealClient`, from the SDK's `Surreal`. surqlize's Effect ORM needs
 * `Surreal` itself, so this is the one layer the two need beside the SDK's.
 */
export const clientLayer: Layer.Layer<SurrealClient, never, Surreal> =
	layerSurreal;

/**
 * One layer for surqlize's Effect ORM and effect-surrealkit's client: the
 * SDK's layer, `surreal`, with effect-surrealkit's `SurrealClient` built over
 * the `Surreal` service it provides. Both libraries then run on the same
 * connection and session.
 *
 * @example
 * ```ts
 * const live = layer(
 *   Surreal.layer({ namespace, database }).pipe(Layer.provideMerge(WebSocketEngine.layer({ url }))),
 * );
 * program.pipe(Effect.provide(live));
 * ```
 */
export const layer = <A, E, R>(
	surreal: Layer.Layer<A | Surreal, E, R>,
): Layer.Layer<A | Surreal | SurrealClient, E, R> =>
	Layer.provideMerge(clientLayer, surreal);
