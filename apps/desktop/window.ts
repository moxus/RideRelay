/**
 * Hands the access key to the app's own window and returns whether there is
 * one. The binding stays inside the process, unlike anything served over HTTP.
 */
export function shareWithWindow(accessKey: string): boolean {
  // Only the packaged desktop runtime provides this API.
  const { BrowserWindow } = Deno as unknown as {
    BrowserWindow?: new () => {
      bind(name: string, handler: () => string): void;
    };
  };
  if (!BrowserWindow) return false;
  // The first instance is the window that the runtime has already opened.
  new BrowserWindow().bind("accessKey", () => accessKey);
  return true;
}
