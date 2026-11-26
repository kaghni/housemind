import { describe, it, expect, vi, afterEach } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/embeddings/nomic.js", () => ({
  NomicEmbedder: class { repo = "m"; dims = 3; async load() {} async embed() { return [0]; } },
}));

import { defaultSocketDir, embedUserId, ensurePrivateRunDir, isPipePath, isPrivateRunDir, pidPathFor, pipeSecret, socketMayExist, socketPathFor, socketUsable } from "../../src/embeddings/protocol.js";
import { EmbedClient } from "../../src/embeddings/client.js";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { sameLinkTarget } from "../../src/embeddings/self-heal.js";
import { writePidFileNoFollow } from "../../src/embeddings/daemon.js";
import { buildClaudeInvocation, permissionRulePath, scopedClaudeFlags } from "../../src/hooks/wiki-worker-spawn.js";

describe("embed daemon run dir", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it.skipIf(process.platform === "win32")("defaults to a per-user dir in the home, not /tmp", () => {
    const saved = process.env.HOME;
    process.env.HOME = "/Users/someone";
    try {
      expect(defaultSocketDir()).toBe(join(homedir(), ".hivemind", "run"));
      expect(socketPathFor(501)).toBe("/Users/someone/.hivemind/run/hivemind-embed-501.sock");
      expect(pidPathFor(501)).toBe("/Users/someone/.hivemind/run/hivemind-embed-501.pid");
    } finally {
      process.env.HOME = saved;
    }
  });

  it.skipIf(process.platform === "win32")("uses an unguessable mkdtemp dir, recorded in ~/.hivemind, when the home path is too long", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const longHome = join(root, "h".repeat(80));
    mkdirSync(longHome, { recursive: true });
    const saved = process.env.HOME;
    process.env.HOME = longHome;
    try {
      const dir = defaultSocketDir();
      expect(dir).toMatch(/^\/tmp\/hm-[A-Za-z0-9]{6}$/);
      expect(isPrivateRunDir(dir)).toBe(true);
      expect(readFileSync(join(longHome, ".hivemind", "run-dir"), "utf-8").trim()).toBe(dir);
      expect(defaultSocketDir()).toBe(dir); // the daemon and clients agree
      // A recorded dir that is no longer private is abandoned, not reused.
      chmodSync(dir, 0o755);
      const next = defaultSocketDir();
      expect(next).not.toBe(dir);
      expect(isPrivateRunDir(next)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
      rmSync(next, { recursive: true, force: true });
    } finally {
      process.env.HOME = saved;
    }
  });

  it.skipIf(process.platform === "win32")("creates the dir 0700 and refuses an existing loose one", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const fresh = join(root, "a", "run");
    expect(ensurePrivateRunDir(fresh)).toBe(true);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);

    const loose = join(root, "loose");
    mkdirSync(loose);
    chmodSync(loose, 0o755);
    expect(ensurePrivateRunDir(loose)).toBe(false);
    expect(statSync(loose).mode & 0o777).toBe(0o755); // not silently "fixed"
  });

  it.skipIf(process.platform === "win32")("refuses a run dir that is a symlink", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const real = join(root, "elsewhere");
    mkdirSync(real, { mode: 0o700 }); // private itself: only the link is wrong
    expect(isPrivateRunDir(real)).toBe(true);
    const link = join(root, "run");
    symlinkSync(real, link);
    expect(ensurePrivateRunDir(link)).toBe(false);
    expect(isPrivateRunDir(link)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("writes the pidfile without following a planted symlink", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const victim = join(root, "victim.txt");
    writeFileSync(victim, "precious");
    const pid = join(root, "hivemind-embed-1.pid");
    symlinkSync(victim, pid);

    writePidFileNoFollow(pid, 4242);

    expect(readFileSync(victim, "utf-8")).toBe("precious");
    expect(lstatSync(pid).isSymbolicLink()).toBe(false);
    expect(readFileSync(pid, "utf-8")).toBe("4242");
    expect(statSync(pid).mode & 0o777).toBe(0o600);
  });
});

describe("wiki summary claude call is scoped to its own files", () => {
  const scope = { read: ["/w/t/session.jsonl", "/w/t/summary.md"], write: "/w/t/summary.md" };

  it("never bypasses permissions and allows only Read/Write/Edit on the two files", () => {
    const flags = scopedClaudeFlags(scope);
    expect(flags).not.toContain("bypassPermissions");
    expect(flags).not.toContain("--dangerously-skip-permissions");
    const at = (f: string) => flags[flags.indexOf(f) + 1];
    expect(at("--permission-mode")).toBe("dontAsk");
    expect(at("--tools")).toBe("Read,Write,Edit");
    expect(at("--setting-sources")).toBe("");
    expect(flags).toContain("--strict-mcp-config");
    const allowed = flags.slice(flags.indexOf("--allowedTools") + 1);
    expect(allowed).toEqual(expect.arrayContaining([
      "Read(//w/t/session.jsonl)", "Read(//w/t/summary.md)", "Edit(//w/t/summary.md)",
    ]));
    expect(allowed.every(r => /^(Read|Edit)\(\/\/w\/t\/(session\.jsonl|summary\.md)\)$/.test(r))).toBe(true);
    expect(allowed).not.toContain("Edit(//w/t/session.jsonl)");
  });

  it("puts the prompt before the flags on the argv path", () => {
    const inv = buildClaudeInvocation("/usr/local/bin/claude", "PROMPT", scope);
    expect(inv.args.slice(0, 2)).toEqual(["-p", "PROMPT"]);
    expect(inv.args).not.toContain("bypassPermissions");
  });

  it("keeps upstream flags for callers that pass no scope", () => {
    expect(buildClaudeInvocation("/usr/local/bin/claude", "P").args).toContain("bypassPermissions");
  });

  it("spells Windows paths the way permission rules expect", () => {
    expect(permissionRulePath("C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\x\\summary.md"))
      .toBe("//c/Users/Jane Doe/AppData/Local/Temp/x/summary.md");
    expect(permissionRulePath("/tmp/x/summary.md")).toBe("//tmp/x/summary.md");
  });

  it("quotes empty and spaced args under the Windows shell", () => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const inv = buildClaudeInvocation("C:\\npm\\claude.cmd", "PROMPT",
        { read: ["C:\\Users\\Jane Doe\\t\\session.jsonl"], write: "C:\\Users\\Jane Doe\\t\\summary.md" });
      expect(inv.options.input).toBe("PROMPT");
      expect(inv.args).not.toContain("PROMPT");
      expect(inv.args[inv.args.indexOf("--setting-sources") + 1]).toBe('""');
      expect(inv.args).toContain('"Edit(//c/Users/Jane Doe/t/summary.md)"');
    } finally {
      Object.defineProperty(process, "platform", saved);
    }
  });
});

describe("Windows embed daemon transport", () => {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  const savedGetuid = process.getuid;
  afterEach(() => {
    Object.defineProperty(process, "platform", saved);
    (process as any).getuid = savedGetuid;
  });
  function asWindows() {
    Object.defineProperty(process, "platform", { value: "win32" });
    (process as any).getuid = undefined;
  }

  it("uses a named pipe carrying a random per-user secret", () => {
    const root = mkdtempSync(join(tmpdir(), "hm-pipe-"));
    try {
      const d1 = join(root, "run1"), d2 = join(root, "run2");
      asWindows();
      const a = socketPathFor("jane", d1);
      expect(a).toMatch(/^\\\\\.\\pipe\\hivemind-embed-jane-[0-9a-f]{32}$/);
      expect(socketPathFor("jane", d1)).toBe(a); // created once, then reused
      expect(socketPathFor("jane", d2)).not.toBe(a);
      expect(a.endsWith(readFileSync(join(d1, "pipe-secret"), "utf-8"))).toBe(true);
      expect(isPipePath(a)).toBe(true);
      expect(socketMayExist(a)).toBe(true);
      expect(socketUsable(a, d1)).toBe(true);
      // No secret (run dir unusable) means no pipe, never a guessable name.
      expect(socketUsable("\\\\.\\pipe\\hivemind-embed-jane-unavailable", d1)).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", saved);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the user without getuid or process.env", () => {
    asWindows();
    expect(embedUserId()).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(embedUserId()).not.toBe("default");
  });

  it("keeps a Unix socket file on POSIX", () => {
    expect(isPipePath(socketPathFor(501, "/x/run"))).toBe(false);
    expect(socketMayExist("/definitely/not/here.sock")).toBe(false);
  });

  it("recognises a junction's read-back target as the same directory", () => {
    asWindows();
    expect(sameLinkTarget("\\\\?\\C:\\Users\\jane\\.hivemind\\embed-deps\\node_modules\\",
      "C:\\Users\\Jane\\.hivemind\\embed-deps\\node_modules")).toBe(true);
    expect(sameLinkTarget("C:\\other\\node_modules", "C:\\Users\\jane\\node_modules")).toBe(false);
  });

  it("does not loosen POSIX link comparison", () => {
    expect(sameLinkTarget("/a/b/", "/a/b")).toBe(false);
    expect(sameLinkTarget("/a/b", "/a/b")).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("embed client refuses a squatted run dir", () => {
  it("does not connect through a dir that is not private", async () => {
    const root = mkdtempSync(join(tmpdir(), "hm-sq-"));
    const dir = join(root, "run");
    mkdirSync(dir);
    chmodSync(dir, 0o755); // as another user's pre-created dir would look to us
    let connections = 0;
    const open = new Set<import("node:net").Socket>();
    const server = createServer((s) => { connections++; open.add(s); s.destroy(); });
    const sock = socketPathFor(process.getuid!(), dir);
    await new Promise<void>((r) => server.listen(sock, () => r()));
    try {
      const v = await new EmbedClient({ socketDir: dir, autoSpawn: false, timeoutMs: 300 }).embed("x", "query");
      expect(v).toBeNull();
      expect(connections).toBe(0);
      // The same socket in a private dir is used: the guard, not the socket, refused.
      chmodSync(dir, 0o700);
      await new EmbedClient({ socketDir: dir, autoSpawn: false, timeoutMs: 300 }).embed("x", "query");
      expect(connections).toBe(1);
    } finally {
      for (const c of open) c.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never kills a PID that the daemon reports but our pidfile does not hold", async () => {
    const root = mkdtempSync(join(tmpdir(), "hm-pid-"));
    const dir = join(root, "run");
    mkdirSync(dir, { mode: 0o700 });
    const victim = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
    const uid = process.getuid!();
    writeFileSync(pidPathFor(uid, dir), "999999"); // our pidfile: some other (dead) pid
    const sock = socketPathFor(uid, dir);
    // A "daemon" whose bundle path is gone, which makes the client recycle it,
    // and which reports the victim's PID as its own.
    const open = new Set<import("node:net").Socket>();
    const server = createServer((s) => {
      open.add(s);
      s.setEncoding("utf-8");
      s.on("data", (d: string) => {
        const req = JSON.parse(d.split("\n")[0]);
        s.write(JSON.stringify({ id: req.id, daemonPath: "/gone/embed-daemon.js", pid: victim.pid, protocolVersion: 1 }) + "\n");
      });
    });
    await new Promise<void>((r) => server.listen(sock, () => r()));
    try {
      await new EmbedClient({ socketDir: dir, autoSpawn: false, timeoutMs: 500, daemonEntry: process.execPath })
        .embed("x", "query");
      await new Promise((r) => setTimeout(r, 200));
      expect(victim.exitCode).toBeNull();
      expect(victim.signalCode).toBeNull();
    } finally {
      victim.kill();
      for (const c of open) c.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
