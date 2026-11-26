import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { DailyConfig } from "./daily-config";
import type { ReviewArtifact, ReviewItem } from "./local-review-types";
import { youtubeIdPattern } from "./taxonomy";
import { validateTranscripts } from "./transcripts-core";

// Pinned to transcribe-local.py, not a user-selected model or an inferred language claim.
export const REVIEW_ASR_MODEL = "mlx-community/whisper-large-v3-turbo";
export const REVIEW_ASR_REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb";
const MAX_BYTES = 20 * 1024 * 1024;
class ArtifactFailure extends Error {
  constructor(readonly code: string) { super(code); }
}
function fail(code: string): never { throw new ArtifactFailure(code); }
function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}
function sameDirectory(before: BigIntStats, after: BigIntStats): boolean {
  return after.isDirectory() && !after.isSymbolicLink() && before.dev === after.dev &&
    before.ino === after.ino && before.mode === after.mode && before.uid === after.uid;
}

/** No symlink may appear in the configured path, including an ancestor outside the output root. */
async function directories(root: string): Promise<{ file: string; stat: BigIntStats }[]> {
  if (!path.isAbsolute(root) || path.normalize(root) !== root) fail("unsafe_artifact_directory");
  const entries: { file: string; stat: BigIntStats }[] = [];
  let file = path.parse(root).root;
  for (const part of ["", ...root.slice(file.length).split(path.sep)]) {
    if (part) file = path.join(file, part);
    const stat = await lstat(file, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("unsafe_artifact_directory");
    entries.push({ file, stat });
  }
  const owner = process.getuid?.();
  const stat = entries[entries.length - 1].stat;
  if (owner === undefined || stat.uid !== BigInt(owner) || (stat.mode & BigInt(0o077)) !== BigInt(0))
    fail("artifact_directory_not_private");
  if (await realpath(root) !== root) fail("unsafe_artifact_directory");
  return entries;
}

async function readArtifactBytes(root: string, youtubeId: string): Promise<Buffer> {
  const parents = await directories(root);
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameDirectory(parents[parents.length - 1].stat, await directory.stat({ bigint: true })))
      fail("artifact_changed_refresh_required");
    const target = path.join(root, `${youtubeId}.json`);
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile()) fail("unsafe_artifact_file");
      if (before.uid !== BigInt(process.getuid!()) || (before.mode & BigInt(0o077)) !== BigInt(0))
        fail("artifact_file_not_private");
      if (before.size > BigInt(MAX_BYTES)) fail("artifact_too_large");
      // One bounded descriptor buffer supplies the hash, parse and display projection.
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, Math.min(65536, buffer.length - length), null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (length !== Number(before.size) || !sameFile(before, after)) fail("artifact_changed_refresh_required");
      const current = await lstat(target, { bigint: true });
      if (current.isSymbolicLink() || !sameFile(before, current)) fail("artifact_changed_refresh_required");
      for (const parent of parents) {
        if (!sameDirectory(parent.stat, await lstat(parent.file, { bigint: true }))) fail("artifact_changed_refresh_required");
      }
      if (await realpath(root) !== root) fail("artifact_changed_refresh_required");
      return buffer.subarray(0, length);
    } finally { await file.close(); }
  } finally { await directory.close(); }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_artifact");
  return value as Record<string, unknown>;
}
function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }

/** JSON.parse validates grammar; this additional token walk rejects ambiguous duplicate object keys. */
function parseArtifact(bytes: Buffer): Record<string, unknown> {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) fail("invalid_artifact");
    return value;
  });
  const stack: ({ keys: Set<string>; key: boolean } | null)[] = [];
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g;
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(text)) !== null) {
    const value = token[0];
    if (value === "{") stack.push({ keys: new Set(), key: true });
    else if (value === "[") stack.push(null);
    else if (value === "}" || value === "]") stack.pop();
    else {
      const object = stack[stack.length - 1];
      if (!object) continue;
      if (value === ",") object.key = true;
      else if (value === ":") object.key = false;
      else if (object.key && value.startsWith('"')) {
        const key: string = JSON.parse(value);
        if (object.keys.has(key)) fail("invalid_artifact");
        object.keys.add(key);
      }
    }
  }
  return record(parsed);
}
function warnings(value: unknown, result: Set<string>): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim()))
    fail("invalid_artifact_warnings");
  for (const entry of value as string[]) result.add(entry);
}
function validateMeasurements(segment: Record<string, unknown>): void {
  for (const key of ["avg_logprob", "no_speech_prob", "compression_ratio"])
    if (segment[key] !== undefined && segment[key] !== null && !finite(segment[key])) fail("invalid_artifact_measurement");
  const words = segment.words ?? [];
  if (!Array.isArray(words)) fail("invalid_artifact_words");
  let previous = -1;
  for (const value of words) {
    const word = record(value);
    if (typeof word.word !== "string" || !word.word.trim()) fail("invalid_artifact_words");
    for (const key of ["start", "end"]) {
      const time = word[key];
      if (time !== undefined && time !== null && (!finite(time) || time < 0 || time > 86400))
        fail("invalid_artifact_words");
    }
    if (finite(word.start)) {
      if (word.start < previous) fail("invalid_artifact_words");
      previous = word.start;
    }
    if (finite(word.start) && finite(word.end) && word.end < word.start) fail("invalid_artifact_words");
    if (word.probability !== undefined && word.probability !== null &&
        (!finite(word.probability) || word.probability < 0 || word.probability > 1)) fail("invalid_artifact_words");
  }
}
function projectArtifact(bytes: Buffer, item: ReviewItem): ReviewArtifact {
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (!["ready", "no_speech"].includes(item.asrState)) fail("artifact_not_ready_refresh_required");
  if (!item.artifactSha256 || hash !== item.artifactSha256) fail("artifact_hash_changed_refresh_required");
  if (item.model !== REVIEW_ASR_MODEL || item.modelRevision !== REVIEW_ASR_REVISION) fail("invalid_artifact_provenance");
  const saved = parseArtifact(bytes);
  if (saved.youtubeId !== item.youtubeId || saved.engine !== "mlx-whisper" || saved.model !== REVIEW_ASR_MODEL ||
      saved.modelRevision !== REVIEW_ASR_REVISION || saved.machineGenerated !== true || saved.humanReviewed !== false)
    fail("invalid_artifact_provenance");
  if (!finite(saved.audioDurationSeconds) || saved.audioDurationSeconds <= 0) fail("invalid_artifact_duration");
  if (!Array.isArray(saved.segments) || saved.segments.length > 20000) fail("invalid_artifact_segments");
  const qualityWarnings = new Set<string>();
  warnings(saved.qualityWarnings, qualityWarnings);
  const segments = saved.segments.map((value) => {
    const segment = record(value);
    validateMeasurements(segment);
    warnings(segment.qualityWarnings, qualityWarnings);
    return { start: segment.start, end: segment.end, text: segment.text };
  });
  const base = { artifactSha256: hash, qualityWarnings: [...qualityWarnings], errorCode: null,
    model: REVIEW_ASR_MODEL, modelRevision: REVIEW_ASR_REVISION };
  if (!segments.length) {
    if (item.asrState !== "no_speech") fail("artifact_state_changed_refresh_required");
    return { ...base, status: "no_speech", transcript: null };
  }
  if (item.asrState !== "ready") fail("artifact_state_changed_refresh_required");
  const [decision] = validateTranscripts([{ videoId: item.youtubeId, source: "whisper", visibility: "private", segments }]);
  return { ...base, status: "valid", transcript: {
    videoId: decision.videoId, visibility: "private", segments: decision.segments,
  } };
}

/** Safe private display snapshot; step6 must compare its submitted hash against this exact-byte reader. */
export async function readReviewArtifact(config: DailyConfig, item: ReviewItem): Promise<ReviewArtifact> {
  try {
    if (!youtubeIdPattern.test(item.youtubeId)) fail("invalid_review_item");
    return projectArtifact(await readArtifactBytes(config.outputDir, item.youtubeId), item);
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return {
      status: missing ? "missing" : "invalid", artifactSha256: null, transcript: null, qualityWarnings: [],
      errorCode: missing ? "artifact_missing_refresh_required" :
        error instanceof ArtifactFailure ? error.code : "invalid_artifact",
      model: null, modelRevision: null,
    };
  }
}
