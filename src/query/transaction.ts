import { OrmError } from "../error.ts";
import type { CreateSchemaLookup } from "../schema/lookup.ts";
import {
	commitModelTransactionLifecycle,
	invalidateModelTransactionLifecycle,
	type ModelRuntimeContext,
	type ModelTransactionLifecycle,
	registerModelContext,
} from "../schema/model.ts";
import {
	type AnyTable,
	type MappedTables,
	Orm,
	type OrmOptions,
} from "../schema/orm.ts";
import type { Query } from "./abstract.ts";
import type { SurrealTransactionHandle } from "./request.ts";

/**
 * How a {@link Transaction} ends: what `commit()` and `cancel()` call. The
 * SDK's `withTransaction` commits when its body resolves and cancels when it
 * rejects, so these settle the body that holds the transaction open.
 */
export type TransactionControl = {
	readonly commit: () => Promise<unknown>;
	readonly cancel: () => Promise<unknown>;
};

/**
 * A transaction on the server, run through the SDK's `withTransaction`.
 *
 * Provides the same query-builder methods as `Orm` (select, create, insert,
 * update, upsert, delete, relate) but routes all queries through the
 * transaction. Call `commit()` to apply changes or `cancel()` to discard them.
 */
export class Transaction<T extends AnyTable[] = AnyTable[]> extends Orm<T> {
	private readonly _handle: SurrealTransactionHandle;
	private readonly _control: TransactionControl;

	constructor(
		handle: SurrealTransactionHandle,
		control: TransactionControl,
		tables: MappedTables<T>,
		lookup: CreateSchemaLookup<T>,
		options: OrmOptions = {},
		/** What the transaction's records share; see {@link ModelTransactionLifecycle}. */
		private readonly _models?: ModelTransactionLifecycle,
	) {
		super(handle, tables, lookup, options);
		this._handle = handle;
		this._control = control;
	}

	/** A record read through this transaction: it moves to the parent ORM on commit. */
	[registerModelContext](context: ModelRuntimeContext): void {
		if (this._models?.state !== "active") return;
		context.lifecycle = this._models;
		this._models.contexts.add(context);
	}

	/**
	 * A handle on this same transaction in which every query is also bound to
	 * `signal`. It commits and cancels the transaction just as this one does.
	 *
	 * Only queries are bound to the signal: `commit()` and `cancel()` are not, so
	 * a request that is being abandoned cannot leave the outcome of a commit in
	 * doubt.
	 */
	override withSignal(signal: AbortSignal | undefined): Transaction<T> {
		const bound = super.withSignal(signal);
		return new Transaction<T>(
			this._handle,
			this._control,
			this.tables,
			this.lookup,
			{ validate: this.validation, request: bound.request },
			this._models,
		);
	}

	/** A handle on this same transaction with input validation switched on or off. */
	override validated(enabled = true): Transaction<T> {
		return new Transaction<T>(
			this._handle,
			this._control,
			this.tables,
			this.lookup,
			{ validate: enabled, request: this.request },
			this._models,
		);
	}

	/**
	 * Not available inside a transaction: a batch is itself an atomic
	 * transaction, and transactions cannot be nested. Run the queries on the
	 * transaction directly instead.
	 */
	// biome-ignore lint/suspicious/noExplicitAny: mirrors the signature of Orm.batch
	override batch(..._queries: Query<any, any>[]): never {
		throw new OrmError(
			"batch() cannot be used inside a transaction: a batch is already atomic, and transactions cannot be nested. Run the queries on the transaction instead.",
		);
	}

	/** Not available inside a transaction: transactions cannot be nested. */
	override transaction(): never {
		throw new OrmError(
			"transaction() cannot be used inside a transaction: transactions cannot be nested.",
		);
	}

	/**
	 * Commit this transaction to the datastore, applying all changes.
	 */
	commit(): Promise<void> {
		return this._control.commit().then(
			() => {
				if (this._models) commitModelTransactionLifecycle(this._models);
			},
			(error: unknown) => {
				if (this._models) invalidateModelTransactionLifecycle(this._models);
				throw error;
			},
		);
	}

	/**
	 * Cancel this transaction, discarding all changes.
	 */
	cancel(): Promise<void> {
		// The records refuse their helpers whether or not the cancel succeeds:
		// what they read is not known to have been kept.
		if (this._models) invalidateModelTransactionLifecycle(this._models);
		return this._control.cancel().then(() => undefined);
	}
}
