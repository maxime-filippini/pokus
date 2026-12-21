import type * as Cloudflare from "@alchemy.run/cloudflare";
import {
  Alarm,
  ArtifactStore,
  contentHashOf,
  LedgerRows,
  RegistryStore,
  StorageFailure,
  WorkspaceLog,
} from "@pokus/server";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Cause, DateTime, Effect, Layer, Option, Schema } from "effect";

type ObjectStorage = Cloudflare.DurableObjectState["Service"]["storage"];

/**
 * Runs storage operations, which need the object's runtime context, and reports anything
 * storage throws as a `StorageFailure`.
 */
const storageRunner = Effect.gen(function* () {
  const runtime = yield* RuntimeContext;
  return <A, E extends { readonly message: string }>(
    operation: string,
    effect: Effect.Effect<A, E, RuntimeContext>,
  ) =>
    effect.pipe(
      Effect.provideService(RuntimeContext, runtime),
      Effect.mapError((error) => new StorageFailure({ operation, reason: error.message })),
      Effect.catchDefect((defect) =>
        Effect.fail(new StorageFailure({ operation, reason: Cause.pretty(Cause.die(defect)) })),
      ),
    );
});

const LogRow = Schema.Struct({ kind: Schema.Literals(["genesis", "event"]), body: Schema.String });
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(LogRow));

/**
 * One workspace's log in its object's SQLite database: the genesis row first, then one row
 * per event, in the order they were appended.
 */
export const sqliteWorkspaceLog = (storage: ObjectStorage) =>
  Layer.effect(
    WorkspaceLog,
    Effect.gen(function* () {
      const run = yield* storageRunner;
      yield* run(
        "create the workspace log",
        storage.sql.exec(
          `CREATE TABLE IF NOT EXISTS workspace_log (
            seq INTEGER PRIMARY KEY,
            kind TEXT NOT NULL CHECK (kind IN ('genesis', 'event')),
            body TEXT NOT NULL
          )`,
        ),
      );
      const insert = (kind: "genesis" | "event", body: string) =>
        storage.sql.exec("INSERT INTO workspace_log (kind, body) VALUES (?, ?)", kind, body);
      return WorkspaceLog.of({
        load: run(
          "read the workspace log",
          Effect.gen(function* () {
            const cursor = yield* storage.sql.exec(
              "SELECT kind, body FROM workspace_log ORDER BY seq",
            );
            const rows = yield* decodeRows(yield* cursor.toArray());
            return Option.map(Option.fromNullishOr(rows[0]), (first) => ({
              genesis: first.body,
              events: rows.slice(1).map((row) => row.body),
            }));
          }),
        ),
        create: (genesis) =>
          run("start the workspace log", Effect.asVoid(insert("genesis", genesis))),
        append: (events) =>
          run(
            "append to the workspace log",
            storage.transaction(
              Effect.forEach(events, (event) => insert("event", event), { discard: true }),
            ),
          ),
      });
    }),
  );

const RegistryRow = Schema.Struct({ body: Schema.String });
const decodeRegistryRows = Schema.decodeUnknownEffect(Schema.Array(RegistryRow));

/** The registry as one row of its object's SQLite database. */
export const sqliteRegistryStore = (storage: ObjectStorage) =>
  Layer.effect(
    RegistryStore,
    Effect.gen(function* () {
      const run = yield* storageRunner;
      yield* run(
        "create the registry table",
        storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS registry (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)",
        ),
      );
      return RegistryStore.of({
        load: run(
          "read the registry",
          Effect.gen(function* () {
            const cursor = yield* storage.sql.exec("SELECT body FROM registry WHERE id = 1");
            const rows = yield* decodeRegistryRows(yield* cursor.toArray());
            return Option.map(Option.fromNullishOr(rows[0]), (row) => row.body);
          }),
        ),
        save: (registry) =>
          run(
            "save the registry",
            Effect.asVoid(
              storage.sql.exec(
                "INSERT INTO registry (id, body) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body",
                registry,
              ),
            ),
          ),
      });
    }),
  );

const ArtifactRow = Schema.Struct({ body: Schema.instanceOf(ArrayBuffer) });
const decodeArtifactRows = Schema.decodeUnknownEffect(Schema.Array(ArtifactRow));

/**
 * A workspace's artifacts in its object's SQLite database, by SHA-256, so purging the object
 * removes them with its log. Rows are capped at 2 MB, more than any artifact the fake
 * runner writes; the sandboxed runner (#10) moves large artifacts out.
 */
export const sqliteArtifactStore = (storage: ObjectStorage) =>
  Layer.effect(
    ArtifactStore,
    Effect.gen(function* () {
      const run = yield* storageRunner;
      yield* run(
        "create the artifacts table",
        storage.sql.exec(
          "CREATE TABLE IF NOT EXISTS artifacts (hash TEXT PRIMARY KEY, body BLOB NOT NULL)",
        ),
      );
      return ArtifactStore.of({
        put: (content) =>
          Effect.gen(function* () {
            const hash = yield* contentHashOf(content);
            yield* run(
              "store an artifact",
              storage.sql.exec(
                "INSERT INTO artifacts (hash, body) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING",
                hash,
                content,
              ),
            );
            return hash;
          }),
        get: (hash) =>
          run(
            "read an artifact",
            Effect.gen(function* () {
              const cursor = yield* storage.sql.exec(
                "SELECT body FROM artifacts WHERE hash = ?",
                hash,
              );
              const rows = yield* decodeArtifactRows(yield* cursor.toArray());
              return Option.map(Option.fromNullishOr(rows[0]), (row) => new Uint8Array(row.body));
            }),
          ),
      });
    }),
  );

const LedgerRow = Schema.Struct({ row: Schema.String });
const decodeLedgerRows = Schema.decodeUnknownEffect(Schema.Array(LedgerRow));

/** The idempotency ledger's rows in its object's SQLite database, each with its expiry. */
export const sqliteLedgerRows = (storage: ObjectStorage) =>
  Layer.effect(
    LedgerRows,
    Effect.gen(function* () {
      const run = yield* storageRunner;
      yield* run(
        "create the ledger table",
        storage.sql.exec(
          `CREATE TABLE IF NOT EXISTS ledger (
            id TEXT PRIMARY KEY,
            row TEXT NOT NULL,
            expires INTEGER NOT NULL
          )`,
        ),
      );
      return LedgerRows.of({
        get: (id) =>
          run(
            "read a ledger row",
            Effect.gen(function* () {
              const cursor = yield* storage.sql.exec("SELECT row FROM ledger WHERE id = ?", id);
              const rows = yield* decodeLedgerRows(yield* cursor.toArray());
              return Option.map(Option.fromNullishOr(rows[0]), (each) => each.row);
            }),
          ),
        put: (id, row, expires) =>
          run(
            "write a ledger row",
            Effect.asVoid(
              storage.sql.exec(
                "INSERT INTO ledger (id, row, expires) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET row = excluded.row, expires = excluded.expires",
                id,
                row,
                expires,
              ),
            ),
          ),
        remove: (id) =>
          run(
            "remove a ledger row",
            Effect.asVoid(storage.sql.exec("DELETE FROM ledger WHERE id = ?", id)),
          ),
        sweep: (now) =>
          run(
            "sweep the ledger",
            Effect.asVoid(storage.sql.exec("DELETE FROM ledger WHERE expires <= ?", now)),
          ),
      });
    }),
  );

/** The object's own alarm. */
export const objectAlarm = (storage: ObjectStorage) =>
  Layer.effect(
    Alarm,
    Effect.map(storageRunner, (run) =>
      Alarm.of({
        set: (at) =>
          run(
            "set the alarm",
            Option.match(at, {
              onNone: () => storage.deleteAlarm(),
              onSome: (time) => storage.setAlarm(DateTime.toEpochMillis(time)),
            }),
          ),
      }),
    ),
  );

/** Deletes everything the object stored, its alarm included. */
export const deleteEverything = (storage: ObjectStorage) =>
  Effect.flatMap(storageRunner, (run) =>
    run("delete the object's storage", Effect.andThen(storage.deleteAlarm(), storage.deleteAll())),
  );
