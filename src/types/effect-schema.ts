import {
	Cause,
	Exit,
	Schema,
	SchemaGetter,
	SchemaIssue,
	SchemaParser,
} from "effect";
import { TypeParseError } from "../error";
import type { AbstractType } from "./classes";

/**
 * The annotation that ties a node of a derived Effect Schema to the surqlize
 * type it came from, so a failure names the type that failed, as it always
 * has.
 */
const OWNER = "surqlize/type";

/** The parse options every decode runs with: the failing value is kept for the error. */
const OPTIONS = { reportInput: true } as const;

/** Each type's derived Schema, its decoder and its guard, built once. */
const cache = new WeakMap<
	AbstractType,
	{
		readonly schema: Schema.Top;
		decode?: (value: unknown) => Exit.Exit<unknown, SchemaIssue.Issue>;
		is?: (value: unknown) => boolean;
	}
>();

function entry(type: AbstractType) {
	let found = cache.get(type);
	if (!found) {
		found = { schema: owned(type, type.buildSchema()) };
		cache.set(type, found);
	}
	return found;
}

/** `type` as an Effect Schema, built once per type. */
export function schemaOf(type: AbstractType): Schema.Codec<unknown, unknown> {
	return entry(type).schema as Schema.Codec<unknown, unknown>;
}

/** Mark `schema` as derived from `type`. */
export function owned<S extends Schema.Top>(type: AbstractType, schema: S): S {
	return schema.annotate({ [OWNER]: type }) as S;
}

/**
 * A schema whose values are exactly those `is` admits: a value it decodes is
 * returned as it is.
 */
export function guard<T>(
	type: AbstractType,
	is: (value: unknown) => value is T,
): Schema.Codec<T, T> {
	return owned(type, Schema.declare(is));
}

/**
 * A schema that admits the values `accepts` admits, converts them with `to`, and
 * whose own values are those `is` admits. Decoding a result converts it;
 * checking a write asks only `is`.
 */
export function converting<T>(
	type: AbstractType,
	accepts: (value: unknown) => boolean,
	is: (value: unknown) => value is T,
	to: (value: unknown) => T,
): Schema.Codec<T, unknown> {
	return guard(type, (value): value is unknown => accepts(value)).pipe(
		Schema.decodeTo(guard(type, is), {
			decode: SchemaGetter.transform(to),
			encode: SchemaGetter.transform((value: T): unknown => value),
		}),
	);
}

/** Whether `value` is already a value of `type`: what a write is checked against. */
export function isOf(type: AbstractType, value: unknown): boolean {
	const found = entry(type);
	found.is ??= Schema.is(found.schema);
	return found.is(value);
}

/**
 * Decode `value` by `type`'s Schema.
 *
 * @throws {TypeParseError} Naming the innermost type that failed, and the value
 *   it was given.
 */
export function decode(type: AbstractType, value: unknown): unknown {
	const found = entry(type);
	found.decode ??= SchemaParser.decodeUnknownExit(
		found.schema as Schema.Codec<unknown, unknown>,
		OPTIONS,
	);
	const exit = found.decode(value);
	if (Exit.isSuccess(exit)) return exit.value;
	const failure = Cause.squash(exit.cause);
	if (!SchemaIssue.isIssue(failure)) throw failure;
	throw parseError(type, failure);
}

function ownerOf(issue: SchemaIssue.Issue): AbstractType | undefined {
	const ast = "ast" in issue ? issue.ast : undefined;
	return ast?.annotations?.[OWNER] as AbstractType | undefined;
}

/** The type at `key` inside `type`, for a failure that names no schema of its own. */
function child(type: AbstractType, key: PropertyKey): AbstractType {
	const inner = (type as { schema?: unknown }).schema;
	if (type.name === "object" && inner && typeof inner === "object") {
		const field = (inner as Record<PropertyKey, AbstractType>)[key];
		if (field) return field;
	}
	if (type.name === "array" && Array.isArray(inner)) {
		const element = inner[Number(key)] as AbstractType | undefined;
		if (element) return element;
	}
	return type;
}

/**
 * The error `type`'s hand-written parser threw for the same value: the
 * innermost type that failed, and what it was given.
 */
function parseError(
	type: AbstractType,
	issue: SchemaIssue.Issue,
): TypeParseError {
	let owner = type;
	let current = issue;
	for (;;) {
		owner = ownerOf(current) ?? owner;
		switch (current._tag) {
			case "Pointer":
				for (const key of current.path) owner = child(owner, key);
				current = current.issue;
				continue;
			case "Encoding":
				current = current.issue;
				continue;
			case "Composite":
				current = current.issues[0];
				continue;
			case "AnyOf": {
				// An option that failed is its inner type that failed.
				if (owner.name === "option") {
					const inner = (owner as unknown as { schema: AbstractType }).schema;
					const first = current.issues[0];
					if (first) {
						owner = inner;
						current = first;
						continue;
					}
					return new TypeParseError(inner.name, inner.expected, current.input);
				}
				return new TypeParseError(owner.name, owner.expected, current.input);
			}
			case "Filter":
				return new TypeParseError(
					owner.name,
					owner.expected,
					current.input ?? current.issue.input,
				);
			default:
				return new TypeParseError(owner.name, owner.expected, current.input);
		}
	}
}
