import { NodeServices } from "@effect/platform-node";
import { layer } from "@effect/vitest";
import { Layer } from "effect";
import { Suite } from "./suite.ts";

/** Scenarios of one file, on the real clock, each with the suite's client. */
export const scenarios = layer(Suite.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
});
