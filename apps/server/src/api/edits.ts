import { PokusApi } from "@pokus/contracts";
import { AgentMode } from "@pokus/domain";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { EditOutcomeSchema } from "../workspace-object.ts";
import { authorizeOn, keyedWrite, onWorkspace, RequestKey } from "./handling.ts";

const editRefused = [
  "EditLocked",
  "NotFound",
  "NameTaken",
  "NodeRejected",
  "CodeChangedSince",
  "InputCycle",
  "WorkspaceSeedProtected",
  "ParamValueRejected",
  "ParamConfigRejected",
  "LibModuleRejected",
  "LibCodeChangedSince",
  "DependencyRejected",
] as const;

/** Handlers of the contract's `edits` group. */
export const EditsLive = HttpApiBuilder.group(PokusApi, "edits", (handlers) =>
  handlers
    .handle("command", ({ endpoint, params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(...editRefused)(
          onWorkspace(
            params.id,
            { _tag: "edit", actor: { _tag: "user", by }, input: payload, key: yield* RequestKey },
            EditOutcomeSchema,
          ),
        );
      }),
    )
    .handle("undo", ({ endpoint, params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(
          "EditLocked",
          "NotUndoable",
          "ChangedSince",
        )(
          onWorkspace(
            params.id,
            { _tag: "undo", unit: payload.unit, by, key: yield* RequestKey },
            EditOutcomeSchema,
          ),
        );
      }),
    )
    .handle("redo", ({ endpoint, params }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(
          "EditLocked",
          "NothingToRedo",
          "ChangedSince",
        )(onWorkspace(params.id, { _tag: "redo", by, key: yield* RequestKey }, EditOutcomeSchema));
      }),
    )
    .handle("revert", ({ endpoint, params, payload }) =>
      Effect.gen(function* () {
        const by = yield* authorizeOn(endpoint, params.id);
        return yield* keyedWrite(
          "EditLocked",
          "EventNotFound",
          "NothingToRevert",
        )(
          onWorkspace(
            params.id,
            { _tag: "revert", to: payload.seq, by, key: yield* RequestKey },
            EditOutcomeSchema,
          ),
        );
      }),
    )
    .handle("mode", ({ endpoint, params, payload }) =>
      Effect.gen(function* () {
        yield* authorizeOn(endpoint, params.id);
        const mode = yield* keyedWrite("TurnInProgress")(
          onWorkspace(
            params.id,
            { _tag: "set_mode", mode: payload.mode, key: yield* RequestKey },
            AgentMode,
          ),
        );
        return { mode };
      }),
    ),
);
