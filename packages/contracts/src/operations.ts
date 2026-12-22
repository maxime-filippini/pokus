import { Context } from "effect";
import { HttpApiGroup, type HttpApiEndpoint } from "effect/http-api";

/**
 * Whether an operation destroys something, or brings back what was destroyed. The server
 * reads it to authorize a call. An endpoint that does not say is not an operation: nobody
 * may call it.
 */
export class Destructive extends Context.Service<Destructive, boolean>()(
  "pokus/contracts/Destructive",
) {}

/** An endpoint that says whether it is destructive, as `operationGroup` requires. */
interface Classified {
  readonly classified: true;
}

/** Something `Destructive` can be attached to, giving an `A`: an endpoint gives itself. */
interface Annotatable<A> {
  readonly annotate: (key: typeof Destructive, value: boolean) => A;
}

const classify =
  (value: boolean) =>
  <A extends HttpApiEndpoint.Constraint>(endpoint: Annotatable<A>): A & Classified =>
    Object.assign(endpoint.annotate(Destructive, value), { classified: true } as const);

/** Destroys something, or brings back what was destroyed. */
export const destructive = classify(true);

/** A read, or a write that can be reversed. */
export const nonDestructive = classify(false);

/**
 * A group of the API. An endpoint that is neither `destructive` nor `nonDestructive` does not
 * compile here, which `HttpApiGroup.make` alone would let through.
 */
export const operationGroup = <
  const Name extends string,
  const Endpoints extends readonly [
    HttpApiEndpoint.Constraint & Classified,
    ...ReadonlyArray<HttpApiEndpoint.Constraint & Classified>,
  ],
>(
  name: Name,
  ...endpoints: Endpoints
) => HttpApiGroup.make(name).add(...endpoints);
