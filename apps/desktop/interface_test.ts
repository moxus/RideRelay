import type { Activity, Snapshot } from "../../packages/contracts/mod.ts";

/** Just enough of a page to load the interface and to trigger its events. */
class FakeElement {
  textContent = "";
  innerHTML = "";
  hidden = false;
  open = false;
  dataset: Record<string, string> = {};
  classList = { toggle: () => {} };
  addEventListener() {}
  setAttribute() {}
  removeAttribute() {}
  hasAttribute = () => false;
  contains = () => false;
  querySelector = () => null;
  focus() {}
  close() {
    this.open = false;
  }
  showModal() {
    this.open = true;
  }
}
const assert = (ok: unknown, message = "Assertion failed") => {
  if (!ok) throw new Error(message);
};
Deno.test("the interface keeps typed folders, names missing ones and stays current", async () => {
  const elements = new Map<string, FakeElement>();
  const element = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new FakeElement());
    return elements.get(selector)!;
  };
  const listeners: Record<string, (event: unknown) => Promise<void>> = {};
  const damaged = {
    id: "a",
    name: "Broken",
    status: "failed",
    error: "FIT-Datei ist beschädigt oder unvollständig.",
    attempts: 1,
  } as Activity;
  const state = {
    settings: { language: "de", sourceDir: "/saved", backupDir: "/backup" },
    activities: [damaged],
    connected: true,
    sourceExists: false,
    problems: [] as unknown[],
  } as unknown as Snapshot;
  const keys = new Set<string>();
  const fakes: Record<string, unknown> = {
    document: {
      documentElement: {},
      activeElement: null,
      querySelector: element,
      querySelectorAll: () => [],
      addEventListener: (type: string, listener: never) => {
        listeners[type] = listener;
      },
    },
    bindings: { accessKey: () => Promise.resolve("synthetic-key") },
    fetch: (url: string, init: { headers: Record<string, string> }) => {
      keys.add(init.headers["X-RideRelay"]);
      return Promise.resolve(
        Response.json(url === "/api/state" ? state : { ok: true, data: [] }),
      );
    },
    setInterval: (work: () => Promise<void>) => {
      poll = work;
    },
    setTimeout: () => 0,
  };
  let poll = () => Promise.resolve();
  const host = globalThis as unknown as Record<string, unknown>;
  const originals = Object.fromEntries(
    Object.keys(fakes).map((name) => [name, host[name]]),
  );
  const RealDate = Date;
  Object.assign(host, fakes);
  try {
    await import("./public/app.js");
    assert([...keys].join() === "synthetic-key", "Key missing in a request");

    const click = (dataset: Record<string, string>) => {
      const button = Object.assign(new FakeElement(), { dataset });
      return listeners.click({ target: { closest: () => button } });
    };
    await click({ action: "scan" });
    const notice = element("#notice").textContent;
    assert(notice.includes("nicht gefunden"), notice);

    await click({ details: "a" });
    const details = element("#details").innerHTML;
    assert(details.includes("Datei nicht verwendbar"));
    assert(!details.includes("Erneut versuchen"), "Pointless retry offered");

    await click({ page: "settings" });
    const form = Object.assign(new FakeElement(), {
      dataset: { folderForm: "sourceDir" },
      elements: { path: { value: "/typed" } },
    });
    const target = { closest: () => form, value: "/typed" };
    await listeners.input?.({ target });
    (state as { sourceFiles: number }).sourceFiles = 5;
    await poll();
    // Any other action draws the page again.
    await click({ action: "checkConnection" });
    assert(element("#content").innerHTML.includes('value="/typed"'));
    await listeners.submit({ target: form, preventDefault: () => {} });
    assert(element("#content").innerHTML.includes('value="/saved"'));

    const before = element("#today").textContent;
    globalThis.Date = new Proxy(RealDate, {
      construct: (target, args) =>
        args.length
          ? Reflect.construct(target, args)
          : new target(target.now() + 2 * 86_400_000),
    });
    await poll();
    assert(element("#today").textContent !== before, "Date did not change");
  } finally {
    globalThis.Date = RealDate;
    Object.assign(host, originals);
  }
});
