import { main } from "./main.ts";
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
Deno.test("CLI rejects unknown IDs and an unspecific resend", async () => {
  const dir = await Deno.makeTempDir();
  try {
    for (
      const [args, expected] of [
        [["reconcile", "--id", "missing"], "Aktivität nicht gefunden."],
        [["sync", "--dry-run", "--id", "missing"], "Aktivität nicht gefunden."],
        [
          ["sync", "--resend-uncertain"],
          "Eine unklare Übertragung kann nur einzeln wiederholt werden.",
        ],
      ] as const
    ) {
      const { thrown } = await demo(dir, ...args);
      if (thrown !== expected) throw new Error(`${args.join(" ")}: ${thrown}`);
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
