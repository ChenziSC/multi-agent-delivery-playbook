#!/usr/bin/env node
/**
 * End-to-End Guarded CDP Screencast Recorder & FFmpeg Evidence Transcoder (zero npm dependencies, Node 22+).
 *
 * Modes:
 *   1. capture — Attach directly to a Chrome CDP tab via built-in WebSocket (`Page.startScreencast`),
 *                save ordered PNG frames for `--duration-sec`, then optionally encode directly to MP4:
 *        node scripts/record-cdp-session.mjs capture \
 *          --cdp http://127.0.0.1:9223 --frames-dir ./frames --duration-sec 10 [--out ./walkthrough.mp4]
 *   2. encode  — Encode ordered PNG/JPG frames into <= 30MB H.264 MP4 + cover PNG + ffprobe duration check:
 *        node scripts/record-cdp-session.mjs encode \
 *          --frames-dir ./frames --out ./evidence/walkthrough.mp4 --cover ./evidence/cover.png [--fps 4] [--max-mb 30]
 *   3. run     — Run any replay command under a strict 300s hard timeout (SIGKILL process group on hang)
 *                with guaranteed `finally` lock-file cleanup (uses `process.exitCode`, NEVER `process.exit()` in try):
 *        node scripts/record-cdp-session.mjs run \
 *          --timeout-sec 300 [--lock-file /tmp/rec.lock] -- <command> [args...]
 */

import { execFile, spawn } from 'node:child_process';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';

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

async function runCapture(flags) {
  const cdpBase = (flags.cdp || 'http://127.0.0.1:9223').replace(/\/+$/, '');
  const framesDir = resolve(flags['frames-dir'] || '');
  const durationSec = Math.min(Number(flags['duration-sec'] || '15'), 300);
  const urlMatch = flags['url-contains'] || '';
  if (!flags['frames-dir']) throw new Error('capture requires --frames-dir');
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('Built-in WebSocket required (Node.js >= 22)');
  }

  await mkdir(framesDir, { recursive: true });
  const targets = await fetch(`${cdpBase}/json/list`).then(r => r.json());
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl && (!urlMatch || (t.url || '').includes(urlMatch)));
  if (!page) throw new Error(`No matching CDP page target found at ${cdpBase}`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let cmdId = 0;
  let frameIndex = 0;
  let fallbackCmdId = -1;
  const pendingWrites = new Set();

  const sendCdp = (method, params = {}) => {
    cmdId += 1;
    ws.send(JSON.stringify({ id: cmdId, method, params }));
    return cmdId;
  };

  await new Promise((resolveDone, rejectDone) => {
    let stopTimer = null;
    ws.addEventListener('error', err => rejectDone(new Error(`CDP WebSocket error: ${err.message || err}`)));
    ws.addEventListener('open', () => {
      sendCdp('Page.enable');
      // Capture an immediate baseline screenshot so static pages with 0 repaints still yield >= 1 valid frame
      fallbackCmdId = sendCdp('Page.captureScreenshot', { format: 'png' });
      sendCdp('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: 1440, maxHeight: 900 });
      stopTimer = setTimeout(() => {
        try {
          sendCdp('Page.stopScreencast');
        } catch {
          // ignore
        }
        ws.close();
        resolveDone();
      }, durationSec * 1000);
    });
    ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        const b64 =
          msg.method === 'Page.screencastFrame'
            ? msg.params?.data
            : msg.id === fallbackCmdId
              ? msg.result?.data
              : null;
        if (b64) {
          frameIndex += 1;
          const file = join(framesDir, `frame-${String(frameIndex).padStart(4, '0')}.png`);
          const p = writeFile(file, Buffer.from(b64, 'base64')).finally(() => pendingWrites.delete(p));
          pendingWrites.add(p);
          if (msg.method === 'Page.screencastFrame' && msg.params?.sessionId !== undefined) {
            sendCdp('Page.screencastFrameAck', { sessionId: msg.params.sessionId });
          }
        }
      } catch {
        // ignore individual frame parse issues
      }
    });
    ws.addEventListener('close', () => {
      if (stopTimer) clearTimeout(stopTimer);
      resolveDone();
    });
  });

  // P1-6: Wait for all in-flight PNG writes to flush before calling ffmpeg!
  await Promise.all([...pendingWrites]);

  if (frameIndex === 0) throw new Error('No screencast frames captured from CDP target');
  if (flags.out) {
    return runEncode({ ...flags, 'frames-dir': framesDir });
  }
  console.log(JSON.stringify({ ok: true, framesDir, frameCount: frameIndex }, null, 2));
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
    // CRITICAL (P0-2): Set process.exitCode instead of calling process.exit() so finally ALWAYS runs!
    process.exitCode = timedOut ? 124 : code;
  } finally {
    clearTimeout(timer);
    if (lockFile) await unlink(lockFile).catch(() => {});
  }
}

async function main() {
  const [mode, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseFlags(argv);
  if (mode === 'capture') return runCapture(flags);
  if (mode === 'encode') return runEncode(flags);
  if (mode === 'run') return runGuardedCommand(flags, rest);
  console.error('Usage: node scripts/record-cdp-session.mjs <capture|encode|run> [options]');
  process.exitCode = 1;
}

main().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
