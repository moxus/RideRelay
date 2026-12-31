import type { Snapshot } from "../../packages/contracts/mod.ts";
import { createNotifier } from "./notifications.ts";

Deno.test("status changes and new problems are announced once, following the settings", () => {
  const sent: string[] = [];
  const announce = createNotifier((_title, body) => sent.push(body));
  const state = (
    status: string,
    problems: string[] = [],
    notifyFailure = true,
  ) =>
    ({
      settings: { language: "en", notifySuccess: true, notifyFailure },
      activities: [{ id: "a", name: "Ride", status }],
      problems: problems.map((message) => ({ message, detail: null })),
    }) as unknown as Snapshot;
  const expect = (...expected: string[]) => {
    if (JSON.stringify(sent) !== JSON.stringify(expected)) {
      throw new Error(JSON.stringify(sent));
    }
    sent.length = 0;
  };
  announce(state("ready"));
  expect();
  announce(state("synced"));
  expect("Ride was synced.");
  announce(state("failed"));
  expect("Ride: Please check the status.");
  const problem = "Garmin-Anmeldung erforderlich. Bitte erneut anmelden.";
  announce(state("failed", [problem]));
  announce(state("failed", [problem]));
  expect("Garmin sign-in required. Please sign in again.");
  announce(state("failed"));
  announce(state("failed", [problem], false));
  expect();
});
