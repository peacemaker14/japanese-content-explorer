import { access, constants } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  checkDailyDatabase, createDailyResources, DailyConfigError, loadDailyConfig,
  requireExecutable, type DailyConfig,
} from "../src/lib/daily-config";
import {
  createPythonAdapter, DAILY_CHECK_MS, DAILY_CLEANUP_MS, DAILY_HELPER_MS,
  DAILY_RUN_MS, superviseDailyWorker,
} from "../src/lib/daily-process";
import { youtubeIdPattern } from "../src/lib/taxonomy";
import { runDaily } from "../src/lib/daily-pipeline";

const entrypoint = fileURLToPath(import.meta.url);
const repo = path.dirname(path.dirname(entrypoint));
const shutdownSignals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
const codeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/);
const controlSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), remainingMs: z.number().positive().max(DAILY_RUN_MS) }),
  z.object({ type: z.literal("abort"), errorCode: codeSchema }),
]);
const checkSchema = z.object({
  mode: z.literal("check"), ok: z.boolean(), model: z.string().min(1).max(200),
  modelRevision: z.string().min(1).max(100), engineVersion: z.string().max(100).optional(),
  errorCode: codeSchema.optional(),
});
const dailySchema = z.object({
  skipped: z.boolean(), runId: z.string().uuid().optional(),
  status: z.enum(["completed", "partial", "failed"]).optional(),
  newVideoCount: z.number().int().min(0).max(10).optional(),
  asrAttemptCount: z.number().int().min(0).max(10).optional(),
  queuedCount: z.number().int().nonnegative().optional(), errorCode: codeSchema.nullable().optional(),
});
type Mode = { name: "run" | "scheduled" | "check" } |
  { name: "helper"; manifest: string; videoId: string };

function parseMode(args: string[]): Mode {
  if (args.length === 1 && ["--run", "--scheduled", "--check"].includes(args[0]))
    return { name: args[0].slice(2) as "run" | "scheduled" | "check" };
  if (args[0] === "--asr-helper" && args[1] === "quarantine-invalid" && args.length === 6) {
    const options = new Map<string, string>();
    for (let index = 2; index < args.length; index += 2) {
      if (!["--manifest", "--only"].includes(args[index]) || options.has(args[index]) || !args[index + 1])
        throw new DailyConfigError("invalid_daily_arguments");
      options.set(args[index], args[index + 1]);
    }
    const manifest = options.get("--manifest");
    const videoId = options.get("--only");
    if (manifest && videoId && youtubeIdPattern.test(videoId))
      return { name: "helper", manifest: path.resolve(repo, manifest), videoId };
  }
  throw new DailyConfigError("invalid_daily_arguments");
}
function failure(mode: Mode | undefined, errorCode: string) {
  if (mode?.name === "helper") return {
    mode: "quarantine", videoId: mode.videoId, status: "invalid", moved: [], missing: [], errorCode,
  };
  if (mode?.name === "check") return { mode: "check", ok: false, errorCode };
  return { skipped: false, status: "failed", errorCode };
}
function namedError(error: unknown, fallback: string) {
  return error instanceof DailyConfigError ? error.code : fallback;
}
async function checkExecutables(config: DailyConfig) {
  await requireExecutable(process.execPath);
  try { await requireExecutable(config.python); }
  catch { throw new DailyConfigError("python_unavailable"); }
  for (const executable of ["ffmpeg", "ffprobe", "node"]) {
    let found = false;
    for (const directory of (config.childEnv.PATH || "").split(path.delimiter)) {
      try { await access(path.join(directory, executable), constants.X_OK); found = true; break; }
      catch { /* Try the next explicitly selected PATH directory. */ }
    }
    if (!found) throw new DailyConfigError(`${executable}_unavailable`);
  }
}

async function executeWorker(mode: Mode, signal: AbortSignal, abort: (code: string) => void) {
  const config = await loadDailyConfig(repo);
  if (signal.aborted) return { exitCode: 130, output: failure(mode, "interrupted") };
  const python = createPythonAdapter(config, abort);
  if (mode.name === "helper") {
    try { await requireExecutable(config.python); }
    catch { throw new DailyConfigError("python_unavailable"); }
    const outcome = await python.invoke([
      "--quarantine-invalid", "--allow-candidates", "--manifest", mode.manifest, "--only", mode.videoId,
    ], DAILY_HELPER_MS, signal);
    const component = z.enum([`${mode.videoId}.json`, `${mode.videoId}.vtt`]);
    const helper = z.union([
      z.object({ status: z.literal("locked") }),
      z.object({ mode: z.literal("quarantine"), videoId: z.literal(mode.videoId),
        status: z.enum(["quarantined", "missing", "valid", "locked", "invalid"]),
        moved: z.array(component).max(2), missing: z.array(component).max(2), errorCode: codeSchema.optional() }),
    ]).safeParse(outcome.data);
    if (outcome.errorCode || !helper.success || outcome.code === null)
      return { exitCode: 1, output: failure(mode, outcome.errorCode || "python_invalid_result") };
    return { exitCode: outcome.code, output: helper.data };
  }
  const resources = createDailyResources(config);
  try {
    try { await checkDailyDatabase(resources.pool); }
    catch (error) { throw new DailyConfigError(namedError(error, "daily_database_unavailable")); }
    if (signal.aborted) return { exitCode: 130, output: failure(mode, "interrupted") };
    if (mode.name === "check") {
      await checkExecutables(config);
      const outcome = await python.invoke(["--check"], DAILY_HELPER_MS, signal);
      const checked = checkSchema.safeParse(outcome.data);
      if (outcome.errorCode || outcome.code !== 0 || !checked.success || !checked.data.ok)
        return { exitCode: 1, output: failure(mode, outcome.errorCode ||
          (checked.success ? checked.data.errorCode : null) || "python_runtime_unavailable") };
      return { exitCode: 0, output: { mode: "check", ok: true, environment: config.environment,
        node: process.versions.node, database: "ready", runtime: checked.data } };
    }
    // Runtime/cache/downloader preflight is deliberately deferred to unfinished ASR.
    const result = dailySchema.parse(await runDaily({ ...resources, config, process: python,
      scheduled: mode.name === "scheduled", signal, onOwnershipLost: () => abort("lease_lost") }));
    return { exitCode: result.errorCode || result.status === "failed" || result.status === "partial" ? 1 : 0,
      output: result };
  } finally { await resources.pool.end(); }
}

async function workerMain(mode: Mode): Promise<number | null> {
  // A direct invocation must not acquire DB resources or signal the caller's group.
  if (!process.send || !process.connected) {
    console.log(JSON.stringify(failure(mode, "worker_ipc_required")));
    return 2;
  }
  const controller = new AbortController();
  const start = Promise.withResolvers<number>();
  const state: { started: boolean; errorCode: string | null } = { started: false, errorCode: null };
  let forceTimer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let hardTimer: NodeJS.Timeout | undefined;
  const abort = (reason: string) => {
    if (state.errorCode) return;
    state.errorCode = reason;
    controller.abort(reason);
    if (process.connected) {
      try { process.send!({ type: "aborting", errorCode: state.errorCode }, () => {}); } catch { /* Cleanup does not depend on IPC. */ }
    }
    if (state.started) {
      // This PID is the detached group leader, never the invoking shell's PGID.
      try { process.kill(-process.pid, "SIGTERM"); } catch { /* The hard kill remains armed. */ }
      forceTimer = setTimeout(() => process.kill(-process.pid, "SIGKILL"), DAILY_CLEANUP_MS);
    } else start.resolve(0);
  };
  const interrupted = () => abort("interrupted");
  const disconnected = () => abort("supervisor_disconnected");
  const message = (raw: unknown) => {
    const parsed = controlSchema.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.type === "abort") { abort(parsed.data.errorCode); return; }
    if (state.started || state.errorCode) return;
    state.started = true;
    const maximum = mode.name === "check" ? DAILY_CHECK_MS : mode.name === "helper" ? DAILY_HELPER_MS : DAILY_RUN_MS;
    const remaining = Math.min(maximum, parsed.data.remainingMs);
    deadlineTimer = setTimeout(() => abort("worker_timeout"), Math.max(0, remaining - DAILY_CLEANUP_MS));
    hardTimer = setTimeout(() => process.kill(-process.pid, "SIGKILL"), remaining);
    start.resolve(remaining);
  };
  process.on("message", message);
  process.on("disconnect", disconnected);
  for (const signal of shutdownSignals) process.on(signal, interrupted);
  const startupTimer = setTimeout(() => abort("worker_ipc_failed"), 5_000);
  await start.promise;
  clearTimeout(startupTimer);
  let result: { exitCode: number; output: unknown };
  try {
    result = state.errorCode ? { exitCode: 1, output: failure(mode, state.errorCode) } :
      await executeWorker(mode, controller.signal, abort);
  } catch (error) {
    result = { exitCode: 1, output: failure(mode, namedError(error, "daily_worker_failed")) };
  }
  if (state.errorCode) {
    result.exitCode = state.errorCode.includes("timeout") ? 124 : state.errorCode === "interrupted" ? 130 : 1;
    const aggregate = dailySchema.safeParse(result.output);
    result.output = mode.name === "run" || mode.name === "scheduled" ?
      { ...(aggregate.success ? aggregate.data : {}), skipped: false,
        status: aggregate.success && aggregate.data.status === "partial" ? "partial" : "failed", errorCode: state.errorCode } : failure(mode, state.errorCode);
  }
  if (process.connected) {
    const sent = Promise.withResolvers<void>();
    try { process.send!({ type: "result", ...result }, () => sent.resolve()); }
    catch { sent.resolve(); }
    await sent.promise;
  }
  if (state.errorCode && state.started) {
    // Stay alive after flushing state; IPC loss cannot disarm our own group kill.
    return null;
  }
  clearTimeout(forceTimer);
  clearTimeout(deadlineTimer);
  clearTimeout(hardTimer);
  process.off("message", message);
  process.off("disconnect", disconnected);
  for (const signal of shutdownSignals) process.off(signal, interrupted);
  if (process.connected) process.disconnect();
  return result.exitCode;
}

async function main() {
  const args = process.argv.slice(2);
  const internal = args[0] === "--internal-worker";
  if (internal) args.shift();
  let mode: Mode | undefined;
  try { mode = parseMode(args); }
  catch { console.log(JSON.stringify(failure(undefined, "invalid_daily_arguments"))); return 2; }
  if (internal) return workerMain(mode);
  if (Number(process.versions.node.split(".")[0]) !== 22) {
    console.log(JSON.stringify(failure(mode, "node_22_required")));
    return 3;
  }
  const controller = new AbortController();
  const interrupted = () => controller.abort();
  for (const signal of shutdownSignals) process.on(signal, interrupted);
  try {
    const result = await superviseDailyWorker({
      repo, entrypoint, tsxLoader: import.meta.resolve("tsx"), args,
      limitMs: mode.name === "check" ? DAILY_CHECK_MS : mode.name === "helper" ? DAILY_HELPER_MS : DAILY_RUN_MS,
      loadEnvironment: async () => (await loadDailyConfig(repo)).childEnv,
      signal: controller.signal,
    });
    let output = result.output ?? failure(mode, result.errorCode || "daily_worker_failed");
    if (result.errorCode) {
      const aggregate = dailySchema.safeParse(output);
      output = mode.name === "run" || mode.name === "scheduled" ?
        { ...(aggregate.success ? aggregate.data : {}), skipped: false,
          status: aggregate.success && aggregate.data.status === "partial" ? "partial" : "failed", errorCode: result.errorCode } : failure(mode, result.errorCode);
    }
    console.log(JSON.stringify(output));
    return result.exitCode;
  } finally {
    for (const signal of shutdownSignals) process.off(signal, interrupted);
  }
}

void main().then((exitCode) => {
  if (exitCode !== null) process.exitCode = exitCode;
}).catch(() => {
  console.log(JSON.stringify({ status: "failed", errorCode: "daily_launcher_failed" }));
  process.exitCode = 1;
});
