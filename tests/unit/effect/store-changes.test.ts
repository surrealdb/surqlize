/**
 * `storeChanges`: a store query's snapshots as a Stream, which subscribes to
 * the query while it runs and lets go of it when it ends.
 */
import { describe, expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import {
	type LiveMessage,
	QueryStore,
	type QueryStoreDeps,
	type StoreSnapshot,
} from "../../../src";
import { storeChanges } from "../../../src/effect";

type Row = { id: string; n: number };

function fake() {
	const state = {
		rows: [{ id: "a", n: 1 }] as Row[],
		handler: undefined as ((m: LiveMessage<Row>) => void) | undefined,
		stops: 0,
	};
	const deps: QueryStoreDeps<Row> = {
		mode: "direct",
		idleMs: 5,
		debounceMs: 1,
		keyOf: (row) => row.id,
		keyOfId: (id) => String(id),
		fetch: async () => state.rows.map((row) => ({ ...row })),
		live: async (handler) => {
			state.handler = handler;
			return () => {
				state.stops++;
			};
		},
	};
	return { store: new QueryStore<Row>(deps), state };
}

const rowsOf = (snapshot: StoreSnapshot<Row>) =>
	snapshot.status === "success" ? snapshot.data.map((row) => row.n) : [];

describe("storeChanges", () => {
	test("gives the snapshot now, then each new one", async () => {
		const { store } = fake();
		const snapshots = await Effect.runPromise(
			storeChanges(store).pipe(
				Stream.takeUntil((snapshot) => snapshot.status === "success"),
				Stream.runCollect,
			),
		);
		const statuses = Array.from(snapshots, (snapshot) => snapshot.status);
		expect(statuses[0]).toBe("loading");
		expect(statuses.at(-1)).toBe("success");
		const last = Array.from(snapshots).at(-1);
		expect(last && rowsOf(last)).toEqual([1]);
	});

	test("follows the live query's changes", async () => {
		const { store, state } = fake();
		const seen = await Effect.runPromise(
			storeChanges(store).pipe(
				Stream.map(rowsOf),
				Stream.tap((rows) =>
					Effect.sync(() => {
						if (rows.length === 1 && state.handler) {
							state.handler({
								action: "CREATE",
								recordId: "b",
								value: { id: "b", n: 2 },
							} as unknown as LiveMessage<Row>);
						}
					}),
				),
				Stream.takeUntil((rows) => rows.length === 2),
				Stream.runCollect,
			),
		);
		expect(Array.from(seen).at(-1)).toEqual([1, 2]);
	});

	test("unsubscribes when the stream ends, and the query stops", async () => {
		const { store, state } = fake();
		await Effect.runPromise(
			storeChanges(store).pipe(
				Stream.takeUntil((snapshot) => snapshot.status === "success"),
				Stream.runDrain,
			),
		);
		// The store stops its live query once it has been idle for `idleMs`.
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(state.stops).toBe(1);
	});
});
