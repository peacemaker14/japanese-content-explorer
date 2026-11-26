import { parse } from "dotenv";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { YouTubeClient } from "./youtube/client";

export class DailyConfigError extends Error {
  constructor(public readonly code: string) { super(code); }
}
export interface DailyConfig {
  repo: string;
  configFile: string;
  databaseEnv: string;
  databaseUrl: string;
  youtubeApiKey: string;
  siteUrl: string;
  python: string;
  outputDir: string;
  environment: "production" | "test";
  childEnv: NodeJS.ProcessEnv;
}

/** No dotenv.config or implicit development environment. Paths are repository-relative. */
export async function loadDailyConfig(
  repo = process.cwd(), source: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DailyConfig> {
  const configFile = path.resolve(repo, source.DAILY_CONFIG_FILE || ".local/daily.env");
  const load = async (file: string, code: string) => {
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0)
        throw new DailyConfigError(`${code}_not_private`);
      return parse(await readFile(file));
    } catch (error) {
      if (error instanceof DailyConfigError) throw error;
      throw new DailyConfigError(`${code}_unavailable`);
    }
  };
  const values = await load(configFile, "daily_config");
  const required = (key: string) => {
    const value = values[key]?.trim();
    if (!value) throw new DailyConfigError(`missing_${key.toLowerCase()}`);
    return value;
  };
  const databaseEnv = path.resolve(repo, required("DAILY_DATABASE_ENV"));
  const database = await load(databaseEnv, "database_env");
  for (const key of ["DATABASE_URL", "YOUTUBE_API_KEY", "SITE_URL"])
    if (!database[key]?.trim()) throw new DailyConfigError(`missing_${key.toLowerCase()}`);
  try {
    if (!["postgres:", "postgresql:"].includes(new URL(database.DATABASE_URL).protocol)) throw 0;
    if (!["http:", "https:"].includes(new URL(database.SITE_URL).protocol)) throw 0;
  } catch { throw new DailyConfigError("invalid_database_configuration"); }
  const environment = required("DAILY_ENVIRONMENT");
  if (environment !== "production" && environment !== "test")
    throw new DailyConfigError("invalid_daily_environment");
  const python = path.resolve(repo, required("DAILY_WHISPER_PYTHON"));
  const outputDir = path.resolve(repo, required("DAILY_OUTPUT_DIR"));
  const executablePath = [...new Set([
    path.dirname(process.execPath), path.dirname(python), "/opt/homebrew/bin", "/usr/bin", "/bin",
  ])].join(path.delimiter);
  const childEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    PATH: executablePath, HOME: source.HOME, TMPDIR: source.TMPDIR,
    LANG: source.LANG || "en_US.UTF-8", LC_ALL: source.LC_ALL || "en_US.UTF-8",
    HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", HF_HUB_DISABLE_IMPLICIT_TOKEN: "1",
    DAILY_CONFIG_FILE: configFile,
  };
  // Vercel must never be turned into permission to launch the local server.
  if (source.VERCEL !== undefined) childEnv.VERCEL = source.VERCEL;
  for (const key of ["HF_HOME", "HUGGINGFACE_HUB_CACHE"])
    if (values[key] || source[key]) childEnv[key] = path.resolve(repo, values[key] || source[key]!);
  return {
    repo, configFile, databaseEnv, databaseUrl: database.DATABASE_URL,
    youtubeApiKey: database.YOUTUBE_API_KEY, siteUrl: database.SITE_URL,
    python, outputDir, environment, childEnv,
  };
}

export function createDailyResources(config: DailyConfig) {
  const pool = new Pool({
    connectionString: config.databaseUrl, max: 2,
    ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    query_timeout: 20_000, application_name: "yorimichi-local",
  });
  return { pool, client: new YouTubeClient({ apiKey: config.youtubeApiKey }) };
}

export async function checkDailyDatabase(pool: Pool) {
  // Qualified projections fail clearly on an unapplied migration, not as empty work.
  await pool.query(`SELECT r.local_date, r.lease_token, r.discovery_state,
    q.artifact_sha256, q.attempt_token FROM daily_pipeline_runs r
    LEFT JOIN daily_review_items q ON q.first_run_id=r.id LIMIT 0`);
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM interests");
  if (rows[0].count !== 5) throw new DailyConfigError("taxonomy_unavailable");
}

export async function requireExecutable(file: string) {
  try { await access(file, constants.X_OK); }
  catch { throw new DailyConfigError("executable_unavailable"); }
}

export async function privateDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new DailyConfigError("unsafe_private_directory");
  await chmod(directory, 0o700);
}
