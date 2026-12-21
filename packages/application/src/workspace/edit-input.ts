import {
  DatasetName,
  LibModulePath,
  NodeCode,
  NodeKey,
  NodeKind,
  NodeName,
  PackageName,
  ParamConfig,
  ParamKey,
  ParamName,
  ParamSetting,
  ParamValue,
  RebuildPolicy,
  Revision,
  RunLimits,
  starterSource,
  type Workspace,
  type WorkspaceCommand,
} from "@pokus/domain";
import { Effect, Option, Schema } from "effect";
import { Hasher, Ids, Runner } from "../ports.ts";

/** Python source as it is saved, at most 256 KiB. */
const Source = NodeCode.fields.source;

/** New source, with the revision it was edited from. */
const SourceEdit = Schema.Struct({ baseRevision: Revision, source: Source });

/**
 * An edit as you or the agent make it: the domain's `WorkspaceCommand` without what only the
 * application can know. It hashes every source it saves, generates the key of a new node or
 * param, starts a node created without source from the stub for its kind and inputs, and runs
 * uv for a package change.
 */
export const EditInput = Schema.Union([
  Schema.TaggedStruct("create_node", {
    name: NodeName,
    kind: NodeKind,
    inputs: Schema.ReadonlySet(DatasetName),
    source: Schema.Option(Source),
  }),
  Schema.TaggedStruct("rename_node", { node: NodeKey, name: NodeName }),
  Schema.TaggedStruct("save_code", { node: NodeKey, edit: SourceEdit }),
  Schema.TaggedStruct("declare_inputs", { node: NodeKey, inputs: Schema.ReadonlySet(DatasetName) }),
  Schema.TaggedStruct("set_rebuild", { node: NodeKey, rebuild: RebuildPolicy }),
  Schema.TaggedStruct("set_limits", { node: NodeKey, limits: Schema.Option(RunLimits) }),
  Schema.TaggedStruct("delete_node", { node: NodeKey }),
  Schema.TaggedStruct("create_param", { name: ParamName, setting: ParamSetting }),
  Schema.TaggedStruct("rename_param", { param: ParamKey, name: ParamName }),
  Schema.TaggedStruct("set_param", { param: ParamKey, value: ParamValue }),
  Schema.TaggedStruct("reconfigure_param", { param: ParamKey, config: ParamConfig }),
  Schema.TaggedStruct("retype_param", { param: ParamKey, setting: ParamSetting }),
  Schema.TaggedStruct("delete_param", { param: ParamKey }),
  Schema.TaggedStruct("create_lib", { path: LibModulePath, source: Source }),
  Schema.TaggedStruct("save_lib", { path: LibModulePath, edit: SourceEdit }),
  Schema.TaggedStruct("delete_lib", { path: LibModulePath }),
  Schema.TaggedStruct("add_package", { package: PackageName }),
  Schema.TaggedStruct("remove_package", { package: PackageName }),
]);
export type EditInput = typeof EditInput.Type;

/** The key an edit generated, so the caller can refer to what it created. */
export const Created = Schema.Union([
  Schema.TaggedStruct("node", { key: NodeKey }),
  Schema.TaggedStruct("param", { key: ParamKey }),
]);
export type Created = typeof Created.Type;

interface Completed {
  readonly command: WorkspaceCommand;
  readonly created: Option.Option<Created>;
}

const done = (command: WorkspaceCommand, created = Option.none<Created>()): Completed => ({
  command,
  created,
});

/** Completes an edit into the command the domain takes. */
export const toCommand = Effect.fn("toCommand")(function* (workspace: Workspace, input: EditInput) {
  const ids = yield* Ids;
  const hasher = yield* Hasher;
  const runner = yield* Runner;
  const { dependencies } = workspace.history.contents;
  switch (input._tag) {
    case "create_node": {
      const key = yield* ids.node;
      const source = Option.getOrElse(input.source, () =>
        starterSource(input.kind, input.name, input.inputs),
      );
      const hash = yield* hasher.sha256(source);
      return done(
        {
          _tag: "create_node",
          key,
          name: input.name,
          kind: input.kind,
          inputs: input.inputs,
          source,
          hash,
        },
        Option.some({ _tag: "node", key }),
      );
    }
    case "save_code":
      return done({
        _tag: "save_code",
        node: input.node,
        edit: { ...input.edit, hash: yield* hasher.sha256(input.edit.source) },
      });
    case "create_param": {
      const key = yield* ids.param;
      return done(
        { _tag: "create_param", key, name: input.name, setting: input.setting },
        Option.some({ _tag: "param", key }),
      );
    }
    case "create_lib":
      return done({ ...input, hash: yield* hasher.sha256(input.source) });
    case "save_lib":
      return done({
        _tag: "save_lib",
        path: input.path,
        edit: { ...input.edit, hash: yield* hasher.sha256(input.edit.source) },
      });
    case "add_package":
    case "remove_package": {
      const operation = {
        _tag: input._tag === "add_package" ? "add" : "remove",
        package: input.package,
      } as const;
      const resolved = yield* runner.resolve(operation, dependencies);
      return done({ _tag: input._tag, package: input.package, resolved });
    }
    default:
      return done(input);
  }
});
