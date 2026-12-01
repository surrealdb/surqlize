import { PubSub, type SubscriptionRef } from "effect";

/**
 * Set `ref` now, and publish the value to its changes. A snapshot must be
 * readable at once, as `useSyncExternalStore` reads it, and a reader of the
 * changes may write the next one as it is given this one: `SubscriptionRef.set`
 * would wait for its own permit there. Every write is made synchronously, so
 * none can interleave with another.
 */
export const setNow = <A>(
	ref: SubscriptionRef.SubscriptionRef<A>,
	value: A,
): void => {
	ref.value = value;
	PubSub.publishUnsafe(ref.pubsub, value);
};
