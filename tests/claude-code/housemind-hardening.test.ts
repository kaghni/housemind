import { describe, it, expect, vi, afterEach } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/embeddings/nomic.js", () => ({
  NomicEmbedder: class { repo = "m"; dims = 3; async load() {} async embed() { return [0]; } },
}));

import { defaultSocketDir, embedUserId, ensurePrivateRunDir, isPipePath, pidPathFor, socketMayExist, socketPathFor } from "../../src/embeddings/protocol.js";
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

  it.skipIf(process.platform === "win32")("falls back to a per-user /tmp dir when the home path is too long for a socket", () => {
    const saved = process.env.HOME;
    process.env.HOME = "/Users/" + "x".repeat(90);
    try {
      expect(defaultSocketDir()).toBe(`/tmp/hivemind-run-${process.getuid!()}`);
    } finally {
      process.env.HOME = saved;
    }
    expect(Buffer.byteLength(socketPathFor(process.getuid!()))).toBeLessThanOrEqual(104);
  });

  it.skipIf(process.platform === "win32")("creates the dir 0700 and tightens a loose one", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const fresh = join(root, "a", "run");
    expect(ensurePrivateRunDir(fresh)).toBe(true);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);

    const loose = join(root, "loose");
    mkdirSync(loose, { mode: 0o777 });
    chmodSync(loose, 0o777);
    expect(ensurePrivateRunDir(loose)).toBe(true);
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === "win32")("refuses a run dir that is a symlink", () => {
    root = mkdtempSync(join(tmpdir(), "hm-run-"));
    const real = join(root, "elsewhere");
    mkdirSync(real);
    const link = join(root, "run");
    symlinkSync(real, link);
    expect(ensurePrivateRunDir(link)).toBe(false);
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

  it("uses a named pipe per user and per run dir", () => {
    asWindows();
    const a = socketPathFor("jane", "C:\\Users\\jane\\.hivemind\\run");
    const b = socketPathFor("jane", "C:\\Temp\\test-dir");
    expect(a).toMatch(/^\\\\\.\\pipe\\hivemind-embed-jane-[0-9a-f]{12}$/);
    expect(b).not.toBe(a);
    expect(socketPathFor("jane", "C:\\Users\\jane\\.hivemind\\run")).toBe(a);
    expect(isPipePath(a)).toBe(true);
    // A pipe is not a file: existence is left to the connect attempt.
    expect(socketMayExist(a)).toBe(true);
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
