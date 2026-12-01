import {
	type Bindings,
	type Err,
	err,
	type Ok,
	ok,
	type ServerFailure,
	type Statement,
	statement,
} from "surrealdb";
import { type DuplicateSurrealError, OrmError } from "../error";
import { duplicateInstall } from "./request";

/**
 * The failure of a statement's `decode`: the server's answer did not fit the
 * query's result type. What surqlize threw while parsing it, such as a
 * {@link TypeParseError}, is its `cause`.
 */
export class QueryDecodeError extends OrmError<"QueryDecodeError"> {
	override readonly _tag = "QueryDecodeError" as const;

	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "QueryDecodeError";
	}
}

/**
 * What a surqlize statement's `classify` gives for a server failure: the
 * server's own error, as `await query` rejects with it, or a
 * {@link DuplicateSurrealError} when the failure is the one a duplicated
 * `surrealdb` install causes.
 */
export type QueryFailure = ServerFailure | DuplicateSurrealError;

/**
 * A surqlize query as a statement of the SDK's protocol, version 1. It takes no
 * arguments, since the query's values were bound when it was built; it decodes
 * to `T`, the query's own result type; and it classifies a server failure as
 * surqlize does.
 */
export type QueryStatement<T> = Statement<
	[],
	Ok<Bindings>,
	Ok<T> | Err<QueryDecodeError>,
	(error: ServerFailure) => QueryFailure
>;

/** A server failure as surqlize reports it. */
export function classifyFailure(error: ServerFailure): QueryFailure {
	return duplicateInstall(error) ?? error;
}

/**
 * The statement for a compiled query: its text, its bindings, and `parse` for
 * the answer of its statement. As `await query` does, the result is the first
 * statement's answer.
 */
export function queryStatement<T>(
	text: string,
	bindings: Bindings,
	parse: (value: unknown) => T,
): QueryStatement<T> {
	const bound = ok(Object.freeze({ ...bindings }));
	return statement({
		text,
		bind: (): Ok<Bindings> => bound,
		decode: (results): Ok<T> | Err<QueryDecodeError> => {
			if (results.length === 0) {
				return err(
					new QueryDecodeError("Expected one statement's answer, got none"),
				);
			}
			try {
				return ok(parse(results[0]));
			} catch (cause) {
				return err(
					new QueryDecodeError(
						cause instanceof Error ? cause.message : String(cause),
						{ cause },
					),
				);
			}
		},
		classify: classifyFailure,
	});
}
