#!/usr/bin/env node
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { pokus } from "./cli.ts";

NodeRuntime.runMain(
  Effect.provide(pokus, Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
);
