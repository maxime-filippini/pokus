import { describe, expect, it } from "@effect/vitest";
import { DateTime, Option, Result, Schema } from "effect";
import {
  createEntry,
  deleteEntry,
  dueForPurge,
  emptyRegistry,
  listWorkspaces,
  purgeEntry,
  renameEntry,
  restoreEntry,
  WorkspaceId,
  WorkspaceTitle,
  type Registry,
} from "../../src/index.ts";

const at = (day: number) =>
  DateTime.makeUnsafe(`2026-12-${String(day).padStart(2, "0")}T10:00:00Z`);
const hex = (text: string) => Buffer.from(text).toString("hex").padEnd(26, "0").slice(0, 26);
const id = (name: string) => Schema.decodeUnknownSync(WorkspaceId)(`w_${hex(name)}`);
const title = Schema.decodeUnknownSync(WorkspaceTitle);

const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

const two: Registry = [
  { id: id("sales"), title: title("Sales demo"), at: at(1), by: "owner" as const },
  { id: id("churn"), title: title("Churn model"), at: at(2), by: "owner" as const },
].reduce((registry, entry) => Result.getOrThrow(createEntry(registry, entry)), emptyRegistry);

const deleted = Result.getOrThrow(deleteEntry(two, id("sales"), "Sales demo", at(10)));

describe("the workspace registry", () => {
  it("lists live workspaces, newest first", () => {
    expect(listWorkspaces(two).map((entry) => entry.title)).toEqual(["Churn model", "Sales demo"]);
  });

  it("trims titles, and refuses an empty or very long one", () => {
    expect(title("  Sales  ")).toBe("Sales");
    expect(Result.isFailure(Schema.decodeUnknownResult(WorkspaceTitle)("   "))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(WorkspaceTitle)("x".repeat(81)))).toBe(true);
  });

  it("refuses a title another live workspace has", () => {
    expect(
      tagOf(
        createEntry(two, { by: "owner", id: id("other"), title: title("Sales demo"), at: at(3) }),
      ),
    ).toEqual(Option.some("TitleTaken"));
    expect(tagOf(renameEntry(two, id("churn"), title("Sales demo")))).toEqual(
      Option.some("TitleTaken"),
    );
  });

  it("deletes only when the title is typed back exactly", () => {
    expect(tagOf(deleteEntry(two, id("sales"), "sales demo", at(10)))).toEqual(
      Option.some("ConfirmationMismatch"),
    );
    expect(listWorkspaces(deleted).map((entry) => entry.title)).toEqual(["Churn model"]);
  });

  it("restores a deleted workspace within 7 days, and not after", () => {
    expect(Result.isSuccess(restoreEntry(deleted, id("sales"), at(16)))).toBe(true);
    expect(tagOf(restoreEntry(deleted, id("sales"), at(17)))).toEqual(
      Option.some("RecoveryExpired"),
    );
  });

  it("purges a deleted workspace once its 7 days are up", () => {
    expect(dueForPurge(deleted, at(16))).toEqual([]);
    expect(dueForPurge(deleted, at(17))).toEqual([id("sales")]);
    expect(tagOf(purgeEntry(deleted, id("sales"), at(16)))).toEqual(Option.some("NotDueForPurge"));
    const purged = Result.getOrThrow(purgeEntry(deleted, id("sales"), at(17)));
    expect(purged.has(id("sales"))).toBe(false);
  });

  it("refuses to rename or delete a deleted workspace", () => {
    expect(tagOf(renameEntry(deleted, id("sales"), title("Again")))).toEqual(
      Option.some("WorkspaceDeleted"),
    );
    expect(tagOf(deleteEntry(deleted, id("sales"), "Sales demo", at(11)))).toEqual(
      Option.some("WorkspaceDeleted"),
    );
  });
});
