/**
 * Housemind: where memory is sent, and whether that is allowed.
 *
 * Upstream defaults to the Activeloop cloud. This fork stores memory in a
 * local Postgres behind `local-server/`, so the default is that server, and a
 * config that resolves anywhere else (an old cloud credentials.json, a stray
 * HIVEMIND_API_URL) is refused unless HOUSEMIND_ALLOW_REMOTE=1. Without the
 * refusal, an install where the local server was never set up would quietly
 * ship every transcript to the cloud.
 *
 * Kept free of fs/fetch imports so any bundle can use it.
 */

export const DEFAULT_API_URL = "http://127.0.0.1:8787";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True when `apiUrl` points at this machine's loopback interface. */
export function isLocalApiUrl(apiUrl: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(apiUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True when memory may be sent to `apiUrl`. */
export function apiUrlAllowed(apiUrl: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return isLocalApiUrl(apiUrl) || env.HOUSEMIND_ALLOW_REMOTE === "1";
}

/** The one line printed when a non-local API URL is refused. */
export function remoteRefusedMessage(apiUrl: string): string {
  let host = apiUrl;
  try { host = new URL(apiUrl).host; } catch { /* keep the raw value */ }
  return `[housemind] not sending memory to ${host}: it is not a local address. `
    + `Point apiUrl in ~/.deeplake/credentials.json at the local server, `
    + `or set HOUSEMIND_ALLOW_REMOTE=1 to allow it.`;
}
