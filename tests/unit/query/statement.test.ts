import { describe, expect, test } from "bun:test";
import {
	type Capability,
	type ExecuteFailure,
	RecordId,
	SurrealAlreadyExistsError,
	Table,
	type ValueOf,
} from "surrealdb";
import type { PromiseQueryable } from "surrealdb/promise";
import type { QueryFailure, SurrealConnection } from "../../../src";
import {
	classifyFailure,
	DuplicateSurrealError,
	orm,
	QueryDecodeError,
	TypeParseError,
	t,
	table,
} from "../../../src";

// Compile-time equality assertion helper.
type Equal<A, B> =
	(<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
		? true
		: false;

/** What a statement's `decode` gives, as the SDK's `execute` types it. */
type Decoded<S> = S extends { decode: (results: never) => infer O }
	? ValueOf<O>
	: never;

/** What the SDK's `execute` fails with for a statement. */
type Failure<S> = S extends {
	bind: (...args: never) => infer B;
	decode: (results: never) => infer O;
	classify: infer F;
}
	? ExecuteFailure<B, O, F>
	: never;

/** The SDK's Promise client, for the types of its `execute`; never called. */
declare const surreal: PromiseQueryable<Capability.All>;

const user = table("user", {
	name: t.string(),
	email: t.string(),
	age: t.number(),
});
const db = orm({} as SurrealConnection, user);

describe("Query.statement()", () => {
	test("is a statement of the SDK's protocol, version 1", () => {
		const stmt = db.select("user").statement();

		expect(stmt["~surrealdb/statement"]).toBe(1);
		expect(Object.isFrozen(stmt)).toBe(true);
		expect(stmt.text).toBe(db.select("user").prepare().query);
		expect(typeof stmt.bind).toBe("function");
		expect(typeof stmt.decode).toBe("function");
		expect(stmt.classify).toBe(classifyFailure);
	});

	test("binds the query's values and takes no arguments", () => {
		const query = db.select("user").where((u) => u.age.gte(18));
		const bound = query.statement().bind();

		expect(bound).toEqual({ ok: true, value: query.prepare().bindings });
		expect(Object.values(bound.value)).toContainEqual(new Table("user"));
		expect(Object.values(bound.value)).toContain(18);
	});

	test("decodes the first answer as the query parses it", () => {
		const stmt = db.select("user").statement();
		const row = {
			id: new RecordId("user", "ann"),
			name: "Ann",
			email: "ann@example.com",
			age: 30,
		};

		const decoded = stmt.decode([[row]]);
		expect(decoded).toEqual({ ok: true, value: [row] });
	});

	test("an answer that does not fit is a QueryDecodeError", () => {
		const stmt = db.select("user").statement();

		const decoded = stmt.decode([[{ name: 1 }]]);
		expect(decoded.ok).toBe(false);
		if (decoded.ok) return;
		expect(decoded.error).toBeInstanceOf(QueryDecodeError);
		expect(decoded.error._tag).toBe("QueryDecodeError");
		expect(decoded.error.cause).toBeInstanceOf(TypeParseError);

		const none = stmt.decode([]);
		expect(none.ok).toBe(false);
	});

	test("keeps a server failure, and names a duplicated install", () => {
		const server = new SurrealAlreadyExistsError({
			message: "Database record `user:a` already exists",
			kind: "AlreadyExists",
		} as never);
		expect(classifyFailure(server)).toBe(server);

		// A failure of another copy of `surrealdb` is not of this copy's classes.
		const foreign = Object.assign(
			new Error("Cannot execute CREATE statement using value: {  }"),
			{ _tag: "SurrealQueryError" },
		);
		const classified = classifyFailure(foreign as never);
		expect(classified).toBeInstanceOf(DuplicateSurrealError);
		expect(classified._tag).toBe("DuplicateSurrealError");
	});

	test("validates the data it writes, as `await` does", () => {
		const write = db
			.create("user")
			.content({ name: 1 as never, email: "e", age: 1 })
			.validated();
		expect(() => write.statement()).toThrow();
	});

	test("a prepared query gives the same statement", () => {
		const query = db.select("user").where((u) => u.age.gte(18));
		const prepared = query.prepare().statement();
		const direct = query.statement();

		expect(prepared.text).toBe(direct.text);
		expect(prepared.bind()).toEqual(direct.bind());
	});
});

describe("the statement's types", () => {
	test("execute answers with the query's own result type", () => {
		const select = db
			.select("user")
			.return((u) => ({ who: u.name, years: u.age }));
		const write = db.create("user").content({ name: "a", email: "b", age: 1 });
		const prepared = select.prepare();

		// Never called: their types are what the compiler gives the calls.
		const viaSdk = () => surreal.execute(select.statement(), []);
		const viaOrm = () => db.execute(select.statement());
		const writeViaSdk = () => surreal.execute(write.statement(), []);
		const preparedViaSdk = () => surreal.execute(prepared.statement(), []);

		type Own = Awaited<typeof select>;
		const sdk: Equal<Awaited<ReturnType<typeof viaSdk>>, Own> = true;
		const ormSame: Equal<Awaited<ReturnType<typeof viaOrm>>, Own> = true;
		const decoded: Equal<
			Decoded<ReturnType<typeof select.statement>>,
			Own
		> = true;
		const written: Equal<
			Awaited<ReturnType<typeof writeViaSdk>>,
			Awaited<typeof write>
		> = true;
		const preparedSame: Equal<
			Awaited<ReturnType<typeof preparedViaSdk>>,
			Own
		> = true;
		const notUnknown: Equal<Own, unknown> = false;

		expect([sdk, ormSame, decoded, written, preparedSame, notUnknown]).toEqual([
			true,
			true,
			true,
			true,
			true,
			false,
		]);
	});

	test("execute fails with the transport's failures, a decode error and surqlize's classification", () => {
		type F = Failure<ReturnType<ReturnType<typeof db.select>["statement"]>>;
		const decode: Extract<F, QueryDecodeError> extends never ? false : true =
			true;
		const classified: Extract<F, DuplicateSurrealError> extends never
			? false
			: true = true;
		const server: Equal<Extract<F, QueryFailure>, QueryFailure> = true;
		expect([decode, classified, server]).toEqual([true, true, true]);
	});

	test("a statement takes no arguments", () => {
		const stmt = db.select("user").statement();
		// @ts-expect-error: the query's values were bound when it was built
		stmt.bind(1);
		expect(stmt["~surrealdb/statement"]).toBe(1);
	});
});
