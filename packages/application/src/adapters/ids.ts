import { NodeKey, ParamKey, RunId, TurnId, WorkspaceId } from "@pokus/domain";
import { Clock, Effect, Layer, Random, Schema } from "effect";
import { Ids } from "../ports.ts";

const crockford = "0123456789abcdefghjkmnpqrstvwxyz";

/** A lowercase ULID: 10 characters of milliseconds, then 16 random ones. */
const ulid = Effect.gen(function* () {
  let millis = yield* Clock.currentTimeMillis;
  let time = "";
  for (let index = 0; index < 10; index++) {
    time = crockford.charAt(millis % 32) + time;
    millis = Math.floor(millis / 32);
  }
  let random = "";
  for (let index = 0; index < 16; index++)
    random += crockford.charAt(yield* Random.nextIntBetween(0, 31));
  return time + random;
});

const prefixed = <S extends Schema.Decoder<unknown>>(prefix: string, schema: S) =>
  Effect.map(ulid, (id) => Schema.decodeUnknownSync(schema)(`${prefix}_${id}`));

/** Ids from the clock and the random generator, so tests get them from TestClock and a seed. */
export const ulidIds = Layer.succeed(Ids, {
  workspace: prefixed("w", WorkspaceId),
  node: prefixed("n", NodeKey),
  param: prefixed("p", ParamKey),
  run: prefixed("r", RunId),
  turn: prefixed("t", TurnId),
});
