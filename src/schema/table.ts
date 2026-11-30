import type { Schema } from "effect";
import { escapeIdent } from "surrealdb";
import { OrmError } from "../error";
import type { CreateInput, WriteData } from "../query/modification-methods";
import {
	type AbstractType,
	type ObjectType,
	type RecordType,
	t,
} from "../types";
import { SurqlExpression } from "../types/classes";
import {
	__ctx,
	__display,
	__type,
	displayContext,
	inlineValue,
	type Workable,
	type WorkableContext,
} from "../utils";
import { type Actionable, actionable } from "../utils/actionable";
import { type ModelClass, registerModelClass } from "../utils/model";
import {
	type SafeParseResult,
	safeParseWith,
	type ValidationMode,
} from "../validation";
import type { EventOptions } from "./ddl/event-ddl";
import type { IndexOptions } from "./ddl/index-ddl";
import {
	patchTableDdl,
	type TableDdl,
	type TablePermissions,
} from "./ddl/table-ddl";
import {
	createModelClass,
	hydrateModelRow,
	type ModelBaseConstructor,
	type ModelConstructor,
	usesModelBase,
} from "./model";
import { ModelType } from "./model-type";
import type { Orm } from "./orm";

export type { ModelClass } from "../utils/model";

/**
 * Marks a field type as a computed (read-only) field. The brand exists only at
 * the type level: a computed field is part of the table's row type (and so of
 * select results), but is left out of every create / update / insert input type.
 */
export type Computed<T extends AbstractType> = T & {
	readonly "~computed": true;
};

/** The names of the computed fields in a field map. */
export type ComputedKeys<F> = {
	[K in keyof F]: F[K] extends { readonly "~computed": true } ? K : never;
}[keyof F];

/**
 * The expression of a computed field. It receives the row being computed
 * (rendered as `$this`) and the ORM, to build subqueries, and returns an
 * expression whose type matches the field's declared type.
 */
export type ComputedExpression<
	Tb extends string,
	Fd extends TableFields,
	T extends AbstractType,
> = (
	// A table whose fields are not known (an index signature: `TableFields`,
	// `any`) gets an `unknown` row. This keeps `TableSchema<"user", {...}>`
	// assignable to such a wider table: the callback takes the row, so a
	// precisely typed row there would make the table invariant in its fields.
	row: string extends keyof Fd
		? unknown
		: Actionable<WorkableContext, ObjectType<WithId<Tb, Fd>>>,
	// biome-ignore lint/suspicious/noExplicitAny: the expression may query any registered table
	db: Orm<any>,
) => Workable<WorkableContext, T>;

type ComputedDefinition = {
	readonly type: AbstractType;
	readonly expression: ((row: never, db: never) => Workable) | SurqlExpression;
};

/** A record mapping field names to their type definitions. */
export type TableFields = Record<string, AbstractType>;

/**
 * The table's fields with `id` filled in.
 *
 * SurrealDB gives every record an `id`, so one is injected when the schema does
 * not declare it. A schema that *does* declare `id` keeps its own — useful when
 * the table generates ids itself, e.g.
 * `id: t.uuid().default(expr("rand::uuid::v7()")).readonly()`.
 */
type WithId<Tb extends string, Fd extends TableFields> = "id" extends keyof Fd
	? Fd
	: Fd & { id: RecordType<Tb> };

/**
 * The relation paths a table fetches by default, set by
 * {@link TableSchema.withFetch}: a field, or a dotted path rooted at one
 * (`"author"`, `"author.organization"`). Only the head is checked against the
 * table's fields; SurrealDB checks the rest when the query runs.
 */
export type TableFetchPaths<Fd extends TableFields> =
	| (keyof Fd & string)
	| `${keyof Fd & string}.${string}`;

/**
 * The type-level mark of {@link TableSchema.withFetch}: the paths, as the keys
 * of an object so that a second call adds to the first.
 */
export type FetchMark<P extends string> = {
	readonly "~fetch": { readonly [K in P]: true };
};

/** The paths a table fetches by default, or `never` for a table that fetches none. */
export type DefaultFetchOf<S> = S extends {
	readonly "~fetch": infer M;
}
	? keyof M & string
	: never;

/**
 * The type-level mark of a table bound to a class, by {@link TableSchema.attach}
 * or `table(tb, fields, Class)`: the class, for `db.model(tb)` to bind.
 */
export type ModelMark<C> = { readonly "~model": C };

/** The class bound to a table, or `never` for a table bound to none. */
export type AttachedModelOf<S> = S extends { readonly "~model": infer C }
	? C
	: never;

/** The names a class from `table.model()` keeps for its helpers. */
const MODEL_HELPER_FIELDS = ["$orm", "select", "update", "delete"] as const;

type ReservedDataKeys<Fd> = Extract<
	keyof Fd,
	(typeof MODEL_HELPER_FIELDS)[number]
>;

/** A table's schema as a class from `table.model()` sees it: no class bound yet. */
type UnboundTable<Tb extends string, Fd extends TableFields> = TableSchema<
	Tb,
	Fd,
	unknown
>;

/** The fetch mark of `S`, to carry it onto a table derived from `S`. */
type CarryFetch<S> = S extends { readonly "~fetch": infer M }
	? { readonly "~fetch": M }
	: unknown;

/** The model mark of `S`, to carry it onto a table derived from `S`. */
type CarryModel<S> = S extends { readonly "~model": infer C }
	? ModelMark<C>
	: unknown;

type GetSchemaType<
	Tb extends string,
	Fd extends TableFields,
	I = unknown,
> = unknown extends I
	? ObjectType<WithId<Tb, Fd>>
	: ModelType<WithId<Tb, Fd>, I>;

type GetInferType<
	Tb extends string,
	Fd extends TableFields,
	I = unknown,
> = GetSchemaType<Tb, Fd, I>["infer"];

/**
 * Schema definition for a SurrealDB table. Automatically includes a typed `id`
 * field based on the table name. Use the {@link table} factory function to
 * create instances.
 *
 * @typeParam Tb - The table name literal type.
 * @typeParam Fd - The user-defined fields for the table.
 * @typeParam I - The instance type of the class linked to the table, if any.
 */
export class TableSchema<
	Tb extends string = string,
	// biome-ignore lint/suspicious/noExplicitAny: widest default so any table, class-linked or not, is assignable to a bare `TableSchema`
	Fd extends TableFields = any,
	// biome-ignore lint/suspicious/noExplicitAny: ditto
	I = any,
> {
	constructor(
		public readonly tb: Tb,
		public readonly _fields: Fd,
		private readonly _modelClass?: ModelClass,
		private readonly _computed: Readonly<
			Record<string, ComputedDefinition>
		> = {},
	) {
		if (_modelClass) registerModelClass(_modelClass);
	}

	/**
	 * The class bound to the table, by `table(tb, fields, Class)` or
	 * {@link attach}, if any. Rows read from the table are its instances.
	 */
	get attachedModel(): ModelClass | undefined {
		return this._modelClass;
	}

	/** Schema metadata used to generate `DEFINE TABLE`. */
	readonly ddl: Readonly<TableDdl> = {};

	/** The relation paths a select on this table fetches by default; see {@link withFetch}. */
	readonly defaultFetch: readonly string[] = [];

	/**
	 * Fetch these relations with every select on this table: a select returns the
	 * records they reach in place of their ids, and its result type says so, as
	 * if `.fetch(...paths)` were called on it. A nested path (`"author.org"`)
	 * fetches each record along it. Writes keep taking record ids.
	 *
	 * A live query on the table fetches them too, and so does what a `create`,
	 * `update`, `upsert`, `insert` or `relate` returns: SurrealDB 3 has no
	 * `FETCH` on a write, so the write is selected from with one.
	 *
	 * A query adds to them with `.fetch()` and drops them with `.withoutFetch()`.
	 * A `.where()` sees the stored record, with its links as ids, because
	 * SurrealDB filters before it fetches.
	 *
	 * @example
	 * ```ts
	 * const comment = table("comment", {
	 *   content: t.string(),
	 *   author: t.record("user"),
	 * }).withFetch("author");
	 *
	 * const comments = await db.select("comment"); // each `author` is a user
	 * ```
	 */
	withFetch<const P extends TableFetchPaths<Fd>>(
		...paths: P[]
	): this & FetchMark<P> {
		const next = Object.assign(
			Object.create(Object.getPrototypeOf(this)),
			this,
		) as this & FetchMark<P>;
		(next as { defaultFetch: readonly string[] }).defaultFetch = [
			...new Set([...this.defaultFetch, ...paths]),
		];
		return next;
	}

	/**
	 * Add a computed field: a read-only field whose value SurrealDB derives from
	 * an expression each time the record is read (`DEFINE FIELD … COMPUTED`,
	 * SurrealDB 3.0+). It is part of the row type returned by selects, but cannot
	 * be written: it is left out of the input types of `create`, `update`,
	 * `upsert`, `insert` and `relate`.
	 *
	 * The field must exist in the database before it can be read. The migrator
	 * and `generateSchema` define it with the table's other fields, after them;
	 * {@link Orm.defineComputed} defines it on its own.
	 *
	 * @param name - The field name.
	 * @param type - The type of the computed value.
	 * @param expression - Builds the expression from the row and the ORM, or is
	 * raw SurrealQL from `expr()`, for an expression the builder cannot write.
	 *
	 * @example
	 * ```ts
	 * const user = table("user", { name: t.string() }).computed(
	 *   "postCount",
	 *   t.number(),
	 *   (user, db) =>
	 *     db
	 *       .select("post")
	 *       .where((p) => p.author.eq(user.id))
	 *       .return((p) => p.id)
	 *       .wrap()
	 *       .len(),
	 * );
	 *
	 * const member = table("member", { grants: t.array(t.string()) }).computed(
	 *   "permissions",
	 *   t.array(t.string()),
	 *   expr("array::distinct($this.grants)"),
	 * );
	 * ```
	 */
	computed<const N extends string, T extends AbstractType>(
		name: N extends "id" | keyof Fd ? never : N,
		type: T,
		expression: ComputedExpression<Tb, Fd, T> | SurqlExpression,
	): TableSchema<Tb, Fd & { [K in N]: Computed<T> }, I> &
		CarryFetch<this> &
		CarryModel<this> {
		if (
			this._modelClass &&
			usesModelBase(this._modelClass) &&
			(MODEL_HELPER_FIELDS as readonly string[]).includes(name)
		) {
			throw new OrmError(
				`Field "${name}" is reserved for model helpers on table "${this.tb}"`,
			);
		}
		if (name === "id" || name in this._fields || name in this._computed) {
			throw new OrmError(
				`Field "${name}" is already defined on table "${this.tb}"`,
			);
		}

		const next = new TableSchema(
			this.tb,
			{ ...this._fields, [name]: type } as unknown as Fd & {
				[K in N]: Computed<T>;
			},
			this._modelClass,
			{
				...this._computed,
				[name]: { type, expression } as ComputedDefinition,
			},
		);
		// A computed field changes the fields, not the table's own definition,
		// nor what it fetches.
		(next as { ddl: TableDdl }).ddl = this.ddl;
		(next as { defaultFetch: readonly string[] }).defaultFetch =
			this.defaultFetch;
		return next as TableSchema<Tb, Fd & { [K in N]: Computed<T> }, I> &
			CarryFetch<this> &
			CarryModel<this>;
	}

	/** The names of this table's computed fields. */
	get computedFields(): string[] {
		return Object.keys(this._computed);
	}

	/**
	 * The SurrealQL each computed field derives its value from, by name. An
	 * `expr()` is its own text; an expression of the query builder is rendered
	 * against `orm`, parenthesised, with its values inlined, because a `DEFINE`
	 * statement cannot take parameters.
	 *
	 * @param orm - The ORM a builder expression is built against.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: accepts an ORM over any tables
	computedExpressions(orm: Orm<any>): [name: string, sql: string][] {
		return Object.entries(this._computed).map(([name, def]) => {
			if (def.expression instanceof SurqlExpression) {
				return [name, def.expression.sql.trim()];
			}
			const id = Symbol();
			const row = actionable({
				[__ctx]: { orm, id } as WorkableContext,
				[__type]: this.schema,
				[__display]: ({ contextId }) =>
					contextId === id ? "$this" : "$parent",
			});
			try {
				const expression = (
					def.expression as (r: unknown, db: unknown) => Workable
				)(row, orm);
				const sql = expression[__display](
					displayContext({ var: inlineValue, variables: {}, contextId: id }),
				);
				return [name, `(${sql})`];
			} catch (cause) {
				if (cause instanceof OrmError) throw cause;
				// Most often a query of a table the ORM does not hold.
				throw new OrmError(
					`The computed field "${this.tb}.${name}" could not be rendered against the tables ${Object.keys(orm.tables).join(", ")}: does it query one they leave out? (${cause instanceof Error ? cause.message : String(cause)})`,
				);
			}
		});
	}

	/**
	 * Render a `DEFINE FIELD OVERWRITE … COMPUTED …` statement for each computed
	 * field, from {@link TableSchema.computedExpressions}.
	 *
	 * @param orm - The ORM the expressions are built against.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: accepts an ORM over any tables
	computedStatements(orm: Orm<any>): string[] {
		return this.computedExpressions(orm).map(
			([name, sql]) =>
				`DEFINE FIELD OVERWRITE ${escapeIdent(name)} ON TABLE ${escapeIdent(this.tb)} COMPUTED ${sql}`,
		);
	}

	// A table is immutable (`computed()` returns a new one), so what it derives
	// from its fields is built once. Rebuilding it on every access made each
	// query rebuild a whole object type per property lookup.
	private _fieldsCache?: WithId<Tb, Fd> & {};
	private _schemaCache?: GetSchemaType<Tb, Fd, I>;

	get fields(): WithId<Tb, Fd> & {} {
		if (!this._fieldsCache) {
			// A schema that declares its own `id` keeps it, where it declared it.
			this._fieldsCache = {
				...this._fields,
				...("id" in this._fields ? {} : { id: t.record(this.tb as string) }),
			} as WithId<Tb, Fd> & {};
		}
		return this._fieldsCache;
	}

	type = undefined as unknown as GetInferType<Tb, Fd, I>;

	get schema(): GetSchemaType<Tb, Fd, I> {
		if (!this._schemaCache) {
			this._schemaCache = (this._modelClass
				? new ModelType(
						this.fields,
						this._modelClass,
						this.tb,
						usesModelBase(this._modelClass),
					)
				: t.object(this.fields)) as unknown as GetSchemaType<Tb, Fd, I>;
		}
		return this._schemaCache;
	}

	/**
	 * A base class for a model of this table. Extend it with the model's own
	 * methods and statics and bind the subclass with {@link attach}. Its
	 * instances read through an ORM can `select()`, `update()` and `delete()`
	 * themselves and reach the ORM as `$orm`; `db.model(tb)` gives the class with
	 * its static queries bound to that ORM.
	 *
	 * @example
	 * ```ts
	 * const user = table("user", { name: t.string() });
	 * class User extends user.model() {
	 *   rename(name: string) {
	 *     return this.update().set({ name });
	 *   }
	 * }
	 * const db = orm(surreal, user.attach(User));
	 * const Users = db.model("user");
	 * const [ada] = await Users.select().where({ name: "Ada" });
	 * await ada?.rename("Ada Lovelace");
	 * ```
	 */
	model(): ModelBaseConstructor<UnboundTable<Tb, Fd> & CarryFetch<this>> {
		return createModelClass<UnboundTable<Tb, Fd> & CarryFetch<this>>();
	}

	/**
	 * This table with `model` bound to it: a subclass of {@link model}'s base.
	 * Rows read from it are instances of `model`, built by its static
	 * `hydrate()` when it has one. The table's fields, computed fields,
	 * definition and default fetch are kept.
	 */
	attach<C extends ModelConstructor<UnboundTable<Tb, Fd> & CarryFetch<this>>>(
		model: C & ([ReservedDataKeys<Fd>] extends [never] ? unknown : never),
	): TableSchema<Tb, Fd, InstanceType<C>> & ModelMark<C> & CarryFetch<this> {
		for (const field of MODEL_HELPER_FIELDS) {
			if (field in this._fields || field in this._computed) {
				throw new OrmError(
					`Cannot attach a model to table "${this.tb}": field "${field}" is reserved for model helpers`,
				);
			}
		}
		if (!usesModelBase(model)) {
			throw new OrmError(
				"attach() requires a class extending the base returned by table.model()",
			);
		}
		const attached = new TableSchema<Tb, Fd, InstanceType<C>>(
			this.tb,
			this._fields,
			model,
			this._computed,
		);
		(attached as { ddl: TableDdl }).ddl = this.ddl;
		(attached as { defaultFetch: readonly string[] }).defaultFetch =
			this.defaultFetch;
		return attached as TableSchema<Tb, Fd, InstanceType<C>> &
			ModelMark<C> &
			CarryFetch<this>;
	}

	/**
	 * This table as an Effect Schema: a Struct of its fields' Schemas, each
	 * given by its value type. Decoding a row gives what a select returns (an
	 * instance of the linked class, for a table linked to one); its type side
	 * is what {@link validate} checks.
	 */
	get effectSchema(): Schema.Codec<GetInferType<Tb, Fd, I>, unknown> {
		return this.schema.effectSchema as unknown as Schema.Codec<
			GetInferType<Tb, Fd, I>,
			unknown
		>;
	}

	/** Type-guard that checks whether a value matches this table's schema. */
	validate(value: unknown): value is GetInferType<Tb, Fd, I> {
		return this.schema.validate(value);
	}

	/**
	 * Check `data` against this table's schema without throwing, listing
	 * every field that fails rather than only the first. The `mode` says what
	 * the data is: `"create"` (default) is the input of a create or insert,
	 * where fields with a `.default()` or of type `option<...>` may be left out
	 * and computed fields are rejected; `"update"` is a partial write; `"row"` is a whole stored
	 * record. On success, `data` is typed accordingly.
	 *
	 * The data is returned as given: validation does not convert it. The one
	 * exception is `"row"` mode on a table linked to a class, where the data is
	 * hydrated into an instance of the class, as selects do.
	 */
	safeParse(
		data: unknown,
		options?: { mode?: "create" },
	): SafeParseResult<CreateInput<GetSchemaType<Tb, Fd, I>>>;
	safeParse(
		data: unknown,
		options: { mode: "update" },
	): SafeParseResult<Partial<WriteData<GetSchemaType<Tb, Fd, I>>>>;
	safeParse(
		data: unknown,
		options: { mode: "row" },
	): SafeParseResult<GetInferType<Tb, Fd, I>>;
	safeParse(
		data: unknown,
		options: { mode?: ValidationMode } = {},
	): SafeParseResult<unknown> {
		const mode = options.mode ?? "create";
		const result = safeParseWith(
			this.schema,
			data,
			mode,
			this.tb,
			["id"],
			this.computedFields,
		);
		if (result.success && mode === "row" && this._modelClass) {
			return {
				success: true,
				data: hydrateModelRow(
					this._modelClass,
					this.tb,
					usesModelBase(this._modelClass),
					result.data,
				),
			};
		}
		return result;
	}

	/**
	 * Like {@link TableSchema.safeParse}, but returns the typed data or throws.
	 *
	 * @throws {ValidationError} Listing every field that fails.
	 */
	parse(
		data: unknown,
		options?: { mode?: "create" },
	): CreateInput<GetSchemaType<Tb, Fd, I>>;
	parse(
		data: unknown,
		options: { mode: "update" },
	): Partial<WriteData<GetSchemaType<Tb, Fd, I>>>;
	parse(data: unknown, options: { mode: "row" }): GetInferType<Tb, Fd, I>;
	parse(data: unknown, options: { mode?: ValidationMode } = {}): unknown {
		const result = this.safeParse(data, options as { mode: "row" });
		if (!result.success) throw result.error;
		return result.data;
	}

	// -------------------------------------------------------------------------
	// Schema modifiers
	//
	// As with the field modifiers, each returns a clone rather than mutating —
	// a table definition is routinely shared between several `orm()` instances.
	// -------------------------------------------------------------------------

	/** Enforce the declared fields, rejecting anything else. This is the default. */
	schemafull(): this {
		return patchTableDdl(this, (d) => {
			d.schemafull = true;
		});
	}

	/** Allow fields beyond those declared. */
	schemaless(): this {
		return patchTableDdl(this, (d) => {
			d.schemafull = false;
		});
	}

	/** Discard every record written to this table (`DROP`). */
	drop(): this {
		return patchTableDdl(this, (d) => {
			d.drop = true;
		});
	}

	/**
	 * Set the table's `PERMISSIONS`: a SurrealQL clause as a string, or a rule per
	 * operation. A rule is `"full"`, `"none"`, SurrealQL, or a typed condition
	 * built with `where()`, checked against this table's fields.
	 *
	 * An operation left out takes SurrealDB's default for a table, which is
	 * `NONE`.
	 *
	 * @example
	 * ```ts
	 * table("post", { owner: t.record("user") }).permissions({
	 *   select: "full",
	 *   update: where((row, { auth }) => row.owner.eq(auth.id)),
	 * });
	 * ```
	 */
	permissions(rules: TablePermissions<ObjectType<WithId<Tb, Fd>>>): this {
		return patchTableDdl(this, (d) => {
			d.permissions = rules as TablePermissions;
		});
	}

	/** Retain a change feed for `duration` (e.g. `"3d"`). */
	changefeed(duration: string, includeOriginal = false): this {
		return patchTableDdl(this, (d) => {
			d.changefeed = { duration, includeOriginal };
		});
	}

	/** Make this a computed view over another table (`AS SELECT …`). */
	view(selectStatement: string): this {
		return patchTableDdl(this, (d) => {
			d.view = selectStatement;
		});
	}

	/** Attach a `COMMENT` to the table. */
	comment(text: string): this {
		return patchTableDdl(this, (d) => {
			d.comment = text;
		});
	}

	/**
	 * Add an index.
	 *
	 * @param name - The index name
	 * @param options - What to index and how
	 */
	index(name: string, options: IndexOptions): this {
		return patchTableDdl(this, (d) => {
			d.indexes = { ...d.indexes, [name]: options };
		});
	}

	/**
	 * Add an event.
	 *
	 * @param name - The event name
	 * @param options - What fires it and what it does
	 */
	event(name: string, options: EventOptions): this {
		return patchTableDdl(this, (d) => {
			d.events = { ...d.events, [name]: options };
		});
	}
}

/**
 * Define a SurrealDB table schema. An `id` field of type `RecordType<Tb>` is
 * automatically added.
 *
 * @param tb - The table name.
 * @param fields - A record of field names to type definitions.
 * @param model - Optionally, a class to link to the table. Rows read from the
 *   table are then instances of the class (so its methods and getters are
 *   available), and instances of it are accepted as record content. Without a
 *   static `hydrate()` method, its constructor is not run when hydrating a row.
 * @returns A {@link TableSchema} instance.
 *
 * @example
 * ```ts
 * const user = table("user", {
 *   name: t.string(),
 *   age: t.number(),
 *   email: t.string(),
 * });
 * ```
 */
export function table<
	Tb extends string,
	Fd extends Record<Exclude<string, "id">, AbstractType>,
	M extends ModelClass = never,
>(
	tb: Tb extends string ? Tb : never,
	fields: Fd,
	model?: M,
): TableSchema<Tb, Fd, [M] extends [never] ? unknown : InstanceType<M>> &
	([M] extends [never] ? unknown : ModelMark<M>) {
	return new TableSchema<
		Tb,
		Fd,
		[M] extends [never] ? unknown : InstanceType<M>
	>(tb, fields, model) as TableSchema<
		Tb,
		Fd,
		[M] extends [never] ? unknown : InstanceType<M>
	> &
		([M] extends [never] ? unknown : ModelMark<M>);
}
