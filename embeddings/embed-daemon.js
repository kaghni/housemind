#!/usr/bin/env node

// dist/src/embeddings/daemon.js
import { createServer } from "node:net";
import { unlinkSync, existsSync as existsSync2, chmodSync, lstatSync as lstatSync2, openSync as openSync2, writeSync as writeSync2, closeSync as closeSync2, constants as fsConstants } from "node:fs";

// dist/src/embeddings/nomic.js
import { createRequire } from "node:module";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
import { pathToFileURL } from "node:url";

// dist/src/embeddings/protocol.js
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
var PROTOCOL_VERSION = 1;
function defaultSocketDir() {
  const base = join(homedir(), ".hivemind");
  const preferred = join(base, "run");
  if (process.platform === "win32" || typeof process.getuid !== "function")
    return preferred;
  if (fitsSocket(preferred))
    return preferred;
  const record = join(base, "run-dir");
  try {
    const recorded = readFileSync(record, "utf-8").trim();
    if (recorded && fitsSocket(recorded) && isPrivateRunDir(recorded))
      return recorded;
  } catch {
  }
  try {
    mkdirSync(base, { recursive: true, mode: 448 });
    const dir = mkdtempSync("/tmp/hm-");
    const tmp = `${record}.${process.pid}.tmp`;
    writeFileSync(tmp, dir + "\n", { mode: 384 });
    renameSync(tmp, record);
    return dir;
  } catch {
    return preferred;
  }
}
function fitsSocket(dir) {
  return Buffer.byteLength(join(dir, `hivemind-embed-${process.getuid()}.sock`)) <= 100;
}
function isPrivateRunDir(dir) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory())
      return false;
    if (process.platform === "win32")
      return true;
    if (typeof process.getuid === "function" && st.uid !== process.getuid())
      return false;
    return (st.mode & 63) === 0;
  } catch {
    return false;
  }
}
function ensurePrivateRunDir(dir) {
  try {
    if (!existsSync(dir))
      mkdirSync(dir, { recursive: true, mode: 448 });
  } catch {
    return false;
  }
  return isPrivateRunDir(dir);
}
function socketUsable(socketPath, dir) {
  if (isPipePath(socketPath) && socketPath.endsWith("-unavailable"))
    return false;
  return isPrivateRunDir(dir);
}
function pipeSecret(dir) {
  if (!ensurePrivateRunDir(dir))
    return null;
  const file = join(dir, "pipe-secret");
  try {
    const fd = openSync(file, "wx", 384);
    try {
      writeSync(fd, randomBytes(16).toString("hex"));
    } finally {
      closeSync(fd);
    }
  } catch {
  }
  try {
    const secret = readFileSync(file, "utf-8").trim();
    return /^[0-9a-f]{32}$/.test(secret) ? secret : null;
  } catch {
    return null;
  }
}
var DEFAULT_MODEL_REPO = "nomic-ai/nomic-embed-text-v1.5";
var DEFAULT_DTYPE = "q8";
var DEFAULT_DIMS = 768;
var DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1e3;
var DOC_PREFIX = "search_document: ";
var QUERY_PREFIX = "search_query: ";
function embedUserId() {
  if (typeof process.getuid === "function")
    return String(process.getuid());
  let name = "";
  try {
    name = userInfo().username;
  } catch {
  }
  return name.replace(/[^A-Za-z0-9_.-]/g, "_") || "default";
}
function isPipePath(p) {
  return p.startsWith("\\\\.\\pipe\\");
}
function socketPathFor(uid, dir = defaultSocketDir()) {
  if (process.platform === "win32") {
    const secret = pipeSecret(dir) ?? "unavailable";
    return `\\\\.\\pipe\\hivemind-embed-${uid}-${secret}`;
  }
  return `${dir}/hivemind-embed-${uid}.sock`;
}
function pidPathFor(uid, dir = defaultSocketDir()) {
  return join(dir, `hivemind-embed-${uid}.pid`);
}

// dist/src/embeddings/nomic.js
async function _importFromCanonicalSharedDeps(sharedDir = join2(homedir2(), ".hivemind", "embed-deps")) {
  const base = pathToFileURL(`${sharedDir}/`).href;
  const absMain = createRequire(base).resolve("@huggingface/transformers");
  const mod = await import(pathToFileURL(absMain).href);
  return _normalizeTransformersModule(mod);
}
async function _importFromBareSpecifier() {
  const spec = "@huggingface/transformers";
  const mod = await import(spec);
  return _normalizeTransformersModule(mod);
}
function _normalizeTransformersModule(mod) {
  const m = mod;
  if (m.default && typeof m.default === "object" && "pipeline" in m.default) {
    return m.default;
  }
  return m;
}
async function defaultImportTransformers(canonical = _importFromCanonicalSharedDeps, bare = _importFromBareSpecifier) {
  let canonicalErr;
  try {
    return await canonical();
  } catch (err) {
    canonicalErr = err;
  }
  try {
    return await bare();
  } catch (bareErr) {
    const detail = bareErr instanceof Error ? bareErr.message : String(bareErr);
    const canonicalDetail = canonicalErr instanceof Error ? canonicalErr.message : String(canonicalErr);
    throw new Error(`@huggingface/transformers is not installed anywhere reachable. Run \`hivemind embeddings install\` to install it. (canonical: ${canonicalDetail}; bare: ${detail})`);
  }
}
var _importTransformers = defaultImportTransformers;
var NomicEmbedder = class {
  pipeline = null;
  loading = null;
  repo;
  dtype;
  dims;
  constructor(opts = {}) {
    this.repo = opts.repo ?? DEFAULT_MODEL_REPO;
    this.dtype = opts.dtype ?? DEFAULT_DTYPE;
    this.dims = opts.dims ?? DEFAULT_DIMS;
  }
  async load() {
    if (this.pipeline)
      return;
    if (this.loading)
      return this.loading;
    this.loading = (async () => {
      const mod = await _importTransformers();
      mod.env.allowLocalModels = false;
      mod.env.useFSCache = true;
      this.pipeline = await mod.pipeline("feature-extraction", this.repo, { dtype: this.dtype });
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
    }
  }
  addPrefix(text, kind) {
    return (kind === "query" ? QUERY_PREFIX : DOC_PREFIX) + text;
  }
  async embed(text, kind = "document") {
    await this.load();
    if (!this.pipeline)
      throw new Error("embedder not loaded");
    const out = await this.pipeline(this.addPrefix(text, kind), { pooling: "mean", normalize: true });
    const full = Array.from(out.data);
    return this.truncate(full);
  }
  async embedBatch(texts, kind = "document") {
    if (texts.length === 0)
      return [];
    await this.load();
    if (!this.pipeline)
      throw new Error("embedder not loaded");
    const prefixed = texts.map((t) => this.addPrefix(t, kind));
    const out = await this.pipeline(prefixed, { pooling: "mean", normalize: true });
    const flat = Array.from(out.data);
    const total = flat.length;
    const full = total / texts.length;
    const batches = [];
    for (let i = 0; i < texts.length; i++) {
      batches.push(this.truncate(flat.slice(i * full, (i + 1) * full)));
    }
    return batches;
  }
  truncate(vec) {
    if (this.dims >= vec.length)
      return vec;
    const head = vec.slice(0, this.dims);
    let norm = 0;
    for (const v of head)
      norm += v * v;
    norm = Math.sqrt(norm);
    if (norm === 0)
      return head;
    for (let i = 0; i < head.length; i++)
      head[i] /= norm;
    return head;
  }
};

// dist/src/utils/debug.js
import { appendFileSync, mkdirSync as mkdirSync2 } from "node:fs";
import { dirname, join as join3 } from "node:path";
import { homedir as homedir3 } from "node:os";
var LOG = join3(homedir3(), ".deeplake", "hook-debug.log");
function isDebug() {
  return process.env.HIVEMIND_DEBUG === "1";
}
function log(tag, msg) {
  if (!isDebug())
    return;
  try {
    mkdirSync2(dirname(LOG), { recursive: true });
    appendFileSync(LOG, `${(/* @__PURE__ */ new Date()).toISOString()} [${tag}] ${msg}
`);
  } catch {
  }
}

// dist/src/utils/direct-run.js
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
function isDirectRun(metaUrl) {
  const entry = process.argv[1];
  if (!entry)
    return false;
  try {
    return resolve(fileURLToPath(metaUrl)) === resolve(entry);
  } catch {
    return false;
  }
}

// dist/src/embeddings/daemon.js
var log2 = (m) => log("embed-daemon", m);
function writePidFileNoFollow(pidPath, pid) {
  try {
    if (lstatSync2(pidPath).isSymbolicLink())
      unlinkSync(pidPath);
  } catch {
  }
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync2(pidPath, flags, 384);
  try {
    writeSync2(fd, String(pid));
  } finally {
    closeSync2(fd);
  }
}
var EmbedDaemon = class {
  server = null;
  embedder;
  socketPath;
  pidPath;
  idleTimeoutMs;
  idleTimer = null;
  daemonPath;
  socketDir;
  constructor(opts = {}) {
    const uid = embedUserId();
    const dir = opts.socketDir ?? defaultSocketDir();
    this.socketDir = dir;
    this.socketPath = socketPathFor(uid, dir);
    this.pidPath = pidPathFor(uid, dir);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.embedder = new NomicEmbedder({ repo: opts.repo, dtype: opts.dtype, dims: opts.dims });
    this.daemonPath = opts.daemonPath ?? process.argv[1] ?? "";
  }
  async start() {
    if (!ensurePrivateRunDir(this.socketDir) || !socketUsable(this.socketPath, this.socketDir)) {
      throw new Error(`refusing to listen: ${this.socketDir} is not a private directory owned by this user`);
    }
    writePidFileNoFollow(this.pidPath, process.pid);
    if (!isPipePath(this.socketPath) && existsSync2(this.socketPath)) {
      try {
        unlinkSync(this.socketPath);
      } catch {
      }
    }
    this.embedder.load().then(() => log2("model ready")).catch((e) => log2(`load err: ${e.message}`));
    this.server = createServer((sock) => this.handleConnection(sock));
    await new Promise((resolve2, reject) => {
      this.server.once("error", reject);
      const prevUmask = process.umask(127);
      this.server.listen(this.socketPath, () => {
        process.umask(prevUmask);
        if (!isPipePath(this.socketPath)) {
          try {
            chmodSync(this.socketPath, 384);
          } catch {
          }
        }
        log2(`listening on ${this.socketPath}`);
        resolve2();
      });
    });
    this.resetIdleTimer();
    process.on("SIGINT", () => this.shutdown());
    process.on("SIGTERM", () => this.shutdown());
  }
  resetIdleTimer() {
    if (this.idleTimer)
      clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      log2(`idle timeout ${this.idleTimeoutMs}ms reached, shutting down`);
      this.shutdown();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }
  shutdown() {
    try {
      this.server?.close();
    } catch {
    }
    try {
      if (!isPipePath(this.socketPath) && existsSync2(this.socketPath))
        unlinkSync(this.socketPath);
    } catch {
    }
    try {
      if (existsSync2(this.pidPath))
        unlinkSync(this.pidPath);
    } catch {
    }
    process.exit(0);
  }
  handleConnection(sock) {
    let buf = "";
    sock.setEncoding("utf-8");
    sock.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.length === 0)
          continue;
        this.handleLine(sock, line);
      }
    });
    sock.on("error", () => {
    });
  }
  async handleLine(sock, line) {
    this.resetIdleTimer();
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      sock.write(JSON.stringify({ id: "unknown", error: "parse error" }) + "\n");
      return;
    }
    try {
      const resp = await this.dispatch(req);
      sock.write(JSON.stringify(resp) + "\n");
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      const resp = { id: req.id, error: err };
      sock.write(JSON.stringify(resp) + "\n");
    }
  }
  // One embed at a time; queries jump queued documents so recall never waits
  // behind a backlog of capture embeds (recall's hook timeout is 2 s).
  embedQueue = [];
  embedBusy = false;
  scheduleEmbed(text, kind) {
    return new Promise((resolve2, reject) => {
      const job = { text, kind, resolve: resolve2, reject };
      if (kind === "query")
        this.embedQueue.unshift(job);
      else
        this.embedQueue.push(job);
      void this.drainEmbeds();
    });
  }
  async drainEmbeds() {
    if (this.embedBusy)
      return;
    this.embedBusy = true;
    while (this.embedQueue.length > 0) {
      const job = this.embedQueue.shift();
      try {
        job.resolve(await this.embedder.embed(job.text, job.kind));
      } catch (e) {
        job.reject(e);
      }
    }
    this.embedBusy = false;
  }
  async dispatch(req) {
    if (req.op === "hello") {
      const h = req;
      return {
        id: h.id,
        daemonPath: this.daemonPath,
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION
      };
    }
    if (req.op === "ping") {
      const p = req;
      return { id: p.id, ready: true, model: this.embedder.repo, dims: this.embedder.dims };
    }
    if (req.op === "embed") {
      const e = req;
      const vec = await this.scheduleEmbed(e.text, e.kind);
      return { id: e.id, embedding: vec };
    }
    return { id: req.id, error: "unknown op" };
  }
};
var invokedDirectly = isDirectRun(import.meta.url) || import.meta.url === `file://${process.argv[1]}` || process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "");
if (invokedDirectly) {
  const dims = process.env.HIVEMIND_EMBED_DIMS ? Number(process.env.HIVEMIND_EMBED_DIMS) : void 0;
  const idleTimeoutMs = process.env.HIVEMIND_EMBED_IDLE_MS ? Number(process.env.HIVEMIND_EMBED_IDLE_MS) : void 0;
  const d = new EmbedDaemon({ dims, idleTimeoutMs });
  d.start().catch((e) => {
    log2(`fatal: ${e.message}`);
    process.exit(1);
  });
}
export {
  EmbedDaemon,
  writePidFileNoFollow
};
