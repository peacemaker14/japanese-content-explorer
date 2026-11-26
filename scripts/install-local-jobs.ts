import { spawnSync } from "node:child_process";
import { access, chmod, lstat, realpath, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDailyConfig, privateDirectory, requireExecutable } from "../src/lib/daily-config";
import { DAILY_CHECK_MS, superviseDailyWorker } from "../src/lib/daily-process";
import { LOCAL_REVIEW_ORIGIN } from "../src/lib/local-review-access";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const labels = ["com.yorimichi.daily", "com.yorimichi.review"] as const;
const launchctl = "/bin/launchctl";
function command(binary: string, args: string[], input?: string) {
  const result = spawnSync(binary, args, { encoding: "utf8", timeout: 15_000, input });
  return { ok: !result.error && result.status === 0, output: result.stdout || "" };
}
function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}
function xml(value: unknown): string {
  if (typeof value === "string") return `<string>${escape(value)}</string>`;
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>";
  if (typeof value === "number" && Number.isInteger(value)) return `<integer>${value}</integer>`;
  if (Array.isArray(value)) return `<array>${value.map(xml).join("")}</array>`;
  if (value && typeof value === "object") return `<dict>${Object.entries(value).map(([k, v]) => `<key>${escape(k)}</key>${xml(v)}`).join("")}</dict>`;
  throw new Error("Invalid managed plist value.");
}
async function portAvailable() {
  const server = net.createServer();
  return new Promise<boolean>(resolve => {
    server.once("error", () => resolve(false));
    server.listen(4318, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}
async function main() {
  if (process.argv.length !== 2 || process.platform !== "darwin" || !process.getuid || Number(process.versions.node.split(".")[0]) !== 22)
    throw new Error("Install requires this Mac, Node 22 and no arguments.");
  const config = await loadDailyConfig(repo);
  if (config.environment !== "production" || process.env.VERCEL === "1")
    throw new Error("Install requires the explicit local production configuration.");
  const node = await realpath(process.execPath);
  const tsx = path.join(repo, "node_modules/tsx/dist/cli.mjs");
  for (const file of [node, tsx, "/usr/bin/caffeinate", "/opt/homebrew/bin/ffmpeg", "/opt/homebrew/bin/ffprobe"])
    await requireExecutable(file);
  try { await access(path.join(repo, ".next-review/BUILD_ID")); }
  catch { throw new Error("Run npm run review:build before installation."); }
  const directory = path.join(os.homedir(), "Library/LaunchAgents");
  const domain = `gui/${process.getuid()}`;
  const files = labels.map(label => path.join(directory, `${label}.plist`));
  const registered: boolean[] = [];
  // Inspect both labels/files before changing either. Unknown services are never replaced.
  for (let i = 0; i < labels.length; i++) {
    let owned = false;
    try {
      const stat = await lstat(files[i]);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid()) throw new Error("Refusing unrelated LaunchAgent file.");
      const decoded = command("/usr/bin/plutil", ["-convert", "json", "-o", "-", files[i]]);
      const old = decoded.ok ? JSON.parse(decoded.output) : null;
      if (old?.Label !== labels[i] || old?.YorimichiRepo !== repo) throw new Error("Refusing unrelated LaunchAgent file.");
      owned = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const current = command(launchctl, ["print", `${domain}/${labels[i]}`]);
    if (current.ok && (!owned || !current.output.includes(`path = ${files[i]}`))) throw new Error("Refusing unrelated registered LaunchAgent.");
    registered.push(current.ok);
  }
  if (!await portAvailable() && !registered[1]) throw new Error("Port 4318 is occupied by an unrelated service.");
  const check = await superviseDailyWorker({ repo, entrypoint: path.join(repo, "scripts/daily.ts"),
    tsxLoader: import.meta.resolve("tsx"), args: ["--check"], limitMs: DAILY_CHECK_MS,
    loadEnvironment: async () => config.childEnv });
  if (check.exitCode !== 0) throw new Error("Daily prerequisite check failed; run npm run daily:check.");
  const logs = path.join(repo, ".local/daily/logs");
  await privateDirectory(logs);
  const common = { WorkingDirectory: repo, Umask: 63, ExitTimeOut: 45,
    YorimichiRepo: repo, EnvironmentVariables: { PATH: config.childEnv.PATH,
      HOME: os.homedir(), DAILY_CONFIG_FILE: config.configFile }, RunAtLoad: true };
  const definitions = [
    { ...common, Label: labels[0], ProgramArguments: ["/usr/bin/caffeinate", "-i", node, tsx, path.join(repo, "scripts/daily.ts"), "--scheduled"],
      StartCalendarInterval: { Hour: 9, Minute: 0 }, KeepAlive: false,
      StandardOutPath: path.join(logs, "daily.stdout.log"), StandardErrorPath: path.join(logs, "daily.stderr.log") },
    { ...common, Label: labels[1], ProgramArguments: [node, tsx, path.join(repo, "scripts/review-local.ts"), "--start"],
      KeepAlive: true, ThrottleInterval: 30,
      StandardOutPath: path.join(logs, "review.stdout.log"), StandardErrorPath: path.join(logs, "review.stderr.log") },
  ];
  await access(directory);
  const staged: string[] = [];
  for (let i = 0; i < definitions.length; i++) {
    for (const log of [definitions[i].StandardOutPath, definitions[i].StandardErrorPath]) {
      try { const stat = await lstat(log); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Unsafe local log file."); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      await writeFile(log, "", { flag: "a", mode: 0o600 });
      await chmod(log, 0o600);
    }
    const contents = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${xml(definitions[i])}</plist>\n`;
    if (!command("/usr/bin/plutil", ["-lint", "-"], contents).ok) throw new Error("Managed plist validation failed.");
    staged.push(contents);
  }
  for (let i = 0; i < labels.length; i++) {
    if (registered[i] && !command(launchctl, ["bootout", `${domain}/${labels[i]}`]).ok) throw new Error("Could not stop owned LaunchAgent.");
  }
  if (!await portAvailable()) throw new Error("Port 4318 is still occupied; no new service was bootstrapped.");
  for (let i = 0; i < labels.length; i++) {
    await writeFile(files[i], staged[i], { mode: 0o600 });
    await chmod(files[i], 0o600);
    if (!command(launchctl, ["bootstrap", domain, files[i]]).ok) throw new Error(`Could not bootstrap ${labels[i]}.`);
  }
  console.log(`Review: ${LOCAL_REVIEW_ORIGIN}/review`);
  console.log("Daily: 09:00 machine-local time plus login catch-up. Mac must be on and logged in; no wake schedule was installed.");
  for (const label of labels) {
    console.log(`launchctl print ${domain}/${label}`);
    console.log(`launchctl bootout ${domain}/${label}`);
  }
}
void main().catch(error => {
  const allowed = error instanceof Error && /^(?:Install requires|Run npm run review:build|Refusing unrelated|Port 4318|Daily prerequisite check failed|Unsafe local log|Managed plist validation|Could not stop owned|Could not bootstrap)/.test(error.message);
  console.error(allowed ? error.message : "Local job installation failed; inspect selected configuration, build and schema readiness.");
  process.exitCode = 1;
});
