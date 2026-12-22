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
- **Idempotency is per principal and operation, and atomic with the change.** Every write takes an `Idempotency-Key`. The Worker hashes the body and passes the principal, the `METHOD path`, the key and the SHA-256 to the object that makes the change: the workspace's object, or the registry's. That object keeps a receipt with its reply for 24 hours:
  - the application's sessions make the receipt from the change's result, and storage writes it in the same SQLite transaction as the change's events or the saved registry, so a change never exists without its reply;
  - a retry with the same body gets the stored reply, refusals (4xx) included, even when the first reply was lost on its way back;
  - the same key with another body gets 422;
  - keyed writes run one at a time in each object, so a duplicate sent while the first runs waits for it and gets its reply;
  - a transient refusal (storage, the runner, a workspace whose log is missing) keeps nothing, so a retry runs again.

A separate ledger object was tried first and rejected: its key and the change were two writes in two objects, so a reply lost after the change let a retry apply it twice.

## Consequences

- Agents get the UI's whole surface with no second interface to secure, but every new endpoint needs a row in [the access matrix](../access-matrix.md). Automation is refused it in production until it is listed as non-destructive, and a test fails until someone decides.
- A deployed stage needs an Access application, the owner's email and one service token. Each of these, and the stage itself, needs the owner's approval first.
- The application's write operations take a receipt, and its storage ports write it with the change. Keys stay an HTTP concern: the application never reads a receipt.
- Known gaps:
  - Creating a workspace touches two objects: the registry's entry, then the workspace's log. The registry keeps the key, and a retry finishes the creation. Until a client retries, a workspace whose log could not be created is listed with no log.
  - The Worker checks authorization and the workspace's status before the object sees the key. A retry after the workspace was deleted gets `WorkspaceDeleted`, not the stored reply. Nothing is applied twice.
- `turns.start` answers `AgentUnavailable` until the agent loop (#12) exists.
