import { Schema, SchemaGetter } from "effect";
import { type AbstractType, ObjectType, structOf } from "../types";
import { guard } from "../types/effect-schema";
import type { ModelClass } from "../utils/model";

/**
 * The object type of a table linked to a class: rows parse into instances of
 * the class, and the inferred type is the row fields plus the class instance.
 */
// Internal: reachable by type through `TableSchema.schema`, but not part of the
// package's named exports.
export class ModelType<
	Fd extends Record<string, AbstractType> = Record<string, AbstractType>,
	I = unknown,
> extends ObjectType<Fd> {
	declare infer: ObjectType<Fd>["infer"] & I;
	declare accept: ObjectType<Fd>["accept"] & I;

	constructor(
		fields: Fd,
		readonly model: ModelClass,
	) {
		super(fields);
	}

	override get effectSchema(): Schema.Codec<
		ObjectType<Fd>["infer"] & I,
		unknown
	> {
		return super.effectSchema as unknown as Schema.Codec<
			ObjectType<Fd>["infer"] & I,
			unknown
		>;
	}

	/** Decode a row into an instance of the linked class. */
	override parse(value: unknown): this["infer"] {
		return super.parse(value) as this["infer"];
	}

	/**
	 * The row's Struct, decoded and then hydrated into an instance of the
	 * linked class. A written value is checked as a row: it need not be an
	 * instance.
	 */
	override buildSchema(): Schema.Top {
		const row = structOf(this.schema);
		const isRow = Schema.is(row);
		const prototype = this.model.prototype;
		return row.pipe(
			Schema.decodeTo(
				guard(this, (value): value is object => isRow(value)),
				{
					decode: SchemaGetter.transform((value: unknown) =>
						Object.assign(Object.create(prototype), value),
					),
					encode: SchemaGetter.transform((value: object): unknown => value),
				},
			),
		);
	}
}
