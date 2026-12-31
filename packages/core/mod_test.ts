import { createSyncService } from "./mod.ts";
import { syntheticFit } from "./fixtures.ts";
import { GarminClient, MemoryTokenStore } from "../garmin/mod.ts";
import type { GarminAdapter, SyncService } from "../contracts/mod.ts";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
function equal(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`Expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
  }
}
function mock(upload: GarminAdapter["upload"]): GarminAdapter {
  return {
    connected: () => Promise.resolve(true),
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    profile: () => Promise.resolve({ displayName: "Test" }),
    upload,
  };
}
Deno.test("FIT backup, persistence, hash dedup and atomic concurrent upload", async () => {
  const dir = await Deno.makeTempDir();
  let uploads = 0;
  const garmin = mock(async (bytes) => {
    equal(Array.from(bytes), Array.from(syntheticFit()));
    uploads++;
    await new Promise((r) => setTimeout(r, 30));
    return { duplicate: false, activityId: "42" };
  });
  const s = await createSyncService({ dataDir: dir, garmin });
  let other: Awaited<ReturnType<typeof createSyncService>> | undefined;
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await s.saveSettings({ sourceDir: source });
    const bytes = syntheticFit();
    await Deno.writeFile(join(source, "ride.fit"), bytes);
    other = await createSyncService({ dataDir: dir, garmin });
    const [[a]] = await Promise.all([s.scan(), other.scan()]);
    equal(a.status, "ready");
    equal(a.avgPower, 185);
    equal(a.startedAt, "2026-09-20T08:00:00.000Z");
    equal(Array.from(await Deno.readFile(a.backupPath!)), Array.from(bytes));
    await Deno.writeFile(join(source, "copy.fit"), bytes);
    equal((await s.scan()).length, 1);
    equal((await other.snapshot()).settings.sourceDir, source);
    await Promise.all([s.sync(), other.sync()]);
    equal(uploads, 1);
    equal((await s.snapshot()).activities[0].status, "synced");
    equal(
      Array.from(await Deno.readFile(join(source, "ride.fit"))),
      Array.from(bytes),
    );
    other.close();
    other = await createSyncService({ dataDir: dir, garmin });
    equal((await other.snapshot()).activities[0].garminId, "42");
  } finally {
    s.close();
    other?.close();
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("corrupt FIT retained but never uploaded; ambiguous uploads never replayed", async () => {
  const dir = await Deno.makeTempDir();
  let uploads = 0;
  const s = await createSyncService({
    dataDir: dir,
    garmin: mock(() => {
      uploads++;
      throw new Error("socket closed");
    }),
  });
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await s.saveSettings({ sourceDir: source });
    await Deno.writeFile(join(source, "broken.fit"), new Uint8Array([1, 2, 3]));
    await Deno.writeFile(join(source, "ride.fit"), syntheticFit());
    const rows = await s.scan();
    equal(rows.length, 2);
    equal(rows.filter((a) => a.status === "failed").length, 1);
    await s.sync();
    equal(uploads, 1);
    equal(
      (await s.snapshot()).activities.filter((a) => a.status === "uncertain")
        .length,
      1,
    );
    await s.sync();
    await s.sync(rows.find((a) => a.status === "ready")!.id);
    equal(uploads, 1);
  } finally {
    s.close();
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("definite upload failure supports explicit retry", async () => {
  const dir = await Deno.makeTempDir();
  let uploads = 0;
  const s = await createSyncService({
    dataDir: dir,
    garmin: mock(() => {
      if (++uploads === 1) {
        throw Object.assign(new Error("rejected"), { definite: true });
      }
      return Promise.resolve({ duplicate: false, activityId: "43" });
    }),
  });
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await s.saveSettings({ sourceDir: source });
    await Deno.writeFile(join(source, "ride.fit"), syntheticFit());
    const [a] = await s.scan();
    await s.sync();
    equal((await s.snapshot()).activities[0].status, "failed");
    await s.sync();
    equal(uploads, 1);
    await s.sync(a.id);
    equal(uploads, 2);
    equal((await s.snapshot()).activities[0].status, "synced");
  } finally {
    s.close();
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("same activity identity, changed content and watch autoSync setting", async () => {
  const dir = await Deno.makeTempDir();
  let uploads = 0;
  const s = await createSyncService({
    dataDir: dir,
    garmin: mock(() => {
      uploads++;
      return Promise.resolve({ duplicate: false, activityId: "44" });
    }),
  });
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await s.saveSettings({ sourceDir: source });
    await Deno.writeFile(join(source, "ride.fit"), syntheticFit());
    const controller = new AbortController();
    const watching = s.watch(controller.signal);
    for (let i = 0; i < 100 && !(await s.snapshot()).activities.length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    controller.abort();
    await watching;
    equal(uploads, 0);
    equal((await s.snapshot()).activities.length, 1);
    await Deno.writeFile(
      join(source, "variant.fit"),
      syntheticFit(new Date("2026-09-20T08:00:00Z"), 200),
    );
    const duplicates = await s.scan();
    equal(duplicates.length, 2);
    equal(duplicates.filter((a) => a.status === "duplicate").length, 1);
    await s.saveSettings({ autoSync: true });
    const next = new AbortController();
    const loop = s.watch(next.signal);
    for (let i = 0; i < 100 && !uploads; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    next.abort();
    await loop;
    equal(uploads, 1);
  } finally {
    s.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ambiguous upload is reconciled read-only after restart, never sent twice", async () => {
  const dir = await Deno.makeTempDir();
  let uploads = 0;
  let available = false;
  const garmin = mock(() => {
    uploads++;
    return Promise.reject(new Error("lost response"));
  });
  garmin.findActivity = () => Promise.resolve(available ? "123" : null);
  let service = await createSyncService({ dataDir: dir, garmin });
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await service.saveSettings({ sourceDir: source });
    await Deno.writeFile(join(source, "ride.fit"), syntheticFit());
    await service.scan();
    equal((await service.sync())[0].status, "uncertain");
    await service.sync();
    equal(uploads, 1);
    garmin.findActivity = () => Promise.reject(new Error("offline"));
    equal((await service.reconcile())[0].status, "uncertain");
    service.close();
    service = await createSyncService({ dataDir: dir, garmin });
    available = true;
    garmin.findActivity = () => Promise.resolve(available ? "123" : null);
    const [a] = await service.reconcile();
    equal(a.status, "synced");
    equal(a.garminId, "123");
    equal(a.error, null);
    equal(a.attempts, 1);
    await service.sync();
    equal(uploads, 1);
    service.close();
    service = await createSyncService({ dataDir: dir, garmin });
    equal((await service.snapshot()).activities[0].status, "synced");
  } finally {
    service.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("legacy settings gain automatic language; explicit choice persists and is validated", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(
    join(dir, "settings.json"),
    JSON.stringify({ autoSync: false }),
  );
  const garmin = mock(() =>
    Promise.resolve({ duplicate: false, activityId: null })
  );
  let service = await createSyncService({ dataDir: dir, garmin });
  try {
    equal((await service.snapshot()).settings.language, "auto");
    await service.saveSettings({ language: "en" });
    service.close();
    service = await createSyncService({ dataDir: dir, garmin });
    equal((await service.snapshot()).settings.language, "en");
    let rejected = false;
    try {
      await service.saveSettings({ language: "fr" as "en" });
    } catch {
      rejected = true;
    }
    equal(rejected, true);
    equal((await service.snapshot()).settings.language, "en");
  } finally {
    service.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** Runs one test against a fresh service with an empty source folder. */
async function withService(
  garmin: GarminAdapter,
  work: (
    service: SyncService,
    source: string,
    dir: string,
  ) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  const service = await createSyncService({ dataDir: dir, garmin });
  try {
    const source = join(dir, "source");
    await Deno.mkdir(source);
    await service.saveSettings({ sourceDir: source });
    await work(service, source, dir);
  } finally {
    service.close();
    await Deno.remove(dir, { recursive: true });
  }
}
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Condition not reached");
}
/** Fails reads of one path with a permission error until restored. */
function denyRead(blocked: string) {
  const readFile = Deno.readFile;
  Deno.readFile = (path, options) =>
    path === blocked
      ? Promise.reject(new Deno.errors.PermissionDenied("synthetic"))
      : readFile(path, options);
  return () => {
    Deno.readFile = readFile;
  };
}
const ride = (day: number) =>
  syntheticFit(new Date(`2026-09-${day}T08:00:00Z`));
const accepted = () =>
  mock(() => Promise.resolve({ duplicate: false, activityId: "45" }));

Deno.test("one unreadable file is reported and does not stop the others", () =>
  withService(accepted(), async (service, source) => {
    const blocked = join(source, "a.fit");
    await Deno.writeFile(blocked, ride(10));
    await Deno.writeFile(join(source, "b.fit"), ride(11));
    const restore = denyRead(blocked);
    try {
      equal((await service.scan()).map((a) => a.name), ["b"]);
      const { problems } = await service.snapshot();
      equal(problems.length, 1);
      equal(problems[0].detail?.includes("synthetic"), true);
    } finally {
      restore();
    }
    equal((await service.scan()).length, 2);
    equal((await service.snapshot()).problems, []);
  }));

Deno.test("watch survives a failure, reports it and resumes", () =>
  withService(accepted(), async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    const readDir = Deno.readDir;
    Deno.readDir = () => {
      throw new Deno.errors.PermissionDenied("synthetic");
    };
    const controller = new AbortController();
    const watching = service.watch(controller.signal);
    try {
      await until(async () => (await service.snapshot()).problems.length === 1);
      Deno.readDir = readDir;
      await until(async () =>
        (await service.snapshot()).activities.length === 1
      );
      await until(async () => (await service.snapshot()).problems.length === 0);
    } finally {
      Deno.readDir = readDir;
      controller.abort();
      await watching;
    }
  }));

Deno.test("failed backup is retried by the next scan instead of blocking the ride", () =>
  withService(accepted(), async (service, source, dir) => {
    const blocker = join(dir, "unmounted");
    await Deno.writeTextFile(blocker, "");
    await service.saveSettings({ backupDir: join(blocker, "backups") });
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    equal((await service.scan()).length, 0);
    equal((await service.snapshot()).problems.length, 1);
    await Deno.remove(blocker);
    const [a] = await service.scan();
    equal(a.status, "ready");
    equal((await service.snapshot()).problems, []);
    equal((await service.sync())[0].status, "synced");
  }));

Deno.test("history entry stored without a backup by older versions recovers", () =>
  withService(accepted(), async (service, source, dir) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    const [a] = await service.scan();
    await Deno.remove(a.backupPath!);
    const db = new DatabaseSync(join(dir, "sync.sqlite"));
    db.prepare(
      "UPDATE activities SET status='failed',identity=NULL,next_retry=?,payload=? WHERE id=?",
    ).run(
      Number.MAX_SAFE_INTEGER,
      JSON.stringify({ ...a, backupPath: null, status: "failed", error: "x" }),
      a.id,
    );
    db.close();
    const [recovered] = await service.scan();
    equal(recovered.status, "ready");
    equal(recovered.error, null);
    equal((await Deno.readFile(recovered.backupPath!)).length > 0, true);
  }));

Deno.test("file still being written is awaited; an abandoned one is reported as damaged", () =>
  withService(accepted(), async (service, source) => {
    const path = join(source, "ride.fit");
    const bytes = ride(10);
    await Deno.writeFile(path, bytes.slice(0, 100));
    equal((await service.scan()).length, 0);
    const placeholderSize = bytes.slice();
    placeholderSize.fill(0, 4, 8);
    await Deno.writeFile(path, placeholderSize);
    equal((await service.scan()).length, 0);
    await Deno.writeFile(path, bytes);
    equal((await service.scan()).map((a) => a.status), ["ready"]);
    const abandoned = join(source, "old.fit");
    await Deno.writeFile(abandoned, ride(11).slice(0, 100));
    const past = new Date(Date.now() - 3_600_000);
    await Deno.utime(abandoned, past, past);
    equal(
      (await service.scan()).filter((a) => a.status === "failed").length,
      1,
    );
  }));

const failure = (flags: Record<string, boolean>, message = "Ursache.") =>
  Object.assign(new Error(message), flags);
async function rejection(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("Expected rejection");
}

Deno.test("account and network failures stop the run and leave rides untouched", async () => {
  let uploads = 0;
  let broken = true;
  const garmin = mock(() => {
    uploads++;
    return broken
      ? Promise.reject(failure({ definite: true, account: true }))
      : Promise.resolve({ duplicate: false, activityId: "46" });
  });
  await withService(garmin, async (service, source) => {
    for (const day of [10, 11, 12]) {
      await Deno.writeFile(join(source, `${day}.fit`), ride(day));
    }
    await service.scan();
    for (let i = 0; i < 4; i++) {
      equal(await rejection(() => service.sync()), "Ursache.");
    }
    equal(uploads, 4);
    const { activities } = await service.snapshot();
    equal(activities.map((a) => [a.status, a.attempts, a.error]), [
      ["ready", 0, null],
      ["ready", 0, null],
      ["ready", 0, null],
    ]);
    broken = false;
    equal((await service.sync()).map((a) => a.status), [
      "synced",
      "synced",
      "synced",
    ]);
  });
});

Deno.test("watch reports account failures, waits before retrying and resumes after sign-in", async () => {
  let uploads = 0;
  let connected = true;
  let broken = true;
  const garmin = mock(() => {
    uploads++;
    return broken
      ? Promise.reject(failure({ definite: true, account: true }))
      : Promise.resolve({ duplicate: false, activityId: "47" });
  });
  garmin.connected = () => Promise.resolve(connected);
  await withService(garmin, async (service, source) => {
    await service.saveSettings({ autoSync: true });
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    const controller = new AbortController();
    const watching = service.watch(controller.signal);
    try {
      await until(async () => (await service.snapshot()).problems.length === 1);
      equal((await service.snapshot()).problems[0].message, "Ursache.");
      await new Promise((r) => setTimeout(r, 2500));
      equal(uploads, 1);
      connected = false;
      await until(async () =>
        (await service.snapshot()).problems[0]?.message.startsWith(
          "Garmin-Anmeldung erforderlich",
        )
      );
      broken = false;
      connected = true;
      await until(async () =>
        (await service.snapshot()).activities[0].status === "synced"
      );
      await until(async () => (await service.snapshot()).problems.length === 0);
      equal(uploads, 2);
    } finally {
      controller.abort();
      await watching;
    }
  });
});

Deno.test("definite rejection keeps its cause and does not stop other rides", async () => {
  let uploads = 0;
  const garmin = mock(() =>
    ++uploads === 1
      ? Promise.reject(failure({ definite: true }, "Abgelehnt."))
      : Promise.resolve({ duplicate: false, activityId: "48" })
  );
  await withService(garmin, async (service, source) => {
    await Deno.writeFile(join(source, "a.fit"), ride(10));
    await Deno.writeFile(join(source, "b.fit"), ride(11));
    await service.scan();
    const rows = await service.sync();
    equal(rows.map((a) => a.status).sort(), ["failed", "synced"]);
    equal(rows.find((a) => a.status === "failed")!.error, "Abgelehnt.");
  });
});

Deno.test("failed reconciliation differs from finding nothing", async () => {
  const garmin = mock(() => Promise.reject(new Error("lost response")));
  garmin.findActivity = () => Promise.resolve(null);
  await withService(garmin, async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    await service.scan();
    await service.sync();
    equal((await service.snapshot()).problems, []);
    garmin.findActivity = () => Promise.reject(failure({ account: true }));
    equal((await service.reconcile())[0].status, "uncertain");
    const { problems } = await service.snapshot();
    equal(problems.map((p) => p.detail), ["Ursache."]);
    garmin.findActivity = () => Promise.resolve(null);
    await service.reconcile();
    equal((await service.snapshot()).problems, []);
  });
});

Deno.test("uncertain upload is sent again only on explicit confirmation", async () => {
  let uploads = 0;
  let lookup: () => Promise<string | null> = () => Promise.resolve(null);
  let upload: GarminAdapter["upload"] = () =>
    Promise.reject(new Error("lost response"));
  const garmin = mock((...args) => {
    uploads++;
    return upload(...args);
  });
  garmin.findActivity = () => lookup();
  await withService(garmin, async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    const [{ id }] = await service.scan();
    await service.sync();
    await service.sync();
    await service.sync(id);
    equal(uploads, 1);
    await rejection(() => service.sync(undefined, { resendUncertain: true }));
    // Garmin cannot be checked: nothing is sent.
    lookup = () => Promise.reject(failure({ definite: true, account: true }));
    await rejection(() => service.sync(id, { resendUncertain: true }));
    equal(uploads, 1);
    // Rejected session: the earlier outcome is still unknown.
    lookup = () => Promise.resolve(null);
    upload = () => Promise.reject(failure({ definite: true, account: true }));
    await rejection(() => service.sync(id, { resendUncertain: true }));
    equal(uploads, 2);
    equal((await service.snapshot()).activities[0].status, "uncertain");
    upload = () => Promise.resolve({ duplicate: false, activityId: "49" });
    const [a] = await service.sync(id, { resendUncertain: true });
    equal([a.status, a.garminId, uploads], ["synced", "49", 3]);
  });
});

Deno.test("confirmed resend uploads nothing when Garmin already has the ride", async () => {
  let uploads = 0;
  const garmin = mock(() => {
    uploads++;
    return Promise.reject(new Error("lost response"));
  });
  await withService(garmin, async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    const [{ id }] = await service.scan();
    await service.sync();
    garmin.findActivity = () => Promise.resolve("50");
    const [a] = await service.sync(id, { resendUncertain: true });
    equal([a.status, a.garminId, uploads], ["synced", "50", 1]);
  });
});

Deno.test("missing backup never turns an uncertain upload into a plain failure", () =>
  withService(
    mock(() => Promise.reject(new Error("lost response"))),
    async (service, source) => {
      await Deno.writeFile(join(source, "ride.fit"), ride(10));
      const [{ id, backupPath }] = await service.scan();
      await service.sync();
      await Deno.remove(backupPath!);
      const [a] = await service.sync(id, { resendUncertain: true });
      equal([a.status, a.error], [
        "uncertain",
        "Keine gesicherte FIT-Datei vorhanden.",
      ]);
    },
  ));

Deno.test("unknown activity IDs match nothing", () =>
  withService(accepted(), async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    await service.scan();
    for (
      const rows of [
        await service.sync("missing"),
        await service.sync("missing", { resendUncertain: true }),
        await service.reconcile("missing"),
      ]
    ) equal(rows.map((a) => a.status), ["ready"]);
  }));

Deno.test("rides stay ready without a connection and are each sent once after it returns", async () => {
  const store = new MemoryTokenStore();
  await store.save({
    accessToken: "synthetic",
    refreshToken: "synthetic",
    clientId: "synthetic",
    expiresAt: Date.now() + 9e6,
  });
  let online = false;
  let dropDuringUpload = false;
  let uploads = 0;
  const garmin = new GarminClient(store, {
    fetch: ((url: string) => {
      const upload = url.includes("upload-service");
      if (online && upload) uploads++;
      if (upload && dropDuringUpload) online = false;
      if (!online) return Promise.reject(new TypeError("synthetic"));
      if (!upload) return Promise.resolve(Response.json([]));
      return Promise.resolve(Response.json({
        detailedImportResult: { successes: [{ internalId: uploads }] },
      }));
    }) as typeof fetch,
  });
  const statuses = async (service: SyncService) =>
    (await service.snapshot()).activities.map((a) => a.status).sort();
  await withService(garmin, async (service, source) => {
    for (const day of [10, 11, 12]) {
      await Deno.writeFile(join(source, `${day}.fit`), ride(day));
    }
    await service.scan();
    await rejection(() => service.sync());
    equal(await statuses(service), ["ready", "ready", "ready"]);
    equal(uploads, 0);
    // Lost in the middle of one upload: only that ride is unknown.
    online = dropDuringUpload = true;
    await rejection(() => service.sync());
    equal(await statuses(service), ["ready", "ready", "uncertain"]);
    online = true;
    dropDuringUpload = false;
    await service.sync();
    equal(await statuses(service), ["synced", "synced", "uncertain"]);
    equal(uploads, 3);
  });
});

Deno.test("data written by v0.1.0 is read unchanged", async () => {
  const dir = await Deno.makeTempDir();
  // Schema and settings exactly as v0.1.0 created them.
  const db = new DatabaseSync(join(dir, "sync.sqlite"));
  db.exec(
    `CREATE TABLE activities (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL,
    identity TEXT, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    lease INTEGER NOT NULL DEFAULT 0, next_retry INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL);
    CREATE INDEX activity_identity ON activities(identity);`,
  );
  const stored = ["ready", "synced", "duplicate", "failed", "uncertain"];
  for (const [i, status] of stored.entries()) {
    db.prepare(
      "INSERT INTO activities(id,hash,identity,status,attempts,next_retry,payload) VALUES(?,?,?,?,?,?,?)",
    ).run(
      status,
      status,
      status,
      status,
      i,
      status === "failed" ? Number.MAX_SAFE_INTEGER - 1 : 0,
      JSON.stringify({
        id: status,
        hash: status,
        name: status,
        sourcePath: "/synthetic/ride.fit",
        backupPath: `/synthetic/${status}.fit`,
        startedAt: `2026-09-1${i}T08:00:00.000Z`,
        duration: 60,
        distance: 1000,
        avgPower: 150,
        avgHeartRate: null,
        avgCadence: null,
        status,
        attempts: i,
        error: null,
        garminId: status === "synced" ? "45" : null,
        syncedAt: null,
      }),
    );
  }
  db.close();
  const settings = {
    sourceDir: join(dir, "source"),
    backupDir: join(dir, "backup"),
    autoSync: false,
    notifySuccess: false,
    notifyFailure: true,
  };
  await Deno.writeTextFile(
    join(dir, "settings.json"),
    JSON.stringify(settings),
  );
  const service = await createSyncService({ dataDir: dir, garmin: accepted() });
  try {
    await service.scan();
    const state = await service.snapshot();
    for (const [key, value] of Object.entries(settings)) {
      equal(state.settings[key as keyof typeof settings], value);
    }
    equal(state.activities.length, stored.length);
    for (const a of state.activities) {
      equal([a.status, a.attempts], [a.id, stored.indexOf(a.id)]);
      equal([a.name, a.backupPath], [a.id, `/synthetic/${a.id}.fit`]);
      equal(a.garminId, a.id === "synced" ? "45" : null);
    }
  } finally {
    service.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("uncertain rides without a Garmin session are reported as unchecked", async () => {
  let connected = true;
  const garmin = mock(() => Promise.reject(new Error("lost response")));
  garmin.findActivity = () => Promise.resolve(null);
  garmin.connected = () => Promise.resolve(connected);
  await withService(garmin, async (service, source) => {
    connected = false;
    await service.reconcile();
    equal((await service.snapshot()).problems, []);
    connected = true;
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    await service.scan();
    await service.sync();
    connected = false;
    await service.reconcile();
    equal((await service.snapshot()).problems.length, 1);
  });
});

Deno.test("watch can sync regardless of the setting and announces each problem once", () =>
  withService(accepted(), async (service, source) => {
    const blocked = join(source, "a.fit");
    await Deno.writeFile(blocked, ride(10));
    await Deno.writeFile(join(source, "b.fit"), ride(11));
    const restore = denyRead(blocked);
    const announced: string[] = [];
    const controller = new AbortController();
    const watching = service.watch(controller.signal, {
      alwaysSync: true,
      onProblem: (problem) => announced.push(problem.message),
    });
    try {
      await until(async () =>
        (await service.snapshot()).activities[0]?.status === "synced"
      );
      await new Promise((r) => setTimeout(r, 2500));
      equal(announced.length, 1);
    } finally {
      restore();
      controller.abort();
      await watching;
    }
  }));

Deno.test("snapshot counts FIT files in the current folder, not the history", () =>
  withService(accepted(), async (service, source, dir) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    await Deno.writeTextFile(join(source, "notes.txt"), "");
    await service.scan();
    equal((await service.snapshot()).sourceFiles, 1);
    const empty = join(dir, "empty");
    await Deno.mkdir(empty);
    await service.saveSettings({ sourceDir: empty });
    const state = await service.snapshot();
    equal([state.sourceFiles, state.sourceExists], [0, true]);
    equal(state.activities.length, 1);
    await service.saveSettings({ sourceDir: join(dir, "missing") });
    equal((await service.snapshot()).sourceExists, false);
  }));

Deno.test("unreadable source folder is reported while the history stays available", () =>
  withService(accepted(), async (service, source) => {
    await Deno.writeFile(join(source, "ride.fit"), ride(10));
    await service.scan();
    const readDir = Deno.readDir;
    Deno.readDir = () => {
      throw new Deno.errors.PermissionDenied("synthetic");
    };
    try {
      equal((await service.scan()).length, 1);
      const state = await service.snapshot();
      equal(state.problems.map((p) => p.detail), ["synthetic"]);
      equal(state.activities.length, 1);
    } finally {
      Deno.readDir = readDir;
    }
  }));

Deno.test("history files are private to the user, also after an update", () =>
  withService(accepted(), async (service, _source, dir) => {
    if (Deno.build.os === "windows") return;
    const files = ["", "-wal", "-shm"].map((s) => join(dir, `sync.sqlite${s}`));
    const modes = async () =>
      (await Promise.all(files.map((file) => Deno.stat(file))))
        .map(({ mode }) => mode! & 0o777);
    equal(await modes(), [0o600, 0o600, 0o600]);
    for (const file of files) await Deno.chmod(file, 0o644);
    const updated = await createSyncService({
      dataDir: dir,
      garmin: accepted(),
    });
    try {
      equal(await modes(), [0o600, 0o600, 0o600]);
      equal((await service.snapshot()).activities, []);
    } finally {
      updated.close();
    }
  }));

for (const stop of ["the signal", "the setting"]) {
  Deno.test(`watch ends between two rides when ${stop} says so`, async () => {
    const controller = new AbortController();
    let uploads = 0;
    let halt = () => Promise.resolve();
    await withService(
      mock(async () => {
        uploads++;
        await halt();
        return { duplicate: false, activityId: "45" };
      }),
      async (service, source) => {
        halt = async () => {
          if (stop === "the signal") controller.abort();
          else await service.saveSettings({ autoSync: false });
        };
        for (const day of [10, 11, 12]) {
          await Deno.writeFile(join(source, `${day}.fit`), ride(day));
        }
        await service.scan();
        await service.saveSettings({ autoSync: true });
        const watching = service.watch(controller.signal);
        try {
          await until(() => Promise.resolve(uploads > 0));
          await new Promise((r) => setTimeout(r, 300));
        } finally {
          controller.abort();
          await watching;
        }
        equal(uploads, 1);
        equal(
          (await service.snapshot()).activities.map((a) => a.status).sort(),
          ["ready", "ready", "synced"],
        );
      },
    );
  });
}

Deno.test("known files are read again only after they changed", () =>
  withService(accepted(), async (service, source) => {
    const path = join(source, "ride.fit");
    await Deno.writeFile(path, ride(10));
    await service.scan();
    await service.scan();
    const restore = denyRead(path);
    try {
      equal((await service.scan()).length, 1);
      equal((await service.snapshot()).problems, []);
    } finally {
      restore();
    }
    await Deno.writeFile(path, ride(11));
    await Deno.utime(path, new Date(), new Date(Date.now() + 5000));
    equal((await service.scan()).length, 2);
  }));
