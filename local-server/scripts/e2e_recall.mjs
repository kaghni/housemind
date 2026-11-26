// End-to-end proof that capture and automatic semantic recall work against
// the local server, using the plugin's built hooks as Claude Code runs them.
//
//   node local-server/scripts/e2e_recall.mjs <plugin-dir> [api-url]
//
// <plugin-dir> is harnesses/claude-code (the directory holding bundle/).
// Run it with HOME (and USERPROFILE on Windows) pointing at a throwaway home
// that already has: ~/.deeplake/credentials.json from configure_plugin.py,
// and the embedding runtime from install_embed_deps.py. It never needs
// Claude: the wiki summariser is replaced by seeding one summary row whose
// vector comes from the plugin's real embed daemon.
//
// Steps, each asserted:
//   1. session-start.js creates the tables.
//   2. capture.js stores a prompt from a fake session (and starts the daemon).
//   3. the daemon answers on its socket (Unix socket, or named pipe on Windows).
//   4. a summary row embedded by that daemon is stored.
//   5. recall.js, given a related prompt, injects that summary as context.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";

const pluginDir = resolve(process.argv[2] ?? "harnesses/claude-code");
const creds = JSON.parse(readFileSync(join(homedir(), ".deeplake", "credentials.json"), "utf-8"));
const apiUrl = process.argv[3] ?? creds.apiUrl;
const ws = creds.workspaceId ?? "default";
const user = creds.userName || userInfo().username;
const marker = "HM-E2E-7c41";

// The daemon this run started must not outlive it.
function stopDaemon() {
  const id = process.platform === "win32"
    ? ((userInfo().username || "").replace(/[^A-Za-z0-9_.-]/g, "_") || "default")
    : String(process.getuid());
  try {
    const pid = Number(readFileSync(join(runDir(), `hivemind-embed-${id}.pid`), "utf-8").trim());
    if (pid > 0) process.kill(pid, "SIGTERM");
  } catch { /* not running */ }
}

function fail(msg) {
  console.error(`FAIL: ${msg}`);
  stopDaemon();
  process.exit(1);
}
function step(msg) {
  console.log(`ok: ${msg}`);
}

async function sql(query) {
  const r = await fetch(`${apiUrl}/workspaces/${ws}/tables/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = await r.json();
  if (!r.ok) fail(`SQL failed (${r.status}): ${body.error} :: ${query.slice(0, 200)}`);
  return (body.rows ?? []).map((row) => Object.fromEntries(body.columns.map((c, i) => [c, row[i]])));
}

function hook(name, input, extraEnv = {}) {
  const r = spawnSync(process.execPath, [join(pluginDir, "bundle", name)], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir, HIVEMIND_API_URL: apiUrl, ...extraEnv },
  });
  if (r.error) fail(`${name}: ${r.error.message}`);
  return r;
}

// Same rules as src/embeddings/protocol.ts defaultSocketDir()/socketPathFor():
// ~/.hivemind/run, or (home too long for a Unix socket) the mkdtemp dir the
// plugin recorded in ~/.hivemind/run-dir; on Windows a named pipe carrying the
// random secret the plugin keeps in <run dir>/pipe-secret.
function runDir() {
  const preferred = join(homedir(), ".hivemind", "run");
  if (process.platform !== "win32"
    && Buffer.byteLength(join(preferred, `hivemind-embed-${process.getuid()}.sock`)) > 100) {
    try { return readFileSync(join(homedir(), ".hivemind", "run-dir"), "utf-8").trim(); } catch { return preferred; }
  }
  return preferred;
}

function daemonSocket() {
  const dir = runDir();
  if (process.platform === "win32") {
    const id = (userInfo().username || "").replace(/[^A-Za-z0-9_.-]/g, "_") || "default";
    let secret = "unavailable";
    try { secret = readFileSync(join(dir, "pipe-secret"), "utf-8").trim(); } catch { /* not created yet */ }
    return `\\\\.\\pipe\\hivemind-embed-${id}-${secret}`;
  }
  return `${dir}/hivemind-embed-${process.getuid()}.sock`;
}

function ask(socketPath, req, timeoutMs) {
  return new Promise((res, rej) => {
    const s = connect(socketPath);
    let buf = "";
    const t = setTimeout(() => { s.destroy(); rej(new Error("timeout")); }, timeoutMs);
    s.setEncoding("utf-8");
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(t);
      s.end();
      try { res(JSON.parse(buf.slice(0, nl))); } catch (e) { rej(e); }
    });
    s.on("error", (e) => { clearTimeout(t); rej(e); });
  });
}

const session = `e2e-${Date.now()}`;
const cwd = join(homedir(), "demo-proj");

// 1
hook("session-start.js", { session_id: session, cwd, hook_event_name: "SessionStart", source: "startup" });
const tables = (await sql("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()"))
  .map((r) => r.table_name);
if (!tables.includes("memory") || !tables.includes("sessions")) fail(`tables missing: ${tables.join(",")}`);
step(`session-start created tables (${tables.join(", ")})`);

// 2
hook("capture.js", {
  session_id: session, cwd, hook_event_name: "UserPromptSubmit",
  prompt: `We chose PostgreSQL over Redis for the demo cache because we already run it. ${marker}`,
});
const captured = await sql(`SELECT count(*) AS n FROM "sessions" WHERE path LIKE '%${session}%'`);
if (Number(captured[0].n) < 1) fail("capture stored no row");
step(`capture stored ${captured[0].n} row(s)`);

// 3: capture spawned the daemon; the first model load downloads it.
let sock = daemonSocket();
let vec = null;
const deadline = Date.now() + 300_000;
const summary = `# Session ${session}\n\n## What Happened\nThe team chose PostgreSQL over Redis as the cache backend for the demo project, because PostgreSQL already runs there. ${marker}\n`;
while (Date.now() < deadline) {
  sock = daemonSocket();
  try {
    const r = await ask(sock, { op: "embed", id: "1", kind: "document", text: summary }, 60_000);
    if (r.embedding?.length) { vec = r.embedding; break; }
  } catch { /* not up yet */ }
  // Nudge: a capture with no daemon spawns one.
  hook("capture.js", { session_id: session, cwd, hook_event_name: "Stop", last_assistant_message: "noted" });
  await new Promise((r) => setTimeout(r, 3000));
}
if (!vec) fail(`embed daemon never answered on ${sock}`);
step(`embed daemon answered on ${sock} (${vec.length} dims)`);

// 4
const now = new Date().toISOString();
const path = `/summaries/${user}/seed-${session}.md`;
const esc = (s) => s.replace(/'/g, "''");
await sql(
  `INSERT INTO "memory" (id, path, filename, summary, summary_embedding, author, project, description, creation_date, last_update_date) ` +
  `VALUES ('seed-${session}', '${esc(path)}', 'seed-${session}.md', '${esc(summary)}', ARRAY[${vec.join(",")}]::float4[], ` +
  `'${esc(user)}', 'demo-proj', 'cache backend decision', '${now}', '${now}')`,
);
step(`seeded summary ${path}`);

// 5: the daemon is warm now, as it is mid-session.
const r = hook("recall.js", {
  session_id: `${session}-later`, cwd, hook_event_name: "UserPromptSubmit",
  prompt: "Which cache backend did we choose for the demo project, PostgreSQL or Redis, and why?",
});
let out;
try { out = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { fail(`recall printed no JSON: ${JSON.stringify(r.stdout)} ${r.stderr}`); }
const ctx = out?.hookSpecificOutput?.additionalContext ?? "";
// The injected block points at the seeded summary (its excerpt is the row's
// description), so the seed's path is the proof it was this row that matched.
if (!ctx.includes(`seed-${session}.md`)) fail(`recall injected nothing relevant: ${JSON.stringify(out)}`);
step(`recall injected context (${ctx.length} chars)`);
console.log("PASS");
stopDaemon();
process.exit(0);
