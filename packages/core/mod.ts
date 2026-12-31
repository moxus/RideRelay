import { DatabaseSync } from "node:sqlite";
import { basename, join, resolve } from "node:path";
import { Decoder, Stream } from "@garmin/fitsdk";
import type {
  Activity,
  GarminAdapter,
  Problem,
  Settings,
  SyncService,
} from "../contracts/mod.ts";

export function defaultDataDir(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? ".";
  return Deno.build.os === "darwin"
    ? join(home, "Library/Application Support/RideRelay")
    : Deno.build.os === "windows"
    ? join(Deno.env.get("LOCALAPPDATA") ?? home, "RideRelay")
    : join(
      Deno.env.get("XDG_DATA_HOME") ?? join(home, ".local/share"),
      "riderelay",
    );
}
export function defaultSettings(dataDir: string = defaultDataDir()): Settings {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? ".";
  return {
    language: "auto",
    sourceDir: Deno.build.os === "darwin"
      ? join(
        home,
        "Library/Containers/com.whoosh.whooshgame/Data/Library/Application Support/Epic/MyWhoosh/Content/Data",
      )
      : join(Deno.env.get("LOCALAPPDATA") ?? home, "MyWhoosh/Saved"),
    backupDir: join(dataDir, "backups"),
    autoSync: false,
    notifySuccess: true,
    notifyFailure: true,
  };
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const digest = async (bytes: Uint8Array) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
/** Names of the FIT files in a folder, or null if there is no such folder. */
async function fitFiles(dir: string): Promise<string[] | null> {
  const names: string[] = [];
  try {
    for await (const { isFile, name } of Deno.readDir(dir)) {
      if (isFile && name.toLowerCase().endsWith(".fit")) names.push(name);
    }
  } catch (e) {
    if (
      e instanceof Deno.errors.NotFound ||
      e instanceof Deno.errors.NotADirectory
    ) return null;
    throw e;
  }
  return names;
}
function summary(bytes: Uint8Array, fallback: string) {
  const decoder = new Decoder(Stream.fromByteArray(bytes));
  if (!decoder.isFIT() || !decoder.checkIntegrity()) {
    throw new Error("FIT-Datei ist beschädigt oder unvollständig.");
  }
  const { messages, errors } = decoder.read({
    applyScaleAndOffset: true,
    convertTypesToStrings: true,
  });
  if (errors.length) {
    throw new Error("FIT-Datei konnte nicht vollständig gelesen werden.");
  }
  const sessions = messages.sessionMesgs as
    | Record<string, unknown>[]
    | undefined;
  if (!sessions?.length) throw new Error("FIT-Datei enthält keine Aktivität.");
  const s = sessions[0];
  const number = (key: string): number | null =>
    typeof s[key] === "number" && Number.isFinite(s[key])
      ? s[key] as number
      : null;
  const rawStart = s.startTime;
  const startedAt = rawStart instanceof Date
    ? rawStart.toISOString()
    : fallback;
  return {
    startedAt,
    duration: number("totalTimerTime") ?? number("totalElapsedTime") ?? 0,
    distance: number("totalDistance") ?? 0,
    avgPower: number("avgPower"),
    avgHeartRate: number("avgHeartRate"),
    avgCadence: number("avgCadence"),
    identity: rawStart instanceof Date
      ? `${startedAt}:${s.sport ?? "unknown"}:${
        number("totalTimerTime") ?? 0
      }:${number("totalDistance") ?? 0}`
      : null,
  };
}

/** A writer may create the header first and add content or its size later. */
function looksUnfinished(bytes: Uint8Array): boolean {
  if (!bytes.length) return true;
  const header = bytes[0];
  if (header !== 12 && header !== 14) return false;
  if (bytes.length < header) return true;
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true);
  return size === 0 || bytes.length < header + size + 2;
}
const WRITE_GRACE_MS = 300_000;
/** Failed rides need an explicit retry by ID. */
const NEVER_AUTOMATIC = Number.MAX_SAFE_INTEGER - 1;

/** Stores the original bytes once under their hash and returns the path. */
async function storeBackup(
  bytes: Uint8Array,
  hash: string,
  dir: string,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const backup = join(dir, `${hash}.fit`);
  const staging = join(dir, `.${hash}.${crypto.randomUUID()}.tmp`);
  try {
    await Deno.writeFile(staging, bytes, { createNew: true, mode: 0o400 });
    // Publish complete bytes without replacing an existing immutable backup.
    try {
      await Deno.link(staging, backup);
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
  } finally {
    await Deno.remove(staging).catch((e) => {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    });
  }
  if (await digest(await Deno.readFile(backup)) !== hash) {
    throw new Error("Sicherung stimmt nicht mit der Quelldatei überein.");
  }
  return backup;
}
/** Public message for account failures, otherwise the step's own message. */
function problemOf(e: unknown, message: string): Problem {
  return (e as { account?: boolean } | null)?.account === true
    ? { message: (e as Error).message, detail: null }
    : { message, detail: detailOf(e) };
}
const detailOf = (e: unknown) => e instanceof Error ? e.message : null;

/** Settings and SQLite history are shared by CLI and desktop; original FIT bytes are never rewritten. */
export async function createSyncService(
  options: { dataDir?: string; garmin: GarminAdapter; demo?: boolean },
): Promise<SyncService> {
  const dataDir = resolve(options.dataDir ?? defaultDataDir());
  await Deno.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const configPath = join(dataDir, "settings.json");
  const readSettings = async (): Promise<Settings> => {
    try {
      return {
        ...defaultSettings(dataDir),
        ...JSON.parse(await Deno.readTextFile(configPath)),
      };
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return defaultSettings(dataDir);
      throw e;
    }
  };
  const dbPath = join(dataDir, "sync.sqlite");
  // SQLite gives new companion files the permissions of the database.
  await Deno.writeFile(dbPath, new Uint8Array(), {
    createNew: true,
    mode: 0o600,
  }).catch((e) => {
    if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
  });
  for (const suffix of ["", "-wal", "-shm"]) {
    // Missing files and filesystems without permissions are both fine.
    await Deno.chmod(dbPath + suffix, 0o600).catch(() => {});
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL,
    identity TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    lease INTEGER NOT NULL DEFAULT 0, next_retry INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS activity_identity ON activities(identity);`);
  let scanning = false;
  /** Files already in the history, by path; unchanged ones need no new read. */
  const settled = new Map<string, string>();
  let reconciliation: Promise<Activity[]> | undefined;
  let nextReconciliation = 0;
  const problems = new Map<"scan" | "reconcile" | "sync", Problem>();
  let announce: ((problem: Problem) => void) | undefined;
  function report(step: "scan" | "reconcile" | "sync", problem?: Problem) {
    const known = problems.get(step);
    if (!problem) {
      problems.delete(step);
      return;
    }
    problems.set(step, problem);
    if (
      known?.message !== problem.message || known.detail !== problem.detail
    ) announce?.(problem);
  }
  async function sourceFiles(dir: string): Promise<string[] | null> {
    try {
      const names = await fitFiles(dir);
      if (!names) report("scan");
      return names;
    } catch (e) {
      report("scan", {
        message:
          "Der MyWhoosh-Ordner konnte nicht gelesen werden. Bitte die Zugriffsrechte prüfen.",
        detail: detailOf(e),
        unreadable: true,
      });
      return null;
    }
  }
  function list(): Activity[] {
    // A crashed or timed-out upload cannot safely be replayed automatically.
    for (
      const row of db.prepare(
        "SELECT id,payload,attempts FROM activities WHERE status='syncing' AND lease < ?",
      ).all(Date.now())
    ) {
      const a = JSON.parse(row.payload as string) as Activity;
      a.status = "uncertain";
      a.attempts = Number(row.attempts);
      a.error =
        "Übertragung wurde unterbrochen. Bitte zuerst Garmin Connect prüfen.";
      db.prepare(
        "UPDATE activities SET status='uncertain',payload=? WHERE id=? AND status='syncing' AND lease < ?",
      ).run(JSON.stringify(a), a.id, Date.now());
    }
    return db.prepare(
      "SELECT payload,status,attempts FROM activities ORDER BY json_extract(payload,'$.startedAt') DESC",
    ).all().map((row) => ({
      ...JSON.parse(row.payload as string),
      status: row.status,
      attempts: Number(row.attempts),
    }));
  }
  /** Marks an uncertain ride as synced if Garmin already has it. */
  async function confirmRemote(a: Activity) {
    const remoteId = await options.garmin.findActivity?.(a);
    if (!remoteId || !/^[1-9]\d*$/.test(remoteId)) return;
    a.status = "synced";
    a.garminId = remoteId;
    a.error = null;
    a.syncedAt = new Date().toISOString();
    db.prepare(
      "UPDATE activities SET status='synced',next_retry=0,payload=? WHERE id=? AND status='uncertain'",
    ).run(JSON.stringify(a), a.id);
  }
  const service: SyncService = {
    async snapshot() {
      const settings = await readSettings();
      const files = await sourceFiles(settings.sourceDir);
      return {
        settings,
        activities: list(),
        connected: await options.garmin.connected(),
        sourceExists: files !== null,
        sourceFiles: files?.length ?? 0,
        scanning,
        problems: [...problems.values()],
        demo: options.demo ?? false,
      };
    },
    async saveSettings(update) {
      const allowed = [
        "language",
        "sourceDir",
        "backupDir",
        "autoSync",
        "notifySuccess",
        "notifyFailure",
      ];
      for (const [key, value] of Object.entries(update)) {
        if (
          !allowed.includes(key) ||
          typeof value !==
            (key.endsWith("Dir") || key === "language" ? "string" : "boolean")
        ) throw new Error("Ungültige Einstellung.");
        if (
          key === "language" && !["auto", "de", "en"].includes(String(value))
        ) {
          throw new Error("Ungültige Sprache. Erlaubt: auto, de, en.");
        }
        if (typeof value === "string" && !value.trim()) {
          throw new Error("Bitte einen Ordner angeben.");
        }
      }
      const settings = { ...await readSettings(), ...update };
      settings.sourceDir = resolve(settings.sourceDir);
      settings.backupDir = resolve(settings.backupDir);
      const temp = `${configPath}.${crypto.randomUUID()}.tmp`;
      await Deno.writeTextFile(temp, JSON.stringify(settings, null, 2), {
        mode: 0o600,
      });
      await Deno.rename(temp, configPath);
      return settings;
    },
    async scan() {
      if (scanning) return list();
      scanning = true;
      try {
        const settings = await readSettings();
        let problem: Problem | undefined;
        const names = await sourceFiles(settings.sourceDir);
        if (!names) return list();
        for (const name of names) {
          const path = join(settings.sourceDir, name);
          let bytes: Uint8Array;
          let modified: string;
          let version: string;
          try {
            const first = await Deno.stat(path);
            version = `${first.size}:${first.mtime?.getTime()}`;
            if (settled.get(path) === version) continue;
            await pause(150);
            bytes = await Deno.readFile(path);
            const second = await Deno.stat(path);
            if (
              first.size !== second.size ||
              first.mtime?.getTime() !== second.mtime?.getTime() ||
              bytes.length !== second.size
            ) continue;
            modified = second.mtime?.toISOString() ?? new Date().toISOString();
          } catch (e) {
            if (e instanceof Deno.errors.NotFound) continue;
            problem = {
              message:
                "Eine Datei im MyWhoosh-Ordner konnte nicht gelesen werden. RideRelay versucht es erneut.",
              detail: detailOf(e),
              unreadable: true,
            };
            continue;
          }
          const hash = await digest(bytes);
          // Entries without a backup were never uploaded and can be completed.
          if (
            db.prepare(
              "SELECT id FROM activities WHERE hash=? AND NOT (status='failed' AND json_extract(payload,'$.backupPath') IS NULL)",
            ).get(hash)
          ) {
            settled.set(path, version);
            continue;
          }
          if (
            looksUnfinished(bytes) &&
            Math.abs(Date.now() - Date.parse(modified)) < WRITE_GRACE_MS
          ) continue;
          const a: Activity = {
            id: hash,
            hash,
            name: basename(path, name.slice(-4)),
            sourcePath: path,
            backupPath: null,
            startedAt: modified,
            duration: 0,
            distance: 0,
            avgPower: null,
            avgHeartRate: null,
            avgCadence: null,
            status: "ready",
            attempts: 0,
            error: null,
            garminId: null,
            syncedAt: null,
          };
          let identity: string | null = null;
          try {
            a.backupPath = await storeBackup(bytes, hash, settings.backupDir);
          } catch (e) {
            // Not stored in history: the next scan simply tries again.
            problem ??= {
              message:
                "Eine Fahrt konnte nicht gesichert werden. Bitte den Sicherungsordner prüfen. RideRelay versucht es erneut.",
              detail: detailOf(e),
            };
            continue;
          }
          try {
            const decoded = summary(bytes, modified);
            identity = decoded.identity;
            Object.assign(a, { ...decoded });
            delete (a as Activity & { identity?: string }).identity;
          } catch (e) {
            a.status = "failed";
            a.error = e instanceof Error
              ? e.message
              : "Datei konnte nicht gelesen werden.";
          }
          db.exec("BEGIN IMMEDIATE");
          try {
            if (
              identity &&
              db.prepare("SELECT id FROM activities WHERE identity=? AND id<>?")
                .get(identity, a.id)
            ) {
              a.status = "duplicate";
              a.error = "Diese Aktivität wurde bereits erkannt.";
            }
            db.prepare(
              `INSERT INTO activities(id,hash,identity,status,next_retry,payload) VALUES(?,?,?,?,?,?)
              ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,status=excluded.status,
              next_retry=excluded.next_retry,payload=excluded.payload
              WHERE status='failed' AND json_extract(payload,'$.backupPath') IS NULL`,
            ).run(
              a.id,
              hash,
              identity,
              a.status,
              a.status === "failed" ? Number.MAX_SAFE_INTEGER : 0,
              JSON.stringify(a),
            );
            db.exec("COMMIT");
          } catch (e) {
            db.exec("ROLLBACK");
            throw e;
          }
        }
        report("scan", problem);
        return list();
      } finally {
        scanning = false;
      }
    },
    reconcile(id) {
      if (reconciliation) return reconciliation;
      reconciliation = (async () => {
        const open = list().filter((a) =>
          a.status === "uncertain" && (!id || a.id === id)
        );
        let problem: Problem | undefined;
        if (options.demo || !options.garmin.findActivity || !open.length) {
          report("reconcile");
          return list();
        }
        if (!await options.garmin.connected()) {
          report("reconcile", {
            message:
              "Unklare Übertragungen können erst nach der Anmeldung bei Garmin geprüft werden.",
            detail: null,
          });
          return list();
        }
        for (const a of open) {
          try {
            await confirmRemote(a);
          } catch (e) {
            // Remote checks must never turn an unknown upload into a retry.
            problem = {
              message:
                "Der Abgleich mit Garmin ist fehlgeschlagen. Unklare Übertragungen bleiben unverändert.",
              detail: detailOf(e),
            };
            if ((e as { account?: boolean } | null)?.account) break;
          }
        }
        report("reconcile", problem);
        return list();
      })().finally(() => {
        reconciliation = undefined;
        nextReconciliation = Date.now() + 60000;
      });
      return reconciliation;
    },
    async sync(id, { resendUncertain = false, proceed } = {}) {
      if (resendUncertain && !id) {
        throw new Error(
          "Eine unklare Übertragung kann nur einzeln wiederholt werden.",
        );
      }
      if (options.demo) {
        throw new Error("Die Demo überträgt keine Aktivitäten.");
      }
      if (!await options.garmin.connected()) {
        throw new Error("Bitte zuerst bei Garmin anmelden.");
      }
      let attempted = false;
      for (const a of list().filter((a) => !id || a.id === id)) {
        if (proceed && !await proceed()) break;
        // The person may have missed the ride: ask Garmin again, or stop here.
        if (resendUncertain && a.status === "uncertain") await confirmRemote(a);
        // Uncertain outcomes are sent again only on explicit confirmation.
        const result = db.prepare(
          "UPDATE activities SET status='syncing',attempts=attempts+1,lease=? WHERE id=? AND (status='ready' OR (status='failed' AND next_retry < ?) OR (status='uncertain' AND ?))",
        ).run(
          Date.now() + 600_000,
          a.id,
          id ? Number.MAX_SAFE_INTEGER : Date.now(),
          resendUncertain ? 1 : 0,
        );
        if (!result.changes) continue;
        attempted = true;
        const before = { ...a };
        a.attempts++;
        a.status = "syncing";
        let nextRetry = 0;
        let uploadStarted = false;
        try {
          if (!a.backupPath) {
            throw new Error("Keine gesicherte FIT-Datei vorhanden.");
          }
          const bytes = await Deno.readFile(a.backupPath).catch((e) => {
            throw e instanceof Deno.errors.NotFound
              ? new Error("Keine gesicherte FIT-Datei vorhanden.")
              : e;
          });
          if (await digest(bytes) !== a.hash) {
            throw new Error("Die Sicherungsdatei wurde verändert.");
          }
          summary(bytes, a.startedAt);
          uploadStarted = true;
          const result = await options.garmin.upload(bytes, `${a.name}.fit`);
          a.status = result.duplicate ? "duplicate" : "synced";
          a.garminId = result.activityId;
          a.syncedAt = new Date().toISOString();
          a.error = null;
        } catch (e) {
          const failure = e as {
            definite?: boolean;
            account?: boolean;
            message?: string;
          };
          if (failure.definite && failure.account) {
            // The ride is not at fault: restore it and end the whole run.
            db.prepare(
              "UPDATE activities SET status=?,attempts=attempts-1,next_retry=? WHERE id=? AND status='syncing'",
            ).run(
              before.status,
              before.status === "ready" ? 0 : NEVER_AUTOMATIC,
              a.id,
            );
            throw e;
          }
          const definite = !uploadStarted || failure.definite === true;
          // Without a new upload, an earlier unknown outcome stays unknown.
          a.status =
            definite && (uploadStarted || before.status !== "uncertain")
              ? "failed"
              : "uncertain";
          a.error = definite
            ? failure.message ||
              "Übertragung fehlgeschlagen. Verbindung und Datei prüfen, dann erneut versuchen."
            : "Ergebnis unklar. Bitte Garmin Connect prüfen; keine automatische Wiederholung.";
          nextRetry = NEVER_AUTOMATIC;
        }
        db.prepare(
          "UPDATE activities SET status=?,next_retry=?,payload=? WHERE id=? AND status='syncing'",
        ).run(a.status, nextRetry, JSON.stringify(a), a.id);
      }
      return attempted ? await service.reconcile(id) : list();
    },
    async watch(signal, { alwaysSync = false, onProblem } = {}) {
      announce = onProblem;
      const guarded = async (
        step: "scan" | "reconcile" | "sync",
        work: () => Promise<unknown>,
      ) => {
        if (signal.aborted) return;
        try {
          await work();
        } catch (e) {
          report(
            step,
            problemOf(
              e,
              "Die Überwachung ist gestört. RideRelay versucht es erneut.",
            ),
          );
        }
      };
      const wanted = async () =>
        !signal.aborted && (alwaysSync || (await readSettings()).autoSync);
      let retryDelay = 0;
      let nextSync = 0;
      while (!signal.aborted) {
        await guarded("scan", () => service.scan());
        await guarded("reconcile", async () => {
          if (Date.now() >= nextReconciliation) await service.reconcile();
        });
        await guarded("sync", async () => {
          if (!await wanted()) return report("sync");
          if (!await options.garmin.connected()) {
            retryDelay = nextSync = 0;
            return report("sync", {
              message: "Garmin-Anmeldung erforderlich. Bitte erneut anmelden.",
              detail: null,
            });
          }
          if (Date.now() < nextSync) return;
          try {
            await service.sync(undefined, { proceed: wanted });
            retryDelay = nextSync = 0;
            report("sync");
          } catch (e) {
            // Do not repeat sign-in or quota failures with every poll.
            retryDelay = Math.min(retryDelay * 2 || 30_000, 300_000);
            nextSync = Date.now() + retryDelay;
            throw e;
          }
        });
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, 2000);
          signal.addEventListener("abort", done, { once: true });
          if (signal.aborted) done();
        });
      }
    },
    close() {
      db.close();
    },
  };
  return service;
}
