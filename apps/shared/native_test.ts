import { notify } from "./native.ts";

Deno.test("notifications ask for permission first and respect a refusal", async () => {
  const shown: string[] = [];
  let asked = 0;
  let answer = "granted";
  class FakeNotification {
    static permission = "default";
    static requestPermission() {
      asked++;
      FakeNotification.permission = answer;
      return Promise.resolve(answer);
    }
    constructor(title: string) {
      if (!asked) throw new Error("Permission was not requested");
      shown.push(title);
    }
  }
  const host = globalThis as unknown as { Notification?: unknown };
  const original = host.Notification;
  host.Notification = FakeNotification;
  try {
    await notify("first", "");
    await notify("second", "");
    if (asked !== 1 || shown.join() !== "first,second") {
      throw new Error(`asked ${asked}, shown ${shown}`);
    }
    FakeNotification.permission = "default";
    answer = "denied";
    await notify("refused", "");
    if (shown.length !== 2) throw new Error("Refusal was ignored");
  } finally {
    host.Notification = original;
  }
});
