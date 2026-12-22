import { Effect, Schema } from "effect";

/**
 * Who sent a request: you, signed in through Cloudflare Access, or automation, which holds
 * the stage's Access service token and acts for coding agents and CI. Both edit as `user` in
 * the history; this tells them apart.
 */
export const Principal = Schema.Literals(["owner", "automation"]).annotate({
  identifier: "Principal",
});
export type Principal = typeof Principal.Type;

/**
 * A principal field in a stored shape. Rows of stored version 1 predate principals and were
 * all written by the owner, so a missing field decodes as `owner`. Encoding always writes it.
 */
export const RecordedPrincipal = Principal.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed<Principal>("owner")),
);
