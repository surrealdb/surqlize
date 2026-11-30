import { describe, expect, test } from "bun:test";
import { SurrealQueryError, SurrealTimeoutError } from "surrealdb";
import {
	orm,
	type SurrealConnection,
	Transaction,
	t,
	table,
} from "../../../src";

type CallOptions = {
	signal?: AbortSignal;
	requestTimeout?: number | "none";
};

/**
 * A stand-in for the facade's `query(text, options)`: it records the call
 * options it was given and answers the (empty) result of one statement, or
 * fails with what `fail` gives for the attempt.
 */
function mockSurreal(fail?: (attempt: number) => unknown) {
	const calls: CallOptions[] = [];
	const surreal = {
		query: async (_text: string, options: CallOptions = {}) => {
			const { signal, requestTimeout } = options;
			calls.push({
				...(signal ? { signal } : {}),
				...(requestTimeout !== undefined ? { requestTimeout } : {}),
			});
			const error = fail?.(calls.length);
			if (error) throw error;
			return [[]];
		},
	} as unknown as SurrealConnection;
	return { surreal, calls };
}

const conflict = () =>
	new SurrealQueryError({
		code: -32000,
		message: "Transaction conflict: retry the transaction",
		details: { kind: "TransactionConflict" } as never,
		statement: undefined,
	});

describe("Query request options", () => {
	const user = table("user", { name: t.string() });

	test("forwards nothing when no option is set", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);

		await db.select("user");

		expect(calls).toEqual([{}]);
	});

	test(".signal() is forwarded to the SDK query", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);
		const signal = new AbortController().signal;

		await db.select("user").signal(signal);

		expect(calls).toEqual([{ signal }]);
	});

	test("signals combine: the query is abandoned when any of them aborts", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);
		const first = new AbortController();
		const second = new AbortController();

		await db.select("user").signal(first.signal).signal(second.signal);

		const combined = calls[0]?.signal;
		expect(combined?.aborted).toBe(false);
		second.abort("stop");
		expect(combined?.aborted).toBe(true);
		expect(combined?.reason).toBe("stop");
	});

	test("a missing signal changes nothing", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);

		await db.select("user").signal(undefined);

		expect(calls).toEqual([{}]);
	});

	test(".requestTimeout() is forwarded, with 0 as no limit", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);

		await db.select("user").requestTimeout(250);
		await db.select("user").requestTimeout(0);

		expect(calls).toEqual([
			{ requestTimeout: 250 },
			{ requestTimeout: "none" },
		]);
	});

	test(".retry() sends the query again after a conflict, and takes options or false", async () => {
		const retried = mockSurreal((attempt) =>
			attempt < 3 ? conflict() : undefined,
		);
		await orm(retried.surreal, user).select("user").retry({ retryDelay: 1 });
		expect(retried.calls).toHaveLength(3);

		const limited = mockSurreal(() => conflict());
		await expect(
			orm(limited.surreal, user)
				.select("user")
				.retry({ attempts: 2, retryDelay: 1 })
				.execute(),
		).rejects.toBeInstanceOf(SurrealQueryError);
		expect(limited.calls).toHaveLength(3);

		const off = mockSurreal(() => conflict());
		await expect(
			orm(off.surreal, user).select("user").retry(false).execute(),
		).rejects.toBeInstanceOf(SurrealQueryError);
		expect(off.calls).toHaveLength(1);
	});

	test(".retry() does not send again after an error that is not a conflict", async () => {
		const { surreal, calls } = mockSurreal(() => new Error("refused"));
		await expect(
			orm(surreal, user).select("user").retry({ retryDelay: 1 }).execute(),
		).rejects.toThrow("refused");
		expect(calls).toHaveLength(1);
	});

	test("options apply to every kind of query and the .then accessors", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);

		await db.create("user").set({ name: "a" }).requestTimeout(1);
		await db.update("user").set({ name: "b" }).requestTimeout(2);
		await db.delete("user").requestTimeout(3);
		await db.select("user").requestTimeout(4).then.val();
		await db.select("user").requestTimeout(5).then.at(0);

		expect(calls.map((call) => call.requestTimeout)).toEqual([1, 2, 3, 4, 5]);
	});

	test("options are immutable: each call derives a new query", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);
		const signal = new AbortController().signal;

		const base = db.select("user");
		const configured = base.signal(signal).requestTimeout(99).retry();

		expect(configured).not.toBe(base);
		await base;
		expect(calls).toEqual([{}]);

		await configured;
		expect(calls[1]).toEqual({ signal, requestTimeout: 99 });
	});

	test("a call that runs out of .requestTimeout() is a DOMException TimeoutError, the SDK's error its cause", async () => {
		const sdkError = new SurrealTimeoutError({ sent: true });
		const { surreal } = mockSurreal(() => sdkError);
		const db = orm(surreal, user);

		const error = await db
			.select("user")
			.requestTimeout(50)
			.then(
				() => undefined,
				(e: unknown) => e,
			);

		expect(error).toBeInstanceOf(DOMException);
		expect((error as DOMException).name).toBe("TimeoutError");
		expect((error as DOMException).message).toContain("50ms");
		expect((error as { cause: unknown }).cause).toBe(sdkError);
	});

	test("a timeout of the connection's own limit comes back as the SDK's error", async () => {
		const sdkError = new SurrealTimeoutError({ sent: false });
		const { surreal } = mockSurreal(() => sdkError);
		const db = orm(surreal, user);

		await expect(db.select("user").execute()).rejects.toBe(sdkError);
	});

	test("options do not change the rendered SurrealQL", () => {
		const { surreal } = mockSurreal();
		const db = orm(surreal, user);

		const base = db.select("user").where((u) => u.name.eq("a"));
		const configured = base
			.signal(new AbortController().signal)
			.requestTimeout(1)
			.retry();

		expect(configured.toString()).toBe(base.toString());
	});
});

describe("Orm.withSignal()", () => {
	const user = table("user", { name: t.string() });

	test("returns an ORM on the same connection whose queries carry the signal", async () => {
		const { surreal, calls } = mockSurreal();
		const db = orm(surreal, user);
		const signal = new AbortController().signal;

		const scopedDb = db.withSignal(signal);

		expect(scopedDb).not.toBe(db);
		expect(scopedDb.surreal).toBe(surreal);
		expect(scopedDb.tables).toBe(db.tables);
		expect(scopedDb.lookup).toBe(db.lookup);

		await scopedDb.select("user");
		await db.select("user");
		expect(calls).toEqual([{ signal }, {}]);
	});

	test("leaves the original ORM untouched", () => {
		const { surreal } = mockSurreal();
		const db = orm(surreal, user);

		db.withSignal(new AbortController().signal);

		expect(db.surreal).toBe(surreal);
		expect(db.request).toEqual({});
	});

	test("on a Transaction, returns a Transaction on the same transaction", async () => {
		const events: string[] = [];
		const handle = {
			query: async () => [[]],
		};
		const surreal = {
			withTransaction: async (
				body: (tx: typeof handle) => Promise<unknown>,
			) => {
				try {
					const result = await body(handle);
					events.push("commit");
					return result;
				} catch (error) {
					events.push("cancel");
					throw error;
				}
			},
		} as unknown as SurrealConnection;
		const db = orm(surreal, user);

		const tx = await db.transaction();
		const scoped = tx.withSignal(new AbortController().signal);

		expect(scoped).toBeInstanceOf(Transaction);
		expect(scoped).not.toBe(tx);
		expect(scoped.surreal).toBe(tx.surreal);
		await scoped.commit();
		expect(events).toEqual(["commit"]);
	});

	test("cancel() of a manual transaction cancels it and resolves", async () => {
		const events: string[] = [];
		const surreal = {
			withTransaction: async (body: (tx: object) => Promise<unknown>) => {
				try {
					const result = await body({ query: async () => [[]] });
					events.push("commit");
					return result;
				} catch (error) {
					events.push("cancel");
					throw error;
				}
			},
		} as unknown as SurrealConnection;
		const tx = await orm(surreal, user).transaction();

		await tx.cancel();
		expect(events).toEqual(["cancel"]);
	});
});
