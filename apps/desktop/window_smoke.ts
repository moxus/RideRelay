/** Explicit desktop check: does the app's own window reach the protected API? */
import type {
  GarminAdapter,
  SyncService,
} from "../../packages/contracts/mod.ts";
import { createHandler } from "./server.ts";
import { shareWithWindow } from "./window.ts";

if (import.meta.main) {
  const result = Deno.args[0];
  const finish = async (text: string) => {
    await Deno.writeTextFile(result, text);
    Deno.exit(text === "ok" ? 0 : 1);
  };
  const accessKey = crypto.randomUUID();
  const service = {
    // Only an accepted request gets this far.
    snapshot: () => finish("ok"),
  } as unknown as SyncService;
  if (!shareWithWindow(accessKey)) await finish("No desktop window");
  setTimeout(() => finish("The window never loaded the state"), 60_000);
  Deno.serve(
    { hostname: "127.0.0.1" },
    createHandler(service, {} as GarminAdapter, accessKey),
  );
}
