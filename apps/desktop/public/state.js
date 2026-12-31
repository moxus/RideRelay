/** Loads the app state; errors carry a message suitable for display. */
export async function loadState(request = fetch) {
  let response;
  try {
    response = await request("/api/state", {
      headers: { "X-RideRelay": "1" },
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
