import { Config, Effect, FileSystem, Option, Redacted, Schema } from "effect";

/** Where `pnpm dev` serves pokus when its port is free. */
export const localUrl = "http://localhost:1337";

/** The Cloudflare Access service token of one deployed stage. */
export interface AccessCredentials {
  readonly clientId: Redacted.Redacted;
  readonly clientSecret: Redacted.Redacted;
}

/** Which pokus to talk to, and with what proof. Local stages take none. */
export interface ConnectionSettings {
  /** Scheme, host and port. The API's paths start right after it. */
  readonly origin: string;
  readonly credentials: Option.Option<AccessCredentials>;
}

/** The environment does not describe a safe connection. Nothing was sent. */
export class SettingsInvalid extends Schema.TaggedError<SettingsInvalid>()("SettingsInvalid", {
  /** Names the variable to fix, and never quotes its value. */
  reason: Schema.String,
}) {}

const refuse = (reason: string) => Effect.fail(new SettingsInvalid({ reason }));

/** Whether a URL's host is this machine, so that nothing sent to it crosses a network. */
export const isLoopback = ({ hostname }: URL): boolean =>
  hostname === "localhost" ||
  hostname.endsWith(".localhost") ||
  hostname === "[::1]" ||
  // `URL` writes every IPv4 address as four numbers, so `127.example.com` is not one.
  /^127(\.[0-9]{1,3}){3}$/.test(hostname);

/** A variable's value, or none when it is unset or empty. */
const variable = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Effect.map(Option.filter((value) => value !== "")),
    Effect.catch(() => refuse(`${name} cannot be read`)),
  );

/** Parses the address, which must be a bare origin: a path or a login in it is a mistake. */
export const parseOrigin = Effect.fn("parseOrigin")(function* (text: string) {
  const url = yield* Option.match(Option.liftThrowable(() => new URL(text))(), {
    onNone: () => refuse("POKUS_URL is not a URL"),
    onSome: Effect.succeed,
  });
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return yield* refuse("POKUS_URL must start with https:// or http://");
  if (url.username !== "" || url.password !== "")
    return yield* refuse("POKUS_URL must not hold a login: credentials have their own variables");
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "")
    return yield* refuse("POKUS_URL must be only a scheme, a host and a port");
  return url;
});

const CredentialsFile = Schema.fromJsonString(
  Schema.Struct({
    clientId: Schema.RedactedFromValue(Schema.NonEmptyString),
    clientSecret: Schema.RedactedFromValue(Schema.NonEmptyString),
  }),
);

/** Reads the credentials file, which only its owner may read, as with an SSH key. */
const readCredentialsFile = Effect.fn("readCredentialsFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = Effect.all({ info: fs.stat(path), text: fs.readFileString(path) });
  const { info, text } = yield* Effect.catch(read, () =>
    refuse("POKUS_ACCESS_CREDENTIALS_FILE names a file that cannot be read"),
  );
  if ((info.mode & 0o077) !== 0)
    return yield* refuse(
      "the file in POKUS_ACCESS_CREDENTIALS_FILE can be read by others: run chmod 600 on it",
    );
  // The decoding error could quote the file, so it is dropped.
  return yield* Effect.catch(Schema.decodeUnknownEffect(CredentialsFile)(text), () =>
    refuse(
      'the file in POKUS_ACCESS_CREDENTIALS_FILE must hold {"clientId": "…", "clientSecret": "…"}',
    ),
  );
});

const readCredentials = Effect.gen(function* () {
  const clientId = yield* variable("POKUS_ACCESS_CLIENT_ID");
  const clientSecret = yield* variable("POKUS_ACCESS_CLIENT_SECRET");
  const file = yield* variable("POKUS_ACCESS_CREDENTIALS_FILE");
  const given = [clientId, clientSecret].filter(Option.isSome).length;
  if (given === 1)
    return yield* refuse("set both POKUS_ACCESS_CLIENT_ID and POKUS_ACCESS_CLIENT_SECRET");
  if (given === 2 && Option.isSome(file))
    return yield* refuse(
      "set the POKUS_ACCESS_CLIENT_* variables or POKUS_ACCESS_CREDENTIALS_FILE, not both",
    );
  if (Option.isSome(file)) return Option.some(yield* readCredentialsFile(file.value));
  return Option.map(Option.all({ clientId, clientSecret }), (both): AccessCredentials => ({
    clientId: Redacted.make(both.clientId),
    clientSecret: Redacted.make(both.clientSecret),
  }));
});

/**
 * Reads the connection from the environment. Credentials come only from there or from the file
 * it names: a flag would leave them in the shell's history and in the process list. They are
 * refused over plain http, except to this machine.
 */
export const readSettings = Effect.gen(function* () {
  const url = yield* parseOrigin(Option.getOrElse(yield* variable("POKUS_URL"), () => localUrl));
  const credentials = yield* readCredentials;
  if (Option.isSome(credentials) && url.protocol === "http:" && !isLoopback(url))
    return yield* refuse(
      "POKUS_URL is plain http to another machine, which would expose the credentials: use https",
    );
  return { origin: url.origin, credentials } satisfies ConnectionSettings;
});
