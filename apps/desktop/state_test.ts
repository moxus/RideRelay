import { loadState } from "./public/state.js";

Deno.test("status errors keep the reason given by the server", async () => {
  const cases: Array<[() => Promise<Response>, string]> = [
    [
      () =>
        Promise.resolve(
          Response.json({ ok: false, error: "Tresor gesperrt." }, {
            status: 400,
          }),
        ),
      "Tresor gesperrt.",
    ],
    [
      () => Promise.resolve(new Response("", { status: 500 })),
      "Die Anfrage konnte nicht abgeschlossen werden.",
    ],
    [
      () => Promise.reject(new TypeError("Failed to fetch")),
      "RideRelay ist gerade nicht erreichbar. Bitte prüfe, ob die App läuft.",
    ],
  ];
  for (const [request, expected] of cases) {
    let message = "";
    try {
      await loadState("", request);
    } catch (e) {
      message = (e as Error).message;
    }
    if (message !== expected) throw new Error(`${message} !== ${expected}`);
  }
  const state = await loadState(
    "",
    () => Promise.resolve(Response.json({ demo: true })),
  );
  if (!state.demo) throw new Error("State missing");
});
