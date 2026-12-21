import { Duration, Schema, SchemaTransformation } from "effect";

/**
 * What every write carries in its `Idempotency-Key` header: a key the client makes up for
 * one change, such as a UUID, and sends again on every retry of that change. The server
 * remembers each key per caller and per endpoint, with a fingerprint of the request body.
 * A retry with the same body gets the first answer back, and the change is not repeated.
 * The same key with a different body fails with `IdempotencyKeyReused`. To make the same
 * change again on purpose, use a new key.
 */
export const IdempotencyKey = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_-]{16,128}$/)).pipe(
  Schema.brand("IdempotencyKey"),
);
export type IdempotencyKey = typeof IdempotencyKey.Type;

/** The header every write takes. */
export const writeHeaders = { "idempotency-key": IdempotencyKey };

/** Where a page ends, as the server wrote it. Clients pass it back unread. */
export const Cursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).pipe(
  Schema.brand("Cursor"),
);
export type Cursor = typeof Cursor.Type;

/** The most items any page holds. */
export const maxPageSize = 100;

/** How many items a page should hold, 1 to `maxPageSize`. Lists default to 50. */
export const PageLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxPageSize }));

/** The query every paged list takes. */
export const pageQuery = {
  cursor: Schema.OptionFromOptionalKey(Cursor),
  limit: Schema.OptionFromOptionalKey(PageLimit),
};

/** One page of a list, and the cursor of the next page, if there is one. */
export const Page = <S extends Schema.Top>(item: S) =>
  Schema.Struct({
    items: Schema.Array(item).check(Schema.isMaxLength(maxPageSize)),
    next: Schema.Option(Cursor),
  });

/** The longest a client may wait for a workspace to settle in one request. */
export const maxSettleTimeout = Duration.seconds(30);

/** How long the `settled` endpoint waits when no timeout is given. */
export const defaultSettleTimeout = Duration.seconds(10);

const timeoutText = /^([0-9]{1,5})(ms|s)$/;

/**
 * A wait, written as whole seconds or milliseconds: `10s`, `500ms`. At most 30 seconds, so
 * a request never outlives what a Worker may hold open.
 */
export const SettleTimeout = Schema.String.check(Schema.isPattern(timeoutText)).pipe(
  Schema.decodeTo(
    Schema.Duration.check(
      Schema.makeFilter(
        (wait) =>
          Duration.isLessThanOrEqualTo(wait, maxSettleTimeout) || "the timeout is at most 30s",
      ),
    ),
    SchemaTransformation.transform({
      decode: (text) => {
        const [, amount = "0", unit] = timeoutText.exec(text) ?? [];
        return unit === "s" ? Duration.seconds(Number(amount)) : Duration.millis(Number(amount));
      },
      encode: (wait) => {
        const millis = Duration.toMillis(wait);
        return millis % 1000 === 0 ? `${millis / 1000}s` : `${millis}ms`;
      },
    }),
  ),
);

/** What you ask the agent, in the chat or with ⌘K. */
export const Prompt = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)).pipe(
  Schema.brand("Prompt"),
);
export type Prompt = typeof Prompt.Type;
