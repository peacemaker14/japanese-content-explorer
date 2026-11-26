import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { DailyConfig } from "./daily-config";
import { createPythonAdapter, superviseDailyWorker } from "./daily-process";

const tsxLoader = import.meta.resolve("tsx");
const dailyEntrypoint = fileURLToPath(new URL("../../scripts/daily.ts", import.meta.url));
const selectedEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: os.homedir() };
// These are real subprocess/process-group integration tests. Child keepalive loops,
// watchdogs and the single hard-clock test intentionally use the platform clock.

async function fixture(work: (root: string, config: DailyConfig) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "yorimichi-process-"));
  const config: DailyConfig = {
    repo: root, configFile: path.join(root, "daily.env"), databaseEnv: path.join(root, "db.env"),
    databaseUrl: "postgresql://owner:private@example.invalid/test", youtubeApiKey: "selected",
    siteUrl: "https://example.invalid", python: path.join(root, "python.mjs"),
    outputDir: path.join(root, "output"), environment: "test", childEnv: selectedEnv,
  };
  try {
    await mkdir(path.join(root, "scripts"));
    await work(root, config);
  } finally { await rm(root, { recursive: true, force: true }); }
}
async function interpreter(config: DailyConfig, code: string) {
  await writeFile(config.python, `#!/usr/bin/env node\n${code}\n`, { mode: 0o700 });
}
async function waitForFile(file: string) {
  const result = Promise.withResolvers<string>();
  const check = async () => {
    try {
      const contents = await readFile(file, "utf8");
      if (contents) result.resolve(contents);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.reject(error);
    }
  };
  const watcher = watch(path.dirname(file), { signal: AbortSignal.timeout(5_000) }, () => { void check(); });
  watcher.once("error", result.reject);
  watcher.once("close", () => result.reject(new Error("Fixture did not become ready")));
  void check();
  try { return await result.promise; }
  finally { watcher.close(); }
}
async function command(args: string[], env: NodeJS.ProcessEnv) {
  const result = Promise.withResolvers<{ code: number | null; stdout: string }>();
  const child = spawn(process.execPath, ["--import", tsxLoader, dailyEntrypoint, ...args], {
    env, stdio: ["ignore", "pipe", "ignore"],
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), 8_000);
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.once("error", result.reject);
  child.once("close", (code) => { clearTimeout(timer); result.resolve({ code, stdout }); });
  return result.promise;
}

describe("bounded Python process adapter", () => {
  it("does not expose caller-only secrets or child diagnostics", async () => {
    await fixture(async (_root, config) => {
      vi.stubEnv("DAILY_PROCESS_CALLER_SECRET", "must-not-inherit");
      try {
        await interpreter(config, `process.stderr.write('private diagnostics');
process.stdout.write(JSON.stringify({ leaked: process.env.DAILY_PROCESS_CALLER_SECRET ?? null }));`);
        const outcome = await createPythonAdapter(config).invoke(["--check"], 60_000);
        expect(outcome).toEqual({ code: 0, errorCode: null, data: { leaked: null } });
      } finally { vi.unstubAllEnvs(); }
    });
  });
  it("preserves structured locked output and nonzero Python exits", async () => {
    await fixture(async (_root, config) => {
      await interpreter(config, `console.log(JSON.stringify({status:'locked'})); process.exitCode=6;`);
      await expect(createPythonAdapter(config).invoke(["--inspect"], 60_000))
        .resolves.toEqual({ code: 6, data: { status: "locked" }, errorCode: null });
    });
  });
  it("never interprets startup errors or mixed stdout as successful empty work", async () => {
    await fixture(async (root, config) => {
      const absent = createPythonAdapter({ ...config, python: path.join(root, "absent") });
      await expect(absent.invoke(["--check"], 60_000)).resolves.toEqual({
        code: null, data: null, errorCode: "python_start_failed",
      });
      await interpreter(config, `console.log('private progress'); console.log('{}');`);
      const invalid = await createPythonAdapter(config).invoke(["--check"], 60_000);
      expect(invalid).toEqual({ code: 0, data: null, errorCode: "python_invalid_json" });
    });
  });
  it("bounds stdout and stops later starts after fatal output", async () => {
    await fixture(async (_root, config) => {
      await interpreter(config, `process.stdout.write('x'.repeat(1024*1024+1)); setInterval(()=>{},1000);`);
      const fatal = vi.fn();
      const adapter = createPythonAdapter(config, fatal);
      expect((await adapter.invoke(["--inspect"], 60_000)).errorCode).toBe("python_output_limit");
      expect(fatal).toHaveBeenCalledExactlyOnceWith("python_output_limit");
      await expect(adapter.invoke(["--check"], 60_000)).resolves.toEqual({
        code: null, data: null, errorCode: "python_output_limit",
      });
    });
  });
  it("includes cleanup in the timeout and prevents subsequent ASR starts", async () => {
    await fixture(async (_root, config) => {
      await interpreter(config, `setInterval(()=>{},1000);`);
      const fatal = vi.fn();
      const adapter = createPythonAdapter(config, fatal);
      expect((await adapter.invoke(["--only", "aaaaaaaaaaa"], 200)).errorCode).toBe("python_timeout");
      expect(fatal).toHaveBeenCalledExactlyOnceWith("python_timeout");
      expect((await adapter.invoke(["--check"], 60_000)).errorCode).toBe("python_timeout");
    });
  });
  it("aborts without reporting null or malformed stdout as zero success", async () => {
    await fixture(async (_root, config) => {
      await interpreter(config, `setInterval(()=>{},1000);`);
      const signal = new AbortController();
      const running = createPythonAdapter(config).invoke(["--inspect"], 60_000, signal.signal);
      signal.abort();
      expect(await running).toMatchObject({ data: null, errorCode: "interrupted" });
    });
  });
  it("refuses output override and overlapping children", async () => {
    await fixture(async (_root, config) => {
      await interpreter(config, `console.log('{}');`);
      const adapter = createPythonAdapter(config);
      expect((await adapter.invoke(["--output", "/elsewhere"], 60_000)).errorCode).toBe("python_invalid_arguments");
      const first = adapter.invoke(["--inspect"], 60_000);
      expect((await adapter.invoke(["--inspect"], 60_000)).errorCode).toBe("python_already_running");
      expect(await first).toEqual({ code: 0, data: {}, errorCode: null });
    });
  });
});

describe("isolated foreground worker supervisor", () => {
  it("relays only its IPC result, never child stdout or stderr", async () => {
    await fixture(async (root) => {
      const entrypoint = path.join(root, "worker.ts");
      await writeFile(entrypoint, `process.on('message', (message) => {
  if (message.type !== 'start') return;
  console.log('private stdout'); console.error('private stderr');
  process.send({type:'result',exitCode:0,output:{newVideoCount:2}},()=>process.exit(0));
});`);
      const result = await superviseDailyWorker({ repo: root, entrypoint, tsxLoader, args: ["--check"],
        limitMs: 60_000, loadEnvironment: async () => selectedEnv });
      expect(result).toEqual({ exitCode: 0, errorCode: null, output: { newVideoCount: 2 } });
      expect(() => process.kill(process.pid, 0)).not.toThrow();
    });
  });
  it("terminates descendants even when a successful leader already exited", async () => {
    await fixture(async (root) => {
      const marker = path.join(root, "descendant-stopped");
      const entrypoint = path.join(root, "worker.ts");
      const descendant = `const fs=require('node:fs');
process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(marker)},'stopped');process.exit(0)});
setInterval(()=>{},1000);process.send({ready:true});`;
      await writeFile(entrypoint, `import {spawn} from 'node:child_process';
process.on('message',(message)=>{
  if(message.type!=='start')return;
  const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});
  child.once('message',()=>process.send({type:'result',exitCode:0,output:{ok:true}},()=>process.exit(0)));
});`);
      const result = await superviseDailyWorker({ repo: root, entrypoint, tsxLoader, args: [],
        limitMs: 60_000, loadEnvironment: async () => selectedEnv });
      expect(result).toEqual({ exitCode: 0, output: { ok: true }, errorCode: null });
      expect(await readFile(marker, "utf8")).toBe("stopped");
    });
  });
  it("propagates cancellation only to its owned group", async () => {
    await fixture(async (root) => {
      const ready = path.join(root, "ready");
      const stopped = path.join(root, "stopped");
      const entrypoint = path.join(root, "worker.ts");
      await writeFile(entrypoint, `import {writeFileSync} from 'node:fs';
process.on('message',(message)=>{
  if(message.type!=='start')return;
  process.on('SIGTERM',()=>{writeFileSync(${JSON.stringify(stopped)},'stopped');process.exit(0)});
  writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);
});`);
      const controller = new AbortController();
      const running = superviseDailyWorker({ repo: root, entrypoint, tsxLoader, args: [],
        limitMs: 60_000, loadEnvironment: async () => selectedEnv, signal: controller.signal });
      await waitForFile(ready);
      controller.abort();
      expect(await running).toMatchObject({ exitCode: 130, errorCode: "interrupted" });
      expect(await readFile(stopped, "utf8")).toBe("stopped");
      expect(() => process.kill(process.pid, 0)).not.toThrow();
    });
  });
  it("force-kills a SIGTERM-resistant worker and its descendants after cleanup grace", async () => {
    await fixture(async (root) => {
      const ready = path.join(root, "ready");
      const entrypoint = path.join(root, "worker.ts");
      const descendant = `process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.send({ready:true});`;
      await writeFile(entrypoint, `import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
process.on('SIGTERM',()=>{});
process.on('message',(message)=>{
  if(message.type!=='start')return;
  const child=spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:['ignore','ignore','ignore','ipc']});
  child.once('message',()=>writeFileSync(${JSON.stringify(ready)},String(process.pid)));
});`);
      const controller = new AbortController();
      const running = superviseDailyWorker({ repo: root, entrypoint, tsxLoader, args: [],
        limitMs: 60_000, loadEnvironment: async () => selectedEnv, signal: controller.signal });
      const groupId = Number(await waitForFile(ready));
      try {
        // Only grace timers are virtualized; real IPC readiness precedes the abort.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
        controller.abort();
        vi.advanceTimersByTime(30_000);
      } finally { vi.useRealTimers(); }
      try {
        expect(await running).toMatchObject({ exitCode: 130, errorCode: "interrupted" });
        expect(() => process.kill(-groupId, 0)).toThrow();
        expect(() => process.kill(process.pid, 0)).not.toThrow();
      } finally {
        try { process.kill(-groupId, "SIGKILL"); } catch { /* Already reaped. */ }
      }
    });
  });
  it("starts the hard clock before asynchronous configuration preflight", async () => {
    await fixture(async (root) => {
      const environment = Promise.withResolvers<NodeJS.ProcessEnv>();
      const result = await superviseDailyWorker({ repo: root, entrypoint: path.join(root, "never-start.ts"),
        tsxLoader, args: [], limitMs: 100, loadEnvironment: () => environment.promise });
      environment.resolve(selectedEnv);
      expect(result).toEqual({ exitCode: 124, output: null, errorCode: "worker_timeout" });
    });
  });
  it("honestly reports hard-clock termination without a successful worker report", async () => {
    await fixture(async (root) => {
      const entrypoint = path.join(root, "worker.ts");
      await writeFile(entrypoint, `process.on('message',()=>{});setInterval(()=>{},1000);`);
      const result = await superviseDailyWorker({ repo: root, entrypoint, tsxLoader, args: [],
        limitMs: 31_000, loadEnvironment: async () => selectedEnv });
      expect(result).toMatchObject({ exitCode: 124, output: null, errorCode: "worker_timeout" });
    });
  });
  it("sanitizes configuration exceptions instead of exposing credentials", async () => {
    await fixture(async (root) => {
      const result = await superviseDailyWorker({ repo: root, entrypoint: path.join(root, "unused.ts"),
        tsxLoader, args: [], limitMs: 60_000,
        loadEnvironment: async () => { throw new Error("postgresql://owner:private@example.invalid"); } });
      expect(result).toEqual({ exitCode: 1, output: null, errorCode: "daily_configuration_unavailable" });
    });
  });
});

describe("daily CLI process boundaries", () => {
  it("refuses a directly invoked internal worker before configuration or DB access", async () => {
    const result = await command(["--internal-worker", "--check"], selectedEnv);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ mode: "check", ok: false, errorCode: "worker_ipc_required" });
  });
  it("runs quarantine helper without DB connectivity or daily accounting", async () => {
    await fixture(async (root, config) => {
      await interpreter(config, `const id=process.argv[process.argv.indexOf('--only')+1];
console.log(JSON.stringify({mode:'quarantine',videoId:id,status:'missing',moved:[],missing:[id+'.json',id+'.vtt']}));`);
      await writeFile(config.configFile, `DAILY_DATABASE_ENV=${config.databaseEnv}\nDAILY_WHISPER_PYTHON=${config.python}\nDAILY_OUTPUT_DIR=${config.outputDir}\nDAILY_ENVIRONMENT=test\n`, { mode: 0o600 });
      await writeFile(config.databaseEnv, `DATABASE_URL=${config.databaseUrl}\nYOUTUBE_API_KEY=selected\nSITE_URL=${config.siteUrl}\n`, { mode: 0o600 });
      const manifest = path.join(root, "manifest.json");
      await writeFile(manifest, JSON.stringify([{ youtubeId: "aaaaaaaaaaa", status: "candidate" }]), { mode: 0o600 });
      const result = await command(["--asr-helper", "quarantine-invalid", "--manifest", manifest,
        "--only", "aaaaaaaaaaa"], { ...selectedEnv, DAILY_CONFIG_FILE: config.configFile });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ mode: "quarantine", videoId: "aaaaaaaaaaa", status: "missing",
        moved: [], missing: ["aaaaaaaaaaa.json", "aaaaaaaaaaa.vtt"] });
    });
  });
});
