import { ContentHash } from "@pokus/domain";
import { Effect, Layer, Schema } from "effect";
import { Hasher } from "../ports.ts";

const decodeHash = Schema.decodeUnknownSync(ContentHash);
const encoder = new TextEncoder();

/** SHA-256 with Web Crypto, which both Node and Workers provide. */
export const webCryptoHasher = Layer.succeed(Hasher, {
  sha256: (text) =>
    Effect.promise(async () => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
      return decodeHash(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    }),
});
