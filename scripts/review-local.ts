import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LOCAL_REVIEW_ORIGIN } from "../src/lib/local-review-access";
import { loadDailyConfig, createDailyResources, checkDailyDatabase } from "../src/lib/daily-config";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const next = path.join(repo, "node_modules/next/dist/bin/next");
const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

async function checkPort() {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", () => reject(new Error("Review port 4318 is already in use.")));
    server.listen(4318, "127.0.0.1", () => server.close(error => error ? reject(error) : resolve()));
  });
}
async function foreground(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [next, ...args], { cwd: repo, env, stdio: "inherit" });
  let stopping = false;
  let grace: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    child.kill("SIGTERM");
    grace = setTimeout(() => child.kill("SIGKILL"), 30_000);
  };
  for (const signal of signals) process.on(signal, stop);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve(code ?? (signal ? 130 : 1)));
    });
  } finally {
    clearTimeout(grace);
    for (const signal of signals) process.off(signal, stop);
  }
}
async function main() {
  if (Number(process.versions.node.split(".")[0]) !== 22) throw new Error("Node 22 is required.");
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--build", "--start"].includes(args[0]))
    throw new Error("Use --build or --start.");
  if (args[0] === "--build") {
    // No selected configuration, queue or ASR filesystem is touched in build mode.
    return foreground(["build"], { ...process.env, LOCAL_REVIEW_BUILD: "1",
      LOCAL_REVIEW_ENABLED: "0", SITE_URL: LOCAL_REVIEW_ORIGIN });
  }
  if (process.env.VERCEL === "1") throw new Error("Local Review cannot run on Vercel.");
  try { await access(path.join(repo, ".next-review/BUILD_ID")); }
  catch { throw new Error("Run npm run review:build"); }
  const config = await loadDailyConfig(repo);
  const { pool } = createDailyResources(config);
  try { await checkDailyDatabase(pool); }
  finally { await pool.end(); }
  await checkPort();
  console.log(`Local Review: ${LOCAL_REVIEW_ORIGIN}/review (${config.environment} environment)`);
  return foreground(["start", "--hostname", "127.0.0.1", "--port", "4318"], {
    ...config.childEnv, NODE_ENV: "production", LOCAL_REVIEW_BUILD: "1", LOCAL_REVIEW_ENABLED: "1",
    LOCAL_REVIEW_ORIGIN, DAILY_ENVIRONMENT: config.environment, DAILY_OUTPUT_DIR: config.outputDir,
    DATABASE_URL: config.databaseUrl, YOUTUBE_API_KEY: config.youtubeApiKey, SITE_URL: LOCAL_REVIEW_ORIGIN,
  });
}
void main().then(code => { process.exitCode = code; }).catch(error => {
  // Only local, allowlisted launcher errors are printed; database exceptions are private.
  const message = error instanceof Error && /^(?:Run npm run review:build|Node 22 is required\.|Use --build or --start\.|Local Review cannot run on Vercel\.|Review port 4318 is already in use\.)$/.test(error.message)
    ? error.message : "Review startup failed; check selected private configuration and database/schema.";
  console.error(message);
  process.exitCode = 1;
});
