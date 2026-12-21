# pokus agent guide

Pokus is a personal workbench where its single owner and an agent generate synthetic tabular data, transform it and chart it. [README.md](README.md) is the product design.

## Follow Anankai

Sessions normally start in the Anankai checkout at `~/dev/anankai`, where its skills load. A session started here first reads [Anankai's agent guide](https://github.com/maxime-filippini/anankai/blob/main/AGENTS.md) from `main` and follows its task pointers. Only the lint rules are pinned, in `package.json`. Update them through Anankai's upgrade workflow. No product policy repository applies. Resolve conflicting standards before changing the affected boundary. If Anankai is unavailable, inspect locally and explain what remains unverified.

Use only synthetic data and local checks by default. Keep production credentials and records out of this session. Require specific approval for live data, deployments, destructive actions, new permissions and recurring costs. Never trust a tool's requested identity. No employer data or code ever enters this repository.

## Work in this repository

- No feature is modeled yet. Create `packages/domain` and `packages/application` with the first feature, starting from Anankai's domain skill and a behavior test of its public operation. `scripts/boundaries.ts` already lists their permitted imports.
- `apps/server` is the HTTP server, built with `effect/http`. It exports its `routes` Layer, served under `/api`. `routes` is deliberately empty. Before adding the first route, verify the Cloudflare Access assertion on every request, WebSocket upgrades included, and add a row to `docs/access-matrix.md` from Anankai's template. There is no MCP endpoint, see [decision 0001](docs/decisions/0001-web-ui-and-python-toolchain.md).
- `packages/contracts` is the HTTP API contract under `/api/v1`: an `effect/http-api` `HttpApi` built from domain schemas, and its typed client (`pokusClient`). It re-exports the domain values a client needs. Every client is TypeScript in this repository and uses the typed client, so the API publishes no OpenAPI document.
- `apps/web` is the browser app, built with `effect/ui` and Vite. Keep every user-visible string in `src/strings.ts`. It may import only `packages/contracts`. `pnpm dev:web` serves it with hot reload. `pnpm dev` serves the built app and the server from the local Worker.
- `python/` is the uv project for the `pokus` helper library that nodes import as `pk`. Its API is a stub. Ruff, ty and pytest run from the root scripts.
- Local setup uses `pnpm install --frozen-lockfile` and `uv sync --directory python --locked`. Run `pnpm test` and `pnpm test:python` during development, and `pnpm check` before completion. List any skipped proof. GitHub Actions runs `pnpm check` on every push (`.github/workflows/check.yml`), with read-only permissions and no secrets. Pin each action to a reviewed commit SHA.
- `infra/` holds everything Cloudflare and Alchemy. `infra/src/worker.ts` is an Alchemy Effect-native `Cloudflare.Worker` that serves `apps/web/dist` as static assets and the server's routes as its Effect `fetch` for `/api/*`. Cloudflare bindings, such as the Workspace Durable Object and R2, become the server's service Layers there. Never hand-write a promise-based Worker entry point. `infra/alchemy.run.ts` is the stack. It uses local state and refuses anything but `alchemy dev` on stage `local` or `test-*`. Keep `ALCHEMY_HOME` pointed at `.alchemy/home` and telemetry off, as the scripts do. A remote stage, Access, Sprites and AI Gateway each need the separate approval in Anankai's infrastructure guide.
- Local decisions and exceptions live in `docs/decisions/`, written from Anankai's ADR template.
