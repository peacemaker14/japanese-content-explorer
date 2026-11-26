import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { DailyConfig } from "./daily-config";
import type { DailyProcess, PythonOutcome } from "./daily-types";

export const DAILY_CLEANUP_MS = 30_000;
export const DAILY_RUN_MS = 4 * 60 * 60_000;
export const DAILY_CHECK_MS = 2 * 60_000;
export const DAILY_HELPER_MS = 60_000;
const PYTHON_INFERENCE_MS = 30 * 60_000;
const MAX_STDOUT_BYTES = 1024 * 1024;

/** Python, yt-dlp and probes must inherit the worker's already-isolated group. */
export function createPythonAdapter(
  config: DailyConfig, onFatal?: (code: string) => void,
): DailyProcess {
  let stopped: string | null = null;
  let active = false;
  return {
    async invoke(args, limitMs, signal) {
      if (stopped) return { code: null, data: null, errorCode: stopped };
      if (signal?.aborted) return { code: null, data: null, errorCode: "interrupted" };
      if (active) return { code: null, data: null, errorCode: "python_already_running" };
      if (!Number.isFinite(limitMs) || limitMs <= 0 ||
          args.some((arg) => arg === "--output" || arg.startsWith("--output=")))
        return { code: null, data: null, errorCode: "python_invalid_arguments" };
      const auxiliary = args.some((arg) => ["--check", "--inspect", "--quarantine-invalid"].includes(arg));
      const budget = Math.min(limitMs, auxiliary ? DAILY_HELPER_MS : PYTHON_INFERENCE_MS);
      const started = performance.now();
      const result = Promise.withResolvers<PythonOutcome>();
      let child: ChildProcess;
      let settled = false;
      let errorCode: string | null = null;
      let bytes = 0;
      const chunks: Buffer[] = [];
      let terminateTimer: NodeJS.Timeout | undefined;
      let hardTimer: NodeJS.Timeout | undefined;
      let cleanupTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(terminateTimer);
        clearTimeout(hardTimer);
        clearTimeout(cleanupTimer);
        signal?.removeEventListener("abort", interrupted);
        let data: unknown = null;
        if (!errorCode) {
          try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
          catch { errorCode = "python_invalid_json"; }
        }
        result.resolve({ code, data, errorCode });
      };
      const terminate = (reason: string, fatal: boolean) => {
        if (settled || errorCode) return;
        errorCode = reason;
        stopped = reason;
        // Stop future starts before notifying the worker, which terminates its group.
        if (fatal) onFatal?.(reason);
        child.kill("SIGTERM");
        cleanupTimer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(null);
        }, Math.min(DAILY_CLEANUP_MS, Math.max(0, budget - (performance.now() - started))));
      };
      const interrupted = () => terminate("interrupted", false);
      active = true;
      try {
        try {
          child = spawn(config.python, [
            path.join(config.repo, "scripts/transcribe-local.py"),
            "--output", config.outputDir, ...args,
          ], { cwd: config.repo, env: config.childEnv, detached: false,
            stdio: ["ignore", "pipe", "ignore"] });
        } catch {
          errorCode = "python_start_failed";
          finish(null);
          return await result.promise;
        }
        child.stdout!.on("data", (chunk: Buffer) => {
          if (errorCode) return;
          bytes += chunk.length;
          if (bytes > MAX_STDOUT_BYTES) {
            terminate("python_output_limit", true);
            return;
          }
          chunks.push(chunk);
        });
        child.once("error", () => {
          errorCode ||= "python_start_failed";
          finish(null);
        });
        child.once("close", (code) => finish(code));
        // The supplied limit includes process startup and cleanup.
        const remaining = Math.max(0, budget - (performance.now() - started));
        terminateTimer = setTimeout(() => terminate("python_timeout", true), Math.max(0, remaining - DAILY_CLEANUP_MS));
        hardTimer = setTimeout(() => {
          terminate("python_timeout", true);
          child.kill("SIGKILL");
          finish(null);
        }, remaining);
        signal?.addEventListener("abort", interrupted, { once: true });
        if (signal?.aborted) interrupted();
        return await result.promise;
      } finally { active = false; }
    },
  };
}

export interface DailyWorkerReply {
  exitCode: number;
  output: unknown;
  /** Supervisor-owned failures take precedence over an otherwise successful reply. */
  errorCode: string | null;
}
export interface DailyWorkerLaunch {
  repo: string;
  entrypoint: string;
  /** Absolute TSX loader URL; direct loading keeps the worker the group leader. */
  tsxLoader: string;
  args: readonly string[];
  limitMs: number;
  loadEnvironment: () => Promise<NodeJS.ProcessEnv>;
  signal?: AbortSignal;
}

const errorCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/);
const workerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("result"), exitCode: z.number().int().min(0).max(255), output: z.unknown() }),
  z.object({ type: z.literal("aborting"), errorCode: errorCodeSchema }),
]);
function signalGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid || pid <= 1) return;
  try { process.kill(-pid, signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
function groupExists(pid: number | undefined) {
  if (!pid || pid <= 1) return false;
  try { process.kill(-pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** Owns only the detached worker group, including descendants left after its exit. */
export async function superviseDailyWorker(options: DailyWorkerLaunch): Promise<DailyWorkerReply> {
  const started = performance.now();
  const result = Promise.withResolvers<DailyWorkerReply>();
  let worker: ChildProcess | undefined;
  let workerExited = false;
  let reply: { exitCode: number; output: unknown } | undefined;
  let errorCode: string | null = null;
  let finished = false;
  let graceTimer: NodeJS.Timeout | undefined;
  let reapTimer: NodeJS.Timeout | undefined;
  const remaining = () => Math.max(0, options.limitMs - (performance.now() - started));
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(terminateTimer);
    clearTimeout(hardTimer);
    clearTimeout(graceTimer);
    clearInterval(reapTimer);
    options.signal?.removeEventListener("abort", interrupted);
    if (worker?.connected) worker.disconnect();
    result.resolve({ exitCode: errorCode ? (errorCode.includes("timeout") ? 124 : errorCode === "interrupted" ? 130 : 1) : reply?.exitCode ?? 1,
      output: reply?.output ?? null, errorCode });
  };
  const force = () => {
    errorCode ||= "worker_cleanup_timeout";
    signalGroup(worker?.pid, "SIGKILL");
    // The close listener reaps the leader; the hard timer bounds that wait.
    if (!worker || workerExited) finish();
  };
  const beginGrace = () => {
    if (!graceTimer) graceTimer = setTimeout(force, Math.min(DAILY_CLEANUP_MS, remaining()));
  };
  const stop = (reason: string) => {
    if (finished || errorCode) return;
    errorCode = reason;
    if (!worker) { finish(); return; }
    if (worker.connected) {
      try { worker.send({ type: "abort", errorCode }, () => {}); } catch { /* Group signal still owns cleanup. */ }
    }
    signalGroup(worker.pid, "SIGTERM");
    beginGrace();
  };
  const interrupted = () => stop("interrupted");
  const terminateTimer = setTimeout(() => stop("worker_timeout"), Math.max(0, options.limitMs - DAILY_CLEANUP_MS));
  const hardTimer = setTimeout(() => {
    errorCode ||= "worker_timeout";
    signalGroup(worker?.pid, "SIGKILL");
    finish();
  }, options.limitMs);
  options.signal?.addEventListener("abort", interrupted, { once: true });
  if (options.signal?.aborted) { interrupted(); return result.promise; }

  void options.loadEnvironment().then((env) => {
    if (finished) return;
    if (remaining() <= DAILY_CLEANUP_MS) { stop("worker_timeout"); return; }
    try {
      worker = spawn(process.execPath, ["--import", options.tsxLoader,
        options.entrypoint, "--internal-worker", ...options.args], {
        cwd: options.repo, env, detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch { stop("worker_start_failed"); return; }
    worker.on("message", (raw: unknown) => {
      const parsed = workerMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      if (parsed.data.type === "result") {
        reply = { exitCode: parsed.data.exitCode, output: parsed.data.output };
      } else stop(parsed.data.errorCode);
    });
    worker.once("error", () => stop("worker_start_failed"));
    worker.once("close", () => {
      workerExited = true;
      if (finished) return;
      if (!reply) errorCode ||= "worker_exit_without_result";
      // A successful leader is not proof that its downloader/probe also exited.
      signalGroup(worker?.pid, "SIGTERM");
      if (!groupExists(worker?.pid)) { finish(); return; }
      beginGrace();
      reapTimer = setInterval(() => { if (!groupExists(worker?.pid)) finish(); }, 50);
    });
    worker.once("spawn", () => {
      try { worker!.send({ type: "start", remainingMs: remaining() }, (error) => {
        if (error) stop("worker_ipc_failed");
      }); } catch { stop("worker_ipc_failed"); }
    });
  }).catch((error: unknown) => {
    const code = errorCodeSchema.safeParse(
      error !== null && typeof error === "object" && "code" in error ? error.code : undefined,
    );
    stop(code.success ? code.data : "daily_configuration_unavailable");
  });
  return result.promise;
}
