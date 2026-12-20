import { Array, DateTime, Match, Option, Result, Schema } from "effect";
import { NodeKey, NodeName, ParamKey, ParamName, TurnId } from "./names.ts";
import { Node, restoreNode } from "./nodes.ts";
import { Param } from "./params.ts";

/**
 * The parts of a workspace that edits change and undo restores. Runs are never undone: what
 * a restored node needs is rebuilt, or found among its earlier runs.
 */
export interface Contents {
  readonly nodes: ReadonlyMap<NodeKey, Node>;
  readonly params: ReadonlyMap<ParamKey, Param>;
}

/** An event's place in the log, counting from 1. */
export const EventSeq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
  Schema.brand("EventSeq"),
);
export type EventSeq = typeof EventSeq.Type;

/** A node before and after an event. None means it did not exist. */
export const NodeChange = Schema.TaggedStruct("node", {
  key: NodeKey,
  before: Schema.Option(Node),
  after: Schema.Option(Node),
}).check(
  Schema.makeFilter(
    ({ before, after }) =>
      Option.isSome(before) || Option.isSome(after) || "a change needs a node before or after",
  ),
);

/** A param before and after an event. None means it did not exist. */
export const ParamChange = Schema.TaggedStruct("param", {
  key: ParamKey,
  before: Schema.Option(Param),
  after: Schema.Option(Param),
}).check(
  Schema.makeFilter(
    ({ before, after }) =>
      Option.isSome(before) || Option.isSome(after) || "a change needs a param before or after",
  ),
);

/**
 * One node or param, before and after. Events store both, so the History view can show a
 * diff and undo needs nothing but the event.
 */
export const Change = Schema.Union([NodeChange, ParamChange]);
export type Change = typeof Change.Type;

/** Who made an edit. The agent edits within a turn, which undoes as one unit. */
export const Actor = Schema.Union([
  Schema.TaggedStruct("user", {}),
  Schema.TaggedStruct("agent", { turn: TurnId }),
]);
export type Actor = typeof Actor.Type;

/** What one undo reverses: one edit of yours, or every edit of one agent turn. */
export const UndoUnit = Schema.Union([
  Schema.TaggedStruct("event", { seq: EventSeq }),
  Schema.TaggedStruct("turn", { turn: TurnId }),
]);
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
  Schema.TaggedStruct("undo", { ...recorded, unit: UndoUnit, changes: Schema.Array(Change) }),
  Schema.TaggedStruct("redo", { ...recorded, unit: UndoUnit, changes: Schema.Array(Change) }),
  /** Everything back to how it was just after event `to`, as one new step of yours. */
  Schema.TaggedStruct("revert", {
    ...recorded,
    to: EventSeq,
    changes: Schema.NonEmptyArray(Change),
  }),
]);
export type HistoryEvent = typeof HistoryEvent.Type;

/** One undoable unit and its net changes: one per node or param, first before to last after. */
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

/** A proposed value for one node or param. None deletes it. */
export type Update =
  | { readonly _tag: "node"; readonly key: NodeKey; readonly after: Option.Option<Node> }
  | { readonly _tag: "param"; readonly key: ParamKey; readonly after: Option.Option<Param> };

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
  nodes: Schema.Array(NodeName),
  params: Schema.Array(ParamName),
}) {}

export class EventNotFound extends Schema.TaggedError<EventNotFound>()("EventNotFound", {
  seq: EventSeq,
}) {}

/** Everything already is as it was after that event. Nothing changed. */
export class NothingToRevert extends Schema.TaggedError<NothingToRevert>()("NothingToRevert", {
  to: EventSeq,
}) {}

const sameNode = Option.makeEquivalence(Schema.toEquivalence(Node));
const sameParam = Option.makeEquivalence(Schema.toEquivalence(Param));

const nodeNow = (contents: Contents, key: NodeKey) => Option.fromNullishOr(contents.nodes.get(key));
const paramNow = (contents: Contents, key: ParamKey) =>
  Option.fromNullishOr(contents.params.get(key));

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

const apply = (contents: Contents, change: Change): Contents =>
  change._tag === "node"
    ? { ...contents, nodes: withEntry(contents.nodes, change.key, change.after) }
    : { ...contents, params: withEntry(contents.params, change.key, change.after) };

/** The change an update makes to the contents, or none when it changes nothing. */
const changeOf = (contents: Contents, update: Update): Option.Option<Change> => {
  if (update._tag === "node") {
    const before = nodeNow(contents, update.key);
    return sameNode(before, update.after)
      ? Option.none()
      : Option.some({ _tag: "node", key: update.key, before, after: update.after });
  }
  const before = paramNow(contents, update.key);
  return sameParam(before, update.after)
    ? Option.none()
    : Option.some({ _tag: "param", key: update.key, before, after: update.after });
};

/** Applies updates in order, keeping the changes that made a difference. */
const applyUpdates = (contents: Contents, updates: ReadonlyArray<Update>): ReadonlyArray<Change> =>
  updates.reduce<{ readonly contents: Contents; readonly changes: ReadonlyArray<Change> }>(
    (state, update) =>
      Option.match(changeOf(state.contents, update), {
        onNone: () => state,
        onSome: (change) => ({
          contents: apply(state.contents, change),
          changes: [...state.changes, change],
        }),
      }),
    { contents, changes: [] },
  ).changes;

/** One change per node or param, from its first before to its last after. */
const net = (changes: ReadonlyArray<Change>): ReadonlyArray<Change> => {
  const merged = new Map<string, Change>();
  for (const change of changes) {
    const first = Option.fromNullishOr(merged.get(change.key));
    merged.set(
      change.key,
      Option.match(first, {
        onNone: () => change,
        onSome: (earlier) =>
          earlier._tag === "node" && change._tag === "node"
            ? { ...change, before: earlier.before }
            : earlier._tag === "param" && change._tag === "param"
              ? { ...change, before: earlier.before }
              : change,
      }),
    );
  }
  return [...merged.values()].filter(
    (change) => change.before._tag === "Some" || change.after._tag === "Some",
  );
};

/** The update that puts a change's target back to its `before`. Code returns at a new revision. */
const putBack = (contents: Contents, change: Change): Update =>
  change._tag === "node"
    ? {
        _tag: "node",
        key: change.key,
        after: Option.map(change.before, (earlier) =>
          Option.match(nodeNow(contents, change.key), {
            onNone: () => earlier,
            onSome: (current) => restoreNode(current, earlier),
          }),
        ),
      }
    : { _tag: "param", key: change.key, after: change.before };

/** The nodes and params a step changed that have changed again since, by their latest name. */
const changedSince = (contents: Contents, changes: ReadonlyArray<Change>) => {
  const nodes = changes.flatMap((change) => {
    if (change._tag !== "node") return [];
    const now = nodeNow(contents, change.key);
    if (sameNode(now, change.after)) return [];
    return Option.toArray(Option.firstSomeOf([now, change.after, change.before])).map(
      (each) => each.name,
    );
  });
  const params = changes.flatMap((change) => {
    if (change._tag !== "param") return [];
    const now = paramNow(contents, change.key);
    if (sameParam(now, change.after)) return [];
    return Option.toArray(Option.firstSomeOf([now, change.after, change.before])).map(
      (each) => each.name,
    );
  });
  return nodes.length > 0 || params.length > 0
    ? Option.some(new ChangedSince({ nodes, params }))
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
): Result.Result<Recorded, ChangedSince> =>
  Option.match(changedSince(history.contents, step.changes), {
    onSome: Result.fail,
    onNone: () =>
      Result.succeed(
        record(history, {
          _tag: tag,
          seq: nextSeq(history),
          at,
          unit: step.unit,
          changes: applyUpdates(
            history.contents,
            step.changes.map((change) => putBack(history.contents, change)),
          ),
        }),
      ),
  });

/**
 * Undoes one unit: by default the latest, but a turn's Undo can reach an earlier one. It is
 * refused when a later change touched the same node or param, rather than overwrite it.
 */
export const undo = (
  history: History,
  unit: UndoUnit,
  at: DateTime.Utc,
): Result.Result<Recorded, NotUndoable | ChangedSince> =>
  Option.match(
    Array.findFirst(history.done, (step) => sameUnit(step.unit, unit)),
    {
      onNone: () => Result.fail(new NotUndoable({ unit })),
      onSome: (step) => reverse(history, step, "undo", at),
    },
  );

/** Redoes the most recently undone unit. */
export const redo = (
  history: History,
  at: DateTime.Utc,
): Result.Result<Recorded, NothingToRedo | ChangedSince> =>
  Option.match(Array.last(history.undone), {
    onNone: () => Result.fail(new NothingToRedo()),
    onSome: (step) => reverse(history, step, "redo", at),
  });

/**
 * Puts every node and param back to how it was just after event `to`. The events after it
 * stay in the log, and the revert is one step of yours that can itself be undone.
 */
export const revertTo = (
  history: History,
  to: EventSeq,
  at: DateTime.Utc,
): Result.Result<Recorded, EventNotFound | NothingToRevert> => {
  if (to > history.events.length) return Result.fail(new EventNotFound({ seq: to }));
  const since = net(history.events.slice(to).flatMap((event) => event.changes));
  const changes = applyUpdates(
    history.contents,
    since.map((change) => putBack(history.contents, change)),
  );
  return Array.isReadonlyArrayNonEmpty(changes)
    ? Result.succeed(record(history, { _tag: "revert", seq: nextSeq(history), at, to, changes }))
    : Result.fail(new NothingToRevert({ to }));
};
