# Pokus

Croatian for "experiment". A personal, agent-driven workbench for generating synthetic tabular data and building charts from it. It's a fallback in case a new employer's dev setup is locked down or slow.

## Scope

- In scope: generate synthetic data, transform it, chart it, export it.
- Out of scope: ML or GPUs, connecting to real databases, dashboards or apps, notebooks, other languages, multiple users.
- No employer data or code goes in, ever. Check the employer's acceptable-use and IP clauses before using it for anything work-related.

## Workspace model

- **Nodes, one Python script each:**
  - generator: params in, one or more datasets out
  - transform: datasets in, datasets out
  - chart: datasets in, one ECharts option out
  - table: datasets in, one table out
- **Inputs:** you declare a node's inputs in the UI, and the helper library only resolves declared inputs. The agent can widen them openly with `add_dependency`.
- **DAG edges are recorded at runtime** from `pk.read`, `pk.param`, `pk.write`, `pk.chart`, and imports from `lib/`. Each dataset has one writer, and cycles are rejected.
- **Data is always produced by a script,** even when the agent writes the rows itself.
- **Helper library (`pokus`, imported as `pk`):**
  - Polars only.
  - `pk.rng()` returns a numpy `Generator` seeded from the workspace `seed` plus the node's key, so a rename keeps its data.
  - Distribution params give frozen `scipy.stats` objects.
  - `categorical_weights` gives `.sample(n, rng)`.
  - `pk.chart(option, data={"dataset": [columns]})` names the columns a chart shows. Its option holds no rows and is capped at 256 KiB. A chart's projected columns are capped at 5 MB together.
- **Rendering is the frontend's job:** Python produces the ECharts option as data, and the browser renders it. Export to PNG, SVG and standalone HTML.
- **Params are workspace-wide and typed:**

  | Type                | Config                              | Control                                      |
  | ------------------- | ----------------------------------- | -------------------------------------------- |
  | number, int         | min, max, step                      | slider + numeric input                       |
  | bool                |                                     | toggle                                       |
  | enum                | options                             | segmented control / select                   |
  | string              |                                     | text input                                   |
  | date, date range    | min, max                            | date picker                                  |
  | seed                |                                     | int input + re-roll button                   |
  | distribution        | allowed families, per-family ranges | family select + sliders + live curve preview |
  | categorical_weights | labels, weights                     | editable rows + bar preview                  |

  Both you and the agent can create them.

- **Code:** one uv project with one lockfile, plus a `lib/` package the nodes can import. A `lib/` change makes stale only the nodes whose last run imported that module.

## Runtime

- **Workspace Durable Object, one per workspace, is the source of truth** for:
  - code, params, `pyproject.toml` and `uv.lock`
  - the DAG
  - an append-only event log of every edit, param change, run, agent tool call and full agent transcript

  Undo and redo are appended as new events, so nothing is deleted.

- **Sprite, one per open workspace,** forked from a golden checkpoint that already has Python, uv and a warm uv cache. The Sprite is a disposable cache that holds no secrets.
  - A warm worker service imports the heavy libraries once and starts a clean process for each node run. The DO calls it over the private service URL.
  - Default limits per run: 5-minute timeout, memory cap, 500 MB per dataset. Pinned nodes can raise them.
  - The egress policy allows package registries plus the R2 endpoint, and nothing else.
- **R2 holds datasets and artifacts keyed by content hash,** which doubles as the rebuild cache. Each run gets presigned GET/PUT URLs from the DO.
- **Idle cleanup:** a DO alarm deletes the Sprite after 24 h idle, but only once R2 is confirmed up to date. Reopening a workspace shows cached artifacts immediately, then rebuilds the Sprite in the background: fork the golden checkpoint, write the source, `uv sync`, and fetch datasets on demand.
- **Rebuilds are eager:**
  - Param changes wait ~300 ms after you stop, then rebuild.
  - Your code edits rebuild on explicit save (⌘S).
  - A newer change cancels an in-flight run.
  - Pinned nodes rebuild only when you ask.
  - The lockfile hash is part of every node's cache key, so a lockfile change makes everything stale.

## Agent

- **The loop runs in the DO** and calls models through Cloudflare AI Gateway with Unified Billing. Haiku 5.5 handles inline ⌘K requests and Sonnet 5.5 handles chat (chosen on vibes). The provider sits behind an Effect service, so it can be swapped.
- **Tools:** `edit_node`, `create_node`, `add_dependency`, `create_param`, `set_param`, `run_node`, `read_output`, `uv_add`. The agent reads tracebacks and fixes them itself, up to 3 attempts per turn.
- **Agent and Manual modes,** switchable only between turns:
  - In Agent mode, code is always read-only, and params lock while a turn runs.
  - Switching to Agent saves your unsaved edits.
  - ⌘K from Manual mode saves, runs the turn in Agent mode, then returns you to Manual.
- **New nodes:** you pick the kind and inputs. In Agent mode an optional description goes to the agent. Otherwise you get a stub with the `pk.read(...)` calls and the right output call filled in.
- **New workspaces** start from a domain prompt: the agent sets up a generator, params, a transform and a few charts.
- **Cost and observability:**
  - A monthly gateway spend limit, plus prepaid credits with no auto top-up.
  - A `429` disables the agent and leaves Manual mode working. The UI warns at 80% of the budget.
  - Every request is tagged with `workspace`, `turn`, `node`, `tier` and `mode` metadata.
  - Each turn's cost shows in the Agent tab, and this month's spend in the status pill.
  - Gateway logs keep request and response bodies, since the only data is synthetic.
- **Prompts are ordered for provider-side caching:** system prompt and tool definitions first, then the workspace summary, the focused node, and the last N turns plus a running summary.

## UI

- **Left:** node list grouped by kind. A dot appears only for stale or error nodes.
- **Top bar:** Node | Graph | History switch.
  - Node: the selected node with Chart / Code / Data tabs and a ⌘K bar.
  - Graph: the whole-workspace DAG. Clicking a node opens it.
  - History: the event log, filterable by node, actor and turn, with diffs and "revert to here".
- **Right:** Parameters (those that affect the selected node, including upstream ones) and Agent (chat with each turn's actions, cost and Undo) tabs.

## Stack

- **App:** TypeScript + Effect on Cloudflare: Worker, Durable Objects and R2, deployed with Alchemy. One HTTP API under `/api/v1` serves the web app and agents alike, through the typed client in `packages/contracts` ([decision 0002](docs/decisions/0002-headless-http-api.md)).
- **Frontend:** `effect/ui` (experimental, part of `effect` since 4.2) as an SPA served by the Worker. CodeMirror 6 and ECharts are hosted through `Mount.makeStream`: CodeMirror owns the live text, and the model holds revisions only.
- **Sprites at runtime:** `@distilled.cloud/fly-io/sprites`, plus a raw `POST /sprites/{name}/fork`, which the SDK lacks. Its `execCommand` is buffered, so long runs go through the worker service and its logs.
- **Access:** Cloudflare Access lets in just your email, and one service token per stage for automation. The Worker verifies the Access JWT on every request, the WebSocket upgrade included. Automation reaches only the workspaces it created and may not delete, restore or purge in production. Every write records who made it. [The access matrix](docs/access-matrix.md) lists each operation.

## Export and testing

- **Export zip:** the uv project, the `pokus` helper library as a local path dependency, `params.json`, the last recorded edges, and the artifacts. `uv run pokus build` rebuilds everything locally.
- **End-to-end tests with mocked AI APIs,** checked against latency targets:
  - a param change reaches a downstream chart within 500 ms of release, with a warm Sprite
  - switching nodes takes under 100 ms
  - a cold workspace shows cached artifacts in under 1 s
  - the Sprite is ready in under 30 s

## Platform facts (checked 2026-12-19)

- **Sprites 2:**
  - GA 2026-12-15, `iad` only, not covered by SOC 2 or an EU DPA yet.
  - Exec calls time out at 10 min.
  - `fs/write` max 16 MiB; reads through the API may return 409/404.
  - Checkpoint, restore and fork exist.
  - The egress policy is set from outside the Sprite, with presets.
- **AI Gateway:**
  - Spend limits (now under Policies) return `429` and are estimated from token counts, so bursts can overshoot.
  - The prepaid balance can go negative.
  - Gateway features are free; Unified Billing charges a 5% fee on credits.

## Develop

Use Node.js 24, pnpm 11.23.0 and uv. See [AGENTS.md](AGENTS.md) for the layout and the rules agents follow.

Run `pnpm exec pokus --help` for CLI commands. The [CLI access guide](docs/cli-access.md) covers local access and credentials for a deployed stage.

```sh
pnpm install --frozen-lockfile
uv sync --directory python --locked
pnpm check
```

`pnpm dev` builds the web app and serves it with the server's routes from a local Alchemy Worker. It never reaches Cloudflare. `pnpm dev:web` serves the web app alone, with hot reload.

`pnpm exec pokus` drives a running pokus from the command line, and `pnpm e2e` runs the end-to-end scenarios on a local stage of their own. [Driving pokus without a browser](docs/headless.md) covers both.

Two scripts print what happens as it happens, on in-memory storage and with the fake runner. `node scripts/explore/workspace.ts` follows edits, runs, undo and replay inside one workspace. `node scripts/explore/http.ts` follows a request from the typed client to the stored row.
