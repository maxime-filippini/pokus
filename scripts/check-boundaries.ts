import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import { runMain } from "@effect/platform-node-shared/NodeRuntime";
import { Effect } from "effect";
import { findBoundaryViolations, readWorkspaces } from "./boundaries.ts";

readWorkspaces.pipe(
  Effect.flatMap((workspaces) => {
    const issues = findBoundaryViolations(workspaces);
    return issues.length === 0
      ? Effect.logInfo(`Checked dependency direction across ${workspaces.length} workspaces`)
      : Effect.sync(() => {
          console.error(["Dependency direction violations:", ...issues].join("\n  "));
          process.exitCode = 1;
        });
  }),
  Effect.provide(NodeFileSystem.layer),
  runMain,
);
