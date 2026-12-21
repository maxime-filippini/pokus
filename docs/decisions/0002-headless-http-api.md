# 0002 — One headless HTTP API behind Cloudflare Access

Status accepted. Date 2026-12-21. Scope pokus. Owner: the repository owner.

## Context

Pokus is built headless first: the application layer, the objects and the API come before any screen. Agents that build and check workspaces need the same operations as the web app. [Decision 0001](0001-web-ui-and-python-toolchain.md) ruled out an MCP endpoint. Anankai expects every route to verify Cloudflare Access, and every destructive operation to be confirmed by a person. Two choices here are hard to reverse:

- what each principal may do, which agents and the UI will come to depend on;
- the principal recorded on stored events, which stays in every workspace's log.

## Decision

- **One API.** A single HTTP API under `/api/v1` serves the web app and agents on every stage. Its contract is `packages/contracts`, and every caller uses the typed client. There is no MCP endpoint and no OpenAPI document.
- **Two principals.** `owner` is the owner's email, verified by Access. `automation` is an Access service token with no email, whose `common_name` equals the stage's own client id. Any other valid token is `Forbidden`.
  - The Worker verifies `Cf-Access-Jwt-Assertion` on every request, before routing: RS256 only, the team's issuer, the application's audience, `nbf`, and a required `exp`.
  - Keys come from the team's `/cdn-cgi/access/certs`. They are cached per isolate and refetched when a token names an unknown key, at most once every 30 s.
  - Verification uses `jose`, a dependency with no further dependencies, rather than hand-written JWT parsing. It is pinned in the catalog and reviewed like any identity or crypto dependency.
- **The local identity is for local stages only.** It is chosen only when the stage is `local` or `test-*`, and a test proves that no other stage name reaches it. A deployed stage without Access settings refuses every request. A deploy without them fails, because the Worker reads them as `Config` at deploy time.
- **Automation may do everything reversible.** It may use every read, edits, undo, redo, revert, mode, runs, turns, create and rename. Delete, restore and purge are allowed to it on local and preview stages, and answer 403 in production. Nothing outside the model confirms a destructive call, so only the owner makes one where real work is at stake.
- **Automation reaches only what it created.** Each workspace entry records `createdBy`, and automation reaches only those with `createdBy: automation`. To automation, any other workspace answers 404.
  - A `test:` title prefix was rejected: anyone can type a title, so it cannot mark ownership, and a rename would move a workspace into or out of reach.
- **Every write records its principal.**
  - User edits record their principal on the actor; undo, redo and revert record it on the event.
  - Turns record the principal that started them, and the turn's agent edits take it.
  - The registry records `createdBy`.
  - Stored events are format version 2. Version 1 rows decode as the owner's, which is who made them.
- **Idempotency is per principal and operation.** Every write takes an `Idempotency-Key`. The ledger is one Durable Object that handles one call at a time. For 24 hours, it stores the principal, the `METHOD path`, the key, the SHA-256 of the body and the reply:
  - a retry with the same body gets the stored reply, refusals (4xx) included;
  - the same key with another body gets 422;
  - a key whose request is still running gets 409 until it finishes, or until its one-minute lease lapses;
  - a 5xx reply or a handler failure releases the key, so the client can retry.

## Consequences

- Agents get the UI's whole surface with no second interface to secure, but every new endpoint needs a row in [the access matrix](../access-matrix.md) and an entry in `Operation`, and the code does not compile until it has one.
- A deployed stage needs an Access application, the owner's email and one service token. Each of these, and the stage itself, needs the owner's approval first.
- Known gaps:
  - If a workspace write lands but its reply is lost, the key is released, and a retry applies the write again. Most edits refuse to repeat (a node that already exists, a workspace already deleted), but undo and redo do not. Revisit if this happens in practice: the workspace object would then record keys itself.
  - If the registry entry is written but the workspace object cannot create its log, the workspace is listed with no log. Revisit with the first remote stage.
  - The one ledger object serializes every write across workspaces. That is enough for one owner and their agents. Shard it by principal if it becomes a bottleneck.
- `turns.start` answers `AgentUnavailable` until the agent loop (#12) exists.
