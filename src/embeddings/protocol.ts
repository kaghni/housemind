// Shared types for the embedding daemon <-> client IPC.
// Newline-delimited JSON over Unix socket.

import { existsSync, lstatSync, mkdirSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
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
 * Housemind: the socket and pidfile live in a per-user directory (mode 0700),
 * not the world-writable /tmp, where another local user could pre-create the
 * pidfile as a symlink (the daemon wrote through it) or bind the socket name
 * first and receive every transcript sent for embedding.
 */
export function defaultSocketDir(): string {
  const preferred = join(homedir(), ".hivemind", "run");
  // A Unix socket path is capped at 104 bytes on macOS (108 on Linux), and
  // listen() fails with EINVAL past it. A long home directory falls back to
  // a per-user dir in /tmp; ensurePrivateRunDir() refuses it unless it is a
  // real directory owned by this user, so another user cannot pre-create it.
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    const sock = join(preferred, `hivemind-embed-${process.getuid()}.sock`);
    if (Buffer.byteLength(sock) > 100) return `/tmp/hivemind-run-${process.getuid()}`;
  }
  return preferred;
}

/**
 * Create `dir` (0700) if needed and confirm it is a real directory owned by
 * this user and closed to everyone else. Returns false when it is not safe to
 * use; callers then skip embedding (the column stays NULL) rather than talk
 * over an untrusted path.
 */
export function ensurePrivateRunDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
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
 * needs a named pipe; its name carries a short hash of `dir`, so a test's
 * private dir gets its own pipe and the daemon and every client still agree.
 */
export function socketPathFor(uid: number | string, dir = defaultSocketDir()): string {
  if (process.platform === "win32") {
    const tag = createHash("sha256").update(dir).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\hivemind-embed-${uid}-${tag}`;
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
