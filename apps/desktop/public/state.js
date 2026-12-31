/**
 * The app window asks its own process for the key; a browser receives it once
 * in the printed address and keeps it for reloads of the same tab.
 */
export async function accessKey() {
  if (globalThis.bindings) return await globalThis.bindings.accessKey();
  const [, key] = location.hash.match(/^#key=(.+)$/) ?? [];
  if (key) {
    sessionStorage.setItem("accessKey", key);
    history.replaceState(null, "", "/");
  }
  return sessionStorage.getItem("accessKey") ?? "";
}
/** Loads the app state; errors carry a message suitable for display. */
export async function loadState(key, request = fetch) {
  let response;
  try {
    response = await request("/api/state", {
      headers: { "X-RideRelay": key },
      cache: "no-store",
    });
  } catch {
    throw new Error(
      "RideRelay ist gerade nicht erreichbar. Bitte prüfe, ob die App läuft.",
    );
  }
  const body = await response.json().catch(() => null);
  if (response.ok && body) return body;
  throw new Error(
    body?.error || "Die Anfrage konnte nicht abgeschlossen werden.",
  );
}
