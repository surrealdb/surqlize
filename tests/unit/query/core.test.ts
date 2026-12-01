/**
 * The core of Surqlize: its errors are tagged with literal tags, each
 * operation's error channel names exactly what it can fail with, retries are
 * a `Schedule`, and nothing of it is written with `async`, `await` or
 * `new Promise`. The type assertions are held by `bun run type-check`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type {
	CallFailure,
	Capability,
	Surreal,
	SurrealDecodeError,
	TransactionFailure,
} from "surrealdb";
import {
	DuplicateSurrealError,
	OrmError,
	QueryDecodeError,
	TypeParseError,
	t,
	ValidationError,
} from "../../../src";
import {
	type AnyQuery,
	executeBatch,
	executeQuery,
	executeStatement,
	executeText,
	executeTransaction,
	invokeApi,
	type OrmFailure,
	onSurreal,
	type Port,
	runFunction,
	sent,
} from "../../../src/query/core";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
		? true
		: false;
type Expect<T extends true> = T;

/** Each of Surqlize's errors has a literal tag. */
export type _OrmErrorTag = Expect<Equal<OrmError["_tag"], "OrmError">>;
export type _ValidationErrorTag = Expect<
	Equal<ValidationError["_tag"], "ValidationError">
>;
export type _DuplicateTag = Expect<
	Equal<DuplicateSurrealError["_tag"], "DuplicateSurrealError">
>;
export type _DecodeTag = Expect<
	Equal<QueryDecodeError["_tag"], "QueryDecodeError">
>;
export type _ParseTag = Expect<Equal<TypeParseError["_tag"], "TypeParseError">>;

/** `catchTag("OrmError")` takes a plain OrmError and leaves its subclasses. */
const mixed = Effect.fail(new OrmError("x") as OrmError | ValidationError);
const caught = mixed.pipe(Effect.catchTag("OrmError", () => Effect.void));
export type _Caught = Expect<
	Equal<Effect.Error<typeof caught>, ValidationError>
>;

/** Each operation of the core fails with exactly what it names. Never called. */
const operations = (query: AnyQuery, port: Port<CallFailure, never>) => ({
	query: executeQuery(query, port, {}),
	batch: executeBatch([query], port, {}),
	run: runFunction("f", [], t.number(), () => {}, port, {}),
	api: invokeApi("/x", "get", undefined, () => {}, port, {}),
	text: executeText("INFO FOR DB", port, {}),
	onSurreal: onSurreal((p) => executeQuery(query, p, {})),
	transaction: executeTransaction(() => Effect.succeed(1)),
});
type Ops = ReturnType<typeof operations>;
type Decoded = CallFailure | SurrealDecodeError | OrmFailure;
export type _QueryE = Expect<Equal<Effect.Error<Ops["query"]>, Decoded>>;
export type _BatchE = Expect<Equal<Effect.Error<Ops["batch"]>, Decoded>>;
export type _RunE = Expect<Equal<Effect.Error<Ops["run"]>, Decoded>>;
export type _ApiE = Expect<
	Equal<Effect.Error<Ops["api"]>, CallFailure | OrmFailure>
>;
export type _TextE = Expect<Equal<Effect.Error<Ops["text"]>, CallFailure>>;
export type _OnSurrealR = Expect<
	Equal<Effect.Services<Ops["onSurreal"]>, Surreal>
>;
export type _TxE = Expect<
	Equal<Effect.Error<Ops["transaction"]>, TransactionFailure>
>;
export type _TxR = Expect<
	Equal<Effect.Services<Ops["transaction"]>, Surreal | Capability.Transactions>
>;
void [operations, executeStatement];

describe("the core", () => {
	test("each of Surqlize's errors carries its literal tag at run time", () => {
		expect(new OrmError("x")._tag).toBe("OrmError");
		expect(new ValidationError([])._tag).toBe("ValidationError");
		expect(new DuplicateSurrealError()._tag).toBe("DuplicateSurrealError");
		expect(new QueryDecodeError("x")._tag).toBe("QueryDecodeError");
		expect(new TypeParseError("n", "string", 1)._tag).toBe("TypeParseError");
		expect(new ValidationError([])).toBeInstanceOf(OrmError);
	});

	test(".retry() is a Schedule: exponential backoff, capped, a set number of times", async () => {
		const at: number[] = [];
		const failing = Effect.suspend(() => {
			at.push(performance.now());
			return Effect.fail("conflict" as const);
		});
		const result = await Effect.runPromise(
			Effect.flip(
				sent(failing, {
					retry: {
						attempts: 3,
						retryDelay: 20,
						retryDelayMultiplier: 2,
						retryDelayMax: 30,
						retryable: () => true,
					},
				}),
			),
		);
		expect(result).toBe("conflict");
		expect(at).toHaveLength(4);
		const waits = at.slice(1).map((time, i) => time - (at[i] ?? 0));
		// 20ms, then 40ms capped at 30ms, then 30ms.
		expect(waits[0]).toBeGreaterThanOrEqual(18);
		expect(waits[1]).toBeGreaterThanOrEqual(28);
		expect(waits[2]).toBeGreaterThanOrEqual(28);
	});

	test("a failure that is not retryable is not sent again", async () => {
		let sends = 0;
		const failing = Effect.suspend(() => {
			sends += 1;
			return Effect.fail("other" as const);
		});
		await Effect.runPromise(
			Effect.flip(sent(failing, { retry: { retryable: () => false } })),
		);
		expect(sends).toBe(1);
	});

	// `effect/index.ts` is left to the store's own work: its `makeStore` is not the core's.
	test("no async, await or new Promise in the core, its facade or the ORM", () => {
		const root = join(import.meta.dir, "../../../src");
		const code = (file: string) =>
			readFileSync(join(root, file), "utf8")
				// Comments are prose, and may say "await".
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/.*$/gm, "");
		const files = [
			"error.ts",
			"query/core.ts",
			"query/request.ts",
			"query/abstract.ts",
			"query/batch.ts",
			"query/api.ts",
			"query/statement.ts",
			"query/transaction.ts",
			"query/facade.ts",
			"schema/orm.ts",
		];
		for (const file of files) {
			expect({
				file,
				found: code(file).match(/(?<![.\w])(?:async|await)\b/g),
			}).toEqual({ file, found: null });
		}
		for (const file of files) {
			expect({ file, found: code(file).match(/new Promise\b/g) }).toEqual({
				file,
				found: null,
			});
		}
	});
});
