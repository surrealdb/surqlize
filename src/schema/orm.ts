import {
	type Bindings,
	type Classifier,
	Duration,
	type Err,
	GeometryPoint,
	type Ok,
	RecordId,
	type RecordIdValue,
	type Statement,
	type Tagged,
	Uuid,
} from "surrealdb";
import { OrmError } from "../error";
import type { Query } from "../query/abstract";
import { ApiClient } from "../query/api";
import { BatchQuery } from "../query/batch";
import {
	type AnyStatement,
	executeStatement,
	executeText,
	runFunction,
} from "../query/core";
import { CreateQuery } from "../query/create";
import { DeleteQuery } from "../query/delete";
import { runFacade, runTransaction } from "../query/facade";
import { InsertQuery } from "../query/insert";
import { LiveQuery } from "../query/live";
import { type RelateEndpoint, RelateQuery } from "../query/relate";
import {
	type AnyConnection,
	addSignal,
	type RequestOptions,
	type SurrealConnection,
	type SurrealHandle,
	sessionOf,
} from "../query/request";
import { SelectQuery } from "../query/select";
import type { Transaction } from "../query/transaction";
import { UpdateQuery } from "../query/update";
import { UpsertQuery } from "../query/upsert";
import {
	type AbstractType,
	type ArrayType,
	type BoolType,
	type DateType,
	type DurationType,
	type GraphType,
	type NeverType,
	type NoneType,
	type NullType,
	type NumberType,
	type ObjectType,
	type PointType,
	type RecordType,
	type StringType,
	t,
	type UuidType,
} from "../types";
import {
	__type,
	intoWorkable,
	isWorkable,
	type Workable,
	type WorkableContext,
} from "../utils";
import { type Actionable, actionable } from "../utils/actionable";
import { checkArgs, throwIfInvalid } from "../validation.ts";
import type { ApiEndpointSchema } from "./api";
import { EdgeSchema } from "./edge";
import type { FunctionCallable, InferParams } from "./function";
import { type CreateSchemaLookup, createLookupFromSchemas } from "./lookup";
import {
	type AnyModelConstructor,
	type BoundModelConstructor,
	bindModelClass,
	commitModelTransactionLifecycle,
	createModelTransactionLifecycle,
	invalidateModelTransactionLifecycle,
} from "./model";
import { type AttachedModelOf, TableSchema } from "./table";

/** Union type representing any table or edge schema. */
export type AnyTable<Tb extends string = string> =
	| TableSchema<Tb>
	| EdgeSchema<string, Tb>;

/** Maps an array of table/edge schemas to a record keyed by table name. */
export type MappedTables<T extends AnyTable[]> = {
	[K in T[number]["tb"]]: Extract<T[number], AnyTable<K>>;
} & {};

/**
 * A plain object grouping table/edge schemas under arbitrary keys, e.g. the
 * result of `import * as schema from "./schema"`. The object keys are only a
 * container — tables are still addressed by their `tb` name in queries.
 */
export type SchemaMap = Record<string, AnyTable>;

/** Options an {@link Orm} is created with. */
export type OrmOptions = {
	/** Validate written data against the table schema before sending it. */
	validate?: boolean;
	/** How every query of the ORM is sent: the signals of `withSignal()`. */
	request?: RequestOptions;
};

// Convert the union of a schema map's values into a tuple so the object form of
// `orm()` resolves to exactly the same `Orm<[...]>` type as the rest-param form.
// Element order is irrelevant: every consumer (`MappedTables`, the lookup
// helpers, `HasEdgeSchema`) inspects the tuple via `[number]` or a membership
// check — none depend on ordering.
type UnionToIntersection<U> = (
	U extends unknown
		? (k: U) => void
		: never
) extends (k: infer I) => void
	? I
	: never;

type LastOf<U> =
	UnionToIntersection<U extends unknown ? () => U : never> extends () => infer R
		? R
		: never;

type UnionToTuple<U> = [U] extends [never]
	? []
	: [...UnionToTuple<Exclude<U, LastOf<U>>>, LastOf<U>];

/** The schemas held by a {@link SchemaMap}, as a tuple used as the `Orm` type argument. */
export type SchemaMapTables<S extends SchemaMap> =
	UnionToTuple<S[keyof S]> extends infer R extends AnyTable[] ? R : never;

type ValueTupleTypes<V extends readonly unknown[]> = {
	-readonly [K in keyof V]: ValueType<V[K]>;
};

type ValueArrayType<V extends readonly unknown[]> = V extends readonly []
	? ArrayType<NeverType>
	: number extends V["length"]
		? ArrayType<ValueType<V[number]>>
		: ValueTupleTypes<V> extends infer T extends AbstractType[]
			? ArrayType<T>
			: never;

type ValueObjectFields<V extends Record<string, unknown>> = {
	[K in keyof V & string]: ValueType<V[K]>;
};

export type ValueType<V> =
	V extends Workable<WorkableContext, infer T>
		? T
		: V extends RecordId<infer Tb>
			? RecordType<Tb>
			: V extends string
				? StringType
				: V extends number
					? NumberType
					: V extends boolean
						? BoolType
						: V extends Date
							? DateType
							: V extends Duration
								? DurationType
								: V extends Uuid
									? UuidType
									: V extends GeometryPoint
										? PointType
										: V extends null
											? NullType
											: V extends undefined
												? NoneType
												: V extends readonly unknown[]
													? ValueArrayType<V>
													: V extends Record<string, unknown>
														? ObjectType<ValueObjectFields<V>>
														: AbstractType;

function typeFromValue(value: unknown): AbstractType {
	if (isWorkable(value)) return value[__type];
	if (value instanceof RecordId) return t.record(String(value.table));
	if (value instanceof Date) return t.date();
	if (value instanceof Duration) return t.duration();
	if (value instanceof Uuid) return t.uuid();
	if (value instanceof GeometryPoint) return t.point();
	if (value === null) return t.null();
	if (value === undefined) return t.none();

	switch (typeof value) {
		case "string":
			return t.string();
		case "number":
			return t.number();
		case "boolean":
			return t.bool();
		case "object": {
			if (Array.isArray(value)) {
				if (value.length === 0) return t.array(t.never());
				return t.array(value.map(typeFromValue) as AbstractType[]);
			}

			const fields = Object.fromEntries(
				Object.entries(value).map(([key, field]) => [
					key,
					typeFromValue(field),
				]),
			) as Record<string, AbstractType>;
			return t.object(fields);
		}
		default:
			throw new OrmError(`Cannot infer a SurrealDB type for ${typeof value}`);
	}
}

/** The names of the tables bound to a class, those `db.model()` takes. */
export type ModelTableNames<Tables> = {
	[K in keyof Tables & string]: [AttachedModelOf<Tables[K]>] extends [never]
		? never
		: K;
}[keyof Tables & string];

/**
 * `db.model(tb)`, typed: the class bound to table `tb`, its static queries on
 * this ORM. See {@link Orm.model}.
 */
export type ModelRegistry<
	T extends AnyTable[],
	C extends SurrealHandle = SurrealHandle,
> = {
	model<Tb extends ModelTableNames<MappedTables<T>>>(
		tb: Tb,
	): BoundModelConstructor<
		AttachedModelOf<MappedTables<T>[Tb]> & AnyModelConstructor,
		MappedTables<T>[Tb],
		Orm<T, C>
	>;
	/** {@link Orm.validated}, keeping `model()`. */
	validated(enabled?: boolean): OrmWithModels<T, C>;
	/** {@link Orm.withSignal}, keeping `model()`. */
	withSignal(signal: AbortSignal | undefined): OrmWithModels<T, C>;
	/** {@link Orm.transaction}, whose transaction has `model()` typed. */
	transaction<R>(
		cb: (tx: TransactionWithModels<T, C>) => Promise<R>,
	): Promise<R>;
	/** {@link Orm.transaction}, whose transaction has `model()` typed. */
	transaction(): Promise<TransactionWithModels<T, C>>;
};

/**
 * A transaction of an ORM {@link orm} returned: `tx.model(tb)` typed, as
 * `db.model(tb)` is, its queries on the transaction.
 */
export type TransactionWithModels<
	T extends AnyTable[],
	C extends SurrealHandle = SurrealHandle,
> = {
	model<Tb extends ModelTableNames<MappedTables<T>>>(
		tb: Tb,
	): BoundModelConstructor<
		AttachedModelOf<MappedTables<T>[Tb]> & AnyModelConstructor,
		MappedTables<T>[Tb],
		Orm<T, C>
	>;
	withSignal(signal: AbortSignal | undefined): TransactionWithModels<T, C>;
	validated(enabled?: boolean): TransactionWithModels<T, C>;
} & Transaction<T>;

/**
 * What {@link orm} returns: the ORM, with `db.model(tb)` typed. The registry
 * comes first so that its `validated()` and `withSignal()` are the ones a call
 * resolves to.
 */
export type OrmWithModels<
	T extends AnyTable[],
	C extends SurrealHandle = SurrealHandle,
> = ModelRegistry<T, C> & Orm<T, C>;

/** Each ORM handle's bound model classes, by table: one class per handle and table. */
const modelCaches = new WeakMap<object, Map<string, AnyModelConstructor>>();

/**
 * The main ORM entry point. Provides type-safe query builders for all
 * registered tables and edges.
 *
 * Use the {@link orm} factory function to create instances rather than
 * calling the constructor directly.
 */
export class Orm<
	T extends AnyTable[] = AnyTable[],
	// `out`: the connection is only read, as `surreal`. Declaring it spares the
	// checker from measuring the variance of `C` through every query type an
	// ORM builds, which TypeScript 7 reports as infinitely circular (TS5114)
	// on an awaited query.
	out C extends SurrealHandle = SurrealHandle,
> {
	/**
	 * Whether queries check the data they write against the table schema before
	 * sending it. Off by default; see {@link Orm.validated}.
	 */
	readonly validation: boolean;

	/** How every query of this ORM is sent: the signals of {@link Orm.withSignal}. */
	readonly request: RequestOptions;

	constructor(
		/**
		 * The connection this ORM sends through, typed as it was passed to
		 * {@link orm}: the SDK's client or session, with all of its calls.
		 */
		public readonly surreal: C,
		public readonly tables: MappedTables<T>,
		public readonly lookup: CreateSchemaLookup<T>,
		options: OrmOptions = {},
	) {
		this.validation = options.validate ?? false;
		this.request = options.request ?? {};
	}

	/**
	 * A view of this ORM in which every query that writes data (create, insert,
	 * update, upsert, relate) first checks it against the table schema, and
	 * throws a {@link ValidationError} listing every failing field instead of
	 * sending it. Like {@link Orm.withSignal}, it shares the connection and
	 * changes nothing else. A single query can still opt out with
	 * `.validated(false)`.
	 *
	 * @example
	 * ```ts
	 * const db = orm(surreal, user).validated();
	 * await db.create("user").content({ name: 42 }); // throws ValidationError
	 * ```
	 */
	/**
	 * The class bound to table `tb` ({@link TableSchema.attach}), with its static
	 * queries (`select`, `create`, `insert`, `update`, `upsert`, `delete`) on
	 * this ORM. The records they read are bound to it too, so each can
	 * `select()`, `update()` and `delete()` itself and reach it as `$orm`. Each
	 * ORM handle keeps its own class, so a query never takes another's
	 * connection.
	 */
	// Typed by {@link ModelRegistry} on what `orm()` returns: typed here, its
	// return type would make TypeScript measure `Orm`'s variance through every
	// query type a model builds.
	model(tb: never): unknown;
	model(tb: string): unknown {
		let cache = modelCaches.get(this);
		if (!cache) {
			cache = new Map();
			modelCaches.set(this, cache);
		}
		const cached = cache.get(tb);
		if (cached) return cached;

		const schema = (this.tables as Record<string, AnyTable | undefined>)[tb];
		if (!(schema instanceof TableSchema) || !schema.attachedModel) {
			throw new OrmError(
				`Cannot get a model for table "${tb}": the ORM has no model class attached`,
			);
		}
		const model = bindModelClass(
			schema.attachedModel as AnyModelConstructor,
			this as unknown as Orm,
			tb as never,
		) as unknown as AnyModelConstructor;
		cache.set(tb, model);
		return model;
	}

	validated(enabled = true): Orm<T, C> {
		return new Orm<T, C>(this.surreal, this.tables, this.lookup, {
			validate: enabled,
			request: this.request,
		});
	}

	/**
	 * Wrap a raw JavaScript value as an actionable SurrealQL expression. Record
	 * ids keep their table type, so graph traversal can start directly from a
	 * value: `db.value(new RecordId("person", "tobie")).out("authored")`.
	 */
	value<const V>(value: V): Actionable<WorkableContext<this>, ValueType<V>> {
		const ctx = {
			orm: this,
			id: Symbol(),
		} as WorkableContext<this>;
		return actionable(
			intoWorkable(
				ctx,
				typeFromValue(value) as ValueType<V>,
				value as ValueType<V>["infer"],
			),
		);
	}

	/**
	 * Create (or overwrite) the computed fields of the registered tables in the
	 * database, with `DEFINE FIELD OVERWRITE … COMPUTED …` (SurrealDB 3.0+). Pass
	 * table names to restrict it to those tables. Safe to run repeatedly.
	 *
	 * @example
	 * ```ts
	 * await db.defineComputed();
	 * ```
	 */
	defineComputed(...tables: (keyof this["tables"] & string)[]): Promise<void> {
		const names = tables.length > 0 ? tables : Object.keys(this.tables);
		const statements = names.flatMap((name) => {
			const schema = (this.tables as Record<string, AnyTable>)[name];
			return schema instanceof TableSchema
				? schema.computedStatements(this)
				: [];
		});
		if (statements.length === 0) return Promise.resolve();
		const text = `${statements.join(";\n")};`;
		return runFacade(this.surreal, this.request, (port) =>
			executeText(text, port, {}),
		);
	}

	/**
	 * Build a SELECT query for a table, record ID, or workable record reference.
	 *
	 * @param tb - A table name, `RecordId`, workable record, or table name with a second `id` argument.
	 * @returns A {@link SelectQuery} that can be further chained or awaited.
	 */
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): SelectQuery<this, C, Tb>;

	// Multiple tables — a heterogeneous select whose rows are the merged schema
	// of every named table (`SELECT … FROM user, company`).
	select<
		C extends WorkableContext<this>,
		const Tb extends keyof this["tables"] & string,
	>(tbs: readonly Tb[]): SelectQuery<this, C, Tb>;

	// RecordId
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: RecordId<Tb>): SelectQuery<this, C, Tb>;
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: Workable<C, RecordType<Tb>>): SelectQuery<this, C, Tb>;
	// Graph-traversal step (e.g. `user.out("authored")`)
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(step: Workable<C, GraphType<Tb>>): SelectQuery<this, C, Tb>;
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): SelectQuery<this, C, Tb>;

	// Method
	select<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(
		tb:
			| Tb
			| readonly Tb[]
			| RecordId<Tb>
			| Workable<C, RecordType<Tb> | GraphType<Tb>>,
		id?: RecordIdValue,
	) {
		if (tb instanceof RecordId) return new SelectQuery(this, tb);
		if (Array.isArray(tb)) return new SelectQuery(this, tb as readonly Tb[]);
		if (isWorkable(tb))
			return new SelectQuery(this, tb as Workable<C, RecordType<Tb>>);
		if (id === undefined) return new SelectQuery(this, tb as Tb);
		return new SelectQuery(this, new RecordId(tb as Tb, id));
	}

	/**
	 * Open a `LIVE SELECT` subscription for a table, record ID, or workable
	 * record reference. Awaiting the returned builder runs the live query and
	 * resolves to a {@link LiveSubscription}.
	 *
	 * @param tb - A table name, `RecordId`, workable record, or table name with a second `id` argument.
	 * @returns A {@link LiveQuery} that can be chained (`.where()`, `.return()`, `.fetch()`, `.diff()`) and awaited.
	 *
	 * @remarks Filtering or projecting a live query relies on query parameters,
	 *   which require **SurrealDB ≥ 3.0**.
	 */
	live<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): LiveQuery<this, C, Tb>;

	// RecordId
	live<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: RecordId<Tb>): LiveQuery<this, C, Tb>;
	live<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: Workable<C, RecordType<Tb>>): LiveQuery<this, C, Tb>;
	live<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): LiveQuery<this, C, Tb>;

	// Method
	live<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb | RecordId<Tb> | Workable<C, RecordType<Tb>>, id?: RecordIdValue) {
		if (tb instanceof RecordId) return new LiveQuery(this, tb);
		if (isWorkable(tb))
			return new LiveQuery(this, tb as Workable<C, RecordType<Tb>>);
		if (id === undefined) return new LiveQuery(this, tb as Tb);
		return new LiveQuery(this, new RecordId(tb as Tb, id));
	}

	/**
	 * Build a CREATE query. Optionally pass a specific record ID.
	 *
	 * @param tb - The table name.
	 * @param id - Optional record ID.
	 * @returns A {@link CreateQuery} that can be further chained or awaited.
	 */
	create<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): CreateQuery<this, C, Tb>;

	// CREATE - with explicit ID
	create<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): CreateQuery<this, C, Tb>;

	// Method
	create<
		_C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id?: RecordIdValue) {
		return new CreateQuery(this, tb, id);
	}

	/**
	 * Build an INSERT query. Pass data inline or use the `.fields().values()` API.
	 *
	 * @param tb - The table name.
	 * @param data - Optional record or array of records to insert.
	 * @returns An {@link InsertQuery} that can be further chained or awaited.
	 */
	insert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, data: unknown | unknown[]): InsertQuery<this, C, Tb>;

	// INSERT without data (for VALUES syntax)
	insert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): InsertQuery<this, C, Tb>;

	// Method
	insert<
		_C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, data?: unknown | unknown[]) {
		return new InsertQuery(this, tb, data);
	}

	/**
	 * Build an UPDATE query for a table, record ID, or workable record reference.
	 *
	 * @param tb - A table name, `RecordId`, workable record, or table name with a second `id` argument.
	 * @returns An {@link UpdateQuery} that can be further chained or awaited.
	 */
	update<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): UpdateQuery<this, C, Tb>;

	// UPDATE - record ID
	update<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: RecordId<Tb>): UpdateQuery<this, C, Tb>;
	update<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: Workable<C, RecordType<Tb>>): UpdateQuery<this, C, Tb>;
	update<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): UpdateQuery<this, C, Tb>;

	// Method
	update<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb | RecordId<Tb> | Workable<C, RecordType<Tb>>, id?: RecordIdValue) {
		if (tb instanceof RecordId) return new UpdateQuery(this, tb);
		if (isWorkable(tb))
			return new UpdateQuery(this, tb as Workable<C, RecordType<Tb>>);
		if (id === undefined) return new UpdateQuery(this, tb as Tb);
		return new UpdateQuery(this, new RecordId(tb as Tb, id));
	}

	/**
	 * Build a DELETE query for a table, record ID, or workable record reference.
	 *
	 * @param tb - A table name, `RecordId`, workable record, or table name with a second `id` argument.
	 * @returns A {@link DeleteQuery} that can be further chained or awaited.
	 */
	delete<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): DeleteQuery<this, C, Tb>;

	// DELETE - record ID
	delete<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: RecordId<Tb>): DeleteQuery<this, C, Tb>;
	delete<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: Workable<C, RecordType<Tb>>): DeleteQuery<this, C, Tb>;
	delete<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): DeleteQuery<this, C, Tb>;

	// Method
	delete<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb | RecordId<Tb> | Workable<C, RecordType<Tb>>, id?: RecordIdValue) {
		if (tb instanceof RecordId) return new DeleteQuery(this, tb);
		if (isWorkable(tb))
			return new DeleteQuery(this, tb as Workable<C, RecordType<Tb>>);
		if (id === undefined) return new DeleteQuery(this, tb as Tb);
		return new DeleteQuery(this, new RecordId(tb as Tb, id));
	}

	/**
	 * Build an UPSERT query for a table, record ID, or workable record reference.
	 *
	 * @param tb - A table name, `RecordId`, workable record, or table name with a second `id` argument.
	 * @returns An {@link UpsertQuery} that can be further chained or awaited.
	 */
	upsert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb): UpsertQuery<this, C, Tb>;

	// UPSERT - record ID
	upsert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: RecordId<Tb>): UpsertQuery<this, C, Tb>;
	upsert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(rid: Workable<C, RecordType<Tb>>): UpsertQuery<this, C, Tb>;
	upsert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb, id: RecordIdValue): UpsertQuery<this, C, Tb>;

	// Method
	upsert<
		C extends WorkableContext<this>,
		Tb extends keyof this["tables"] & string,
	>(tb: Tb | RecordId<Tb> | Workable<C, RecordType<Tb>>, id?: RecordIdValue) {
		if (tb instanceof RecordId) return new UpsertQuery(this, tb);
		if (isWorkable(tb))
			return new UpsertQuery(this, tb as Workable<C, RecordType<Tb>>);
		if (id === undefined) return new UpsertQuery(this, tb as Tb);
		return new UpsertQuery(this, new RecordId(tb as Tb, id));
	}

	/**
	 * Build a RELATE query to create a graph edge between records.
	 *
	 * @param edge - The edge table name (must be an {@link EdgeSchema}).
	 * @param from - The source record(s), or a query that yields records, such as
	 *   `db.select("user")`.
	 * @param to - The target record(s), or a query that yields records.
	 * @returns A {@link RelateQuery} that can be further chained or awaited.
	 * @throws {OrmError} If `edge` does not refer to an {@link EdgeSchema}.
	 */
	relate<
		C extends WorkableContext<this>,
		Edge extends keyof this["tables"] & string,
	>(
		edge: Edge,
		from: RelateEndpoint<C>,
		to: RelateEndpoint<C>,
	): RelateQuery<this, C, Edge>;

	// Method
	relate<
		C extends WorkableContext<this>,
		Edge extends keyof this["tables"] & string,
	>(edge: Edge, from: RelateEndpoint<C>, to: RelateEndpoint<C>) {
		const edgeSchema = this.tables[edge];

		// Validate it's an EdgeSchema
		if (!(edgeSchema instanceof EdgeSchema)) {
			throw new OrmError(`"${edge}" is not an edge table`);
		}

		return new RelateQuery(this, edge, from, to);
	}

	/**
	 * Run a user-defined SurrealDB function and return the typed result.
	 *
	 * @param fn - A function callable created with {@link fn}.
	 * @param args - Positional arguments matching the function's parameter types.
	 *   Omit for functions that take no parameters.
	 * @returns The typed result of the function execution.
	 *
	 * @example
	 * ```ts
	 * const greet = fn("greet", [t.string()], t.string());
	 * const result = await db.run(greet, ["world"]); // typed as string
	 * ```
	 */
	run<P extends AbstractType[], R extends AbstractType>(
		fn: FunctionCallable<P, R>,
		args?: InferParams<P>,
	): Promise<R["infer"]> {
		const schema = fn.schema;
		const check = (): void => {
			if (!this.validation) return;
			throwIfInvalid(
				checkArgs(schema.params, args ?? []),
				undefined,
				`arguments for fn::${schema.name}`,
			);
		};
		return runFacade(this.surreal, this.request, (port) =>
			runFunction(
				schema.name,
				args as unknown[] | undefined,
				schema.returns,
				check,
				port,
				{},
			),
		);
	}

	/**
	 * Run a statement of the SDK's protocol, version 1, through the SDK's
	 * `execute`, on this ORM's connection or transaction and with its signals.
	 * The statement is a surqlize query's, from {@link Query.statement}, or any
	 * other producer's; the arguments are those its `bind` takes, and the result
	 * is what its `decode` gives.
	 *
	 * ```ts
	 * const adults = db.select("user").where((u) => u.age.gte(18)).statement();
	 * const users = await db.execute(adults); // typed as `await` of the query is
	 * ```
	 *
	 * It rejects with what the SDK's `execute` fails with: a failure of the
	 * transport, a hook's error, or what the statement's `classify` made of the
	 * server's failure.
	 *
	 * Its binding and decoding need no service, as a surqlize query's do: they
	 * are values or tagged failures, not Effects. The ORM does not know which
	 * services its connection's layer provided; `surqlize/effect` runs one that
	 * needs them.
	 */
	execute<Args extends readonly unknown[], A, F extends Classifier>(
		statement: Statement<
			Args,
			Ok<Bindings> | Err<Tagged>,
			Ok<A> | Err<Tagged>,
			F
		>,
		...args: NoInfer<Args>
	): Promise<A> {
		return runFacade(this.surreal, this.request, (port) =>
			executeStatement(statement as AnyStatement<A>, args, port, {}),
		);
	}

	/**
	 * Create a type-safe API client for user-defined API endpoints.
	 *
	 * @param endpoints - One or more {@link ApiEndpointSchema} definitions
	 *   created with {@link api}.
	 * @returns An {@link ApiClient} with typed HTTP methods.
	 *
	 * @example
	 * ```ts
	 * const usersEndpoint = api("/users", {
	 *   get: { response: t.array(user.schema) },
	 *   post: { request: t.object({ name: t.string() }), response: user.schema },
	 * });
	 *
	 * const client = db.api(usersEndpoint);
	 * const response = await client.get("/users");
	 * ```
	 */
	api<E extends ApiEndpointSchema[]>(...endpoints: E) {
		return new ApiClient(
			this.surreal,
			endpoints,
			this.validation,
			this.request,
		);
	}

	/**
	 * Create a view of this ORM in which every query is abandoned when `signal`
	 * aborts, which is how the work of a request handler is tied to the signal of
	 * the request without passing it to every query:
	 *
	 * ```ts
	 * const scoped = db.withSignal(request.signal);
	 * const users = await scoped.select("user");
	 * ```
	 *
	 * The view shares the connection and session of this ORM and changes neither,
	 * so it is cheap to make one per request. Batches, transactions and live
	 * subscriptions made through it are bound to the signal as well; a live
	 * subscription is killed when the signal aborts.
	 *
	 * Aborting means "stop waiting", and nothing more: a write that was already
	 * sent may or may not have been applied.
	 */
	withSignal(signal: AbortSignal | undefined): Orm<T, C> {
		return new Orm<T, C>(this.surreal, this.tables, this.lookup, {
			validate: this.validation,
			request: addSignal(this.request, signal),
		});
	}

	/**
	 * Combine multiple queries into a single request that is applied atomically:
	 * either every query takes effect or none does. Resolves to a tuple with the
	 * result of each query.
	 *
	 * The batch runs as a stateless transaction, so it works over HTTP as well as
	 * WebSockets, and can be configured with `.retry()`, `.signal()` and
	 * `.requestTimeout()`.
	 *
	 * @param queries - The queries to batch together.
	 * @returns A {@link BatchQuery} that can be awaited.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: required for generic constraint flexibility
	batch<Q extends Query<any, any>[]>(...queries: Q): BatchQuery<Q> {
		return new BatchQuery(this.surreal, queries, this.request);
	}

	/**
	 * Start a transaction. Supports two forms:
	 *
	 * **Callback form** -- automatically commits on success and cancels on error:
	 * ```ts
	 * const result = await db.transaction(async (tx) => {
	 *   await tx.create("user").set({ ... });
	 *   return "done";
	 * });
	 * ```
	 *
	 * **Manual form** -- returns a {@link Transaction} for explicit commit/cancel:
	 * ```ts
	 * const tx = await db.transaction();
	 * await tx.create("user").set({ ... });
	 * await tx.commit();
	 * ```
	 */
	transaction<R>(cb: (tx: Transaction<T>) => Promise<R>): Promise<R>;
	transaction(): Promise<Transaction<T>>;

	// Method
	transaction<R>(
		cb?: (tx: Transaction<T>) => Promise<R>,
	): Promise<Transaction<T> | R> {
		// Dynamic import to avoid circular dependency
		// (Transaction extends Orm)
		// The records a model reads in the transaction move to this ORM when it
		// commits, and refuse their helpers when it is cancelled or fails.
		const models = createModelTransactionLifecycle(this);
		return import("../query/transaction").then(({ Transaction: Tx }) => {
			const run = runTransaction<Transaction<T>, R>(
				sessionOf(this.surreal, "transaction()"),
				this.request,
				(handle, control) =>
					new Tx<T>(
						handle,
						control,
						this.tables,
						this.lookup,
						{ validate: this.validation, request: this.request },
						models,
					),
				cb,
			);
			// The manual form ends at the transaction's commit() or cancel().
			if (!cb) return run;
			return run.then(
				(result) => {
					commitModelTransactionLifecycle(models);
					return result;
				},
				(error: unknown) => {
					invalidateModelTransactionLifecycle(models);
					throw error;
				},
			);
		});
	}
}

/**
 * Distinguish a {@link SchemaMap} from an individual table/edge schema. A single
 * schema is an instance of {@link TableSchema} or {@link EdgeSchema}; a schema map
 * is any other (plain) object.
 */
function isSchemaMap(value: unknown): value is SchemaMap {
	return (
		typeof value === "object" &&
		value !== null &&
		!(value instanceof TableSchema) &&
		!(value instanceof EdgeSchema)
	);
}

/**
 * Create an ORM instance bound to a SurrealDB session and a set of table/edge
 * schemas. This is the main entry point for building type-safe queries.
 *
 * Schemas may be passed either as individual arguments or grouped in a single
 * object — both produce an identical, fully typed ORM. Tables are always
 * addressed by their `tb` name in queries, regardless of how they are passed.
 *
 * @param surreal - A client from `SurrealClient.connect` of `surrealdb/promise`,
 *   or a session its `newSession()` or a session's `fork()` gives. Its layer
 *   must provide live queries and interactive transactions, as a WebSocket
 *   client's does; a client over HTTP does not compile.
 * @param tables - One or more {@link TableSchema} or {@link EdgeSchema} definitions.
 * @returns An {@link Orm} instance with query builders scoped to the provided schemas.
 *
 * @example Individual arguments
 * ```ts
 * const surreal = await SurrealClient.connect("ws://localhost:8000");
 * const db = orm(surreal, user, post, authored);
 * const users = await db.select("user");
 * ```
 *
 * @example A schema object (handy with `import * as schema`)
 * ```ts
 * // database/schema.ts
 * export const user = table("user", { name: t.string() });
 * export const post = table("post", { title: t.string() });
 *
 * // src/db.ts
 * import * as schema from "../database/schema";
 * const db = orm(surreal, schema);
 * const users = await db.select("user");
 * ```
 */
export function orm<C extends AnyConnection, T extends AnyTable[]>(
	surreal: C,
	...tables: T
): OrmWithModels<T, C>;
export function orm<C extends AnyConnection, S extends SchemaMap>(
	surreal: C,
	schema: S,
): OrmWithModels<SchemaMapTables<S>, C>;
/**
 * The form `Parameters<typeof orm>` reads, the last: its connection is the
 * type a WebSocket client has. A call with schemas resolves to a form above.
 */
export function orm(
	surreal: SurrealConnection,
	...args: AnyTable[] | [SchemaMap]
): Orm;
export function orm(
	surreal: AnyConnection,
	...args: AnyTable[] | [SchemaMap]
): Orm {
	return ormOver(surreal, args);
}

/**
 * The {@link Orm} over `surreal` of the schemas `args` gives, as `orm()` takes
 * them: one by one, or in a {@link SchemaMap}. `surqlize/effect` makes its
 * builders' ORM with it.
 */
export function ormOver(
	surreal: SurrealHandle,
	args: AnyTable[] | [SchemaMap],
): Orm {
	const tables: AnyTable[] =
		args.length === 1 && isSchemaMap(args[0])
			? Object.values(args[0])
			: (args as AnyTable[]);

	const mapped = tables.reduce<Record<string, AnyTable>>((acc, table) => {
		acc[table.tb] = table;
		return acc;
	}, {});

	const lookup = createLookupFromSchemas(tables);

	return new Orm(surreal, mapped as MappedTables<AnyTable[]>, lookup);
}
