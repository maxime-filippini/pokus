import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { App } from "../src/App.ts";
import { strings } from "../src/strings.ts";

describe("App", () => {
  it.effect("names the app and says no workspace is open", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(App, {});
      scene
        .given({})
        .expect(HtmlLocator.role("heading", { name: strings.appName }))
        .toExist()
        .expect(Locator.text(strings.noWorkspace))
        .toExist();
    }),
  );
});
