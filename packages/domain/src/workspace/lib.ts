import { Result, Schema } from "effect";
import { ContentHash, LibModulePath } from "./names.ts";
import { NodeCode, Revision, restoreCode, type CodeEdit } from "./nodes.ts";

/**
 * A Python module under `lib/` that nodes import. It never runs by itself. Runs record which
 * modules they imported, so a change makes stale only the nodes that imported it.
 */
export const LibModule = Schema.Struct({ path: LibModulePath, code: NodeCode }).annotate({
  identifier: "LibModule",
});
export type LibModule = typeof LibModule.Type;

/** A proposed module breaks one of its rules. Nothing changed. */
export class LibModuleRejected extends Schema.TaggedError<LibModuleRejected>()(
  "LibModuleRejected",
  { module: LibModulePath, reason: Schema.String },
) {}

/** The module was edited from a revision that is no longer the latest. Nothing changed. */
export class LibCodeChangedSince extends Schema.TaggedError<LibCodeChangedSince>()(
  "LibCodeChangedSince",
  { module: LibModulePath, baseRevision: Revision, currentRevision: Revision },
) {}

const decodeModule = Schema.decodeUnknownResult(LibModule);

const checkModule = (path: LibModulePath, candidate: typeof LibModule.Encoded) =>
  Result.mapError(
    decodeModule(candidate),
    (error) => new LibModuleRejected({ module: path, reason: error.message }),
  );

/** A new module at revision 1. */
export const createLibModule = (
  path: LibModulePath,
  source: string,
  hash: ContentHash,
): Result.Result<LibModule, LibModuleRejected> =>
  checkModule(path, { path, code: { revision: 1, source, hash } });

/**
 * Saves code edited from the current revision as the next one, like a node's code. Source
 * equal to the saved source is nothing to save.
 */
export const saveLibCode = (
  module: LibModule,
  edit: CodeEdit,
): Result.Result<LibModule, LibModuleRejected | LibCodeChangedSince> => {
  if (edit.source === module.code.source) return Result.succeed(module);
  if (edit.baseRevision !== module.code.revision)
    return Result.fail(
      new LibCodeChangedSince({
        module: module.path,
        baseRevision: edit.baseRevision,
        currentRevision: module.code.revision,
      }),
    );
  return checkModule(module.path, {
    ...module,
    code: { revision: module.code.revision + 1, source: edit.source, hash: edit.hash },
  });
};

/** Puts a module back to an earlier value, for undo and revert, at a new revision. */
export const restoreLibModule = (current: LibModule, earlier: LibModule): LibModule => ({
  ...earlier,
  code: restoreCode(current.code, earlier.code),
});
