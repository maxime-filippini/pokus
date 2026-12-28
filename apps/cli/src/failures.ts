import {
  AgentUnavailable,
  ApiChangedSince,
  ApiConfirmationMismatch,
  ApiEventNotFound,
  ApiInputsMissing,
  ApiNothingToRedo,
  ApiNothingToRevert,
  ApiNotUndoable,
  ApiRecoveryExpired,
  ApiRunAlreadyFinished,
  ApiRunNotFound,
  ApiTitleTaken,
  ApiWorkspaceNotDeleted,
  anyWorkspaceRequest,
  anyWrite,
  CursorInvalid,
  DatasetNotFound,
  editRefused,
  NotSettled,
  type IdempotencyKey,
} from "@pokus/contracts";
import { Data, Option, Runtime, Schema } from "effect";
import { HttpClientError } from "effect/http";
import type { SettingsInvalid } from "./settings.ts";

/**
 * What the process exits with, so a caller can branch without reading the error:
 *
 * - 2: the command line or the environment is wrong. Nothing was sent.
 * - 3: pokus refused the request, or failed on it. The error says which.
 * - 4: the workspace did not settle in time. Nothing went wrong, so settle again.
 * - 5: no usable answer came. A write may have taken effect: repeat it with its key.
 *
 * 0 is success, and 1 is left to Node, for a bug in the CLI itself.
 */
export const exitCodes = { usage: 2, refused: 3, notSettled: 4, noAnswer: 5 } as const;
export type ExitCode = (typeof exitCodes)[keyof typeof exitCodes];

/** An argument the CLI could not use. Nothing was sent. */
export class InputInvalid extends Schema.TaggedError<InputInvalid>()("InputInvalid", {
  reason: Schema.String,
}) {}

/** Every error of the contract that a command can be answered with. */
const Refusal = Schema.Union([
  ...anyWorkspaceRequest,
  ...anyWrite,
  ...editRefused,
  AgentUnavailable,
  ApiChangedSince,
  ApiConfirmationMismatch,
  ApiEventNotFound,
  ApiInputsMissing,
  ApiNothingToRedo,
  ApiNothingToRevert,
  ApiNotUndoable,
  ApiRecoveryExpired,
  ApiRunAlreadyFinished,
  ApiRunNotFound,
  ApiTitleTaken,
  ApiWorkspaceNotDeleted,
  CursorInvalid,
  DatasetNotFound,
  NotSettled,
]);
const encodeRefusal = Schema.encodeSync(Schema.toCodecJson(Refusal));

/** Every way a command can fail before it is reported. */
export type Failure =
  | typeof Refusal.Type
  | HttpClientError.HttpClientError
  | Schema.SchemaError
  | SettingsInvalid
  | InputInvalid;

/** A failed command, already printed. It carries only the exit code. */
export class CommandFailed extends Data.TaggedError("CommandFailed")<{ readonly exit: ExitCode }> {
  override readonly [Runtime.errorExitCode] = this.exit;
  override readonly [Runtime.errorReported] = false;
}

/** What went wrong with an answer, from its status alone: the reply itself may be private. */
const unusable = (status: number) => {
  if (status >= 300 && status < 400)
    return `redirected (${status}), as Cloudflare Access does without valid credentials: check the service token`;
  if (status === 401 || status === 403)
    return `refused (${status}) before pokus, probably by Cloudflare Access: check the service token`;
  return `answered ${status}, not as pokus's API does: check POKUS_URL`;
};

/**
 * The failure as JSON, and its exit code. An HTTP failure is described from its status, never
 * from the request or the reply, because the request holds the credentials.
 */
export const describeFailure = (
  failure: Failure,
): { readonly exit: ExitCode; readonly error: Schema.Json } => {
  const noAnswer = (reason: string) => ({
    exit: exitCodes.noAnswer,
    error: { _tag: "NoAnswer", reason },
  });
  switch (failure._tag) {
    case "SettingsInvalid":
    case "InputInvalid":
      return { exit: exitCodes.usage, error: { _tag: failure._tag, reason: failure.reason } };
    case "HttpClientError":
      return noAnswer(
        Option.match(Option.fromNullishOr(failure.response), {
          onNone: () => "no answer from POKUS_URL: it is not running, unreachable or too slow",
          onSome: ({ status }) => unusable(status),
        }),
      );
    case "SchemaError":
      return noAnswer("the answer is not one this version of the CLI can read");
    default:
      return {
        exit: failure._tag === "NotSettled" ? exitCodes.notSettled : exitCodes.refused,
        error: encodeRefusal(failure),
      };
  }
};

/** What a failed command prints: the error, and the key of a write, to repeat it safely. */
export const failureReport = (
  error: Schema.Json,
  key: Option.Option<IdempotencyKey>,
): Schema.Json =>
  Option.match(key, {
    onNone: () => ({ error }),
    onSome: (idempotencyKey) => ({ error, idempotencyKey }),
  });
