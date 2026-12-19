import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { strings } from "./strings.ts";

/** Empty until the first workspace slice adds state. */
export const AppModel = Schema.Struct({});

export const AppMessage = UiSchema.TaggedEnum({});

/** The pokus shell: the page every workspace view will live in. */
export const App = Html.component({
  name: "App",
  model: AppModel,
  message: AppMessage,
}).make({
  init: () => ({}),
  update: {},
  head: () => [Head.title(strings.appName)],
  view: (h) =>
    h.main
      .class("shell")
      .children(
        h.h1.class("shell-title").children(strings.appName),
        h.p.class("shell-empty").children(strings.noWorkspace),
      ),
});
