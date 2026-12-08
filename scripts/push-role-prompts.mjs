#!/usr/bin/env node
/**
 * Compile SSOT role prompts and push them to L1 Gateway Role API with read-back SHA-256 verification.
 *
 * Usage:
 *   node scripts/push-role-prompts.mjs \
 *     --gateway http://127.0.0.1:18780 \
 *     --config templates/project-config.example.json \
 *     [--overlay ./prompts-overlay]
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROLES = ['leader', 'architect', 'developer', 'reviewer', 'validator', 'incident'];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      args[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const sha256 = str => createHash('sha256').update(str, 'utf8').digest('hex');

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const gatewayUrl = (args.gateway || process.env.GATEWAY_BASE_URL || '').replace(/\/+$/, '');
  const configPath = args.config;
  const overlayDir = args.overlay ? resolve(args.overlay) : null;

  if (!gatewayUrl || !configPath) {
    console.error('Usage: node scripts/push-role-prompts.mjs --gateway <url> --config <project-config.json> [--overlay <dir>]');
    process.exit(1);
  }

  const config = JSON.parse(await readFile(resolve(configPath), 'utf8'));
  const baseCommon = await readFile(join(ROOT, 'templates/prompts/_common.md'), 'utf8');
  const overlayCommon = overlayDir ? await readOptional(join(overlayDir, '_common.md')) : '';

  for (const role of ROLES) {
    const botId = config.roles?.[role]?.botId;
    if (!botId) continue;
    const roleBody = await readFile(join(ROOT, `templates/prompts/roles/${role}.md`), 'utf8');
    const overlayRole = overlayDir ? await readOptional(join(overlayDir, `${role}.md`)) : '';
    const compiled = [baseCommon.trim(), overlayCommon.trim(), roleBody.trim(), overlayRole.trim()]
      .filter(Boolean)
      .join('\n\n---\n\n') + '\n';
    const expectedHash = sha256(compiled);

    const putRes = await fetch(`${gatewayUrl}/gateway/roles/${encodeURIComponent(botId)}/prompt`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role, content: compiled, sha256: expectedHash }),
    });
    if (!putRes.ok) {
      throw new Error(`Failed pushing prompt for ${role} (${botId}): HTTP ${putRes.status}`);
    }

    // Read-back digest verification
    const getRes = await fetch(`${gatewayUrl}/gateway/roles/${encodeURIComponent(botId)}/prompt`);
    if (!getRes.ok) {
      throw new Error(`Failed reading back prompt for ${role} (${botId}): HTTP ${getRes.status}`);
    }
    const readBack = await getRes.json();
    const actualHash = readBack.sha256 || sha256(readBack.content || '');
    if (actualHash !== expectedHash) {
      throw new Error(`Prompt digest mismatch after push for ${role} (${botId}): expected ${expectedHash}, got ${actualHash}`);
    }
    console.log(`OK: pushed & verified ${role} -> ${botId} (sha256=${expectedHash.slice(0, 12)})`);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
