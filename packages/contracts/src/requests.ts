import {
  AgentMode,
  DatasetName,
  EventSeq,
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
  Seed,
  TurnOrigin,
  UndoUnit,
  WorkspaceTitle,
} from "@pokus/domain";
import { Schema } from "effect";
import { Prompt } from "./primitives.ts";

/** Python source as it is saved, at most 256 KiB. */
const Source = NodeCode.fields.source;

/** New source, with the revision it was edited from. */
const SourceEdit = Schema.Struct({ baseRevision: Revision, source: Source });

/**
 * An edit, as a client sends it: the domain's `WorkspaceCommand` without what only the server
 * can know.
 *
 * - The server hashes every source it saves. Clients send no `hash`, so a hash can never
 *   disagree with its source.
 * - The server generates the key of a new node or param, and returns it in `created`.
 * - `create_node` without `source` starts from the stub for its kind and inputs.
 * - Adding or removing a package takes only its name. The server runs uv and records what it
 *   resolved.
 */
export const CommandRequest = Schema.Union([
  Schema.TaggedStruct("create_node", {
    name: NodeName,
    kind: NodeKind,
    inputs: Schema.ReadonlySet(DatasetName),
    source: Schema.OptionFromOptionalKey(Source),
  }),
  Schema.TaggedStruct("rename_node", { node: NodeKey, name: NodeName }),
  Schema.TaggedStruct("save_code", { node: NodeKey, edit: SourceEdit }),
  Schema.TaggedStruct("declare_inputs", { node: NodeKey, inputs: Schema.ReadonlySet(DatasetName) }),
  Schema.TaggedStruct("set_rebuild", { node: NodeKey, rebuild: RebuildPolicy }),
  /** None returns the node to the default limits. */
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
export type CommandRequest = typeof CommandRequest.Type;

/**
 * A new workspace. Without a seed the server picks one. The domain prompt is for the agent's
 * first turn, once the agent exists; until then it is refused with `AgentUnavailable`.
 */
export const CreateWorkspace = Schema.Struct({
  title: WorkspaceTitle,
  seed: Schema.OptionFromOptionalKey(Seed),
  prompt: Schema.OptionFromOptionalKey(Prompt),
});
export type CreateWorkspace = typeof CreateWorkspace.Type;

export const RenameWorkspace = Schema.Struct({ title: WorkspaceTitle });
export type RenameWorkspace = typeof RenameWorkspace.Type;

/** Deleting takes the workspace's title, typed back exactly. */
export const DeleteWorkspace = Schema.Struct({
  confirmation: Schema.String.check(Schema.isMaxLength(200)),
});
export type DeleteWorkspace = typeof DeleteWorkspace.Type;

/** Without a unit, undo reverses the latest one: your latest edit or the agent's latest turn. */
export const UndoRequest = Schema.Struct({ unit: Schema.OptionFromOptionalKey(UndoUnit) });
export type UndoRequest = typeof UndoRequest.Type;

/** "Revert to here": everything back to how it was just after event `seq`. */
export const RevertRequest = Schema.Struct({ seq: EventSeq });
export type RevertRequest = typeof RevertRequest.Type;

export const ModeRequest = Schema.Struct({ mode: AgentMode });
export type ModeRequest = typeof ModeRequest.Type;

/** A prompt to the agent, from the chat or from ⌘K on one node. */
export const StartTurn = Schema.Struct({ origin: TurnOrigin, prompt: Prompt });
export type StartTurn = typeof StartTurn.Type;
