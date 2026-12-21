import { Result, Schema } from "effect";
import { Registry } from "./registry/registry.ts";
import { WorkspaceEvent, WorkspaceGenesis } from "./workspace/workspace.ts";

/**
 * How the domain's persisted shapes are stored: JSON text in a versioned envelope. Stored rows
 * are never rewritten in place. A change to a stored shape adds a new version and a migration
 * from the old one into the current type, so every row ever written still decodes.
 *
 * - Version 1: the first format.
 * - Version 2: records the principal behind every history event, turn and registry entry.
 *   Version 1 rows have none and decode as the owner's, through `RecordedPrincipal`.
 */
const currentVersion = 2;

const envelope = <S extends Schema.Top>(value: S) =>
  Schema.fromJsonString(
    Schema.toCodecJson(Schema.Struct({ version: Schema.Literals([1, currentVersion]), value })),
  );

const genesisJson = envelope(WorkspaceGenesis);
const eventJson = envelope(WorkspaceEvent);
const registryJson = envelope(Registry);

const StoredShape = Schema.Literals(["workspace_genesis", "workspace_event", "registry"]);

/** A stored row that does not decode, or a value that cannot be stored. */
export class StoredFormatInvalid extends Schema.TaggedError<StoredFormatInvalid>()(
  "StoredFormatInvalid",
  { shape: StoredShape, reason: Schema.String },
) {}

const invalid = (shape: typeof StoredShape.Type) => (error: { readonly message: string }) =>
  new StoredFormatInvalid({ shape, reason: error.message });

export const encodeGenesis = (genesis: WorkspaceGenesis) =>
  Result.mapError(
    Schema.encodeResult(genesisJson)({ version: currentVersion, value: genesis }),
    invalid("workspace_genesis"),
  );

export const decodeGenesis = (json: string): Result.Result<WorkspaceGenesis, StoredFormatInvalid> =>
  Result.map(
    Result.mapError(Schema.decodeUnknownResult(genesisJson)(json), invalid("workspace_genesis")),
    ({ value }) => value,
  );

export const encodeWorkspaceEvent = (event: WorkspaceEvent) =>
  Result.mapError(
    Schema.encodeResult(eventJson)({ version: currentVersion, value: event }),
    invalid("workspace_event"),
  );

export const decodeWorkspaceEvent = (
  json: string,
): Result.Result<WorkspaceEvent, StoredFormatInvalid> =>
  Result.map(
    Result.mapError(Schema.decodeUnknownResult(eventJson)(json), invalid("workspace_event")),
    ({ value }) => value,
  );

export const encodeRegistry = (registry: Registry) =>
  Result.mapError(
    Schema.encodeResult(registryJson)({ version: currentVersion, value: registry }),
    invalid("registry"),
  );

export const decodeRegistry = (json: string): Result.Result<Registry, StoredFormatInvalid> =>
  Result.map(
    Result.mapError(Schema.decodeUnknownResult(registryJson)(json), invalid("registry")),
    ({ value }) => value,
  );
