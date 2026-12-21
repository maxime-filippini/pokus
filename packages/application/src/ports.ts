import {
  ContentHash,
  Dependencies,
  LibModulePath,
  NodeKey,
  NodeName,
  PackageName,
  ParamKey,
  RunId,
  RuntimeVersion,
  TurnId,
  WorkspaceId,
  type PayloadKey,
  type Projection,
  type RunningRun,
  type RunReport,
} from "@pokus/domain";
import { Context, DateTime, Effect, Option, Schema } from "effect";

/**
 * Storage did not answer as it should. Whether a write took effect is unknown, so the caller
 * reports it as such and never retries on its own.
 */
export class StorageFailure extends Schema.TaggedError<StorageFailure>()("StorageFailure", {
  operation: Schema.String,
  reason: Schema.String,
}) {}

/** The runner could not take or finish the job: its Sprite or worker service is unavailable. */
export class RunnerUnavailable extends Schema.TaggedError<RunnerUnavailable>()(
  "RunnerUnavailable",
  { reason: Schema.String },
) {}

/** Fresh identities, never reused. */
export class Ids extends Context.Service<
  Ids,
  {
    readonly workspace: Effect.Effect<WorkspaceId>;
    readonly node: Effect.Effect<NodeKey>;
    readonly param: Effect.Effect<ParamKey>;
    readonly run: Effect.Effect<RunId>;
    readonly turn: Effect.Effect<TurnId>;
  }
>()("pokus/application/Ids") {}

/** SHA-256 of text in UTF-8, which the application computes for every source it saves. */
export class Hasher extends Context.Service<
  Hasher,
  { readonly sha256: (text: string) => Effect.Effect<ContentHash> }
>()("pokus/application/Hasher") {}

/**
 * The Python runtime image nodes run on, and the dependencies it starts every workspace with.
 * Both are in every run's cache key.
 */
export class RuntimeImage extends Context.Service<
  RuntimeImage,
  { readonly version: RuntimeVersion; readonly dependencies: Dependencies }
>()("pokus/application/RuntimeImage") {}

/** One workspace's log as stored: the genesis and every event, each in its stored format. */
export interface StoredLog {
  readonly genesis: string;
  readonly events: ReadonlyArray<string>;
}

/**
 * One workspace's append-only log, in the formats `stored.ts` defines. Rows are text: this
 * port never sees a domain value, so storage cannot depend on one.
 */
export class WorkspaceLog extends Context.Service<
  WorkspaceLog,
  {
    /** The log, or none before the workspace is created. */
    readonly load: Effect.Effect<Option.Option<StoredLog>, StorageFailure>;
    /** Starts the log with its genesis. */
    readonly create: (genesis: string) => Effect.Effect<void, StorageFailure>;
    /** Appends one command's events, all of them or none. */
    readonly append: (events: ReadonlyArray<string>) => Effect.Effect<void, StorageFailure>;
  }
>()("pokus/application/WorkspaceLog") {}

/** The registry as stored: one row, in the format `stored.ts` defines. */
export class RegistryStore extends Context.Service<
  RegistryStore,
  {
    readonly load: Effect.Effect<Option.Option<string>, StorageFailure>;
    readonly save: (registry: string) => Effect.Effect<void, StorageFailure>;
  }
>()("pokus/application/RegistryStore") {}

/**
 * The one alarm of the object that runs this code. Setting it replaces the previous time;
 * none clears it. When it fires, the host calls the object's `alarm` operation.
 */
export class Alarm extends Context.Service<
  Alarm,
  { readonly set: (at: Option.Option<DateTime.Utc>) => Effect.Effect<void, StorageFailure> }
>()("pokus/application/Alarm") {}

/** Content-addressed blobs: datasets, previews, chart options and payloads, logs. */
export class ArtifactStore extends Context.Service<
  ArtifactStore,
  {
    /** Stores content under its SHA-256 and returns it. Storing the same content again is a no-op. */
    readonly put: (content: Uint8Array) => Effect.Effect<ContentHash, StorageFailure>;
    readonly get: (hash: ContentHash) => Effect.Effect<Option.Option<Uint8Array>, StorageFailure>;
  }
>()("pokus/application/ArtifactStore") {}

/** Removes everything a purged workspace left behind: its object's storage and artifacts. */
export class WorkspacePurger extends Context.Service<
  WorkspacePurger,
  { readonly purge: (workspace: WorkspaceId) => Effect.Effect<void, StorageFailure> }
>()("pokus/application/WorkspacePurger") {}

/** Everything one run needs besides its manifest: the sources the manifest names by hash. */
export interface RunJob {
  readonly workspace: WorkspaceId;
  readonly run: RunningRun;
  readonly node: NodeName;
  readonly source: string;
  /** The source of every lib module, by path. */
  readonly lib: ReadonlyMap<LibModulePath, string>;
}

/** A package to add or remove, as uv is asked to. */
export type PackageOperation =
  | { readonly _tag: "add"; readonly package: PackageName }
  | { readonly _tag: "remove"; readonly package: PackageName };

/**
 * Where node scripts run: the Sprite's worker service, a local Python process, or the fake
 * runner. Every operation is interruptible, and interrupting `run` cancels the run.
 */
export class Runner extends Context.Service<
  Runner,
  {
    /** Runs a node and answers with its report, however long it takes. */
    readonly run: (job: RunJob) => Effect.Effect<RunReport, RunnerUnavailable>;
    /** Projects some columns of a dataset version into a chart payload. */
    readonly project: (key: PayloadKey) => Effect.Effect<Projection, RunnerUnavailable>;
    /** Runs uv to add or remove a package, and answers with what it resolved. */
    readonly resolve: (
      operation: PackageOperation,
      current: Dependencies,
    ) => Effect.Effect<Dependencies, RunnerUnavailable>;
  }
>()("pokus/application/Runner") {}
