import {
  localeFor,
  problemText,
  resolveLanguage,
  statusMessage,
  translate,
} from "../shared/i18n.js";
import { defaultDataDir } from "../../packages/core/mod.ts";
import { join } from "node:path";
import type { Language } from "../../packages/contracts/mod.ts";
import { createApplication } from "../shared/application.ts";
import { parseArguments } from "../shared/arguments.ts";
import { createPrompt } from "../shared/prompt.ts";
import type { Activity, Problem } from "../../packages/contracts/mod.ts";

let language = resolveLanguage();
const t = (message: string) => translate(language, message);

const help =
  `RideRelay — MyWhoosh-Aktivitäten lokal sichern und zu Garmin übertragen.

riderelay status | scan | reconcile | sync [--id ID] [--dry-run] | watch
riderelay sync --id ID --resend-uncertain
riderelay login | logout | settings [--source ORDNER] [--backup ORDNER]

--language SPRACHE  auto, de oder en (settings speichert die Auswahl)
--json             Maschinenlesbare Ausgabe
--data-dir ORDNER  Separater Ordner für Einstellungen und Verlauf
--demo             Isolierte Beispieldaten, keine Garmin-Uploads

sync überträgt alle bereiten Aktivitäten. --dry-run liest und sichert nur.
--resend-uncertain überträgt eine Fahrt mit unklarem Ergebnis erneut. Vorher in
Garmin Connect prüfen, ob sie dort schon vorhanden ist.
watch überträgt alle bereiten und neuen Fahrten, bis Strg+C beendet.
Passwort und MFA werden ausschließlich interaktiv abgefragt.`;
/** Options that belong to single commands only. */
const commandOptions: Record<string, string[]> = {
  id: ["sync", "reconcile"],
  "dry-run": ["sync"],
  "resend-uncertain": ["sync"],
  source: ["settings"],
  backup: ["settings"],
  port: [],
};
export async function main(args: string[]) {
  const { positional, options } = parseArguments(args);
  const command = positional[0] ?? "status";
  if (
    options.language && !["auto", "de", "en"].includes(String(options.language))
  ) {
    throw new Error(t("Ungültige Sprache. Erlaubt: auto, de, en."));
  }
  let preference = "auto";
  try {
    const dir = String(
      options["data-dir"] ??
        (options.demo ? ".local/demo" : defaultDataDir()),
    );
    preference = JSON.parse(await Deno.readTextFile(join(dir, "settings.json")))
      .language ?? "auto";
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  language = resolveLanguage(String(options.language ?? preference));
  if (options.help || command === "help") {
    console.log(t(help));
    return;
  }
  if (
    positional.length > 1 ||
    ![
      "status",
      "scan",
      "reconcile",
      "sync",
      "watch",
      "login",
      "logout",
      "settings",
    ]
      .includes(command)
  ) throw new Error(t("Unbekannter Befehl. Hilfe: riderelay --help"));
  for (const [name, commands] of Object.entries(commandOptions)) {
    if (!(name in options) || commands.includes(command)) continue;
    const message = translate(
      language,
      "--{name} hat bei {command} keine Wirkung.",
      { name, command },
    );
    // Everything else is only pointed out, but never upload against a dry run.
    if (command === "watch" && name === "dry-run") throw new Error(message);
    console.error(message);
  }
  const { garmin, service } = await createApplication({
    demo: options.demo === true,
    dataDir: options["data-dir"] as string | undefined,
  });
  const print = (value: unknown) =>
    console.log(
      options.json
        ? JSON.stringify(value)
        : typeof value === "string"
        ? value
        : JSON.stringify(value, null, 2),
    );
  const rides = (items: Activity[]) => {
    if (options.json) return print(items);
    if (!items.length) return print(t("Keine Aktivitäten gefunden."));
    for (const item of items) {
      console.log(
        `${t(statusMessage(item)).padEnd(16)} ${item.name} · ${
          new Intl.NumberFormat(localeFor(language), {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
          }).format(item.distance / 1000)
        } km · ${Math.round(item.duration / 60)} min\n           ${item.id}${
          item.error ? `\n           ${t(item.error)}` : ""
        }`,
      );
    }
  };
  // Exit codes are a contract with scripts: most problems are only reported.
  const reportProblems = async (
    fails: (problem: Problem) => boolean = () => false,
  ) => {
    for (const problem of (await service.snapshot()).problems) {
      console.error(problemText(language, problem));
      if (fails(problem)) Deno.exitCode = 1;
    }
  };
  const unreadable = (problem: Problem) => problem.unreadable === true;
  const reportUnknownId = (items: Activity[], id?: string) => {
    if (id && !items.some((item) => item.id === id)) {
      console.error(t("Aktivität nicht gefunden."));
    }
  };
  /** Not an error: a missing folder has always been accepted. */
  const reportMissingSource = async () => {
    const { sourceExists, settings, problems } = await service.snapshot();
    if (!sourceExists && !problems.some(unreadable)) {
      console.error(
        `${
          t("Der MyWhoosh-Ordner wurde nicht gefunden.")
        } ${settings.sourceDir}`,
      );
    }
  };
  try {
    switch (command) {
      case "login": {
        if (options.json) {
          throw new Error(
            t("login benötigt ein interaktives Terminal ohne --json."),
          );
        }
        const terminal = createPrompt();
        try {
          const email = await terminal.ask(t("Garmin E-Mail: "));
          const password = await terminal.ask(t("Passwort: "), true);
          await garmin.login(
            email,
            password,
            () => terminal.ask(t("MFA-Code: "), true),
          );
          print(
            t("Bei Garmin angemeldet. Sitzung im Betriebssystem-Tresor gespeichert."),
          );
        } finally {
          terminal.close();
        }
        break;
      }
      case "logout":
        await garmin.logout();
        print(t("Garmin-Sitzung entfernt."));
        break;
      case "settings":
        print(
          await service.saveSettings({
            ...(options.language
              ? { language: String(options.language) as Language }
              : {}),
            ...(options.source ? { sourceDir: String(options.source) } : {}),
            ...(options.backup ? { backupDir: String(options.backup) } : {}),
          }),
        );
        if (options.source) await reportMissingSource();
        break;
      case "reconcile": {
        const id = options.id as string | undefined;
        const result = await service.reconcile(id);
        rides(result);
        reportUnknownId(result, id);
        await reportProblems();
        break;
      }
      case "scan":
        rides(await service.scan());
        await reportMissingSource();
        await reportProblems(unreadable);
        break;
      case "sync": {
        let result = await service.scan();
        const id = options.id as string | undefined;
        if (!options["dry-run"]) {
          try {
            result = await service.sync(id, {
              resendUncertain: options["resend-uncertain"] === true,
            });
          } catch (e) {
            // The run ended early: still list the rides and what was synced.
            if (!(e as { account?: boolean }).account) throw e;
            result = (await service.snapshot()).activities;
            console.error(t((e as Error).message));
            Deno.exitCode = 1;
          }
        }
        rides(result);
        reportUnknownId(result, id);
        await reportMissingSource();
        await reportProblems((problem) =>
          unreadable(problem) || !options["dry-run"] && !id
        );
        if (
          !options["dry-run"] &&
          result.some((a) =>
            (!id || a.id === id) &&
            ["failed", "uncertain"].includes(a.status)
          )
        ) Deno.exitCode = 1;
        break;
      }
      case "watch": {
        if (options.demo) {
          throw new Error(t("Die Demo überträgt keine Aktivitäten."));
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        Deno.addSignalListener("SIGINT", stop);
        print(t("RideRelay beobachtet den Quellordner. Strg+C beendet."));
        await reportMissingSource();
        try {
          await service.watch(controller.signal, {
            alwaysSync: true,
            onProblem: (problem) =>
              console.error(problemText(language, problem)),
          });
        } finally {
          Deno.removeSignalListener("SIGINT", stop);
        }
        break;
      }
      default: {
        const state = await service.snapshot();
        if (options.json) print(state);
        else {
          print(
            `RideRelay${state.demo ? " · Demo" : ""}\nGarmin: ${
              state.connected ? t("angemeldet") : t("nicht angemeldet")
            }\n${t("Quelle")}: ${state.settings.sourceDir}${
              state.sourceExists ? "" : t(" (nicht gefunden)")
            }\n${t("Sicherung")}: ${state.settings.backupDir}`,
          );
          rides(state.activities);
          await reportProblems();
        }
      }
    }
  } finally {
    service.close();
  }
}
if (import.meta.main) {
  await main(Deno.args).catch((e) => {
    console.error(
      e instanceof Error
        ? t(e.message)
        : t("RideRelay konnte den Vorgang nicht abschließen."),
    );
    Deno.exitCode = 1;
  });
}
