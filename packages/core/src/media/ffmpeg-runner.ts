import { type ChildProcess, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MAX_VIDEO_BYTES } from "./types.js";

export interface VideoProbeMetadata {
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

export type FfmpegRunnerErrorCode =
  "ABORTED" | "TIMEOUT" | "OUTPUT_TOO_LARGE" | "SPAWN_ERROR";

export class FfmpegRunnerError extends Error {
  public readonly code: FfmpegRunnerErrorCode;

  constructor(code: FfmpegRunnerErrorCode, message: string) {
    super(message);
    this.name = code === "ABORTED" ? "AbortError" : "FfmpegRunnerError";
    this.code = code;
  }
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup?: () => void;
}

/**
 * Bounded async concurrency semaphore supporting `AbortSignal` while queued
 * so cancelled jobs immediately exit the wait queue without leaking a slot.
 */
export class AsyncSemaphore {
  private readonly limit: number;
  private active = 0;
  private readonly queue: SemaphoreWaiter[] = [];

  constructor(maxConcurrent = 1) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new RangeError(
        "AsyncSemaphore maxConcurrent must be an integer >= 1.",
      );
    }
    this.limit = maxConcurrent;
  }

  public get maxConcurrent(): number {
    return this.limit;
  }

  public get activeCount(): number {
    return this.active;
  }

  public get pendingCount(): number {
    return this.queue.length;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new FfmpegRunnerError(
        "ABORTED",
        "Media transcode aborted before acquiring concurrency slot.",
      );
    }

    if (this.active < this.limit) {
      this.active++;
      return this.createReleaser();
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve: () => {
          waiter.cleanup?.();
          this.active++;
          resolve(this.createReleaser());
        },
        reject: (err: Error) => {
          waiter.cleanup?.();
          reject(err);
        },
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          waiter.reject(
            new FfmpegRunnerError(
              "ABORTED",
              "Media transcode aborted while waiting in concurrency queue.",
            ),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }

      this.queue.push(waiter);
    });
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      const next = this.queue.shift();
      if (next) {
        next.resolve();
      }
    };
  }
}

/**
 * Process-wide default `ffmpeg` concurrency limiter (`maxConcurrent = 1`, Rev 2.1 §1.2).
 * Shared across all default `createFfmpegRunner()`, `createMediaCachePort()`, and
 * `cacheRemoteMediaAsset()` calls so independent instances in the same worker
 * process cannot exceed 1 concurrent transcode.
 */
const DEFAULT_WORKER_FFMPEG_SEMAPHORE = new AsyncSemaphore(1);

export function getDefaultFfmpegSemaphore(): AsyncSemaphore {
  return DEFAULT_WORKER_FFMPEG_SEMAPHORE;
}

/**
 * Creates an isolated temporary directory and guarantees recursive cleanup in
 * `finally` across success, errors, timeouts, and `AbortSignal` cancellation.
 */
export async function withTempMediaDir<T>(
  prefix: string,
  fn: (tmpDir: string) => Promise<T>,
): Promise<T> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmpDir);
  } finally {
    await fsp
      .rm(tmpDir, { recursive: true, force: true })
      .catch(() => undefined);
  }
}

export interface SpawnProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  pid: number | undefined;
}

export interface RunProcessOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  killGraceMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  cwd?: string;
}

function sendSignalToChild(
  child: ChildProcess,
  sig: NodeJS.Signals,
  useProcessGroup: boolean,
): void {
  if (child.pid && useProcessGroup) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Fall through to direct child kill
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Process already exited
  }
}

export interface FfmpegRunnerOptions {
  /**
   * Explicit isolated concurrency override (for dedicated tests).
   * When omitted (default), shares the process-wide `maxConcurrent = 1` semaphore.
   */
  maxConcurrent?: number;
  /** Optional explicit semaphore instance (overrides `maxConcurrent` and default singleton). */
  semaphore?: AsyncSemaphore;
  ffmpegBin?: string;
  ffprobeBin?: string;
  probeTimeoutMs?: number;
  transcodeTimeoutMs?: number;
  killGraceMs?: number;
  spawnFn?: typeof spawn;
}

export interface FfmpegRunner {
  readonly maxConcurrent: number;
  readonly activeCount: number;
  readonly pendingCount: number;
  runProcess(
    binary: string,
    args: readonly string[],
    options?: RunProcessOptions,
  ): Promise<SpawnProcessResult>;
  probeVideo(
    filePath: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<VideoProbeMetadata | null>;
  scaleVideoTo720p(
    inputPath: string,
    outputPath: string,
    options?: {
      maxOutputBytes?: number;
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<boolean>;
}

const ALLOWED_VIDEO_CONTAINERS = new Set([
  "mp4",
  "mov",
  "webm",
  "matroska",
  "m4v",
  "3gp",
  "3g2",
]);

/**
 * Builds codec- and container-consistent 720p `ffmpeg` arguments so both MP4
 * (H.264/AAC + faststart) and WebM (VP9/Opus) output paths work cleanly without
 * codec/container mismatch (e.g. WebM Opus audio into MP4).
 */
export function buildScaleTo720pArgs(
  inputPath: string,
  outputPath: string,
  maxOutputBytes: number = DEFAULT_MAX_VIDEO_BYTES,
): string[] {
  const outExt = path.extname(outputPath).toLowerCase();
  const fsLimit = String(Math.max(1, Math.trunc(maxOutputBytes)));

  if (outExt === ".webm") {
    return [
      "-y",
      "-protocol_whitelist",
      "file",
      "-i",
      inputPath,
      "-vf",
      "scale=-2:720",
      "-c:v",
      "libvpx-vp9",
      "-crf",
      "32",
      "-b:v",
      "0",
      "-c:a",
      "libopus",
      "-b:a",
      "96k",
      "-fs",
      fsLimit,
      outputPath,
    ];
  }

  return [
    "-y",
    "-protocol_whitelist",
    "file",
    "-i",
    inputPath,
    "-vf",
    "scale=-2:720",
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-fs",
    fsLimit,
    outputPath,
  ];
}

/**
 * Async cancellable `ffmpeg` / `ffprobe` process runner backed by `child_process.spawn`
 * (NEVER blocking `execFileSync`), bounded to a process-wide `1` concurrent process
 * by default, with `AbortSignal` + hard timeout + `SIGTERM` -> `SIGKILL` escalation.
 */
export function createFfmpegRunner(
  options: FfmpegRunnerOptions = {},
): FfmpegRunner {
  const semaphore =
    options.semaphore ??
    (options.maxConcurrent !== undefined
      ? new AsyncSemaphore(options.maxConcurrent)
      : DEFAULT_WORKER_FFMPEG_SEMAPHORE);

  const ffmpegBin = options.ffmpegBin ?? "ffmpeg";
  const ffprobeBin = options.ffprobeBin ?? "ffprobe";
  const defaultProbeTimeoutMs = options.probeTimeoutMs ?? 10_000;
  const defaultTranscodeTimeoutMs = options.transcodeTimeoutMs ?? 60_000;
  const defaultKillGraceMs = options.killGraceMs ?? 2_000;
  const spawnImpl = options.spawnFn ?? spawn;

  const runProcess = async (
    binary: string,
    args: readonly string[],
    runOpts: RunProcessOptions = {},
  ): Promise<SpawnProcessResult> => {
    const timeoutMs = runOpts.timeoutMs ?? defaultTranscodeTimeoutMs;
    const killGraceMs = runOpts.killGraceMs ?? defaultKillGraceMs;
    const maxStdoutBytes = runOpts.maxStdoutBytes ?? 1024 * 1024;
    const maxStderrBytes = runOpts.maxStderrBytes ?? 256 * 1024;
    const signal = runOpts.signal;

    const release = await semaphore.acquire(signal);

    try {
      if (signal?.aborted) {
        throw new FfmpegRunnerError(
          "ABORTED",
          "Process aborted immediately before spawn.",
        );
      }

      const useProcessGroup = process.platform !== "win32";

      return await new Promise<SpawnProcessResult>((resolve, reject) => {
        let settled = false;
        let terminationReason: FfmpegRunnerError | null = null;
        let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
        let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

        let child: ChildProcess;
        try {
          child = spawnImpl(binary, [...args], {
            stdio: ["ignore", "pipe", "pipe"],
            shell: false,
            detached: useProcessGroup,
            windowsHide: true,
            ...(runOpts.cwd ? { cwd: runOpts.cwd } : {}),
          });
        } catch (err) {
          reject(
            new FfmpegRunnerError(
              "SPAWN_ERROR",
              err instanceof Error ? err.message : String(err),
            ),
          );
          return;
        }

        const stdoutChunks: Buffer[] = [];
        let stdoutBytes = 0;
        const stderrChunks: Buffer[] = [];
        let stderrBytes = 0;

        const clearTimers = () => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
          }
          if (killEscalationTimer) {
            clearTimeout(killEscalationTimer);
            killEscalationTimer = null;
          }
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
        };

        const terminateChild = (reason: FfmpegRunnerError) => {
          if (terminationReason) return;
          terminationReason = reason;
          sendSignalToChild(child, "SIGTERM", useProcessGroup);
          killEscalationTimer = setTimeout(() => {
            sendSignalToChild(child, "SIGKILL", useProcessGroup);
          }, killGraceMs);
          killEscalationTimer.unref();
        };

        const onAbort = () => {
          terminateChild(
            new FfmpegRunnerError(
              "ABORTED",
              `Subprocess "${binary}" cancelled by AbortSignal.`,
            ),
          );
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }

        timeoutTimer = setTimeout(() => {
          terminateChild(
            new FfmpegRunnerError(
              "TIMEOUT",
              `Subprocess "${binary}" exceeded hard timeout of ${timeoutMs}ms.`,
            ),
          );
        }, timeoutMs);
        timeoutTimer.unref();

        child.stdout?.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          stdoutBytes += buf.length;
          if (stdoutBytes > maxStdoutBytes) {
            terminateChild(
              new FfmpegRunnerError(
                "OUTPUT_TOO_LARGE",
                `Subprocess "${binary}" stdout exceeded ${maxStdoutBytes} bytes.`,
              ),
            );
            return;
          }
          stdoutChunks.push(buf);
        });

        child.stderr?.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (stderrBytes < maxStderrBytes) {
            const remaining = maxStderrBytes - stderrBytes;
            stderrChunks.push(
              buf.length <= remaining ? buf : buf.subarray(0, remaining),
            );
            stderrBytes += Math.min(buf.length, remaining);
          }
        });

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimers();
          reject(
            terminationReason ??
              new FfmpegRunnerError(
                "SPAWN_ERROR",
                `Failed to spawn "${binary}": ${err.message}`,
              ),
          );
        });

        child.on("close", (exitCode, exitSignal) => {
          if (settled) return;
          settled = true;
          clearTimers();
          if (terminationReason) {
            reject(terminationReason);
            return;
          }
          resolve({
            exitCode,
            signal: exitSignal,
            stdout: Buffer.concat(stdoutChunks),
            stderr: Buffer.concat(stderrChunks),
            pid: child.pid,
          });
        });
      });
    } finally {
      release();
    }
  };

  const probeVideo: FfmpegRunner["probeVideo"] = async (
    filePath,
    probeOpts = {},
  ) => {
    try {
      const result = await runProcess(
        ffprobeBin,
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height,duration:format=format_name",
          "-of",
          "json",
          filePath,
        ],
        {
          timeoutMs: probeOpts.timeoutMs ?? defaultProbeTimeoutMs,
          signal: probeOpts.signal,
          maxStdoutBytes: 512 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return null;
      }

      const parsed = JSON.parse(result.stdout.toString("utf8")) as {
        streams?: Array<{
          width?: unknown;
          height?: unknown;
          duration?: unknown;
        }>;
        format?: { format_name?: unknown };
      };

      if (typeof parsed.format?.format_name === "string") {
        const containerNames = parsed.format.format_name
          .toLowerCase()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (
          containerNames.length > 0 &&
          !containerNames.some((name) => ALLOWED_VIDEO_CONTAINERS.has(name))
        ) {
          return null;
        }
      }

      const stream = parsed.streams?.[0];
      if (!stream) return null;

      const width =
        typeof stream.width === "number" && Number.isFinite(stream.width)
          ? Math.round(stream.width)
          : null;
      const height =
        typeof stream.height === "number" && Number.isFinite(stream.height)
          ? Math.round(stream.height)
          : null;
      const durationNum = Number(stream.duration);
      const durationSec =
        Number.isFinite(durationNum) && durationNum > 0
          ? Number(durationNum.toFixed(2))
          : null;

      return { width, height, durationSec };
    } catch (err) {
      if (err instanceof FfmpegRunnerError && err.code === "ABORTED") {
        throw err;
      }
      return null;
    }
  };

  const scaleVideoTo720p: FfmpegRunner["scaleVideoTo720p"] = async (
    inputPath,
    outputPath,
    scaleOpts = {},
  ) => {
    const maxOutputBytes = scaleOpts.maxOutputBytes ?? DEFAULT_MAX_VIDEO_BYTES;
    try {
      const args = buildScaleTo720pArgs(inputPath, outputPath, maxOutputBytes);
      const result = await runProcess(ffmpegBin, args, {
        timeoutMs: scaleOpts.timeoutMs ?? defaultTranscodeTimeoutMs,
        signal: scaleOpts.signal,
        maxStdoutBytes: 256 * 1024,
      });

      if (result.exitCode !== 0) {
        return false;
      }

      const stat = await fsp.lstat(outputPath);
      return (
        !stat.isSymbolicLink() &&
        stat.isFile() &&
        stat.size > 0 &&
        stat.size <= maxOutputBytes
      );
    } catch (err) {
      if (err instanceof FfmpegRunnerError && err.code === "ABORTED") {
        throw err;
      }
      return false;
    }
  };

  return {
    get maxConcurrent() {
      return semaphore.maxConcurrent;
    },
    get activeCount() {
      return semaphore.activeCount;
    },
    get pendingCount() {
      return semaphore.pendingCount;
    },
    runProcess,
    probeVideo,
    scaleVideoTo720p,
  };
}
