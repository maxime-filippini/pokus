# 0001 — Start with a web UI and a Python toolchain

Status accepted. Date 2026-12-19. Scope pokus. Owner repository owner.

## Context

Anankai's baseline starts a product headless, with one MCP endpoint, and covers only a TypeScript toolchain. Pokus is a workbench its owner uses through a browser: the agent runs inside the Workspace Durable Object, so no outside MCP client calls into pokus. Every node is a Python script, and nodes import a helper library that must also build locally from a workspace export.

## Decision

- The first interface is the `effect/ui` web app in `apps/web`, served as static assets by the same Worker that serves `apps/server` under `/api`. The README commissions it, which satisfies Anankai's rule that a web interface needs to be commissioned. No MCP endpoint until a caller outside the browser needs one.
- The helper library lives in `python/` as one uv project with its own lockfile, outside the pnpm workspace. The root `pnpm lint`, `pnpm format`, `pnpm test:python` and `pnpm check` scripts run Ruff, ty and pytest there, so one command still checks the whole repository. `exclude-newer = "1 day"` mirrors pnpm's minimum release age.

An MCP endpoint alongside the web app was rejected: nothing would call it, and it would add an authenticated surface to maintain.

## Consequences

- Before the first route, `apps/server` must verify the Cloudflare Access assertion on every request and WebSocket upgrade, and `docs/access-matrix.md` must list the operation.
- Python dependencies are reviewed like npm ones. Polars, NumPy and SciPy arrive with the first node-run slice.
- Revisit if an outside agent or another app needs to call pokus, or if the helper library outgrows one uv project.
