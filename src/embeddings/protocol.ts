// Shared types for the embedding daemon <-> client IPC.
// Newline-delimited JSON over Unix socket.

import { lstatSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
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
  return join(homedir(), ".hivemind", "run");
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

export function socketPathFor(uid: number | string, dir = defaultSocketDir()): string {
  return `${dir}/hivemind-embed-${uid}.sock`;
}

export function pidPathFor(uid: number | string, dir = defaultSocketDir()): string {
  return `${dir}/hivemind-embed-${uid}.pid`;
}
