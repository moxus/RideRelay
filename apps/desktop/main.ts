import { resolveLanguage, translate } from "../shared/i18n.js";
import { createApplication } from "../shared/application.ts";
import { parseArguments } from "../shared/arguments.ts";
import { notify } from "../shared/native.ts";
import { createNotifier } from "./notifications.ts";
import { createHandler } from "./server.ts";
import { shareWithWindow } from "./window.ts";

const { options } = parseArguments(Deno.args);
const port = Number(options.port ?? 4187);
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error(
    translate(resolveLanguage(), "Port muss zwischen 1024 und 65535 liegen."),
  );
}
const { garmin, service } = await createApplication({
  demo: options.demo === true,
  dataDir: options["data-dir"] as string | undefined,
});
const controller = new AbortController();
const accessKey = crypto.randomUUID();
const hasWindow = shareWithWindow(accessKey);
const server = Deno.serve({
  hostname: "127.0.0.1",
  port,
  signal: controller.signal,
  onListen: ({ hostname, port }) => {
    if (hasWindow) return;
    console.log(`RideRelay: http://${hostname}:${port}/#key=${accessKey}`);
  },
}, createHandler(service, garmin, accessKey));
const watching = service.watch(controller.signal);
const announce = createNotifier(notify);
let notifying = false;
const notifications = setInterval(async () => {
  if (notifying) return;
  notifying = true;
  try {
    announce(await service.snapshot());
  } catch {
    // The interface polls the same snapshot and shows this error to the user.
  } finally {
    notifying = false;
  }
}, 3000);
const stop = () => controller.abort();
Deno.addSignalListener("SIGINT", stop);
try {
  await server.finished;
} finally {
  controller.abort();
  clearInterval(notifications);
  await watching;
  service.close();
  Deno.removeSignalListener("SIGINT", stop);
}
