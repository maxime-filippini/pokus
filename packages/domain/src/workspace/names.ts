import { Schema } from "effect";
import { isPythonKeyword } from "./python.ts";

/**
 * The shape of every name a person or the agent types in a workspace: a `snake_case` Python
 * identifier of at most 64 characters, so it reads the same in code, file paths and exports.
 */
const SnakeCaseIdentifier = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]*$/),
  Schema.isMaxLength(64),
);

/** A node's display name, unique among the workspace's nodes. Renaming changes no data. */
export const NodeName = SnakeCaseIdentifier.pipe(Schema.brand("NodeName"));
export type NodeName = typeof NodeName.Type;

/**
 * A dataset's name, unique among the workspace's datasets. A dataset exists because a node
 * wrote it under this name, so renaming one means editing the node that writes it.
 */
export const DatasetName = SnakeCaseIdentifier.pipe(Schema.brand("DatasetName"));
export type DatasetName = typeof DatasetName.Type;

/** A param's name, unique among the workspace's params. Scripts read params by this name. */
export const ParamName = SnakeCaseIdentifier.pipe(Schema.brand("ParamName"));
export type ParamName = typeof ParamName.Type;

/**
 * A module under the workspace's `lib/` package, as nodes import it: `stats.distributions`
 * is `lib/stats/distributions.py`, imported as `lib.stats.distributions`. Its path is its
 * identity, so moving a module makes a new one.
 */
export const LibModulePath = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/),
  Schema.isMaxLength(255),
  Schema.makeFilter((path) =>
    path.split(".").every((segment) => segment.length <= 64 && !isPythonKeyword(segment)),
  ),
).pipe(Schema.brand("LibModulePath"));
export type LibModulePath = typeof LibModulePath.Type;

/** A lowercase ULID after a one-letter prefix, generated outside the domain and never reused. */
const generatedKey = (prefix: string) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`)));

/**
 * A node's identity, fixed when the node is created. It seeds `pk.rng()` together with the
 * workspace seed, and the event log and exports refer to the node by it, so a rename keeps
 * both the node's random data and its history.
 */
export const NodeKey = generatedKey("n").pipe(Schema.brand("NodeKey"));
export type NodeKey = typeof NodeKey.Type;

/**
 * A param's identity, fixed when the param is created. Scripts never see it. The event log
 * refers to the param by it, so undo still finds a param after a rename.
 */
export const ParamKey = generatedKey("p").pipe(Schema.brand("ParamKey"));
export type ParamKey = typeof ParamKey.Type;

/** A workspace's identity, fixed when it is created. Its Durable Object is named by it. */
export const WorkspaceId = generatedKey("w").pipe(Schema.brand("WorkspaceId"));
export type WorkspaceId = typeof WorkspaceId.Type;

/** One execution of one node's script. History and logs refer to the run by it. */
export const RunId = generatedKey("r").pipe(Schema.brand("RunId"));
export type RunId = typeof RunId.Type;

/** One turn of the agent: a prompt and every tool call it made in answer. */
export const TurnId = generatedKey("t").pipe(Schema.brand("TurnId"));
export type TurnId = typeof TurnId.Type;

/**
 * The SHA-256 of some content, in lowercase hex. Datasets, previews, chart options, code and
 * lib modules are stored and compared by it, so equal content always has the same hash.
 */
export const ContentHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(
  Schema.brand("ContentHash"),
);
export type ContentHash = typeof ContentHash.Type;
