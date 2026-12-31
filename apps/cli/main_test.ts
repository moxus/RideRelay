import { main } from "./main.ts";
import { syntheticFit } from "../../packages/core/fixtures.ts";
import { join } from "node:path";
Deno.test("CLI language override, persisted preference and machine-readable output", async () => {
  const dir = await Deno.makeTempDir();
  const log = console.log;
  let lines: string[] = [];
  console.log = (...values: unknown[]) => lines.push(values.join(" "));
  const invoke = async (...args: string[]) => {
    lines = [];
    await main([...args, "--demo", "--data-dir", dir]);
    return lines.join("\n");
  };
  try {
    const help = await invoke("--help", "--language", "en");
    if (!help.includes("Back up MyWhoosh")) {
      throw new Error("English help missing");
    }
    await invoke("settings", "--language", "en");
    const status = await invoke("status");
    if (!status.includes("Source:") || !status.includes("Ready")) {
      throw new Error("CLI did not use persisted English preference");
    }
    const german = await invoke("status", "--language", "de");
    if (!german.includes("Quelle:") || !german.includes("Bereit")) {
      throw new Error("German override was not applied");
    }
    const de = JSON.parse(await invoke("status", "--json", "--language", "de"));
    const en = JSON.parse(await invoke("status", "--json", "--language", "en"));
    if (
      JSON.stringify(de) !== JSON.stringify(en) || de.settings.language !== "en"
    ) {
      throw new Error(
        "Language override changed JSON data or saved preference",
      );
    }
  } finally {
    console.log = log;
    await Deno.remove(dir, { recursive: true });
  }
});

/** Runs one demo command and returns its output, error text and exit code. */
async function demo(dir: string, ...args: string[]) {
  const { log, error } = console;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...values: unknown[]) => out.push(values.join(" "));
  console.error = (...values: unknown[]) => err.push(values.join(" "));
  let thrown = "";
  try {
    await main([...args, "--demo", "--data-dir", dir, "--language", "en"]);
  } catch (e) {
    thrown = (e as Error).message;
  } finally {
    console.log = log;
    console.error = error;
  }
  const exitCode = Deno.exitCode;
  Deno.exitCode = 0;
  return { out: out.join("\n"), err: err.join("\n"), thrown, exitCode };
}
Deno.test("CLI reports unknown IDs without failing and rejects an unspecific resend", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await demo(dir, "scan");
    for (const args of [["reconcile"], ["sync", "--dry-run"]]) {
      const result = await demo(dir, ...args, "--id", "missing", "--json");
      if (
        result.exitCode || result.thrown || !JSON.parse(result.out).length ||
        !result.err
      ) throw new Error(`${args.join(" ")}: ${JSON.stringify(result)}`);
    }
    const { thrown } = await demo(dir, "sync", "--resend-uncertain");
    if (
      thrown !== "Eine unklare Übertragung kann nur einzeln wiederholt werden."
    ) throw new Error(thrown);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("CLI reports a failed backup without changing the exit code of a scan", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await demo(dir, "scan");
    await Deno.rename(join(dir, "backups"), join(dir, "moved"));
    await Deno.writeTextFile(join(dir, "backups"), "not a folder");
    await Deno.writeFile(
      join(dir, "sample-rides", "new.fit"),
      syntheticFit(new Date("2026-09-20T08:00:00Z")),
    );
    for (const args of [["scan"], ["sync", "--dry-run"], ["status"]]) {
      const { exitCode, thrown, err } = await demo(dir, ...args);
      if (exitCode || thrown || args[0] !== "status" && !err) {
        throw new Error(JSON.stringify({ args, exitCode, thrown, err }));
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("CLI reports files it could not read and exits with an error", async () => {
  const dir = await Deno.makeTempDir();
  const readFile = Deno.readFile;
  try {
    if ((await demo(dir, "scan")).exitCode) throw new Error("Unexpected error");
    const blocked = join(dir, "sample-rides", "blocked.fit");
    await Deno.writeTextFile(blocked, "");
    Deno.readFile = (path, options) =>
      path === blocked
        ? Promise.reject(new Deno.errors.PermissionDenied("synthetic"))
        : readFile(path, options);
    const { out, err, exitCode } = await demo(dir, "scan");
    if (
      exitCode !== 1 || !out.includes("Tempo Builder") ||
      !err.includes("could not be read") || !err.includes("synthetic")
    ) throw new Error(JSON.stringify({ out, err, exitCode }));
  } finally {
    Deno.readFile = readFile;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI points out options without effect and never uploads against a dry run", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { err, exitCode, thrown, out } = await demo(
      dir,
      "sync",
      "--dry-run",
      "--json",
      "--source",
      join(dir, "other"),
    );
    if (
      exitCode || thrown || !JSON.parse(out).length ||
      err !== "--source has no effect on sync."
    ) throw new Error(JSON.stringify({ err, exitCode, thrown }));
    const watch = await demo(dir, "watch", "--dry-run");
    if (watch.thrown !== "--dry-run has no effect on watch.") {
      throw new Error(JSON.stringify(watch));
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("CLI names a missing source folder without failing", async () => {
  const dir = await Deno.makeTempDir();
  const readDir = Deno.readDir;
  const source = join(dir, "sample-rides");
  try {
    await demo(dir, "scan");
    Deno.readDir = (path) => {
      if (path === source) throw new Deno.errors.NotFound();
      return readDir(path);
    };
    for (const args of [["scan"], ["sync", "--dry-run"]]) {
      const { err, exitCode, thrown } = await demo(dir, ...args);
      if (
        exitCode || thrown ||
        err !== `The MyWhoosh folder was not found. ${source}`
      ) throw new Error(JSON.stringify({ args, err, exitCode, thrown }));
    }
    Deno.readDir = readDir;
    const missing = join(dir, "missing");
    const settings = await demo(dir, "settings", "--source", missing);
    if (settings.exitCode || !settings.err.includes(missing)) {
      throw new Error(JSON.stringify(settings));
    }
  } finally {
    Deno.readDir = readDir;
    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("the demo never takes over a folder with real data", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const settings = join(dir, "settings.json");
    const real = JSON.stringify({ language: "en", sourceDir: "/real" });
    await Deno.writeTextFile(settings, real);
    const { thrown } = await demo(dir, "status");
    if (!thrown || await Deno.readTextFile(settings) !== real) {
      throw new Error(thrown || "Real settings were replaced");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
