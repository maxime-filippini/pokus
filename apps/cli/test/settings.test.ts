import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Option, Redacted } from "effect";
import { isLoopback, localUrl, readSettings } from "../src/settings.ts";

/** Stands in for a real secret: a test fails if it shows up anywhere. */
const canary = "canary-secret-0123456789";
const token = { POKUS_ACCESS_CLIENT_ID: "client.access", POKUS_ACCESS_CLIENT_SECRET: canary };

const read = (env: Readonly<{ [name: string]: string }>) =>
  readSettings.pipe(
    Effect.provide(
      Layer.merge(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );
const refused = (env: Readonly<{ [name: string]: string }>) =>
  Effect.map(Effect.flip(read(env)), (error) => error.reason);

const secretOf = (settings: Effect.Success<typeof readSettings>) =>
  Option.map(settings.credentials, ({ clientSecret }) => Redacted.value(clientSecret));

/** Writes a credentials file in a folder that goes away with the test. */
const credentialsFile = Effect.fn("credentialsFile")(function* (text: string, mode: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = `${yield* fs.makeTempDirectoryScoped()}/token.json`;
  yield* fs.writeFileString(path, text);
  yield* fs.chmod(path, mode);
  return path;
});

describe("POKUS_URL", () => {
  it.effect("is the local dev server by default, without credentials", () =>
    Effect.gen(function* () {
      expect(yield* read({})).toEqual({ origin: localUrl, credentials: Option.none() });
      expect((yield* read({ POKUS_URL: "" })).origin).toBe(localUrl);
    }),
  );

  it.effect("must be a bare http or https origin, and is never quoted back", () =>
    Effect.gen(function* () {
      for (const url of [
        "pokus",
        "ftp://pokus.example",
        `https://me:${canary}@pokus.example`,
        `https://pokus.example/${canary}`,
        `https://pokus.example/?token=${canary}`,
      ]) {
        const reason = yield* refused({ POKUS_URL: url });
        expect(reason).toContain("POKUS_URL");
        expect(reason).not.toContain(canary);
      }
    }),
  );
});

describe("credentials", () => {
  it.effect("come from two variables, kept redacted", () =>
    Effect.gen(function* () {
      const settings = yield* read({ POKUS_URL: "https://pokus.example", ...token });
      expect(secretOf(settings)).toEqual(Option.some(canary));
      expect(JSON.stringify(settings)).not.toContain(canary);
    }),
  );

  it.effect("come from a file that only its owner may read", () =>
    Effect.gen(function* () {
      const text = JSON.stringify({ clientId: "client.access", clientSecret: canary });
      const env = { POKUS_URL: "https://pokus.example" };
      const settings = yield* read({
        ...env,
        POKUS_ACCESS_CREDENTIALS_FILE: yield* credentialsFile(text, 0o600),
      });
      expect(secretOf(settings)).toEqual(Option.some(canary));

      const shared = yield* credentialsFile(text, 0o640);
      expect(yield* refused({ ...env, POKUS_ACCESS_CREDENTIALS_FILE: shared })).toContain(
        "chmod 600",
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("are refused when the file is missing or malformed, without quoting it", () =>
    Effect.gen(function* () {
      const malformed = yield* credentialsFile(JSON.stringify({ secret: canary }), 0o600);
      for (const path of [malformed, "/nowhere/token.json"]) {
        const reason = yield* refused({ POKUS_ACCESS_CREDENTIALS_FILE: path });
        expect(reason).toContain("POKUS_ACCESS_CREDENTIALS_FILE");
        expect(reason).not.toContain(canary);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("are refused when half given, or given twice", () =>
    Effect.gen(function* () {
      const half = yield* refused({ POKUS_ACCESS_CLIENT_SECRET: canary });
      expect(half).toContain("set both");
      expect(half).not.toContain(canary);
      const twice = { ...token, POKUS_ACCESS_CREDENTIALS_FILE: "/nowhere/token.json" };
      expect(yield* refused(twice)).toContain("not both");
    }),
  );

  it.effect("are never sent over plain http to another machine", () =>
    Effect.gen(function* () {
      for (const url of ["http://pokus.example", "http://192.168.1.4:1337", "http://0.0.0.0:80"])
        expect(yield* refused({ POKUS_URL: url, ...token })).toContain("use https");
      for (const url of ["http://localhost:1337", "http://127.0.0.1:80", "https://pokus.example"])
        expect(secretOf(yield* read({ POKUS_URL: url, ...token }))).toEqual(Option.some(canary));
    }),
  );
});

it("takes only this machine's own addresses as loopback", () => {
  for (const host of ["localhost", "pokus.localhost", "127.0.0.1", "127.9.9.9", "[::1]", "127.1"])
    expect(isLoopback(new URL(`http://${host}`)), host).toBe(true);
  for (const host of ["127.0.0.1.example", "localhost.example", "10.0.0.1", "[::2]", "0.0.0.0"])
    expect(isLoopback(new URL(`http://${host}`)), host).toBe(false);
});
