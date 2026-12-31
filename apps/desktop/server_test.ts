import { pathToFileURL } from "node:url";
import { createHandler } from "./server.ts";
import type {
  GarminAdapter,
  SyncService,
} from "../../packages/contracts/mod.ts";
const key = "synthetic-key";
const assert = (ok: unknown) => {
  if (!ok) throw new Error("Assertion failed");
};
Deno.test("local API blocks foreign origins and validates requests before mutations", async () => {
  let calls = 0;
  const service = {
    scan: () => {
      calls++;
      return Promise.resolve([]);
    },
    snapshot: () => Promise.resolve({ demo: true }),
    reconcile: () => Promise.resolve([]),
  } as unknown as SyncService;
  const handler = createHandler(service, {} as GarminAdapter, key);
  const req = (
    headers: Record<string, string>,
    url = "http://127.0.0.1:4187/api/scan",
    body = "{}",
  ) => new Request(url, { method: "POST", headers, body });
  assert(
    (await handler(req({ "content-type": "application/json" }))).status === 403,
  );
  // The header alone proves nothing: any local process can send it.
  assert(
    (await handler(
      req({ "X-RideRelay": "1", "content-type": "application/json" }),
    )).status === 403,
  );
  assert(
    (await handler(
      req({
        "X-RideRelay": key,
        "content-type": "application/json",
        origin: "https://evil.example",
      }),
    )).status === 403,
  );
  assert(
    (await handler(
      req(
        { "X-RideRelay": key, "content-type": "application/json" },
        "http://evil.example/api/scan",
      ),
    )).status === 403,
  );
  assert(calls === 0);
  assert(
    (await handler(
      req({ "X-RideRelay": key, "content-type": "application/json" }),
    )).status === 200,
  );
  assert(calls === 1);
  assert(
    (await handler(
      req(
        { "X-RideRelay": key, "content-type": "application/json" },
        undefined,
        "x".repeat(17000),
      ),
    )).status === 413,
  );
});
Deno.test("login exposes only status and accepts MFA via separate request", async () => {
  let code = "";
  const garmin = {
    login: async (_e: string, _p: string, mfa: () => Promise<string>) => {
      code = await mfa();
    },
  } as unknown as GarminAdapter;
  const handler = createHandler({} as SyncService, garmin, key);
  const post = async (action: string, body: unknown = {}) =>
    (await handler(
      new Request(`http://127.0.0.1:4187/api/${action}`, {
        method: "POST",
        headers: { "X-RideRelay": key, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )).json();
  assert(
    (await post("login", { email: "test@example.com", password: "synthetic" }))
      .ok,
  );
  assert((await post("authStatus")).data.status === "mfa");
  assert(
    !(await post("login", { email: "test@example.com", password: "synthetic" }))
      .ok,
  );
  assert((await post("mfa", { code: "123456" })).ok);
  assert(code === "123456");
  assert((await post("authStatus")).data.status === "passed");
});

Deno.test("browser receives the shared catalog as JavaScript", async () => {
  const handler = createHandler({} as SyncService, {} as GarminAdapter, key);
  const response = await handler(new Request("http://127.0.0.1:4187/i18n.js"));
  assert(response.status === 200);
  assert(response.headers.get("content-type") === "text/javascript");
  assert((await response.text()).includes("export function resolveLanguage"));
});

Deno.test("static files never resolve outside the public folder", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/public/icons`, { recursive: true });
    await Deno.mkdir(`${dir}/public-other`);
    await Deno.writeTextFile(`${dir}/public/icons/a.svg`, "<svg/>");
    await Deno.writeTextFile(`${dir}/outside.txt`, "private");
    await Deno.writeTextFile(`${dir}/public-other/outside.txt`, "private");
    const publicDir = new URL("public/", pathToFileURL(`${dir}/`));
    const handler = createHandler({} as SyncService, {} as GarminAdapter, key, {
      publicDir,
    });
    const root = "http://127.0.0.1:4187";
    const outside = pathToFileURL(`${dir}/outside.txt`).pathname;
    assert((await handler(new Request(`${root}/icons/a.svg`))).status === 200);
    for (
      const path of [
        `/${outside}`,
        `/${pathToFileURL(`${dir}/public-other/outside.txt`).pathname}`,
        `//localhost${outside}`,
        `///localhost${outside}`,
        `///${outside}`,
        `/file:${outside}`,
      ]
    ) {
      const response = await handler(new Request(root + path));
      const body = await response.text();
      if (response.status !== 404 || body.includes("private")) {
        throw new Error(`${path} returned ${response.status}`);
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("static requests naming another host never reach the filesystem", async () => {
  const handler = createHandler({} as SyncService, {} as GarminAdapter, key);
  const readFile = Deno.readFile;
  const reads: string[] = [];
  Deno.readFile = (path) => {
    reads.push(String(path));
    return Promise.reject(new Deno.errors.NotFound());
  };
  try {
    // A file URL with a host is a network share on Windows.
    const response = await handler(
      new Request("http://127.0.0.1:4187///host.invalid/share/a.txt"),
    );
    assert(response.status === 404);
    assert(reads.length === 0);
  } finally {
    Deno.readFile = readFile;
  }
});

Deno.test("resending an uncertain upload needs an explicit boolean", async () => {
  const calls: unknown[] = [];
  const service = {
    sync: (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve([]);
    },
  } as unknown as SyncService;
  const handler = createHandler(service, {} as GarminAdapter, key);
  const sync = (body: unknown) =>
    handler(
      new Request("http://127.0.0.1:4187/api/sync", {
        method: "POST",
        headers: { "X-RideRelay": key, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  assert((await sync({ id: "a", resendUncertain: "yes" })).status === 400);
  assert(calls.length === 0);
  assert((await sync({ id: "a" })).status === 200);
  assert((await sync({ id: "a", resendUncertain: true })).status === 200);
  assert(
    JSON.stringify(calls) ===
      JSON.stringify([["a", { resendUncertain: false }], ["a", {
        resendUncertain: true,
      }]]),
  );
});

Deno.test("the access key is never part of anything served", async () => {
  const handler = createHandler({} as SyncService, {} as GarminAdapter, key);
  const root = "http://127.0.0.1:4187";
  for (const path of ["/", "/app.js", "/state.js", "/api/state"]) {
    const response = await handler(new Request(root + path));
    assert(response.status === (path === "/api/state" ? 403 : 200));
    assert(!(await response.text()).includes(key));
    assert(![...response.headers.values()].some((v) => v.includes(key)));
  }
});
