import { describe, expect, it } from "@effect/vitest";
import { Option, Result, Schema } from "effect";
import {
  createLibModule,
  LibModulePath,
  restoreLibModule,
  saveLibCode,
  type LibModule,
} from "../../src/index.ts";
import { hashOf } from "../support.ts";

const path = Schema.decodeUnknownSync(LibModulePath)("stats.distributions");
const created: LibModule = Result.getOrThrow(
  createLibModule(path, "def f(): pass", hashOf("def f(): pass")),
);
const tagOf = <E extends { readonly _tag: string }>(result: Result.Result<unknown, E>) =>
  Result.getFailure(result).pipe(Option.map((error) => error._tag));

describe("lib modules", () => {
  it("starts at revision 1, and refuses source over 256 KiB", () => {
    expect(created.code).toEqual({
      revision: 1,
      source: "def f(): pass",
      hash: hashOf("def f(): pass"),
    });
    expect(tagOf(createLibModule(path, "#".repeat(262_145), hashOf("#".repeat(262_145))))).toEqual(
      Option.some("LibModuleRejected"),
    );
  });

  it("saves code written against the current revision, and refuses an older one", () => {
    const saved = Result.getOrThrow(
      saveLibCode(created, {
        baseRevision: created.code.revision,
        source: "x = 1",
        hash: hashOf("x = 1"),
      }),
    );
    expect(saved.code.revision).toBe(2);
    expect(
      tagOf(
        saveLibCode(saved, {
          baseRevision: created.code.revision,
          source: "x = 2",
          hash: hashOf("x = 2"),
        }),
      ),
    ).toEqual(Option.some("LibCodeChangedSince"));
  });

  it("restores earlier code at a new revision", () => {
    const saved = Result.getOrThrow(
      saveLibCode(created, {
        baseRevision: created.code.revision,
        source: "x = 1",
        hash: hashOf("x = 1"),
      }),
    );
    expect(restoreLibModule(saved, created).code).toEqual({
      revision: 3,
      source: "def f(): pass",
      hash: hashOf("def f(): pass"),
    });
  });
});
