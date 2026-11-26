#!/usr/bin/env node

// Long-lived embedding daemon. Holds the nomic model in RAM and serves
// embed requests over a per-user Unix socket. Exits after an idle window
// so it doesn't sit around consuming ~200 MB of RAM forever.

import { createServer, type Server, type Socket } from "node:net";
import { unlinkSync, existsSync, chmodSync, lstatSync, openSync, writeSync, closeSync, constants as fsConstants } from "node:fs";
import { NomicEmbedder } from "./nomic.js";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  PROTOCOL_VERSION,
  defaultSocketDir,
  embedUserId,
  ensurePrivateRunDir,
  isPipePath,
  socketUsable,
  pidPathFor,
  socketPathFor,
  type DaemonRequest,
  type DaemonResponse,
  type EmbedKind,
  type EmbedRequest,
  type HelloRequest,
  type PingRequest,
} from "./protocol.js";
import { log as _log } from "../utils/debug.js";
import { isDirectRun } from "../utils/direct-run.js";

const log = (m: string) => _log("embed-daemon", m);


/**
 * Write the pidfile without following a symlink planted at its path: drop a
 * symlink if one is there, then open with O_NOFOLLOW (where the platform has
 * it) so the write cannot land anywhere but this file.
 */
export function writePidFileNoFollow(pidPath: string, pid: number): void {
  try {
    if (lstatSync(pidPath).isSymbolicLink()) unlinkSync(pidPath);
  } catch { /* absent */ }
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC
    | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(pidPath, flags, 0o600);
  try { writeSync(fd, String(pid)); } finally { closeSync(fd); }
}

export interface DaemonOptions {
  socketDir?: string;
  idleTimeoutMs?: number;
  dims?: number;
  dtype?: string;
  repo?: string;
  /** Path of the script invoked to start this daemon. Defaults to argv[1]. */
  daemonPath?: string;
}

export class EmbedDaemon {
  private server: Server | null = null;
  private embedder: NomicEmbedder;
  private socketPath: string;
  private pidPath: string;
  private idleTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | null = null;
  private daemonPath: string;
  private socketDir: string;

  constructor(opts: DaemonOptions = {}) {
    const uid = embedUserId();
    const dir = opts.socketDir ?? defaultSocketDir();
    this.socketDir = dir;
    this.socketPath = socketPathFor(uid, dir);
    this.pidPath = pidPathFor(uid, dir);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.embedder = new NomicEmbedder({ repo: opts.repo, dtype: opts.dtype, dims: opts.dims });
    this.daemonPath = opts.daemonPath ?? process.argv[1] ?? "";
  }

  async start(): Promise<void> {
    if (!ensurePrivateRunDir(this.socketDir) || !socketUsable(this.socketPath, this.socketDir)) {
      throw new Error(`refusing to listen: ${this.socketDir} is not a private directory owned by this user`);
    }
    // Overwrite pidfile FIRST — the client wrote its own (transient) pid as a
    // placeholder during spawn to avoid a race; now that the daemon is live,
    // replace it with ours so subsequent clients see the long-lived pid.
    writePidFileNoFollow(this.pidPath, process.pid);
    // A named pipe (Windows) is not a file and vanishes with its server, so
    // only a Unix socket can be left stale.
    if (!isPipePath(this.socketPath) && existsSync(this.socketPath)) {
      // Stale from a previous crash. unlink so bind() can succeed.
      try { unlinkSync(this.socketPath); } catch { /* best-effort */ }
    }

    // Warmup the model in the background so the first real request is fast.
    this.embedder.load().then(() => log("model ready")).catch(e => log(`load err: ${e.message}`));

    this.server = createServer((sock) => this.handleConnection(sock));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      // Tighten umask before listen() so the socket file is created with
      // 0o600-equivalent permissions (rw for owner only). Without this,
      // listen() uses the process-default umask and there's a brief window
      // between bind and the chmodSync where another local user could
      // connect. Restore the previous umask immediately after.
      const prevUmask = process.umask(0o177);
      this.server!.listen(this.socketPath, () => {
        process.umask(prevUmask);
        if (!isPipePath(this.socketPath)) {
          try { chmodSync(this.socketPath, 0o600); } catch { /* best-effort */ }
        }
        log(`listening on ${this.socketPath}`);
        resolve();
      });
    });

    this.resetIdleTimer();
    process.on("SIGINT", () => this.shutdown());
    process.on("SIGTERM", () => this.shutdown());
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      log(`idle timeout ${this.idleTimeoutMs}ms reached, shutting down`);
      this.shutdown();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  shutdown(): void {
    try { this.server?.close(); } catch { /* best-effort */ }
    try { if (!isPipePath(this.socketPath) && existsSync(this.socketPath)) unlinkSync(this.socketPath); } catch { /* best-effort */ }
    try { if (existsSync(this.pidPath)) unlinkSync(this.pidPath); } catch { /* best-effort */ }
    process.exit(0);
  }

  private handleConnection(sock: Socket): void {
    let buf = "";
    sock.setEncoding("utf-8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.length === 0) continue;
        this.handleLine(sock, line);
      }
    });
    sock.on("error", () => { /* client disconnect is normal */ });
  }

  private async handleLine(sock: Socket, line: string): Promise<void> {
    this.resetIdleTimer();
    let req: DaemonRequest;
    try {
      req = JSON.parse(line);
    } catch {
      // Don't silently drop — the client is keyed by id (or by first response
      // on the socket) and would otherwise block until its own timeoutMs.
      // Send a sentinel error response so the client fails fast instead.
      sock.write(JSON.stringify({ id: "unknown", error: "parse error" }) + "\n");
      return;
    }
    try {
      const resp = await this.dispatch(req);
      sock.write(JSON.stringify(resp) + "\n");
    } catch (e: unknown) {
      const err = e instanceof Error ? e.message : String(e);
      const resp: DaemonResponse = { id: req.id, error: err };
      sock.write(JSON.stringify(resp) + "\n");
    }
  }

  // One embed at a time; queries jump queued documents so recall never waits
  // behind a backlog of capture embeds (recall's hook timeout is 2 s).
  private embedQueue: Array<{
    text: string;
    kind: EmbedKind;
    resolve: (v: number[]) => void;
    reject: (e: unknown) => void;
  }> = [];
  private embedBusy = false;

  private scheduleEmbed(text: string, kind: EmbedKind): Promise<number[]> {
    return new Promise((resolve, reject) => {
      const job = { text, kind, resolve, reject };
      if (kind === "query") this.embedQueue.unshift(job);
      else this.embedQueue.push(job);
      void this.drainEmbeds();
    });
  }

  private async drainEmbeds(): Promise<void> {
    if (this.embedBusy) return;
    this.embedBusy = true;
    while (this.embedQueue.length > 0) {
      const job = this.embedQueue.shift()!;
      try {
        job.resolve(await this.embedder.embed(job.text, job.kind));
      } catch (e) {
        job.reject(e);
      }
    }
    this.embedBusy = false;
  }

  private async dispatch(req: DaemonRequest): Promise<DaemonResponse> {
    if (req.op === "hello") {
      const h = req as HelloRequest;
      return {
        id: h.id,
        daemonPath: this.daemonPath,
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      };
    }
    if (req.op === "ping") {
      const p = req as PingRequest;
      return { id: p.id, ready: true, model: this.embedder.repo, dims: this.embedder.dims };
    }
    if (req.op === "embed") {
      const e = req as EmbedRequest;
      const vec = await this.scheduleEmbed(e.text, e.kind);
      return { id: e.id, embedding: vec };
    }
    return { id: (req as { id: string }).id, error: "unknown op" };
  }
}

/* v8 ignore start — CLI entrypoint, only runs when file is node's argv[1] */
// isDirectRun compares resolved paths, so it also matches a Windows argv[1]
// (`C:\\...\\embed-daemon.js`), which the two string checks never did.
const invokedDirectly = isDirectRun(import.meta.url)
  || import.meta.url === `file://${process.argv[1]}`
  || (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? ""));

if (invokedDirectly) {
  const dims = process.env.HIVEMIND_EMBED_DIMS ? Number(process.env.HIVEMIND_EMBED_DIMS) : undefined;
  const idleTimeoutMs = process.env.HIVEMIND_EMBED_IDLE_MS ? Number(process.env.HIVEMIND_EMBED_IDLE_MS) : undefined;
  const d = new EmbedDaemon({ dims, idleTimeoutMs });
  d.start().catch((e) => {
    log(`fatal: ${e.message}`);
    process.exit(1);
  });
}
/* v8 ignore stop */
