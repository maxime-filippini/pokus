import { describe, expect, it } from "@effect/vitest";
import { findBoundaryViolations, type Workspace } from "./boundaries.ts";

/** Builds a workspace from its declared dependency names and its `[path, source]` files. */
const workspace = (
  dir: string,
  dependencies: readonly string[],
  sources: ReadonlyArray<readonly [string, string]> = [],
): Workspace => ({
  dir,
  manifest: JSON.stringify({
    name: `@pokus/${dir.split("/").at(-1)}`,
    dependencies: Object.fromEntries(dependencies.map((name) => [name, "workspace:*"])),
  }),
  sources: new Map(sources),
});

describe("dependency direction", () => {
  it("accepts imports along permitted edges", () => {
    const server = workspace(
      "apps/server",
      ["@pokus/application", "effect"],
      [
        [
          "src/index.ts",
          'import { runNode } from "@pokus/application";\n' +
            'export * from "./routes/workspaces.ts";\nimport { Effect } from "effect";',
        ],
        ["test/http.test.ts", 'import { routes } from "../src/index.ts";'],
      ],
    );
    const infra = workspace(
      "infra",
      ["@pokus/server", "@alchemy.run/cloudflare"],
      [
        [
          "src/worker.ts",
          'import * as Cloudflare from "@alchemy.run/cloudflare";\n' +
            'import { routes } from "@pokus/server";\nimport "cloudflare:workers";',
        ],
      ],
    );
    expect(findBoundaryViolations([server, infra])).toEqual([]);
  });

  it("rejects upward imports, deep imports, undeclared and escaping relative imports", () => {
    const domain = workspace(
      "packages/domain",
      ["@pokus/application"],
      [
        ["src/node.ts", 'import type { NodeRepository } from "@pokus/application";'],
        ["src/dataset.ts", 'const db = await import("../../persistence/src/sql.ts");'],
      ],
    );
    const server = workspace(
      "apps/server",
      [],
      [
        [
          "src/index.ts",
          'import { Node } from "@pokus/domain";\n' +
            'import { internal } from "@pokus/application/src/internal.ts";\n' +
            'import { routes } from "@pokus/infra";',
        ],
      ],
    );
    expect(findBoundaryViolations([domain, server])).toEqual([
      "packages/domain/package.json: may not depend on @pokus/application",
      "packages/domain/src/node.ts: @pokus/application crosses a forbidden edge",
      "packages/domain/src/dataset.ts: ../../persistence/src/sql.ts leaves the workspace",
      "apps/server/src/index.ts: @pokus/domain is not declared in package.json",
      "apps/server/src/index.ts: @pokus/application/src/internal.ts reaches past the package's public export",
      "apps/server/src/index.ts: @pokus/infra crosses a forbidden edge",
    ]);
  });

  it.each(["apps/web", "apps/cli"])("keeps %s to public contracts", (dir) => {
    const client = workspace(
      dir,
      ["@pokus/server", "@pokus/contracts"],
      [
        ["src/App.ts", 'import { routes } from "@pokus/server";'],
        ["src/client.ts", 'import { pokusClient } from "@pokus/contracts";'],
      ],
    );
    expect(findBoundaryViolations([client])).toEqual([
      `${dir}/package.json: may not depend on @pokus/server`,
      `${dir}/src/App.ts: @pokus/server crosses a forbidden edge`,
    ]);
  });

  it("keeps the end-to-end suite a client: no server internals", () => {
    const suite = workspace(
      "e2e",
      ["@pokus/cli", "@pokus/contracts", "@pokus/server", "@pokus/infra"],
      [
        ["src/suite.ts", 'import { connect } from "@pokus/cli";\nimport "@pokus/contracts";'],
        ["scenarios/build.e2e.ts", 'import { routes } from "@pokus/server";'],
      ],
    );
    expect(findBoundaryViolations([suite])).toEqual([
      "e2e/package.json: may not depend on @pokus/server",
      "e2e/package.json: may not depend on @pokus/infra",
      "e2e/scenarios/build.e2e.ts: @pokus/server crosses a forbidden edge",
    ]);
  });

  it("keeps Alchemy and Cloudflare inside infra", () => {
    const server = workspace(
      "apps/server",
      ["alchemy", "@cloudflare/workers-types"],
      [
        [
          "src/index.ts",
          'import * as Cloudflare from "@alchemy.run/cloudflare";\n' +
            'import { env } from "cloudflare:workers";\nimport type { HttpEffect } from "alchemy/Http";',
        ],
      ],
    );
    expect(findBoundaryViolations([server])).toEqual([
      "apps/server/package.json: alchemy belongs in infra",
      "apps/server/package.json: @cloudflare/workers-types belongs in infra",
      "apps/server/src/index.ts: @alchemy.run/cloudflare belongs in infra",
      "apps/server/src/index.ts: cloudflare:workers belongs in infra",
      "apps/server/src/index.ts: alchemy/Http belongs in infra",
    ]);
  });

  it("requires a decision before adding an unknown workspace", () => {
    expect(findBoundaryViolations([workspace("packages/reports", [])])).toEqual([
      "packages/reports: add the workspace to allowedImports in scripts/boundaries.ts",
    ]);
  });
});
