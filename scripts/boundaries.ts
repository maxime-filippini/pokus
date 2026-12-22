import { Effect, Exit, FileSystem, Schema } from "effect";
import { posix } from "node:path";

const scope = "@pokus/";

/**
 * Project packages each workspace may import, from Anankai's docs/architecture.md.
 * A workspace missing from this table fails the check until its edges are decided.
 */
export const allowedImports: ReadonlyMap<string, readonly string[]> = new Map([
  ["packages/domain", []],
  ["packages/application", ["domain"]],
  ["packages/persistence", ["application", "domain"]],
  ["packages/contracts", ["domain"]],
  ["apps/server", ["application", "contracts", "domain", "persistence"]],
  ["apps/web", ["contracts"]],
  ["apps/cli", ["contracts"]],
  ["infra", ["server"]],
  // A client of a URL: it reaches the server only over HTTP, through what any client may use.
  ["e2e", ["cli", "contracts"]],
]);

/** Only `infra` may use Alchemy or Cloudflare-specific packages and modules. */
const platformSpecifier =
  /^(alchemy($|\/)|@alchemy\.run\/|@cloudflare\/|cloudflare:|miniflare($|\/)|wrangler($|\/))/;
const platformWorkspace = "infra";

export interface Workspace {
  /** Directory relative to the repository root, such as `apps/server` or `infra`. */
  readonly dir: string;
  readonly manifest: string;
  /** TypeScript sources keyed by path relative to `dir`. */
  readonly sources: ReadonlyMap<string, string>;
}

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  }),
);
const decodeManifest = Schema.decodeUnknownExit(Manifest);

const specifiers = (source: string) =>
  [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g)].flatMap(([, s]) =>
    s === undefined ? [] : [s],
  );

/** Lists every import or declared dependency that crosses a forbidden workspace edge. */
export function findBoundaryViolations(workspaces: readonly Workspace[]): string[] {
  const issues: string[] = [];
  for (const { dir, manifest, sources } of workspaces) {
    const allowed = allowedImports.get(dir);
    if (allowed === undefined) {
      issues.push(`${dir}: add the workspace to allowedImports in scripts/boundaries.ts`);
      continue;
    }
    const decoded = decodeManifest(manifest);
    if (Exit.isFailure(decoded)) {
      issues.push(`${dir}/package.json: invalid manifest`);
      continue;
    }
    const { name, dependencies, devDependencies, peerDependencies } = decoded.value;
    if (name !== scope + posix.basename(dir))
      issues.push(`${dir}/package.json: name must be ${scope}${posix.basename(dir)}`);
    const declared = Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies })
      .filter((dependency) => dependency.startsWith(scope))
      .map((dependency) => dependency.slice(scope.length));
    for (const target of declared)
      if (!allowed.includes(target))
        issues.push(`${dir}/package.json: may not depend on ${scope}${target}`);
    if (dir !== platformWorkspace)
      for (const dependency of Object.keys({
        ...dependencies,
        ...devDependencies,
        ...peerDependencies,
      }))
        if (platformSpecifier.test(dependency))
          issues.push(`${dir}/package.json: ${dependency} belongs in ${platformWorkspace}`);

    for (const [file, source] of sources) {
      for (const specifier of specifiers(source)) {
        const at = `${dir}/${file}: ${specifier}`;
        if (dir !== platformWorkspace && platformSpecifier.test(specifier)) {
          issues.push(`${at} belongs in ${platformWorkspace}`);
        } else if (specifier.startsWith(scope)) {
          const target = specifier.slice(scope.length);
          if (target.includes("/")) issues.push(`${at} reaches past the package's public export`);
          else if (!allowed.includes(target)) issues.push(`${at} crosses a forbidden edge`);
          else if (!declared.includes(target)) issues.push(`${at} is not declared in package.json`);
        } else if (specifier.startsWith(".")) {
          const resolved = posix.join(dir, posix.dirname(file), specifier);
          if (!resolved.startsWith(dir + "/")) issues.push(`${at} leaves the workspace`);
        }
      }
    }
  }
  return issues;
}

const ignoredDirectories = /(^|\/)(node_modules|dist|\.alchemy)(\/|$)/;

/** Reads `infra`, `e2e` and every workspace under `apps/` and `packages/` from the current directory. */
export const readWorkspaces = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dirs: string[] = [];
  for (const group of ["apps", "packages"])
    if (yield* fs.exists(group))
      for (const name of (yield* fs.readDirectory(group)).toSorted()) dirs.push(`${group}/${name}`);
  for (const dir of [platformWorkspace, "e2e"]) if (yield* fs.exists(dir)) dirs.push(dir);
  const workspaces: Workspace[] = [];
  for (const dir of dirs) {
    const sources = new Map<string, string>();
    for (const file of yield* fs.readDirectory(dir, { recursive: true }))
      if (/\.[cm]?tsx?$/.test(file) && !ignoredDirectories.test(file))
        sources.set(file, yield* fs.readFileString(`${dir}/${file}`));
    workspaces.push({ dir, manifest: yield* fs.readFileString(`${dir}/package.json`), sources });
  }
  return workspaces;
});
