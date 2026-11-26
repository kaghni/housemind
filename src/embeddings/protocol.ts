// Shared types for the embedding daemon <-> client IPC.
// Newline-delimited JSON over Unix socket.

import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export type EmbedKind = "document" | "query";

export interface EmbedRequest {
  op: "embed";
  id: string;
  kind: EmbedKind;
  text: string;
}

export interface EmbedResponse {
  id: string;
  embedding?: number[];
  error?: string;
}

export interface PingRequest {
  op: "ping";
  id: string;
}

export interface PingResponse {
  id: string;
  ready: boolean;
  model?: string;
  dims?: number;
  error?: string;
}

// Wire-level handshake. Client sends a `hello` immediately after connecting
// the first time per process; daemon answers with its own `daemonPath` (the
// script that was actually spawned) so the client can verify that the
// running daemon is the same binary it would have spawned itself. On
// mismatch — typically after a marketplace plugin upgrade replaced the
// bundle but the old daemon process kept its socket — the client SIGTERMs
// and re-spawns from the new path.
export interface HelloRequest {
  op: "hello";
  id: string;
}

export interface HelloResponse {
  id: string;
  daemonPath: string;
  pid: number;
  protocolVersion: number;
  error?: string;
}

export type DaemonRequest = EmbedRequest | PingRequest | HelloRequest;
export type DaemonResponse = EmbedResponse | PingResponse | HelloResponse;

// Increment when the wire protocol changes in a non-backward-compatible
// way. Used by the client's handshake mismatch check.
export const PROTOCOL_VERSION = 1;

/**
 * Housemind: the socket and pidfile live in a private per-user directory, not
 * the world-writable /tmp, where another local user could pre-create the
 * pidfile as a symlink (the daemon wrote through it) or bind the socket name
 * first and receive every text sent for embedding.
 *
 * Normally that is ~/.hivemind/run. A Unix socket path is capped at 104 bytes
 * on macOS (108 on Linux) and listen() fails past it, so for a long home
 * directory the dir is a fresh mkdtemp() under /tmp (unguessable, created
 * 0700), recorded in ~/.hivemind/run-dir so the daemon and every client find
 * the same one. Every listen and connect re-checks it with isPrivateRunDir().
 */
export function defaultSocketDir(): string {
  const base = join(homedir(), ".hivemind");
  const preferred = join(base, "run");
  if (process.platform === "win32" || typeof process.getuid !== "function") return preferred;
  if (fitsSocket(preferred)) return preferred;
  const record = join(base, "run-dir");
  try {
    const recorded = readFileSync(record, "utf-8").trim();
    if (recorded && fitsSocket(recorded) && isPrivateRunDir(recorded)) return recorded;
  } catch { /* no record yet */ }
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const dir = mkdtempSync("/tmp/hm-");
    const tmp = `${record}.${process.pid}.tmp`;
    writeFileSync(tmp, dir + "\n", { mode: 0o600 });
    renameSync(tmp, record);
    return dir;
  } catch {
    return preferred; // listen() will fail and embedding is skipped
  }
}

function fitsSocket(dir: string): boolean {
  return Buffer.byteLength(join(dir, `hivemind-embed-${process.getuid!()}.sock`)) <= 100;
}

/**
 * Is `dir` safe to listen or connect in? A real directory (not a symlink);
 * on POSIX also owned by this user with no group or other access. Checked
 * before every listen and every connect, not only when the dir is created.
 */
export function isPrivateRunDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform === "win32") return true;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * Create `dir` (0700) if it does not exist, then require isPrivateRunDir().
 * An existing dir is never loosened or "fixed": if it is not private, it is
 * refused and callers skip embedding (the column stays NULL).
 */
export function ensurePrivateRunDir(dir: string): boolean {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  return isPrivateRunDir(dir);
}

/**
 * May we listen or connect at `socketPath` in `dir`? The dir must pass
 * isPrivateRunDir() right now, and a Windows pipe must carry a real secret.
 */
export function socketUsable(socketPath: string, dir: string): boolean {
  if (isPipePath(socketPath) && socketPath.endsWith("-unavailable")) return false;
  return isPrivateRunDir(dir);
}

/**
 * Windows: a random per-user secret in the run dir, part of the pipe name, so
 * another account on the machine cannot guess the name and bind it first.
 * Created once (exclusive create), then read. Null when it cannot be had.
 */
export function pipeSecret(dir: string): string | null {
  if (!ensurePrivateRunDir(dir)) return null;
  const file = join(dir, "pipe-secret");
  try {
    const fd = openSync(file, "wx", 0o600);
    try { writeSync(fd, randomBytes(16).toString("hex")); } finally { closeSync(fd); }
  } catch { /* exists: read it */ }
  try {
    const secret = readFileSync(file, "utf-8").trim();
    return /^[0-9a-f]{32}$/.test(secret) ? secret : null;
  } catch {
    return null;
  }
}
export const DEFAULT_MODEL_REPO = "nomic-ai/nomic-embed-text-v1.5";
export const DEFAULT_DTYPE = "q8";
export const DEFAULT_DIMS = 768;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
// Generous enough that the first embed after a daemon spawn — when the nomic
// pipeline is still warming up — does not silently time out. A 200ms cap was
// short enough that any not-yet-warm daemon returned null and the row landed
// with NULL in the embedding column.
export const DEFAULT_CLIENT_TIMEOUT_MS = 2000;
export const DOC_PREFIX = "search_document: ";
export const QUERY_PREFIX = "search_query: ";

/**
 * Who the daemon belongs to, as used in its socket and pidfile names. The uid
 * on POSIX; on Windows (no getuid) the account name. Read from os.userInfo(),
 * never from process.env (see standalone-embed-client.ts on why env reads are
 * kept out of these bundles).
 */
export function embedUserId(): string {
  if (typeof process.getuid === "function") return String(process.getuid());
  let name = "";
  try { name = userInfo().username; } catch { /* no account info */ }
  return name.replace(/[^A-Za-z0-9_.-]/g, "_") || "default";
}

/** True for a Windows named-pipe path (`\\.\pipe\...`). */
export function isPipePath(p: string): boolean {
  return p.startsWith("\\\\.\\pipe\\");
}

/**
 * Where the daemon listens. POSIX: a Unix socket in `dir`. Windows: Node IPC
 * needs a named pipe; its name carries the run dir's random secret (see
 * pipeSecret), so the daemon and every client of this user agree on it and
 * nobody else can guess it.
 */
export function socketPathFor(uid: number | string, dir = defaultSocketDir()): string {
  if (process.platform === "win32") {
    const secret = pipeSecret(dir) ?? "unavailable";
    return `\\\\.\\pipe\\hivemind-embed-${uid}-${secret}`;
  }
  return `${dir}/hivemind-embed-${uid}.sock`;
}

export function pidPathFor(uid: number | string, dir = defaultSocketDir()): string {
  return join(dir, `hivemind-embed-${uid}.pid`);
}

/**
 * Might a daemon be listening at `socketPath`? A Unix socket is a file, so
 * POSIX checks for it; a named pipe is not, so on Windows this says "maybe"
 * and the caller's connect attempt decides.
 */
export function socketMayExist(socketPath: string): boolean {
  return isPipePath(socketPath) ? true : existsSync(socketPath);
}

/** Resolve true when something accepts a connection at `socketPath`. */
export function probeSocket(socketPath: string, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(socketPath);
    const done = (ok: boolean) => { clearTimeout(timer); sock.destroy(); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}
