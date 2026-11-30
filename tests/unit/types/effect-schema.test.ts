/**
 * Each value type gives an Effect Schema, a table's fields give a Struct, and
 * that Schema is what decodes results and checks writes. The `Equal` types at
 * the end hold the Schema's type to the type surqlize infers: `bun run
 * type-check` fails when they drift.
 */
import { describe, expect, test } from "bun:test";
import { Schema, SchemaGetter } from "effect";
import {
	DateTime,
	Decimal,
	Duration,
	GeometryPoint,
	Range,
	RecordId,
	Uuid,
} from "surrealdb";
import {
	type AbstractType,
	edge,
	StringType,
	TypeParseError,
	t,
	table,
} from "../../../src";
import { parseWritten } from "../../../src/query/write-result";

/** A string the database stores in upper case: its Schema converts on decode. */
class Upper extends StringType {
	override buildSchema() {
		return Schema.String.pipe(
			Schema.decodeTo(Schema.String, {
				decode: SchemaGetter.transform((s: string) => s.toUpperCase()),
				encode: SchemaGetter.transform((s: string) => s),
			}),
		);
	}
}

/** A string of at least three characters: its Schema refuses a shorter one. */
class Code extends StringType {
	override buildSchema() {
		return Schema.String.check(Schema.isMinLength(3));
	}
}

class Person {
	declare name: string;
	get greeting() {
		return `hi ${this.name}`;
	}
}

const user = table("user", {
	name: t.string(),
	born: t.date(),
	nick: t.option(t.string()),
	tags: t.array(t.string()),
});

describe("the Effect Schema of a value type", () => {
	test("every value type gives one, which decodes what parse decodes", () => {
		const cases: [AbstractType, unknown][] = [
			[t.string(), "a"],
			[t.number(), 1.5],
			[t.int(), 2],
			[t.float(), 2.5],
			[t.decimal(), new Decimal("1.25")],
			[t.bigint(), 3n],
			[t.bool(), true],
			[t.null(), null],
			[t.none(), undefined],
			[t.literal("x"), "x"],
			[t.date(), new Date(0)],
			[t.duration(), new Duration("1h")],
			[t.uuid(), new Uuid("01890b8e-4c8f-7000-8000-000000000000")],
			[t.point(), new GeometryPoint([1, 2])],
			[t.geometry(), new GeometryPoint([1, 2])],
			[t.range(), new Range(undefined, undefined)],
			[t.record("user"), new RecordId("user", "a")],
			[t.option(t.string()), undefined],
			[t.union([t.string(), t.number()]), 4],
			[t.array(t.number()), [1, 2]],
			[t.array([t.string(), t.number()]), ["a", 1]],
			[t.set(t.string()), new Set(["a"])],
			[t.object({ a: t.string() }), { a: "x" }],
			[t.bytes(), new Uint8Array([1])],
			[t.any(), { anything: 1 }],
		];
		for (const [type, value] of cases) {
			expect(Schema.isSchema(type.effectSchema)).toBe(true);
			expect(Schema.decodeUnknownSync(type.effectSchema)(value)).toEqual(
				type.parse(value),
			);
		}
	});

	test("conversions happen in the Schema: dates, bigints and bytes", () => {
		const at = new Date("2024-01-02T03:04:05Z");
		expect(
			Schema.decodeUnknownSync(t.date().effectSchema)(new DateTime(at)),
		).toEqual(at);
		expect(Schema.decodeUnknownSync(t.bigint().effectSchema)(5)).toBe(5n);
		const bytes = Schema.decodeUnknownSync(t.bytes().effectSchema)(
			new Uint8Array([7]).buffer,
		);
		expect(bytes).toBeInstanceOf(Uint8Array);
	});

	test("parse decodes through the type's Schema", () => {
		expect(new Upper().parse("abc")).toBe("ABC");
		expect(t.object({ code: new Upper() }).parse({ code: "a" })).toEqual({
			code: "A",
		});
		expect(t.array(new Upper()).parse(["a", "b"])).toEqual(["A", "B"]);
		expect(t.option(new Upper()).parse("q")).toBe("Q");
	});

	test("a write is checked through the type's Schema", () => {
		const coupon = table("coupon", { code: new Code() });
		expect(new Code().validate("ab")).toBe(false);
		expect(coupon.safeParse({ code: "abc" }).success).toBe(true);
		const refused = coupon.safeParse({ code: "ab" });
		expect(refused.success).toBe(false);
		if (!refused.success) {
			expect(refused.error.issues.map((i) => i.path)).toEqual(["code"]);
		}
	});

	test("a failure is a TypeParseError naming the innermost type", () => {
		const shape = t.object({
			when: t.date(),
			list: t.array(t.object({ n: t.number() })),
			maybe: t.option(t.int()),
		});
		const row = { when: new Date(0), list: [{ n: 1 }, { n: "two" }] };
		expect(() => shape.parse(row)).toThrow(TypeParseError);
		expect(() => shape.parse(row)).toThrow("Expected number but found two");
		expect(() => shape.parse({ ...row, list: [], maybe: 1.5 })).toThrow(
			"Expected number but found 1.5",
		);
		expect(() => shape.parse({ list: [] })).toThrow(
			"Expected Date but found undefined",
		);
		expect(() => t.union([t.string(), t.number()]).parse(true)).toThrow(
			"Expected string or number but found true",
		);
		try {
			t.array(t.string(), 1).parse(["a", "b"]);
			throw new Error("parsed");
		} catch (error) {
			expect(error).toBeInstanceOf(TypeParseError);
			expect((error as TypeParseError).name).toBe("array");
		}
	});
});

describe("the Effect Schema of a table", () => {
	test("is a Struct of its fields, which keeps keys outside them", () => {
		expect(user.effectSchema.ast._tag).toBe("Objects");
		const at = new Date("2024-01-02T03:04:05Z");
		const row = Schema.decodeUnknownSync(user.effectSchema)({
			id: new RecordId("user", "a"),
			name: "Ada",
			born: new DateTime(at),
			tags: ["x"],
			extra: 1,
		});
		expect(row.born).toEqual(at);
		expect(row.nick).toBeUndefined();
		expect((row as unknown as { extra: number }).extra).toBe(1);
		expect(Schema.is(user.effectSchema)(row)).toBe(true);
		expect(Schema.is(user.effectSchema)({ ...row, name: 1 })).toBe(false);
	});

	test("a table linked to a class decodes rows into its instances", () => {
		const person = table("person", { name: t.string() }, Person);
		const row = Schema.decodeUnknownSync(person.effectSchema)({
			id: new RecordId("person", "p"),
			name: "Bo",
		});
		expect(row).toBeInstanceOf(Person);
		expect(row.greeting).toBe("hi Bo");
	});

	test("a write's returned rows decode through their fields' Schemas", () => {
		const rows = t.array(t.object({ code: new Upper(), born: t.date() }));
		const at = new Date("2024-01-02T03:04:05Z");
		const [first, second] = parseWritten(rows, [
			{ code: "a", born: new DateTime(at) },
			{ code: "b" },
		]) as Record<string, unknown>[];
		expect(first).toEqual({ code: "A", born: at });
		expect(second).toEqual({ code: "B" });
		expect(() => parseWritten(rows, [{ born: "soon" }])).toThrow(
			"Expected Date but found soon",
		);
	});

	test("an edge's Schema holds in and out", () => {
		const likes = edge("user", "likes", "user", { at: t.date() });
		expect(
			Schema.is(likes.effectSchema)({
				id: new RecordId("likes", "l"),
				in: new RecordId("user", "a"),
				out: new RecordId("post", "b"),
				at: new Date(),
			}),
		).toBe(false);
	});
});

/** Invariant type equality: drift in either direction fails, and `any` equals nothing but `any`. */
type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
type Expect<T extends true> = T;
type TypeOf<S extends { readonly Type: unknown }> = S["Type"];

const person = table("person", { name: t.string() }, Person);
const likes = edge("user", "likes", "post", { at: t.date() });

export type _Table = Expect<
	Equal<TypeOf<typeof user.effectSchema>, typeof user.type>
>;
export type _TableShape = Expect<
	Equal<
		TypeOf<typeof user.effectSchema>,
		{
			name: string;
			born: Date;
			nick: string | undefined;
			tags: string[];
			id: RecordId<"user">;
		}
	>
>;
export type _Model = Expect<
	Equal<TypeOf<typeof person.effectSchema>, typeof person.type>
>;
export type _ModelInstance = Expect<
	TypeOf<typeof person.effectSchema> extends Person ? true : false
>;
export type _Edge = Expect<
	Equal<TypeOf<typeof likes.effectSchema>, typeof likes.type>
>;
export type _Field = Expect<
	Equal<
		TypeOf<typeof user.schema.schema.born.effectSchema>,
		typeof user.schema.schema.born.infer
	>
>;
export type _Values = Expect<
	Equal<
		[
			TypeOf<ReturnType<typeof t.string>["effectSchema"]>,
			TypeOf<ReturnType<typeof t.bigint>["effectSchema"]>,
			TypeOf<ReturnType<typeof t.decimal>["effectSchema"]>,
			TypeOf<ReturnType<typeof t.bytes>["effectSchema"]>,
		],
		[string, bigint, Decimal | number, Uint8Array]
	>
>;
