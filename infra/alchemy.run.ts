import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import PokusWorker from "./src/worker.ts";

/** Stages this stack may run: the developer's `local` stage and per-run `test-*` stages. */
const localStage = /^(local|test-[a-z0-9-]+)$/;

/**
 * Resources of pokus: one Worker serving the web app and the server.
 *
 * Fails before declaring anything unless Alchemy runs in local dev mode on a local stage,
 * because no remote stage has been approved yet.
 */
export const pokus = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext;
  const stage = yield* Alchemy.Stage;
  if (!dev || !localStage.test(stage))
    return yield* Effect.die(
      `pokus only runs locally (alchemy dev, stage local or test-*), not "${stage}"${dev ? "" : " outside dev mode"}. Remote stages need approval first.`,
    );
  const worker = yield* PokusWorker;
  return { url: worker.url };
});

/** Local-only stack. State stays in `.alchemy/` on this machine. */
export default Alchemy.Stack(
  "Pokus",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  pokus,
);
