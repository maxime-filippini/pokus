import type { Principal, WorkspaceEntry } from "@pokus/domain";
import type { Deployment } from "./access.ts";

/** Every operation of the API, as `group.endpoint`. */
export type Operation =
  | "workspaces.list"
  | "workspaces.create"
  | "workspaces.rename"
  | "workspaces.delete"
  | "workspaces.restore"
  | "workspaces.purge"
  | "edits.command"
  | "edits.undo"
  | "edits.redo"
  | "edits.revert"
  | "edits.mode"
  | "runs.request"
  | "runs.stop"
  | "turns.start"
  | "turns.stop"
  | "reads.summary"
  | "reads.settled"
  | "reads.node"
  | "reads.runLog"
  | "reads.preview"
  | "reads.chart"
  | "reads.artifact"
  | "reads.graph"
  | "reads.history"
  | "reads.historyEvent";

/**
 * Operations that destroy or bring back a whole workspace. Automation may use them only
 * where nothing real is at stake, because nothing outside the model's control confirms them.
 */
export const destructive: ReadonlySet<Operation> = new Set([
  "workspaces.delete",
  "workspaces.restore",
  "workspaces.purge",
]);

/**
 * Whether a principal may use an operation on this deployment.
 *
 * - The owner may use every operation.
 * - Automation may use every read and every reversible write: edits, undo, redo, revert,
 *   mode, runs, turns, and creating or renaming a workspace. It may delete, restore or purge
 *   a workspace only on local and preview stages; in production those answer 403.
 */
export const permits = (
  principal: Principal,
  operation: Operation,
  deployment: Deployment,
): boolean => principal === "owner" || !destructive.has(operation) || deployment !== "production";

/**
 * Whether a principal may reach a workspace at all. Automation reaches only the workspaces it
 * created, so it never reads or changes yours. A workspace out of reach answers as if it did
 * not exist, so its id gives nothing away.
 */
export const reaches = (principal: Principal, entry: WorkspaceEntry): boolean =>
  principal === "owner" || entry.createdBy === "automation";
