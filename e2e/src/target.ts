import { connect, isLoopback, readSettings, type ConnectionSettings } from "@pokus/cli";
import { Config, Effect, Option } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/**
 * What the suite may do where it runs. The address alone decides, and nothing can widen it:
 *
 * - `local`: this machine, with no credentials. Every scenario but the ones about Access.
 * - `preview`: a host whose first label names a preview stage, such as `preview-api.example.com`
 *   or `pokus-preview.example.com`. Every scenario.
 * - `production`: everything else, so that an unexpected address gets the least. One read.
 */
export type Profile = "local" | "preview" | "production";

/** The pokus the suite runs against. */
export interface Target {
  readonly profile: Profile;
  readonly settings: ConnectionSettings;
}

const previewLabel = /(^|-)preview(-|$)/;

/**
 * The profile of an address. Credentials sent to this machine mean a tunnel to a deployed
 * stage, whose name the address does not tell, so it counts as production.
 */
export const profileOf = ({ origin, credentials }: ConnectionSettings): Profile => {
  const url = new URL(origin);
  if (isLoopback(url)) return Option.isNone(credentials) ? "local" : "production";
  const [label = ""] = url.hostname.split(".");
  return previewLabel.test(label) ? "preview" : "production";
};

/** The target `POKUS_URL` and the credential variables name. */
export const readTarget = Effect.map(readSettings, (settings): Target => ({
  profile: profileOf(settings),
  settings,
}));

/** Whether the environment names a pokus to test. If not, the suite starts one of its own. */
export const isTargetGiven = Config.String("POKUS_URL").pipe(
  Config.option,
  Effect.map(Option.exists((url) => url !== "")),
);

/** The suite tried to change production. It is a bug in the suite, so it is a defect. */
export class ProductionIsReadOnly extends Error {
  override readonly name = "ProductionIsReadOnly";
}

/**
 * What a profile lets the client send. In production every request but a GET stops here, before
 * the network, whichever scenario made it. Locally, a header makes the suite the automation
 * principal, which a deployed stage works out from its service token.
 */
const limitedTo = (profile: Profile) => (client: HttpClient.HttpClient) => {
  switch (profile) {
    case "local":
      return HttpClient.mapRequest(
        client,
        HttpClientRequest.setHeader("x-pokus-principal", "automation"),
      );
    case "preview":
      return client;
    case "production":
      return HttpClient.transform(client, (sent, request) =>
        request.method === "GET"
          ? sent
          : Effect.die(new ProductionIsReadOnly(`refused to send ${request.method} to production`)),
      );
  }
};

/** The only way the suite gets a client, so that no scenario reaches past its profile. */
export const clientFor = ({ profile, settings }: Target) =>
  connect(settings).pipe(Effect.updateService(HttpClient.HttpClient, limitedTo(profile)));
