import { afterAll, describe, expect, it } from "@effect/vitest";
import { HttpRouter } from "effect/http";
import { apiPrefix, routes } from "../src/index.ts";

const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
afterAll(() => dispose());

const status = async (path: string, method = "GET") =>
  (await handler(new Request(new URL(path, "http://localhost"), { method }))).status;

describe("server HTTP routes", () => {
  it("serves no route until Access verification exists", async () => {
    expect(await status(`${apiPrefix}/workspaces`)).toBe(404);
    expect(await status(`${apiPrefix}/workspaces`, "POST")).toBe(404);
    expect(await status("/")).toBe(404);
  });
});
