/** Shared by the explore scripts: prints what the ports are asked to do, as it happens. */
import { Effect, Layer, Option, Result } from "effect";
import {
  memoryWorkspaceLog,
  WorkspaceLog,
  type MemoryStorage,
  type Receipt,
} from "../../packages/application/src/index.ts";
import {
  decodeWorkspaceEvent,
  summarize,
  type ChangeSummary,
  type FinishedRun,
  type NodeKey,
  type RunReads,
  type WorkspaceEvent,
  type WorkspaceId,
} from "../../packages/domain/src/index.ts";

const began = performance.now();

const print = (text: string) => Effect.sync(() => console.log(text));

/** A numbered step, and what to look for in it. */
export const step = (title: string, ...notes: ReadonlyArray<string>) =>
  print(`\n\x1b[1m${title}\x1b[0m\n${notes.map((note) => `\x1b[2m  ${note}\x1b[0m\n`).join("")}`);

/** One thing that happened: when, in milliseconds since the script began, where, and what. */
export const trace = (where: string, what: string) =>
  Effect.suspend(() => {
    const at = String(Math.round(performance.now() - began)).padStart(5);
    return print(`  ${at}ms  ${where.padEnd(9)} ${what}`);
  });

/** The first characters of a hash, or the last of an id: enough to tell two apart. */
export const short = (id: string) => (id.includes("_") ? id.slice(-5) : id.slice(0, 6));

const summaryText = (summary: ChangeSummary) => {
  const { _tag, ...facts } = summary;
  return `${_tag} ${JSON.stringify(facts)}`;
};

const readsText = (reads: RunReads) =>
  [
    ...[...reads.params].map(([name, value]) => `${name}=${JSON.stringify(value)}`),
    ...[...reads.datasets].map(([name, hash]) => `${name}@${short(hash)}`),
    ...[...reads.lib].map(([path, hash]) => `${path}@${short(hash)}`),
  ].join(", ") || "nothing";

const outcomeText = ({ outcome }: FinishedRun) => {
  switch (outcome._tag) {
    case "cancelled":
      return `cancelled (${outcome.reason})`;
    case "failed":
      return `failed: ${outcome.message}`;
    case "limit_exceeded":
      return `stopped by its ${outcome.limit} limit`;
    case "succeeded": {
      const { output } = outcome;
      const made =
        output._tag === "datasets"
          ? [...output.written].map(([name, { hash }]) => `${name}@${short(hash)}`).join(", ")
          : `chart option @${short(output.option.hash)}`;
      return `succeeded, read ${readsText(outcome.reads)}, wrote ${made}`;
    }
  }
};

/** A node's name by its key, learnt from the events that name it. */
const names = new Map<NodeKey, string>();
const nameOf = (key: NodeKey) => names.get(key) ?? key;

const eventText = (event: WorkspaceEvent): string => {
  switch (event._tag) {
    case "history": {
      for (const change of event.event.changes)
        if (change._tag === "node" && Option.isSome(change.after))
          names.set(change.key, change.after.value.name);
      const what = event.event.changes.flatMap(summarize).map(summaryText).join("; ");
      return `history #${event.event.seq} ${event.event._tag}: ${what}`;
    }
    case "run_started":
      return `run_started   ${nameOf(event.run.node)} (run ${short(event.run.id)})`;
    case "run_finished":
      return `run_finished  ${nameOf(event.run.node)} (run ${short(event.run.id)}) ${outcomeText(event.run)}`;
    case "run_reused":
      return `run_reused    ${nameOf(event.node)} (run ${short(event.run)})`;
    case "payload_projected":
      return `payload_projected  ${event.key.dataset}@${short(event.key.hash)} [${event.key.columns.join(", ")}]: ${event.projection._tag}`;
    case "turn":
      return `turn ${short(event.turn.id)} ${event.turn._tag}`;
    case "mode":
      return `mode ${event.mode}`;
  }
};

/** Says whether a write carried a receipt, which is stored in the same write. */
export const withReceipt = (receipt: Option.Option<Receipt>) =>
  Option.isSome(receipt) ? "  + receipt" : "";

/** The in-memory workspace log, printing each row once it is stored. */
export const tracedLog = (storage: MemoryStorage, id: WorkspaceId) =>
  Layer.effect(
    WorkspaceLog,
    Effect.map(WorkspaceLog, (log) => ({
      load: log.load,
      create: (genesis) =>
        Effect.andThen(log.create(genesis), trace("log", "genesis: seed, packages, mode")),
      append: (events, receipt) =>
        Effect.andThen(
          log.append(events, receipt),
          Effect.forEach(
            events,
            (row) =>
              Result.match(decodeWorkspaceEvent(row), {
                onFailure: (error) => trace("log", `unreadable row: ${error.reason}`),
                onSuccess: (event) => trace("log", eventText(event) + withReceipt(receipt)),
              }),
            { discard: true },
          ),
        ),
    })),
  ).pipe(Layer.provide(memoryWorkspaceLog(storage, id)));
