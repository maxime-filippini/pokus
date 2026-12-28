# Driving pokus without a browser

For a coding agent, or a person at a terminal. The [API contract](../packages/contracts/src/api.ts) says what exists, [the access matrix](access-matrix.md) says who may use it, and [`apps/cli/test/help.txt`](../apps/cli/test/help.txt) holds the help of every command.

## Drive the app

`pnpm dev` serves a local pokus and prints its address, `http://localhost:1337` unless that port is taken. Then, from the repository's root:

```sh
export POKUS_URL=http://localhost:1337
ws=$(pnpm exec pokus workspaces create "Sales demo" | jq -r .id)
pnpm exec pokus cmd "$ws" '{"_tag":"create_node","name":"sales","kind":"generator","inputs":[],
  "source":"# fake: {\"writes\":[{\"dataset\":\"sales\",\"columns\":[\"region\",\"amount\"]}]}"}'
pnpm exec pokus settle "$ws"
pnpm exec pokus preview "$ws" sales
pnpm exec pokus workspaces delete "$ws" --confirm "Sales demo"
```

- **Edit, settle, read.** `cmd` takes any `CommandRequest` as JSON, or `@file`. An edit answers before the nodes it affects have run. `settle` waits for them and then shows the workspace. Never sleep instead.
- **Branch on the exit code**, then on `error._tag` in the JSON on stderr:

  | Exit | Meaning                                                                | Next                                         |
  | ---- | ---------------------------------------------------------------------- | -------------------------------------------- |
  | 0    | Done. A run may still have failed: read the nodes `settle` shows       |                                              |
  | 2    | Bad arguments or settings. Nothing was sent                            | Correct the command line                     |
  | 3    | The API refused, for the reason in `error._tag`                        | Correct the request                          |
  | 4    | Not settled in time. `error.pending` says what still runs              | Settle again, or `stop` a run                |
  | 5    | No usable answer, after 4 attempts. A write may or may not have landed | Repeat it with the `idempotencyKey` it names |

- **A failed run is not a failed command.** `node` shows the message, and `log` the end of its output.
- **Local stages run no Python yet.** Until the local runner (#10), nodes run on a fake runner that follows the `# fake:` line in their source: `writes`, `charts`, `params`, `delay` in milliseconds (1000 by default) and `outcome`. [`e2e/src/fake.ts`](../e2e/src/fake.ts) shows them.
- **Not in the CLI:** agent turns, which need the agent loop (#12), and purging, which cannot be undone.

## Credentials

A local stage needs none. A deployed stage lets automation in with its own Cloudflare Access service token. The owner issues one per stage and hands it over as a file outside the repository, readable only by you:

```sh
export POKUS_URL=https://<preview host>
export POKUS_ACCESS_CREDENTIALS_FILE=~/.config/pokus/preview.json   # mode 600: {"clientId": "…", "clientSecret": "…"}
```

`POKUS_ACCESS_CLIENT_ID` and `POKUS_ACCESS_CLIENT_SECRET` work instead, for a secret manager that sets them. There is no flag, and no command prints either value. Never paste a token into a command line, a chat or a commit. If you have no token, ask the owner. No deployed stage exists yet (#14).

With a token you are `automation`: you see only the workspaces automation created. In production you may not delete, restore or purge. Locally, the CLI acts as the owner.

## Run the end-to-end suite

```sh
pnpm e2e                   # on a local stage of its own
pnpm e2e latency history   # only the scenario files whose names match
POKUS_URL=… pnpm e2e       # on a pokus that already runs
```

Without `POKUS_URL` the suite builds the web app, starts a `test-<run id>` stage on a free port, and takes it down with everything it stored. Several suites can run side by side, though they slow each other down.

Every workspace is titled `test:<run id>:…`. Each scenario deletes its own, and the runner then looks for any left behind, also after a failure or Ctrl-C. If the runner itself is killed, its own stage still goes away. On a stage named by `POKUS_URL`, search for that title and delete what is left.

The address alone decides what may run:

| Profile    | Address                                                                                                    | Scenarios                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| local      | This machine, without credentials                                                                          | All but the Access refusals, which need Access |
| preview    | A host whose first label has `preview` as a whole word: `preview.example.com`, `pokus-preview.example.com` | All                                            |
| production | Anything else, this machine with credentials included                                                      | `smoke`, which lists workspaces                |

In production the suite's client stops every request but a GET before it is sent, whichever scenario makes it. So a preview host must follow that naming rule, or the suite treats it as production.

- **What `latency` measures.** It checks the 500 ms target from a param change to the downstream chart, on a warm runner. The fake runner takes 10 ms per node there, so this measures pokus's own overhead, not Python. If it fails, first rule out a busy machine. Never raise the target to make it pass.
- **Memory.** Leave the suite about 2 GB. With less, its processes stall while they start, and scenarios run out of time. A memory limit on the agents' control group does that while `free` still shows room.
- **What the suite cannot prove.** Purging a workspace: it is due 7 days after the deletion, and nothing shortens that. The suite checks that an early purge is refused.
- **`POKUS_RUNNER`** accepts only `fake`. Anything else is refused until #10.

`pnpm e2e` is not part of `pnpm check`: it starts a whole stage and measures time, so a machine that is busy or short of memory can fail it. GitHub Actions runs it as a step of its own after `pnpm check`. It takes about 25 s there, and 45 s on a small machine.
