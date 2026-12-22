import { Cursor, CursorInvalid } from "@pokus/contracts";
import { EventSeq } from "@pokus/domain";
import { Effect, Option, Result, Schema } from "effect";

/** How many items a page holds when the request sets no limit. */
export const defaultPageSize = 50;

/** A page of `items`, after the item whose id the cursor holds. */
export const pageOf = <T>(
  items: ReadonlyArray<T>,
  idOf: (item: T) => string,
  cursor: Option.Option<Cursor>,
  limit: Option.Option<number>,
) => {
  const size = Option.getOrElse(limit, () => defaultPageSize);
  const start = Option.match(cursor, {
    onNone: () => 0,
    onSome: (after) => items.findIndex((item) => idOf(item) === after) + 1,
  });
  if (start === 0 && Option.isSome(cursor)) return Effect.fail(new CursorInvalid());
  const page = items.slice(start, start + size);
  const last = page.at(-1);
  return Effect.succeed({
    items: page,
    next:
      start + size < items.length && last !== undefined
        ? Option.some(Cursor.make(idOf(last)))
        : Option.none<Cursor>(),
  });
};

const historyCursor = /^h([0-9]{1,9})$/;
const decodeSeq = Schema.decodeUnknownResult(EventSeq);

/** The event a history cursor continues before. */
export const beforeOf = (cursor: Option.Option<Cursor>) =>
  Option.match(cursor, {
    onNone: () => Effect.succeed(Option.none<EventSeq>()),
    onSome: (text) => {
      const seq = decodeSeq(Number(historyCursor.exec(text)?.[1] ?? Number.NaN));
      return Result.isSuccess(seq)
        ? Effect.succeed(Option.some(seq.success))
        : Effect.fail(new CursorInvalid());
    },
  });
