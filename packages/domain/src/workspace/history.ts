import { Array, DateTime, Equivalence, Match, Option, Result, Schema } from "effect";
import { Dependencies } from "./dependencies.ts";
import { LibModule, restoreLibModule } from "./lib.ts";
import { LibModulePath, NodeKey, NodeName, ParamKey, ParamName, TurnId } from "./names.ts";
import { Node, restoreNode } from "./nodes.ts";
import { Param } from "./params.ts";
import { Principal, RecordedPrincipal } from "../principal.ts";

/**
 * The parts of a workspace that edits change and undo restores. Runs are never undone: what
 * a restored node needs is rebuilt, or found among its earlier runs.
 */
export interface Contents {
  readonly nodes: ReadonlyMap<NodeKey, Node>;
  readonly params: ReadonlyMap<ParamKey, Param>;
  readonly lib: ReadonlyMap<LibModulePath, LibModule>;
  readonly dependencies: Dependencies;
}

/** An event's place in the log, counting from 1. */
export const EventSeq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("EventSeq"),
);
export type EventSeq = typeof EventSeq.Type;

const existed = <A>(what: string) =>
  Schema.makeFilter(
    ({ before, after }: { readonly before: Option.Option<A>; readonly after: Option.Option<A> }) =>
      Option.isSome(before) || Option.isSome(after) || `a change needs a ${what} before or after`,
  );

/** A node before and after an event. None means it did not exist. */
export const NodeChange = Schema.TaggedStruct("node", {
  key: NodeKey,
  before: Schema.Option(Node),
  after: Schema.Option(Node),
})
  .check(existed<Node>("node"))
  .annotate({ identifier: "NodeChange" });

/** A param before and after an event. None means it did not exist. */
export const ParamChange = Schema.TaggedStruct("param", {
  key: ParamKey,
  before: Schema.Option(Param),
  after: Schema.Option(Param),
})
  .check(existed<Param>("param"))
  .annotate({ identifier: "ParamChange" });

/** A lib module before and after an event. None means it did not exist. */
export const LibChange = Schema.TaggedStruct("lib", {
  path: LibModulePath,
  before: Schema.Option(LibModule),
  after: Schema.Option(LibModule),
})
  .check(existed<LibModule>("lib module"))
  .annotate({ identifier: "LibChange" });

/** The dependencies before and after an event: `pyproject.toml` and the lockfile together. */
export const DependenciesChange = Schema.TaggedStruct("dependencies", {
  before: Dependencies,
  after: Dependencies,
}).annotate({ identifier: "DependenciesChange" });

/**
 * One thing, before and after. Events store both, so the History view can show a diff and
 * undo needs nothing but the event.
 */
export const Change = Schema.Union([
  NodeChange,
  ParamChange,
  LibChange,
  DependenciesChange,
]).annotate({ identifier: "Change" });
export type Change = typeof Change.Type;

/** One thing an undo found changed since, by its current name. */
export const Changed = Schema.Union([
  Schema.TaggedStruct("node", { name: NodeName }),
  Schema.TaggedStruct("param", { name: ParamName }),
  Schema.TaggedStruct("lib", { path: LibModulePath }),
  Schema.TaggedStruct("dependencies", {}),
]);
export type Changed = typeof Changed.Type;

/**
 * Who made an edit: you, through the principal that sent the request, or the agent within a
 * turn, which undoes as one unit. An agent edit belongs to the principal that started its turn.
 */
export const Actor = Schema.Union([
  Schema.TaggedStruct("user", { by: RecordedPrincipal }),
  Schema.TaggedStruct("agent", { turn: TurnId }),
]).annotate({ identifier: "Actor" });
export type Actor = typeof Actor.Type;

/** What one undo reverses: one edit of yours, or every edit of one agent turn. */
export const UndoUnit = Schema.Union([
  Schema.TaggedStruct("event", { seq: EventSeq }),
  Schema.TaggedStruct("turn", { turn: TurnId }),
]).annotate({ identifier: "UndoUnit" });
export type UndoUnit = typeof UndoUnit.Type;

const recorded = { seq: EventSeq, at: Schema.DateTimeUtc };

/**
 * One entry in the append-only log of edits. Undo, redo and revert are entries too, holding
 * the changes they made, so nothing is ever removed and replaying the log needs no checks.
 */
export const HistoryEvent = Schema.Union([
  Schema.TaggedStruct("edit", {
    ...recorded,
    actor: Actor,
    changes: Schema.NonEmptyArray(Change),
  }),
  Schema.TaggedStruct("undo", {
    ...recorded,
    by: RecordedPrincipal,
    unit: UndoUnit,
    changes: Schema.Array(Change),
  }),
  Schema.TaggedStruct("redo", {
    ...recorded,
    by: RecordedPrincipal,
    unit: UndoUnit,
    changes: Schema.Array(Change),
  }),
  /** Everything back to how it was just after event `to`, as one new step of yours. */
  Schema.TaggedStruct("revert", {
    ...recorded,
    by: RecordedPrincipal,
    to: EventSeq,
    changes: Schema.NonEmptyArray(Change),
  }),
]).annotate({ identifier: "HistoryEvent" });
export type HistoryEvent = typeof HistoryEvent.Type;

/** One undoable unit and its net changes: one per thing changed, first before to last after. */
export interface Step {
  readonly unit: UndoUnit;
  readonly changes: ReadonlyArray<Change>;
}

/** The log, the contents it produced, and what undo and redo can reach. Rebuilt by `replay`. */
export interface History {
  readonly events: ReadonlyArray<HistoryEvent>;
  readonly contents: Contents;
  /** What undo can reverse, oldest first. */
  readonly done: ReadonlyArray<Step>;
  /** What redo can reapply, most recently undone last. Any new edit clears it. */
  readonly undone: ReadonlyArray<Step>;
}

/** A proposed value for one thing. None deletes it. */
export type Update =
  | { readonly _tag: "node"; readonly key: NodeKey; readonly after: Option.Option<Node> }
  | { readonly _tag: "param"; readonly key: ParamKey; readonly after: Option.Option<Param> }
  | {
      readonly _tag: "lib";
      readonly path: LibModulePath;
      readonly after: Option.Option<LibModule>;
    }
  | { readonly _tag: "dependencies"; readonly after: Dependencies };

export interface Edit {
  readonly at: DateTime.Utc;
  readonly actor: Actor;
  readonly updates: ReadonlyArray<Update>;
}

/** The history after a new event, and the event to append to the log. */
export interface Recorded {
  readonly history: History;
  readonly event: HistoryEvent;
}

/** The unit was never recorded, or is already undone. Nothing changed. */
export class NotUndoable extends Schema.TaggedError<NotUndoable>()("NotUndoable", {
  unit: UndoUnit,
}) {}

/** Nothing has been undone since the last edit. Nothing changed. */
export class NothingToRedo extends Schema.TaggedError<NothingToRedo>()("NothingToRedo", {}) {}

/**
 * Something the undo or redo would put back was changed again later, and putting it back
 * would silently discard that change. Nothing changed.
 */
export class ChangedSince extends Schema.TaggedError<ChangedSince>()("ChangedSince", {
  changed: Schema.NonEmptyArray(Changed),
}) {}

export class EventNotFound extends Schema.TaggedError<EventNotFound>()("EventNotFound", {
  seq: EventSeq,
}) {}

/** Everything already is as it was after that event. Nothing changed. */
export class NothingToRevert extends Schema.TaggedError<NothingToRevert>()("NothingToRevert", {
  to: EventSeq,
}) {}

/** A value before and after, in the shape every kind of change shares. */
interface Entry<V> {
  readonly before: Option.Option<V>;
  readonly after: Option.Option<V>;
}

/** How history reads, writes, compares and restores one thing in the contents. */
interface Target<V> {
  /** Unique across kinds, to find every change to the same thing. */
  readonly id: string;
  readonly get: (contents: Contents) => Option.Option<V>;
  readonly set: (contents: Contents, value: Option.Option<V>) => Contents;
  readonly same: Equivalence.Equivalence<Option.Option<V>>;
  /** An earlier value put back over the current one. */
  readonly restore: (current: V, earlier: V) => V;
  readonly changed: (latest: V) => Changed;
  /** The change for an entry, or none when there is nothing on either side. */
  readonly change: (entry: Entry<V>) => Option.Option<Change>;
  /** The entry of a change to this same thing. */
  readonly entryOf: (change: Change) => Option.Option<Entry<V>>;
}

const withEntry = <K, V>(
  map: ReadonlyMap<K, V>,
  key: K,
  value: Option.Option<V>,
): ReadonlyMap<K, V> => {
  const next = new Map(map);
  if (Option.isSome(value)) next.set(key, value.value);
  else next.delete(key);
  return next;
};

const either = <V>({ before, after }: Entry<V>) => Option.isSome(before) || Option.isSome(after);

const sameNode = Option.makeEquivalence(Schema.toEquivalence(Node));
const sameParam = Option.makeEquivalence(Schema.toEquivalence(Param));
const sameLib = Option.makeEquivalence(Schema.toEquivalence(LibModule));
const sameDependencies = Option.makeEquivalence(Schema.toEquivalence(Dependencies));

const nodeTarget = (key: NodeKey): Target<Node> => ({
  id: `node:${key}`,
  get: (contents) => Option.fromNullishOr(contents.nodes.get(key)),
  set: (contents, value) => ({ ...contents, nodes: withEntry(contents.nodes, key, value) }),
  same: sameNode,
  restore: restoreNode,
  changed: ({ name }) => ({ _tag: "node", name }),
  change: (entry) => (either(entry) ? Option.some({ _tag: "node", key, ...entry }) : Option.none()),
  entryOf: (change) =>
    change._tag === "node" && change.key === key ? Option.some(change) : Option.none(),
});

const paramTarget = (key: ParamKey): Target<Param> => ({
  id: `param:${key}`,
  get: (contents) => Option.fromNullishOr(contents.params.get(key)),
  set: (contents, value) => ({ ...contents, params: withEntry(contents.params, key, value) }),
  same: sameParam,
  restore: (_current, earlier) => earlier,
  changed: ({ name }) => ({ _tag: "param", name }),
  change: (entry) =>
    either(entry) ? Option.some({ _tag: "param", key, ...entry }) : Option.none(),
  entryOf: (change) =>
    change._tag === "param" && change.key === key ? Option.some(change) : Option.none(),
});

const libTarget = (path: LibModulePath): Target<LibModule> => ({
  id: `lib:${path}`,
  get: (contents) => Option.fromNullishOr(contents.lib.get(path)),
  set: (contents, value) => ({ ...contents, lib: withEntry(contents.lib, path, value) }),
  same: sameLib,
  restore: restoreLibModule,
  changed: () => ({ _tag: "lib", path }),
  change: (entry) => (either(entry) ? Option.some({ _tag: "lib", path, ...entry }) : Option.none()),
  entryOf: (change) =>
    change._tag === "lib" && change.path === path ? Option.some(change) : Option.none(),
});

/** The dependencies always exist, so neither side of their change is ever none. */
const dependenciesTarget: Target<Dependencies> = {
  id: "dependencies",
  get: (contents) => Option.some(contents.dependencies),
  set: (contents, value) =>
    Option.match(value, {
      onNone: () => contents,
      onSome: (dependencies) => ({ ...contents, dependencies }),
    }),
  same: sameDependencies,
  restore: (_current, earlier) => earlier,
  changed: () => ({ _tag: "dependencies" }),
  change: ({ before, after }) =>
    Option.map(Option.all({ before, after }), (sides) => ({ _tag: "dependencies", ...sides })),
  entryOf: (change) =>
    change._tag === "dependencies"
      ? Option.some({ before: Option.some(change.before), after: Option.some(change.after) })
      : Option.none(),
};

/** Calls `f` with the target a change is about, and the change as an entry. */
const onChange = <R>(change: Change, f: <V>(target: Target<V>, entry: Entry<V>) => R): R => {
  switch (change._tag) {
    case "node":
      return f(nodeTarget(change.key), change);
    case "param":
      return f(paramTarget(change.key), change);
    case "lib":
      return f(libTarget(change.path), change);
    case "dependencies":
      return f(dependenciesTarget, {
        before: Option.some(change.before),
        after: Option.some(change.after),
      });
  }
};

/** Calls `f` with the target an update is about, and the value it proposes. */
const onUpdate = <R>(
  update: Update,
  f: <V>(target: Target<V>, after: Option.Option<V>) => R,
): R => {
  switch (update._tag) {
    case "node":
      return f(nodeTarget(update.key), update.after);
    case "param":
      return f(paramTarget(update.key), update.after);
    case "lib":
      return f(libTarget(update.path), update.after);
    case "dependencies":
      return f(dependenciesTarget, Option.some(update.after));
  }
};

const apply = (contents: Contents, change: Change): Contents =>
  onChange(change, (target, { after }) => target.set(contents, after));

/** The change that moves a thing from what it is now to `after`, or none if it already is. */
const moveTo = <V>(contents: Contents, target: Target<V>, after: Option.Option<V>) => {
  const before = target.get(contents);
  return target.same(before, after) ? Option.none() : target.change({ before, after });
};

/** Applies updates in order, keeping the changes that made a difference. */
const applyUpdates = (contents: Contents, updates: ReadonlyArray<Update>): ReadonlyArray<Change> =>
  updates.reduce<{ readonly contents: Contents; readonly changes: ReadonlyArray<Change> }>(
    (state, update) =>
      Option.match(
        onUpdate(update, (target, after) => moveTo(state.contents, target, after)),
        {
          onNone: () => state,
          onSome: (change) => ({
            contents: apply(state.contents, change),
            changes: [...state.changes, change],
          }),
        },
      ),
    { contents, changes: [] },
  ).changes;

/** One change per thing, from its first before to its last after, in order of first change. */
const net = (changes: ReadonlyArray<Change>): ReadonlyArray<Change> => {
  const spans = new Map<string, { readonly first: Change; readonly last: Change }>();
  for (const change of changes) {
    const id = onChange(change, (target) => target.id);
    const first = Option.match(Option.fromNullishOr(spans.get(id)), {
      onNone: () => change,
      onSome: (span) => span.first,
    });
    spans.set(id, { first, last: change });
  }
  return [...spans.values()].flatMap(({ first, last }) =>
    Option.toArray(
      onChange(first, (target, { before }) =>
        Option.flatMap(target.entryOf(last), ({ after }) => target.change({ before, after })),
      ),
    ),
  );
};

/**
 * The change that puts a thing back to its `before`, measured against the contents now, or
 * none if it already is. Code comes back at a new revision.
 */
const putBack = (contents: Contents, change: Change): Option.Option<Change> =>
  onChange(change, (target, { before }) => {
    const now = target.get(contents);
    const back = Option.map(before, (earlier) =>
      Option.match(now, {
        onNone: () => earlier,
        onSome: (current) => target.restore(current, earlier),
      }),
    );
    return moveTo(contents, target, back);
  });

const putAllBack = (contents: Contents, changes: ReadonlyArray<Change>) =>
  changes.flatMap((change) => Option.toArray(putBack(contents, change)));

/** What a step changed that has changed again since, by its latest name. */
const changedSince = (contents: Contents, changes: ReadonlyArray<Change>) => {
  const changed = changes.flatMap((change) =>
    onChange(change, (target, { before, after }) => {
      const now = target.get(contents);
      return target.same(now, after)
        ? []
        : Option.toArray(Option.map(Option.firstSomeOf([now, after, before]), target.changed));
    }),
  );
  return Array.isReadonlyArrayNonEmpty(changed)
    ? Option.some(new ChangedSince({ changed }))
    : Option.none();
};

const sameUnit = (a: UndoUnit, b: UndoUnit) =>
  a._tag === "event" && b._tag === "event"
    ? a.seq === b.seq
    : a._tag === "turn" && b._tag === "turn" && a.turn === b.turn;

const withoutUnit = (steps: ReadonlyArray<Step>, unit: UndoUnit) =>
  steps.filter((step) => !sameUnit(step.unit, unit));

/** Adds an edit to undo: its own step, or its turn's step when the turn already has one. */
const addEdit = (done: ReadonlyArray<Step>, unit: UndoUnit, changes: ReadonlyArray<Change>) =>
  done.some((step) => sameUnit(step.unit, unit))
    ? done.map((step) =>
        sameUnit(step.unit, unit) ? { unit, changes: net([...step.changes, ...changes]) } : step,
      )
    : [...done, { unit, changes: net(changes) }];

/** A history with no events, starting from the given contents. */
export const emptyHistory = (contents: Contents): History => ({
  events: [],
  contents,
  done: [],
  undone: [],
});

/**
 * Applies one logged event. It never fails: the event already holds the changes it made, so
 * replaying a log gives back exactly the history that wrote it.
 */
export const applyEvent = (history: History, event: HistoryEvent): History => {
  const events = [...history.events, event];
  const contents = event.changes.reduce(apply, history.contents);
  return Match.valueTags(event, {
    edit: ({ seq, actor, changes }) => ({
      events,
      contents,
      done: addEdit(
        history.done,
        actor._tag === "agent" ? { _tag: "turn", turn: actor.turn } : { _tag: "event", seq },
        changes,
      ),
      undone: [],
    }),
    revert: ({ seq, changes }) => ({
      events,
      contents,
      done: addEdit(history.done, { _tag: "event", seq }, changes),
      undone: [],
    }),
    undo: ({ unit, changes }) => ({
      events,
      contents,
      done: withoutUnit(history.done, unit),
      undone: [...withoutUnit(history.undone, unit), { unit, changes: net(changes) }],
    }),
    redo: ({ unit, changes }) => ({
      events,
      contents,
      done: [...withoutUnit(history.done, unit), { unit, changes: net(changes) }],
      undone: withoutUnit(history.undone, unit),
    }),
  });
};

/** Rebuilds a history from its log, as the workspace does when it wakes. */
export const replay = (contents: Contents, events: ReadonlyArray<HistoryEvent>): History =>
  events.reduce(applyEvent, emptyHistory(contents));

const nextSeq = (history: History) => EventSeq.make(history.events.length + 1);

const record = (history: History, event: HistoryEvent): Recorded => ({
  history: applyEvent(history, event),
  event,
});

/**
 * Records an edit by you or the agent, and clears redo. Updates that change nothing are left
 * out, and an edit that changes nothing at all is not recorded.
 */
export const recordEdit = (history: History, edit: Edit): Option.Option<Recorded> => {
  const changes = applyUpdates(history.contents, edit.updates);
  return Array.isReadonlyArrayNonEmpty(changes)
    ? Option.some(
        record(history, {
          _tag: "edit",
          seq: nextSeq(history),
          at: edit.at,
          actor: edit.actor,
          changes,
        }),
      )
    : Option.none();
};

/** What ⌘Z undoes: your latest edit, or the agent's latest turn. */
export const latestUndoable = (history: History): Option.Option<UndoUnit> =>
  Option.map(Array.last(history.done), (step) => step.unit);

/** Puts a step's changes back, unless something it changed has changed again since. */
const reverse = (
  history: History,
  step: Step,
  tag: "undo" | "redo",
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Recorded, ChangedSince> =>
  Option.match(changedSince(history.contents, step.changes), {
    onSome: Result.fail,
    onNone: () =>
      Result.succeed(
        record(history, {
          _tag: tag,
          seq: nextSeq(history),
          at,
          by,
          unit: step.unit,
          changes: putAllBack(history.contents, step.changes),
        }),
      ),
  });

/**
 * Undoes one unit: by default the latest, but a turn's Undo can reach an earlier one. It is
 * refused when a later change touched the same thing, rather than overwrite it.
 */
export const undo = (
  history: History,
  unit: UndoUnit,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Recorded, NotUndoable | ChangedSince> =>
  Option.match(
    Array.findFirst(history.done, (step) => sameUnit(step.unit, unit)),
    {
      onNone: () => Result.fail(new NotUndoable({ unit })),
      onSome: (step) => reverse(history, step, "undo", at, by),
    },
  );

/** Redoes the most recently undone unit. */
export const redo = (
  history: History,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Recorded, NothingToRedo | ChangedSince> =>
  Option.match(Array.last(history.undone), {
    onNone: () => Result.fail(new NothingToRedo()),
    onSome: (step) => reverse(history, step, "redo", at, by),
  });

/**
 * Puts everything back to how it was just after event `to`. The events after it
 * stay in the log, and the revert is one step of yours that can itself be undone.
 */
export const revertTo = (
  history: History,
  to: EventSeq,
  at: DateTime.Utc,
  by: Principal,
): Result.Result<Recorded, EventNotFound | NothingToRevert> => {
  if (to > history.events.length) return Result.fail(new EventNotFound({ seq: to }));
  const since = net(history.events.slice(to).flatMap((event) => event.changes));
  const changes = putAllBack(history.contents, since);
  return Array.isReadonlyArrayNonEmpty(changes)
    ? Result.succeed(
        record(history, { _tag: "revert", seq: nextSeq(history), at, by, to, changes }),
      )
    : Result.fail(new NothingToRevert({ to }));
};
