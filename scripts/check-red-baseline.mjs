#!/usr/bin/env node
/**
 * Brownfield Known-Red Test Baseline Diff Checker (zero external dependencies)
 *
 * Enforces "zero NEW regressions" while forbidding invalid or expired baseline entries:
 *   node scripts/check-red-baseline.mjs \
 *     --baseline ./known-red-baseline.json \
 *     --failures ./current-failures.json \
 *     [--today 2026-06-01]
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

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

export function evaluateRedBaseline({ baseline, failedTests, today = new Date().toISOString().slice(0, 10) }) {
  if (!ISO_DATE.test(today)) {
    throw new Error(`Invalid today date format (expected YYYY-MM-DD): ${today}`);
  }
  const activeKnown = new Map();
  const expiredEntries = [];

  for (const entry of baseline?.entries ?? []) {
    if (!entry.testId || !entry.expiresOn || !entry.ticket || !ISO_DATE.test(entry.expiresOn)) {
      throw new Error(`Invalid baseline entry (requires testId, ticket, and YYYY-MM-DD expiresOn): ${JSON.stringify(entry)}`);
    }
    if (entry.expiresOn < today) {
      expiredEntries.push(entry);
    } else {
      activeKnown.set(entry.testId, entry);
    }
  }

  const failures = Array.isArray(failedTests) ? failedTests : failedTests?.failedTests ?? [];
  const newRegressions = [];
  const matchedKnown = [];

  for (const testId of failures) {
    if (activeKnown.has(testId)) {
      matchedKnown.push(testId);
    } else {
      newRegressions.push(testId);
    }
  }

  const fixedSinceBaseline = [...activeKnown.keys()].filter(id => !failures.includes(id));

  return {
    ok: newRegressions.length === 0 && expiredEntries.length === 0,
    newRegressions,
    expiredEntries,
    matchedKnown,
    fixedSinceBaseline,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.baseline || !args.failures) {
    console.error('Usage: node scripts/check-red-baseline.mjs --baseline <known-red-baseline.json> --failures <failures.json> [--today YYYY-MM-DD]');
    process.exitCode = 1;
    return;
  }
  const baseline = JSON.parse(await readFile(resolve(args.baseline), 'utf8'));
  const failures = JSON.parse(await readFile(resolve(args.failures), 'utf8'));
  const result = evaluateRedBaseline({ baseline, failedTests: failures, today: args.today });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
