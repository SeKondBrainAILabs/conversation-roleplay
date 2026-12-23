#!/usr/bin/env node
/** Read two JSON files and produce a new QA brief. No config, service or run access. */
import { readFileSync, writeFileSync } from 'node:fs';
import { compileRegression } from './regression.mjs';
import { assert } from './util.mjs';

const input = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw Error('A campaign or review file is unreadable or invalid JSON.');
  }
};
try {
  const args = process.argv.slice(2);
  assert(
    args.length === 5,
    'Use compile-review.mjs synthetic.json review.json SCENARIO STEP new.json',
  );
  const [campaign, draft, scenarioId, stepId, output] = args;
  const brief = compileRegression(
    input(campaign),
    input(draft),
    scenarioId,
    stepId,
  );
  writeFileSync(output, JSON.stringify(brief, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  console.log('Created a new QA brief. No campaign was run.');
} catch (err) {
  console.error(
    err.code === 'EEXIST' ? 'Choose a new output file.' : err.message,
  );
  process.exitCode = 1;
}
