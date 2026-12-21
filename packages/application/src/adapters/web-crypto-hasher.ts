import { ContentHash } from "@pokus/domain";
import { Effect, Layer, Schema } from "effect";
import { Hasher } from "../ports.ts";

const decodeHash = Schema.decodeUnknownSync(ContentHash);
const encoder = new TextEncoder();

/** SHA-256 of bytes with Web Crypto, which both Node and Workers provide. */
export const contentHashOf = (content: Uint8Array): Effect.Effect<ContentHash> =>
  Effect.promise(async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(content)));
    return decodeHash(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
  });

/** SHA-256 of text in UTF-8. */
export const webCryptoHasher = Layer.succeed(Hasher, {
  sha256: (text) => contentHashOf(encoder.encode(text)),
});
