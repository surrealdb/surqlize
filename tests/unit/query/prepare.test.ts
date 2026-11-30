import { describe, expect, test } from "bun:test";
import { BoundQuery, RecordId, Table } from "surrealdb";
import type { SurrealConnection } from "../../../src";
import { orm, t, table } from "../../../src";

// Compile-time equality assertion helper.
type Equal<A, B> =
	(<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
		? true
		: false;

/** The answer the decoder of a prepared query gives. */
type Answer<P extends { decoder: { "~standard": { types?: unknown } } }> =
	NonNullable<P["decoder"]["~standard"]["types"]> extends { output: infer O }
		? O
		: never;

const user = table("user", { name: t.string(), email: t.string() });
const db = orm({} as SurrealConnection, user);

describe("Query.prepare()", () => {
	test("compiles into a BoundQuery with the query string and bindings", () => {
		const prepared = db
			.select("user")
			.return((u) => ({ fullName: u.name, email: u.email }))
			.prepare();

		expect(prepared).toBeInstanceOf(BoundQuery);
		expect(prepared.query).toContain("SELECT VALUE");
		expect(prepared.query).toContain("fullName");
		// The table is passed as a binding, not inlined.
		expect(Object.values(prepared.bindings)).toContainEqual(new Table("user"));
	});

	test("preserves the inferred result type for surreal.query()", () => {
		const prepared = db
			.select("user")
			.return((u) => ({ fullName: u.name, email: u.email }))
			.prepare();

		// The SDK types `surreal.query(text, { decoder })` by the decoder, so the
		// prepared query's decoder must give `[ResultType]` (one entry per statement).
		type R = Answer<typeof prepared>;
		const _check: Equal<R, readonly [{ fullName: string; email: string }[]]> =
			true;
		expect(_check).toBe(true);
	});

	test("a bare table select prepares as the full-row schema", () => {
		const prepared = db.select("user").prepare();
		type R = Answer<typeof prepared>;
		const _check: Equal<
			R,
			readonly [
				{
					id: import("surrealdb").RecordId<"user">;
					name: string;
					email: string;
				}[],
			]
		> = true;
		expect(_check).toBe(true);
		expect(prepared.query).toContain("SELECT");
	});

	test("its decoder parses the SDK's answer with the query's own schema", () => {
		const prepared = db.select("user").prepare();
		const row = { id: new RecordId("user", "a"), name: "a", email: "a@x.io" };

		const decoded = prepared.decoder["~standard"].validate([[row]]);
		expect(decoded).toEqual({ value: [[row]] });

		const refused = prepared.decoder["~standard"].validate([[{ id: 1 }]]);
		expect(refused.issues?.length).toBeGreaterThan(0);

		const twoStatements = prepared.decoder["~standard"].validate([[], []]);
		expect("issues" in twoStatements).toBe(true);
	});
});
