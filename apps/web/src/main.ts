import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { App } from "./App.ts";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");

Layer.launch(BrowserHost.mount(App, {}, root)).pipe(Effect.runFork);
