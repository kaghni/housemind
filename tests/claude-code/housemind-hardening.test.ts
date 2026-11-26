import { describe, it, expect, vi, afterEach } from "vitest";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/embeddings/nomic.js", () => ({
  NomicEmbedder: class { repo = "m"; dims = 3; async load() {} async embed() { return [0]; } },
}));

import { defaultSocketDir, ensurePrivateRunDir, pidPathFor, socketPathFor } from "../../src/embeddings/protocol.js";
import { writePidFileNoFollow } from "../../src/embeddings/daemon.js";
import { buildClaudeInvocation, permissionRulePath, scopedClaudeFlags } from "../../src/hooks/wiki-worker-spawn.js";

describe("embed daemon run dir", () => {
  let root: string;
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("defaults to a per-user dir, not /tmp", () => {
    expect(defaultSocketDir()).toBe(join(homedir(), ".hivemind", "run"));
    expect(socketPathFor(501)).toBe(join(homedir(), ".hivemind", "run") + "/hivemind-embed-501.sock");
    expect(pidPathFor(501).startsWith("/tmp/")).toBe(false);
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
