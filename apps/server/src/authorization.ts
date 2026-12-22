import type { PokusApi } from "@pokus/contracts";
import type { Principal, WorkspaceEntry } from "@pokus/domain";
import type { HttpApi, HttpApiGroup } from "effect/http-api";
import type { Deployment } from "./access.ts";

type OperationOf<Api> =
  Api extends HttpApi.HttpApi<infer _Id, infer Groups>
    ? Groups extends HttpApiGroup.Constraint
      ? `${HttpApiGroup.Identifier<Groups>}.${HttpApiGroup.Endpoints<Groups>["identifier"]}`
      : never
    : never;

/** Every operation of the API, as `group.endpoint`, read from the contract. */
export type Operation = OperationOf<typeof PokusApi>;

/**
 * Operations that destroy nothing for good: reads, and writes that can be reversed. These are
 * all that automation may use in production, because nothing outside the model's control
 * confirms a call. An endpoint added to the contract is refused there until it is listed here.
 */
export const nonDestructive: ReadonlySet<Operation> = new Set<Operation>([
  "workspaces.list",
  "workspaces.create",
  "workspaces.rename",
  "edits.command",
  "edits.undo",
  "edits.redo",
  "edits.revert",
  "edits.mode",
  "runs.request",
  "runs.stop",
  "turns.start",
  "turns.stop",
  "reads.summary",
  "reads.settled",
  "reads.node",
  "reads.runLog",
  "reads.preview",
  "reads.chart",
  "reads.artifact",
  "reads.graph",
  "reads.history",
  "reads.historyEvent",
]);

/**
 * Whether a principal may use an operation on this deployment.
 *
 * - The owner may use every operation.
 * - Automation may use every operation on local and preview stages, where nothing real is at
 *   stake. In production it may use only the `nonDestructive` ones; the others answer 403.
 */
export const permits = (
  principal: Principal,
  operation: Operation,
  deployment: Deployment,
): boolean => principal === "owner" || deployment !== "production" || nonDestructive.has(operation);

/**
 * Whether a principal may reach a workspace at all. Automation reaches only the workspaces it
 * created, so it never reads or changes yours. A workspace out of reach answers as if it did
 * not exist, so its id gives nothing away.
 */
export const reaches = (principal: Principal, entry: WorkspaceEntry): boolean =>
  principal === "owner" || entry.createdBy === "automation";
