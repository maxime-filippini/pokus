import { createHash } from "node:crypto";
import { Schema } from "effect";
import { ContentHash } from "../src/index.ts";

/** The SHA-256 of some source, as the application computes it when saving code. */
export const hashOf = (source: string) =>
  Schema.decodeUnknownSync(ContentHash)(createHash("sha256").update(source).digest("hex"));
