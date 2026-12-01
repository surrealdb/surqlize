import { Schema } from "effect";
import {
	Decimal,
	Duration,
	Geometry,
	GeometryPoint,
	Range,
	RecordId,
	Uuid,
} from "surrealdb";
import type { FieldPermissions } from "../schema/ddl/permissions";
import type { StandardSchemaProps } from "../standard-schema";
import type { FieldDdl, FieldDefault, OnDeleteAction } from "./ddl";
import {
	converting,
	decode,
	guard,
	isOf,
	owned,
	schemaOf,
} from "./effect-schema";

/** Matches strings usable as a bare SurrealQL identifier in an idiom path. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Build an idiom path segment for accessing `prop` on a parent value.
 *
 * String keys that are valid identifiers use dot notation (`.name`). This is
 * required for record-link traversal: SurrealDB dereferences links through the
 * `.` operator (`record.field`) but NOT through index access (`record["field"]`),
 * which returns NONE. Dot notation also works for plain object fields, so it is
 * the correct default. Non-identifier keys (and numeric indices, handled by the
 * caller) fall back to bracket notation.
 */
function pathSegment(prop: string | number): string {
	if (typeof prop === "string" && IDENTIFIER.test(prop)) return `.${prop}`;
	return `[${JSON.stringify(prop)}]`;
}

/**
 * A raw SurrealQL expression (e.g. `time::now()`), rendered verbatim rather
 * than bound as a parameter. Use {@link expr} to create one. The text is
 * interpolated into the query as-is, so it must come from trusted code (such as
 * a schema definition), never from user input.
 */
export class SurqlExpression {
	constructor(readonly sql: string) {}
}

/** Wrap a trusted SurrealQL expression for use as a field {@link AbstractType.default | default}. */
export function expr(sql: string): SurqlExpression {
	return new SurqlExpression(sql);
}

/**
 * A field default: a static value, a function producing one (called each time
 * a query is built), or a {@link SurqlExpression} evaluated by SurrealDB.
 */
export type DefaultValue<T = unknown> = T | (() => T) | SurqlExpression;

/** Marks a type that carries a default, making it optional on create. */
export type HasDefault = { readonly _default: DefaultValue };

export abstract class AbstractType<T = unknown, A = T> {
	abstract readonly name: string;
	abstract readonly expected: string | [string, string, ...string[]];

	/** The value a read gives. */
	infer = undefined as unknown as T;
	/**
	 * The value a write takes: `infer`, except that an array or a set may be
	 * readonly, at any depth.
	 */
	accept = undefined as unknown as A;

	/**
	 * This type as a [Standard Schema](https://standardschema.dev), installed on
	 * the prototype by `installStandardSchema`. Declared here rather than by
	 * augmenting this module, since the published declarations are bundled and
	 * an augmentation of `./types/classes` would name a module they do not have.
	 */
	declare readonly "~standard": StandardSchemaProps<unknown, T>;

	/**
	 * This type as an Effect Schema. Decoding a value the database returned
	 * gives a `T`, converted where the type converts (a `DateTime` to a `Date`,
	 * say); its type side is what a written value is checked against.
	 */
	get effectSchema(): Schema.Codec<T, unknown> {
		return schemaOf(this) as unknown as Schema.Codec<T, unknown>;
	}

	/**
	 * Build this type's Effect Schema. Called once per type, through
	 * {@link effectSchema}; not meant to be called directly.
	 *
	 * @internal
	 */
	abstract buildSchema(): Schema.Top;

	/** Whether `value` already is a value of this type: what a write is checked against. */
	validate(value: unknown): value is T {
		return isOf(this, value);
	}

	/** The default applied on create when the field is absent. See {@link default}. */

	/**
	 * Give this field a default, applied by CREATE, INSERT and RELATE when the
	 * field is omitted. `.content()`, `.merge()` and INSERT also apply it when the
	 * key is `undefined`; `.set()` does not, because the key was supplied. The
	 * field becomes optional in create input while its output type is unchanged.
	 * Accepts a static value, a function (e.g. `() => new Date()`, evaluated per
	 * query), or an {@link expr} SurrealQL expression evaluated by the database.
	 *
	 * Returns a copy; the original type is left untouched.
	 */
	default<Self extends AbstractType>(
		this: Self,
		value: DefaultValue<Self["infer"]>,
	): Self & HasDefault {
		// The same default is what the client fills in and what `DEFINE FIELD`
		// carries, except a function, which only the client can run.
		const copy = patchDdl(this, (d) => {
			d.default = fieldDefault(value, false);
			if (d.default === undefined) delete d.default;
		}) as Self & HasDefault;
		(copy as { _default?: DefaultValue })._default = value;
		return copy;
	}

	/**
	 * Schema metadata used to generate `DEFINE FIELD`. Empty unless one of the
	 * modifiers below has been used, and never affects the inferred type.
	 */
	readonly ddl: Readonly<FieldDdl> = {};

	/**
	 * Decode `value` by this type's {@link effectSchema}, or throw if it does
	 * not match this type.
	 *
	 * @throws {TypeParseError} Naming the innermost type that failed and the
	 *   value it was given.
	 */
	parse(value: unknown): T {
		return decode(this, value) as T;
	}

	get(prop: string | number): [AbstractType, string] {
		return [new NoneType(), pathSegment(prop)];
	}

	// -------------------------------------------------------------------------
	// Schema modifiers
	//
	// Each returns a shallow clone carrying the updated metadata, mirroring the
	// immutability of the query builders (see `Query.derive`). Types are shared
	// freely — the same `t.string()` can be assigned to two fields — so mutating
	// in place would let one field's constraints leak into another.
	//
	// These are typed with a `this` *parameter* rather than a polymorphic `this`
	// return type. Both preserve the concrete subclass through a chain, but a
	// polymorphic `this` in the signature makes `AbstractType` non-assignable to
	// a subtype-constrained generic, which breaks `Workable<C, R>` inference
	// throughout the query builder.
	// -------------------------------------------------------------------------

	/**
	 * Add an `ASSERT` condition. Call more than once to require several — they
	 * are joined with `AND`.
	 */
	assert<S extends AbstractType>(this: S, condition: string): S {
		return patchDdl(this, (d) => {
			d.assert = [...(d.assert ?? []), condition];
		});
	}

	/**
	 * Set a `DEFAULT ALWAYS` value, re-applied on every update. As with
	 * {@link default}, a string is data and SurrealQL is written with {@link expr}:
	 * `t.date().defaultAlways(expr("time::now()"))`.
	 */
	defaultAlways<S extends AbstractType>(this: S, value: unknown): S {
		return patchDdl(this, (d) => {
			d.default = fieldDefault(value, true);
			if (d.default === undefined) delete d.default;
		});
	}

	/**
	 * Set a `VALUE` expression, evaluated on write.
	 *
	 * Named `valueExpr` rather than `value` because {@link LiteralType} already
	 * exposes a `value` accessor.
	 */
	valueExpr<S extends AbstractType>(this: S, expression: string): S {
		return patchDdl(this, (d) => {
			d.value = expression;
		});
	}

	/** Set a `VALUE { … }` expression, deferred until the field is read. */
	computed<S extends AbstractType>(this: S, expression: string): S {
		return patchDdl(this, (d) => {
			d.computed = expression;
		});
	}

	/** Mark the field `READONLY` — it cannot be changed after creation. */
	readonly<S extends AbstractType>(this: S): S {
		return patchDdl(this, (d) => {
			d.readonly = true;
		});
	}

	/** Mark the field `FLEXIBLE`, allowing values outside the declared type. */
	flexible<S extends AbstractType>(this: S): S {
		return patchDdl(this, (d) => {
			d.flexible = true;
		});
	}

	/**
	 * Set the field's `PERMISSIONS`: a SurrealQL clause as a string, or a rule per
	 * operation (`select`, `create` and `update`; a field has no `delete`). A rule
	 * is `"full"`, `"none"`, SurrealQL, or a typed condition built with `where()`.
	 *
	 * An operation left out takes SurrealDB's default for a field, which is
	 * `FULL`.
	 *
	 * @example
	 * ```ts
	 * t.string().permissions({
	 *   select: where((row, { auth }) => row.owner.eq(auth.id)),
	 *   update: "none",
	 * });
	 * ```
	 */
	permissions<S extends AbstractType>(this: S, rules: FieldPermissions<S>): S {
		return patchDdl(this, (d) => {
			d.permissions = rules as FieldPermissions;
		});
	}

	/** Attach a `COMMENT` to the field. */
	comment<S extends AbstractType>(this: S, text: string): S {
		return patchDdl(this, (d) => {
			d.comment = text;
		});
	}

	/** Declare the field a `REFERENCE`, optionally naming the referenced table. */
	references<S extends AbstractType>(this: S, table?: string): S {
		return patchDdl(this, (d) => {
			d.reference = { ...d.reference, table };
		});
	}

	/** Set what happens to this field when the record it references is deleted. */
	onDelete<S extends AbstractType>(this: S, action: OnDeleteAction): S {
		return patchDdl(this, (d) => {
			d.reference = { ...d.reference, onDelete: action };
		});
	}

	/**
	 * Record previous names for this field so a rename is migrated as a rename —
	 * the value is carried across — rather than as a drop and a create.
	 */
	was<S extends AbstractType>(this: S, ...names: string[]): S {
		return patchDdl(this, (d) => {
			d.previousNames = [...(d.previousNames ?? []), ...names];
		});
	}
}

/** The `DEFAULT` clause a default value stands for, or `undefined` for one the database cannot run. */
function fieldDefault(
	value: unknown,
	always: boolean,
): FieldDefault | undefined {
	if (typeof value === "function") return undefined;
	if (value instanceof SurqlExpression) {
		return { value: value.sql, always, expression: true };
	}
	return { value, always };
}

/** Clone `type`, applying `patch` to a copy of its DDL metadata. */
function patchDdl<S extends AbstractType>(
	type: S,
	patch: (draft: FieldDdl) => void,
): S {
	const next = Object.assign(
		Object.create(Object.getPrototypeOf(type)),
		type,
	) as S;
	const draft: FieldDdl = { ...type.ddl };
	patch(draft);
	(next as { ddl: FieldDdl }).ddl = draft;
	return next;
}

export class LiteralType<
	T extends string | number | boolean,
> extends AbstractType<T> {
	name = "literal" as const;
	get expected() {
		return `\`${this.value}\``;
	}

	constructor(private _value: T) {
		super();
	}

	get value() {
		return this._value;
	}

	buildSchema(): Schema.Top {
		return Schema.Literal(this.value);
	}
}

export class StringType extends AbstractType<string> {
	name = "string" as const;
	expected = "string";

	buildSchema(): Schema.Top {
		return Schema.String;
	}
}

export class NumberType extends AbstractType<number> {
	name = "number" as const;
	expected = "number";

	buildSchema(): Schema.Top {
		return Schema.Number;
	}
}

/**
 * An integer too large for a JS `number` to hold exactly, such as the
 * nanoseconds `time::nano()` returns. The SDK decodes those as `bigint`.
 */
export class BigIntType extends AbstractType<bigint> {
	name = "bigint" as const;
	expected = "bigint";

	/**
	 * A `bigint`. A safe integer the SDK decoded as a `number` (a small value,
	 * such as a date near the epoch) decodes to a `bigint`, so the result always
	 * has the declared type.
	 */
	buildSchema(): Schema.Top {
		return converting(
			this,
			(value) =>
				typeof value === "bigint" ||
				(typeof value === "number" && Number.isSafeInteger(value)),
			(value): value is bigint => typeof value === "bigint",
			(value) => (typeof value === "number" ? BigInt(value) : value) as bigint,
		);
	}
}

export class BoolType extends AbstractType<boolean> {
	name = "bool" as const;
	expected = "boolean";

	buildSchema(): Schema.Top {
		return Schema.Boolean;
	}
}

export class NullType extends AbstractType<null> {
	name = "null" as const;
	expected = "null";

	buildSchema(): Schema.Top {
		return Schema.Null;
	}
}

export class NoneType extends AbstractType<undefined> {
	name = "none" as const;
	expected = "undefined";

	buildSchema(): Schema.Top {
		return Schema.Undefined;
	}
}

export class NeverType extends AbstractType<never> {
	name = "never" as const;
	expected = "never";

	buildSchema(): Schema.Top {
		return Schema.Never;
	}
}

export class DateType extends AbstractType<Date> {
	name = "date" as const;
	expected = "Date";
	/**
	 * A `Date`, or a SurrealDB `DateTime`, which a write may carry as it is and
	 * which decodes to a `Date`.
	 */
	buildSchema(): Schema.Top {
		return converting(this, isDateLike, isDateLike, (value) =>
			value instanceof Date ? value : (value as { toDate(): Date }).toDate(),
		);
	}
}

export class DurationType extends AbstractType<Duration> {
	name = "duration" as const;
	expected = "Duration";

	buildSchema(): Schema.Top {
		return Schema.instanceOf(Duration);
	}
}

export class PointType extends AbstractType<GeometryPoint> {
	name = "point" as const;
	expected = "GeometryPoint";

	buildSchema(): Schema.Top {
		return Schema.instanceOf(GeometryPoint);
	}
}

export class UuidType extends AbstractType<Uuid> {
	name = "uuid" as const;
	expected = "Uuid";

	buildSchema(): Schema.Top {
		return Schema.instanceOf(Uuid);
	}
}

export class OptionType<T extends AbstractType> extends AbstractType<
	T["infer"] | undefined,
	T["accept"] | undefined
> {
	name = "option" as const;
	get expected() {
		return `Option<${this.schema.expected}>`;
	}

	constructor(private _schema: T) {
		super();
	}

	get schema() {
		return this._schema;
	}

	/**
	 * `undefined`, or a value of the inner type, decoded by it so its
	 * conversions (e.g. dates) apply. A defined value that fails fails as the
	 * inner type.
	 */
	buildSchema(): Schema.Top {
		return Schema.Union([Schema.Undefined, schemaOf(this.schema)]);
	}
}

export class RecordType<
	Tb extends string | undefined = undefined,
> extends AbstractType<RecordId<Tb extends string ? Tb : string>> {
	name = "record" as const;
	get expected() {
		if (this._tb === undefined) return "RecordId";
		const tables = Array.isArray(this._tb) ? this._tb : [this._tb];
		return `RecordId<${tables.join(" | ")}>`;
	}

	constructor(private _tb: Tb | readonly Tb[]) {
		super();
	}

	get tb(): Tb | readonly Tb[] {
		return this._tb;
	}

	buildSchema(): Schema.Top {
		const tb = this._tb;
		return guard(this, (value): value is RecordId => {
			if (!(value instanceof RecordId)) return false;
			if (tb === undefined) return true;
			const table = String(value.table);
			return Array.isArray(tb) ? tb.some((t) => t === table) : tb === table;
		});
	}
}

/**
 * The result of a graph traversal (e.g. `->authored->post`). A traversal yields
 * an array of record links to the table it lands on, so its inferred type is
 * `RecordId<Tb>[]`. Carrying the target table name on `.tb` lets `.select()` and
 * further `.out()`/`.in()`/`.both()` steps resolve against it, while the array
 * `infer` keeps a bare traversal (dropped straight into a projection) correctly
 * typed.
 */
export class GraphType<Tb extends string = string> extends AbstractType<
	RecordId<Tb>[]
> {
	name = "graph" as const;
	get expected() {
		return `array<record<${String(this._tb)}>>`;
	}

	constructor(private _tb: Tb) {
		super();
	}

	get tb() {
		return this._tb;
	}

	buildSchema(): Schema.Top {
		const tb = this._tb;
		return Schema.Array(
			guard(
				this,
				(value): value is RecordId =>
					value instanceof RecordId &&
					(tb === "*" || String(value.table) === tb),
			),
		);
	}
}

export type ObjectTypeInner = Record<string, AbstractType>;
export class ObjectType<
	// biome-ignore lint/suspicious/noExplicitAny: a bare `ObjectType` must also match object types whose inferred value is a class instance (see `table()` linked to a class)
	T extends ObjectTypeInner = any,
> extends AbstractType<
	{
		[K in keyof T]: T[K]["infer"];
	} & {},
	{
		[K in keyof T]: T[K]["accept"];
	} & {}
> {
	name = "object" as const;
	get expected() {
		let str = "{";
		for (const [key, val] of Object.entries(this.schema)) {
			str += ` ${key}: ${val.expected},`;
		}
		return `${str} }`;
	}

	constructor(private _schema: T) {
		super();
	}

	get schema() {
		return this._schema;
	}

	/**
	 * A Struct of the fields, each decoded by its type. A field whose type admits
	 * `undefined` may be left out. Keys outside the schema are kept as they
	 * are.
	 */
	buildSchema(): Schema.Top {
		return structOf(this.schema);
	}

	get(prop: string | number): [AbstractType, string] {
		if (prop in this.schema) {
			return [this.schema[prop as keyof T]!, pathSegment(prop)];
		}

		return [new NoneType(), pathSegment(prop)];
	}
}

export class ArrayType<
	T extends AbstractType[] | AbstractType = AbstractType[] | AbstractType,
> extends AbstractType<
	T extends AbstractType[]
		? { [K in keyof T]: T[K] extends AbstractType ? T[K]["infer"] : never }
		: T extends AbstractType
			? T["infer"][]
			: never,
	T extends AbstractType[]
		? {
				readonly [K in keyof T]: T[K] extends AbstractType
					? T[K]["accept"]
					: never;
			}
		: T extends AbstractType
			? readonly T["accept"][]
			: never
> {
	name = "array" as const;
	get expected() {
		let str = "[";
		if (Array.isArray(this.schema)) {
			for (const val of this.schema) {
				str += ` ${val.expected},`;
			}
		} else {
			str += ` ${this.schema.expected},`;
		}
		return `${str} ]`;
	}

	/**
	 * @param _schema - The element type, or a tuple of types
	 * @param _max - The most elements the array may hold, as SurrealDB's
	 *   `array<T, max>`. SurrealQL takes a maximum only — a lower bound is a
	 *   parse error — so a minimum has to be an `ASSERT`.
	 */
	constructor(
		private _schema: T,
		private _max?: number,
	) {
		super();
	}

	get schema() {
		return this._schema;
	}

	/** The declared maximum length, if any. */
	get max() {
		return this._max;
	}

	/** Whether `length` is within the declared maximum, if there is one. */
	protected withinBound(length: number): boolean {
		return this._max === undefined || length <= this._max;
	}

	/**
	 * An array of the element type, or a tuple of exactly the given types, with
	 * no more elements than the declared maximum.
	 */
	buildSchema(): Schema.Top {
		const schema = this.schema;
		const length = Array.isArray(schema) ? schema.length : undefined;
		const fits = (value: readonly unknown[]) =>
			this.withinBound(value.length) &&
			(length === undefined || value.length === length);
		const elements = Array.isArray(schema)
			? Schema.Tuple(schema.map(schemaOf))
			: Schema.Array(schemaOf(schema));
		return guard(
			this,
			(value): value is unknown[] => Array.isArray(value) && fits(value),
		).pipe(
			Schema.decodeTo(
				owned(
					this,
					(elements as Schema.Codec<readonly unknown[]>).check(
						Schema.makeFilter(fits),
					),
				),
			),
		);
	}

	get(prop: number): [AbstractType, string] {
		const i = Number.parseInt(prop as unknown as string, 10);
		if (Array.isArray(this.schema)) {
			if (i in this.schema) {
				return [
					this.schema[i as keyof T] as AbstractType,
					`[${JSON.stringify(i)}]`,
				];
			}
		} else {
			return [
				new UnionType([this.schema, new NoneType()]),
				`[${JSON.stringify(i)}]`,
			];
		}

		return [new NoneType(), `[${JSON.stringify(i)}]`];
	}
}

export class UnionType<T extends AbstractType[]> extends AbstractType<
	T extends AbstractType[]
		? {
				[K in keyof T]: T[K] extends AbstractType ? T[K]["infer"] : never;
			}[number]
		: never,
	T extends AbstractType[]
		? {
				[K in keyof T]: T[K] extends AbstractType ? T[K]["accept"] : never;
			}[number]
		: never
> {
	name = "union" as const;
	get expected() {
		return this.schema.map((val) => val.expected) as [
			string,
			string,
			...string[],
		];
	}

	constructor(private _schema: T) {
		super();
	}

	get schema() {
		return this._schema;
	}

	/**
	 * A value of the first member it already is a value of, decoded by that
	 * member so its conversions (e.g. dates) apply. A value of none of them
	 * fails as the union.
	 */
	buildSchema(): Schema.Top {
		return Schema.Union(
			this.schema.map((member) =>
				guard(this, (value): value is unknown => member.validate(value)).pipe(
					Schema.decodeTo(schemaOf(member)),
				),
			),
		);
	}
}

// ---------------------------------------------------------------------------
// Numeric widths
//
// SurrealDB distinguishes `int`, `float` and `decimal`, and a schema must be
// able to say which it means or a migration cannot emit the right `DEFINE
// FIELD`. All three keep `name = "number"` so they inherit the number function
// family — dispatch in `getFunctions()` is keyed on `name`, so renaming them
// would silently strip `.add()`, `.gte()` and friends from those fields.
// ---------------------------------------------------------------------------

/** A whole number. Narrower than {@link NumberType}: rejects fractional values. */
export class IntType extends NumberType {
	buildSchema(): Schema.Top {
		return Schema.Number.check(Schema.isInt());
	}
}

/** A floating-point number. Identical to {@link NumberType} at runtime. */
export class FloatType extends NumberType {}

/**
 * An arbitrary-precision decimal.
 *
 * SurrealDB returns these as `Decimal` instances to preserve precision, so the
 * inferred type admits both that and a plain `number` (which is what you get
 * back from a server that widened the value). Nothing is converted on parse —
 * narrowing a `Decimal` to a JS `number` would defeat the point of the type.
 */
export class DecimalType extends AbstractType<Decimal | number> {
	// Keep the number function family; see the note above.
	name = "number" as const;
	expected = "Decimal | number";

	buildSchema(): Schema.Top {
		return Schema.Union([Schema.instanceOf(Decimal), Schema.Number]);
	}
}

/**
 * Raw binary data.
 *
 * Reads and writes use different shapes: the SDK sends a `Uint8Array` but
 * returns the stored bytes as an `ArrayBuffer`. Only {@link parse} accepts the
 * latter, so `validate` keeps describing what a write may carry.
 */
export class BytesType extends AbstractType<Uint8Array> {
	name = "bytes" as const;
	expected = "Uint8Array";

	/** Decodes an `ArrayBuffer` to a `Uint8Array` over its bytes, without copying. */
	buildSchema(): Schema.Top {
		return converting(
			this,
			(value) => value instanceof Uint8Array || value instanceof ArrayBuffer,
			(value): value is Uint8Array => value instanceof Uint8Array,
			(value) =>
				value instanceof ArrayBuffer
					? new Uint8Array(value)
					: (value as Uint8Array),
		);
	}
}

/** The geometry kinds SurrealDB can constrain a `geometry<…>` field to. */
export type GeometryKind =
	| "point"
	| "line"
	| "polygon"
	| "multipoint"
	| "multiline"
	| "multipolygon"
	| "collection"
	| "feature";

/** A geometry value, optionally constrained to one kind. */
export class GeometryType<
	K extends GeometryKind | undefined = undefined,
> extends AbstractType<Geometry> {
	name = "geometry" as const;
	get expected() {
		return this._kind ? `Geometry<${this._kind}>` : "Geometry";
	}

	constructor(private _kind?: K) {
		super();
	}

	get kind(): K | undefined {
		return this._kind;
	}

	buildSchema(): Schema.Top {
		return Schema.instanceOf(Geometry);
	}
}

/**
 * A bounded range of values.
 *
 * SurrealDB has no element type for ranges — `range<int>` is a parse error, and
 * `INFO FOR TABLE` reports a bare `range` — so this carries no inner type.
 */
export class RangeType extends AbstractType<Range<unknown, unknown>> {
	name = "range" as const;
	expected = "Range";

	buildSchema(): Schema.Top {
		return Schema.instanceOf(Range);
	}
}

/** Any value at all. Accepts everything, including `undefined`. */
export class AnyType extends AbstractType<unknown> {
	name = "any" as const;
	expected = "any";

	buildSchema(): Schema.Top {
		return Schema.Unknown;
	}
}

/**
 * A set: an unordered collection of unique values, which SurrealDB accepts
 * and returns as a JavaScript `Set` (never an array).
 *
 * Sets have their own function family (`set::`), distinct from `array::`.
 */
export class SetType<
	T extends AbstractType = AbstractType,
> extends AbstractType<Set<T["infer"]>, ReadonlySet<T["accept"]>> {
	name = "set" as const;
	get expected() {
		return `Set<${this._schema.expected}>`;
	}

	/**
	 * @param _schema - The element type
	 * @param _max - The most members the set may hold, as `set<T, max>`
	 */
	constructor(
		private _schema: T,
		private _max?: number,
	) {
		super();
	}

	get schema() {
		return this._schema;
	}

	/** The declared maximum size, if any. */
	get max() {
		return this._max;
	}

	/**
	 * A `Set` of the element type, of no more members than the declared
	 * maximum. Decoding gives a new `Set` of the decoded members.
	 */
	buildSchema(): Schema.Top {
		const max = this._max;
		const fits = (value: ReadonlySet<unknown>) =>
			max === undefined || value.size <= max;
		return guard(
			this,
			(value): value is Set<unknown> => value instanceof Set && fits(value),
		).pipe(
			Schema.decodeTo(
				owned(
					this,
					(
						Schema.ReadonlySet(schemaOf(this._schema)) as Schema.Codec<
							ReadonlySet<unknown>
						>
					).check(Schema.makeFilter(fits)),
				),
			),
		);
	}
}

/** A `Date`, or an object that converts to one, as the SDK's `DateTime` does. */
function isDateLike(value: unknown): value is Date {
	if (value instanceof Date) return true;
	return (
		typeof value === "object" &&
		value !== null &&
		"toDate" in value &&
		typeof (value as { toDate: unknown }).toDate === "function"
	);
}

/** The fields given as a Struct, which keeps keys outside them. */
export function structOf(fields: Record<string, AbstractType>): Schema.Top {
	const struct: Record<string, Schema.Top> = {};
	for (const [key, type] of Object.entries(fields)) {
		const schema = schemaOf(type);
		struct[key] = isOf(type, undefined)
			? (Schema.optionalKey(schema as Schema.Codec<unknown>) as Schema.Top)
			: schema;
	}
	return Schema.StructWithRest(Schema.Struct(struct as Schema.Struct.Fields), [
		Schema.Record(Schema.String, Schema.Unknown),
	]);
}
