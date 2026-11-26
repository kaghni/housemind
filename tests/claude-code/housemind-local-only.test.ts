import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";

/**
 * Housemind stores memory in a local server. An install whose config resolves
 * to any other host (the Activeloop cloud from an old credentials.json, a
 * stray HIVEMIND_API_URL) must send nothing unless HOUSEMIND_ALLOW_REMOTE=1.
 */

import { DEFAULT_API_URL, apiUrlAllowed, isLocalApiUrl } from "../../src/utils/api-url.js";

describe("api-url", () => {
  it("defaults to the local server", () => {
    expect(DEFAULT_API_URL).toBe("http://127.0.0.1:8787");
    expect(isLocalApiUrl(DEFAULT_API_URL)).toBe(true);
  });

  it("treats only loopback hosts as local", () => {
    for (const u of ["http://127.0.0.1:8787", "http://localhost:1", "http://[::1]:8787"]) {
      expect(isLocalApiUrl(u), u).toBe(true);
    }
    for (const u of ["https://api.deeplake.ai", "http://127.0.0.1.evil.example", "http://localhost.:1",
      "http://10.0.0.1", "not a url", ""]) {
      expect(isLocalApiUrl(u), u).toBe(false);
    }
  });

  it("allows a remote host only with HOUSEMIND_ALLOW_REMOTE=1", () => {
    expect(apiUrlAllowed("https://api.deeplake.ai", {})).toBe(false);
    expect(apiUrlAllowed("https://api.deeplake.ai", { HOUSEMIND_ALLOW_REMOTE: "true" })).toBe(false);
    expect(apiUrlAllowed("https://api.deeplake.ai", { HOUSEMIND_ALLOW_REMOTE: "1" })).toBe(true);
  });
});

describe("loadConfig local-only guard", () => {
  let home: string;
  const saved = { ...process.env };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "housemind-cfg-"));
    mkdirSync(join(home, ".deeplake"), { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.HIVEMIND_API_URL;
    delete process.env.HIVEMIND_TOKEN;
    delete process.env.HIVEMIND_ORG_ID;
    delete process.env.HOUSEMIND_ALLOW_REMOTE;
  });

  afterEach(() => {
    // Restore key by key: replacing process.env with a plain object detaches
    // it from the real environment, which os.homedir() reads.
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    for (const [k, v] of Object.entries(saved)) process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function writeCreds(extra: Record<string, unknown>): void {
    writeFileSync(join(home, ".deeplake", "credentials.json"),
      JSON.stringify({ token: "t", orgId: "o", ...extra }));
  }

  async function load() {
    vi.resetModules();
    const { loadConfig } = await import("../../src/config.js");
    return loadConfig();
  }

  it("uses the local server when credentials carry no apiUrl", async () => {
    writeCreds({});
    expect((await load())?.apiUrl).toBe("http://127.0.0.1:8787");
  });

  it("refuses a cloud apiUrl with one stderr line", async () => {
    writeCreds({ apiUrl: "https://api.deeplake.ai" });
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await load()).toBeNull();
    const lines = err.mock.calls.map(c => String(c[0])).filter(l => l.includes("[housemind]"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("api.deeplake.ai");
    expect(lines[0]).toContain("HOUSEMIND_ALLOW_REMOTE=1");
  });

  it("refuses a remote HIVEMIND_API_URL even over a local credentials file", async () => {
    writeCreds({ apiUrl: "http://127.0.0.1:8787" });
    process.env.HIVEMIND_API_URL = "https://api.deeplake.ai";
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(await load()).toBeNull();
  });

  it("allows the cloud apiUrl with HOUSEMIND_ALLOW_REMOTE=1", async () => {
    writeCreds({ apiUrl: "https://api.deeplake.ai" });
    process.env.HOUSEMIND_ALLOW_REMOTE = "1";
    expect((await load())?.apiUrl).toBe("https://api.deeplake.ai");
  });
});

// The real built hook in a child process, against a recording HTTP server on
// loopback. `localhost.` (trailing dot) reaches that server but is not on the
// local-host list, so it stands in for a remote API without any network.
const captureBundle = resolve(process.cwd(), "harnesses", "claude-code", "bundle", "capture.js");

describe.skipIf(!existsSync(captureBundle))("built capture.js local-only guard", () => {
  let server: Server;
  let port: number;
  let requests: string[];
  let home: string;

  beforeEach(async () => {
    requests = [];
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      req.resume();
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ columns: [], rows: [], row_count: 0, tables: [] }));
      });
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
    home = mkdtempSync(join(tmpdir(), "housemind-capture-"));
    mkdirSync(join(home, ".deeplake"), { recursive: true });
    writeFileSync(join(home, ".deeplake", "credentials.json"),
      JSON.stringify({ token: "t", orgId: "o", apiUrl: `http://localhost.:${port}` }));
  });

  afterEach(async () => {
    await new Promise<void>(r => server.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  });

  function runCapture(extraEnv: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home,
      HIVEMIND_EMBEDDINGS: "false", ...extraEnv };
    delete env.HIVEMIND_API_URL;
    delete env.HOUSEMIND_ALLOW_REMOTE;
    Object.assign(env, extraEnv);
    return new Promise((done) => {
      const child = execFile("node", [captureBundle], { env, timeout: 20_000 }, (err, _out, stderr) => {
        done({ code: err ? (err as any).code ?? 1 : 0, stderr });
      });
      child.stdin!.end(JSON.stringify({
        session_id: "s1", cwd: home, hook_event_name: "UserPromptSubmit", prompt: "secret transcript",
      }));
    });
  }

  it("sends nothing to a non-local host", async () => {
    const { stderr } = await runCapture({});
    expect(requests).toEqual([]);
    expect(stderr).toContain("[housemind] not sending memory");
  });

  it("sends the capture when HOUSEMIND_ALLOW_REMOTE=1", async () => {
    await runCapture({ HOUSEMIND_ALLOW_REMOTE: "1" });
    expect(requests.some(r => r.startsWith("POST /workspaces/default/tables/query"))).toBe(true);
  });
});
