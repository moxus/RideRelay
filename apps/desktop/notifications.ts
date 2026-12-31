import { resolveLanguage, translate } from "../shared/i18n.js";
import type { ActivityStatus, Snapshot } from "../../packages/contracts/mod.ts";

/** Compares each snapshot with the previous one and announces what changed. */
export function createNotifier(
  notify: (title: string, body: string) => unknown,
): (state: Snapshot) => void {
  let seen: Map<string, ActivityStatus> | undefined;
  let known = new Set<string>();
  return ({ settings, activities, problems }) => {
    const language = resolveLanguage(settings.language);
    for (const { id, name: ride, status } of activities) {
      if (!seen || seen.get(id) === status) continue;
      if (status === "synced" && settings.notifySuccess) {
        notify(
          "RideRelay",
          translate(language, "{ride} wurde übertragen.", { ride }),
        );
      }
      if (["failed", "uncertain"].includes(status) && settings.notifyFailure) {
        notify(
          "RideRelay",
          translate(language, "{ride}: Bitte den Status prüfen.", { ride }),
        );
      }
    }
    seen = new Map(activities.map((a) => [a.id, a.status]));
    for (const { message } of problems) {
      if (!known.has(message) && settings.notifyFailure) {
        notify("RideRelay", translate(language, message));
      }
    }
    known = new Set(problems.map((problem) => problem.message));
  };
}
