import {
  english,
  localeFor,
  resolveLanguage,
  statusMessage,
  translate,
} from "./i18n.js";
function equal(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`${actual} !== ${expected}`);
}
Deno.test("language selection handles system variants, explicit overrides and fallback", () => {
  equal(resolveLanguage("auto", "de-AT"), "de");
  equal(resolveLanguage("auto", "de_DE.UTF-8"), "de");
  equal(resolveLanguage("auto", "fr-FR"), "en");
  equal(resolveLanguage("en", "de-DE"), "en");
  equal(resolveLanguage("de", "en-US"), "de");
  equal(new Intl.NumberFormat(localeFor("de")).format(12.5), "12,5");
  equal(new Intl.NumberFormat(localeFor("en")).format(12.5), "12.5");
});
Deno.test("translations preserve unknown diagnostics and interpolate values only once", () => {
  equal(
    translate("en", "{count} Fahrt bereit zum Übertragen", { count: 1 }),
    "1 ride ready to sync",
  );
  equal(
    translate("en", "{count} Fahrten bereit zum Übertragen", { count: 2 }),
    "2 rides ready to sync",
  );
  equal(
    translate("de", "{count} Fahrten bereit zum Übertragen", { count: 2 }),
    "2 Fahrten bereit zum Übertragen",
  );
  equal(
    translate("en", "{ride} wurde übertragen.", { ride: "{count}" }),
    "{count} was synced.",
  );
  equal(translate("en", "ENOENT: sample.fit"), "ENOENT: sample.fit");
});
Deno.test("a duplicate found locally is not presented as present on Garmin", () => {
  const label = (status: string, syncedAt: string | null = null) =>
    translate("en", statusMessage({ status, syncedAt }));
  equal(label("duplicate"), "Duplicate ride");
  equal(label("duplicate", "2026-09-20T08:00:00.000Z"), "Already on Garmin");
  for (
    const status of ["ready", "syncing", "synced", "failed", "uncertain"]
  ) equal(statusMessage({ status, syncedAt: null }) in english, true);
});
Deno.test("all public messages have English translations", async () => {
  const root = new URL("../../", import.meta.url);
  const sources: URL[] = [];
  const collect = async (dir: URL) => {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory) await collect(new URL(`${entry.name}/`, dir));
      else if (
        /\.(ts|js|html)$/.test(entry.name) &&
        !/_test\.ts$|^vault_smoke\.ts$|^i18n\.js$/.test(entry.name)
      ) sources.push(new URL(entry.name, dir));
    }
  };
  for (const dir of ["apps/", "packages/"]) await collect(new URL(dir, root));
  equal(sources.length > 10, true);
  const missing = new Set<string>();
  for (const source of sources) {
    const text = await Deno.readTextFile(source);
    for (
      const [, message] of [
        ...text.matchAll(/\bt\(\s*"([^"\n]+)"/g),
        ...text.matchAll(/data-i18n(?:-label)?="([^"]+)"/g),
        // Whole sentences: errors and hints outside of a translation call.
        ...text.matchAll(/"([^"\n]*[^\W\d_][^"\n]* [^"\n]*[.…])"/g),
      ]
    ) if (!(message in english)) missing.add(message);
  }
  equal([...missing].join("\n"), "");
});
