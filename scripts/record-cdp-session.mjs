#!/usr/bin/env node
/**
 * Guarded E2E Recording & FFmpeg Evidence Transcoder (<= 30MB + cover image + ffprobe verification + 300s hard timeout).
 *
 * Modes:
 *   1. Encode a directory of ordered PNG/JPG frames captured via CDP/Playwright into a compressed MP4 + cover PNG:
 *        node scripts/record-cdp-session.mjs encode \
 *          --frames-dir ./frames --out ./evidence/walkthrough.mp4 --cover ./evidence/cover.png [--fps 4] [--max-mb 30]
 *   2. Run any replay command under a strict 300s hard timeout (SIGKILL process group on hang) with optional lock release:
 *        node scripts/record-cdp-session.mjs run \
 *          --timeout-sec 300 [--lock-file /tmp/rec.lock] -- <command> [args...]
 */

import { execFile, spawn } from 'node:child_process';
import { stat, unlink } from 'node:fs/promises';
import { promisify } from 'node:util';
import { resolve } from 'node:path';

const execFileAsync = promisify(execFile);

function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (argv[i].startsWith('--')) {
      flags[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return { flags, rest };
}

async function probeDurationMs(videoPath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    videoPath,
  ]);
  const sec = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`Invalid video duration probed by ffprobe: ${stdout.trim()}`);
  }
  return Math.round(sec * 1000);
}

async function runEncode(flags) {
  const framesDir = resolve(flags['frames-dir'] || '');
  const outPath = resolve(flags.out || '');
  const coverPath = resolve(flags.cover || outPath.replace(/\.mp4$/i, '.cover.png'));
  const fps = Number(flags.fps || '4');
  const maxBytes = Number(flags['max-mb'] || '30') * 1024 * 1024;
  const pattern = flags.pattern || 'frame-%04d.png';

  if (!flags['frames-dir'] || !flags.out) {
    throw new Error('encode requires --frames-dir and --out');
  }

  // First pass: H.264 yuv420p web-playable MP4
  for (const crf of [28, 34, 40]) {
    await execFileAsync('ffmpeg', [
      '-y',
      '-framerate', String(fps),
      '-i', `${framesDir}/${pattern}`,
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-crf', String(crf),
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      outPath,
    ]);
    const info = await stat(outPath);
    if (info.size <= maxBytes) break;
    if (crf === 40) {
      throw new Error(`Encoded video exceeds max size limit (${info.size} > ${maxBytes} bytes)`);
    }
  }

  // Extract cover frame (first second)
  await execFileAsync('ffmpeg', ['-y', '-i', outPath, '-frames:v', '1', coverPath]);

  const durationMs = await probeDurationMs(outPath);
  const info = await stat(outPath);
  console.log(JSON.stringify({ ok: true, videoPath: outPath, coverPath, sizeBytes: info.size, durationMs }, null, 2));
}

async function runGuardedCommand(flags, rest) {
  if (rest.length === 0) throw new Error('run requires `-- <command> [args...]`');
  const timeoutMs = Number(flags['timeout-sec'] || '300') * 1000;
  const lockFile = flags['lock-file'] ? resolve(flags['lock-file']) : null;

  const child = spawn(rest[0], rest.slice(1), { stdio: 'inherit', detached: true });
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    console.error(`HARD TIMEOUT (${timeoutMs / 1000}s) reached — killing process group ${child.pid}`);
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  timer.unref();

  try {
    const code = await new Promise((resolveExit, rejectExit) => {
      child.on('error', rejectExit);
      child.on('exit', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 128 : 1)));
    });
    clearTimeout(timer);
    if (timedOut) process.exit(124);
    process.exit(code);
  } finally {
    if (lockFile) await unlink(lockFile).catch(() => {});
  }
}

async function main() {
  const [mode, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseFlags(argv);
  if (mode === 'encode') return runEncode(flags);
  if (mode === 'run') return runGuardedCommand(flags, rest);
  console.error('Usage: node scripts/record-cdp-session.mjs <encode|run> [options]');
  process.exit(1);
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
