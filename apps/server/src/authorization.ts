import { Destructive } from "@pokus/contracts";
import type { Principal, WorkspaceEntry } from "@pokus/domain";
import { Context, Option } from "effect";
import type { Deployment } from "./access.ts";

/** An endpoint of the contract, as far as authorization reads it. */
export type Operation = { readonly annotations: Context.Context<never> };

/**
 * Whether a principal may use an operation on this deployment.
 *
 * - The owner may use every operation.
 * - Automation may use every operation on local and preview stages, where nothing real is at
 *   stake. In production it may not use a destructive one, because nothing outside the model's
 *   control confirms a call.
 * - An endpoint that does not say whether it is destructive is not an operation, so nobody may
 *   use it anywhere.
 */
export const permits = (
  principal: Principal,
  operation: Operation,
  deployment: Deployment,
): boolean =>
  Option.match(Context.getOption(operation.annotations, Destructive), {
    onNone: () => false,
    onSome: (destructive) => principal === "owner" || deployment !== "production" || !destructive,
  });

/**
 * Whether a principal may reach a workspace at all. Automation reaches only the workspaces it
 * created, so it never reads or changes yours. A workspace out of reach answers as if it did
 * not exist, so its id gives nothing away.
 */
export const reaches = (principal: Principal, entry: WorkspaceEntry): boolean =>
  principal === "owner" || entry.createdBy === "automation";
