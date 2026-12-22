import { afterAll, describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Layer } from "effect";
import { HttpServerRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { SignJWT } from "jose";
import {
  AccessIdentity,
  accessIdentity,
  assertionHeader,
  deploymentOf,
  keysRefetchCooldown,
  localPrincipalHeader,
} from "../src/index.ts";
import { assertion, serve, servedKeys, settings, signingKey, type Presented } from "./support.ts";

const workspaces = "http://pokus.test/api/v1/workspaces";

const create = (headers: Presented, key: string) =>
  new Request(workspaces, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key, ...headers },
    body: JSON.stringify({ title: "Sales demo" }),
  });

const list = (headers: Presented) => new Request(workspaces, { headers });

const owned = await Effect.runPromise(signingKey("key-a"));
/** Another key under the same id, as a forger would make one. */
const stranger = await Effect.runPromise(signingKey("key-a"));

const answer = async (response: Response) => ({
  status: response.status,
  body: await response.json(),
});

describe("Access verification over HTTP", () => {
  const published = { keys: [owned.published], fetches: 0 };
  const served = serve("production", servedKeys(published));
  afterAll(() => served.dispose());

  const now = () => Math.floor(Date.now() / 1000);
  const owner = { email: settings.ownerEmail };

  it("refuses missing, expired, misdirected and forged assertions with 401, running nothing", async () => {
    const tokens = {
      expired: await Effect.runPromise(assertion(owned, owner, { expires: now() - 60 })),
      notYet: await Effect.runPromise(assertion(owned, { ...owner, nbf: now() + 600 })),
      wrongAudience: await Effect.runPromise(assertion(owned, { ...owner, aud: ["b".repeat(64)] })),
      wrongIssuer: await Effect.runPromise(
        assertion(owned, { ...owner, iss: "https://other.cloudflareaccess.com" }),
      ),
      forged: await Effect.runPromise(assertion(stranger, owner)),
      // Signed with a shared secret under the published key's id: only RS256 is accepted.
      otherAlgorithm: await new SignJWT({
        ...owner,
        iss: settings.teamDomain,
        aud: settings.audience,
      })
        .setProtectedHeader({ alg: "HS256", kid: owned.kid })
        .setExpirationTime("1h")
        .sign(new TextEncoder().encode("s".repeat(32))),
    };
    const refusals = [
      await answer(await served.handler(create({}, "missing-key-000001"))),
      await answer(
        await served.handler(create({ [assertionHeader]: "not a token" }, "garbled-key-000001")),
      ),
      ...(await Promise.all(
        Object.entries(tokens).map(async ([name, token]) =>
          answer(await served.handler(create({ [assertionHeader]: token }, `${name}-key-0000001`))),
        ),
      )),
    ];
    for (const refusal of refusals)
      expect(refusal).toEqual({ status: 401, body: { _tag: "Unauthenticated" } });

    // A local stand-in header means nothing on a deployed stage.
    const local = await served.handler(
      create({ [localPrincipalHeader]: "owner" }, "local-key-0000001"),
    );
    expect(local.status).toBe(401);

    const valid = await Effect.runPromise(assertion(owned, owner));
    const listed = await answer(await served.handler(list({ [assertionHeader]: valid })));
    expect(listed).toEqual({ status: 200, body: { items: [], next: { _tag: "None" } } });
  });

  it("forbids a valid assertion for anyone but the owner or this stage's service token", async () => {
    const someone = await Effect.runPromise(assertion(owned, { email: "someone@example.com" }));
    const otherToken = await Effect.runPromise(
      assertion(owned, { common_name: `${"1".repeat(32)}.access` }),
    );
    for (const token of [someone, otherToken])
      expect(await answer(await served.handler(list({ [assertionHeader]: token })))).toEqual({
        status: 403,
        body: { _tag: "Forbidden", reason: "identity" },
      });
  });

  it("lets in the owner by email, in any case, and automation by its service token", async () => {
    const shouting = await Effect.runPromise(
      assertion(owned, { email: settings.ownerEmail.toUpperCase() }),
    );
    const automation = await Effect.runPromise(
      assertion(owned, { common_name: settings.automationClientId }),
    );
    for (const token of [shouting, automation])
      expect((await served.handler(list({ [assertionHeader]: token }))).status).toBe(200);
  });

  it("refuses every request on a deployed stage that has no Access settings", async () => {
    const bare = serve("production", servedKeys(published), { settings: false });
    const token = await Effect.runPromise(assertion(owned, owner));
    expect((await bare.handler(list({ [assertionHeader]: token }))).status).toBe(401);
    await bare.dispose();
  });
});

describe("Access signing keys", () => {
  const requestWith = (token: string) =>
    HttpServerRequest.fromWeb(new Request(workspaces, { headers: { [assertionHeader]: token } }));

  it.effect("fetches the keys again for an unknown key, at most once per cooldown", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now());
      const first = yield* signingKey("key-a");
      const rotated = yield* signingKey("key-b");
      const published = { keys: [first.published], fetches: 0 };
      const identity = yield* Effect.provide(
        Effect.map(AccessIdentity, (service) => service),
        accessIdentity(settings).pipe(Layer.provide(servedKeys(published))),
      );
      const owner = { email: settings.ownerEmail };

      expect(yield* identity.identify(requestWith(yield* assertion(first, owner)))).toBe("owner");
      expect(published.fetches).toBe(1);

      // Access rotates: the new key is published, but the cache was filled just now.
      published.keys = [first.published, rotated.published];
      const fresh = yield* assertion(rotated, owner);
      const early = yield* Effect.flip(identity.identify(requestWith(fresh)));
      expect(early._tag).toBe("Unauthenticated");
      expect(published.fetches).toBe(1);

      yield* TestClock.adjust(keysRefetchCooldown);
      expect(yield* identity.identify(requestWith(fresh))).toBe("owner");
      expect(published.fetches).toBe(2);

      // Forged key ids cannot make every request fetch.
      const forged = yield* signingKey("key-forged");
      for (let attempt = 0; attempt < 5; attempt++)
        yield* Effect.flip(identity.identify(requestWith(yield* assertion(forged, owner))));
      expect(published.fetches).toBe(2);
      yield* TestClock.adjust(Duration.seconds(1));
    }),
  );
});

describe("the local identity", () => {
  it("is wired only on local stages, and never on any other", async () => {
    expect(["local", "test-worker", "test-e2e-1"].map(deploymentOf)).toEqual([
      "local",
      "local",
      "local",
    ]);
    const deployed = [
      "preview",
      "preview-pr-12",
      "production",
      "prod",
      "local-2",
      "test",
      "Test-x",
      "",
    ];
    expect(deployed.map(deploymentOf)).toEqual([
      "preview",
      "preview",
      "production",
      "production",
      "production",
      "production",
      "production",
      "production",
    ]);
    for (const stage of deployed) {
      const served = serve(deploymentOf(stage));
      for (const principal of ["owner", "automation"]) {
        const response = await served.handler(list({ [localPrincipalHeader]: principal }));
        expect(response.status, `${stage} as ${principal}`).toBe(401);
      }
      await served.dispose();
    }
  });

  it("stands in for Access locally: the owner, or automation when the header says so", async () => {
    const served = serve(deploymentOf("local"));
    expect((await served.handler(list({}))).status).toBe(200);
    expect((await served.handler(list({ [localPrincipalHeader]: "automation" }))).status).toBe(200);
    expect(await answer(await served.handler(list({ [localPrincipalHeader]: "root" })))).toEqual({
      status: 403,
      body: { _tag: "Forbidden", reason: "identity" },
    });
    await served.dispose();
  });
});
