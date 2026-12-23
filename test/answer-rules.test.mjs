/** Campaign-level answer rules: opt-in, and campaigns without them are unchanged. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { validateCampaign } from '../src/contracts.mjs';
import { judgedGoal } from '../src/engine.mjs';

const brief = (extra = {}) => ({
  version: 1,
  name: 'rules',
  target: 'demo',
  roles: [{ id: 'a', name: 'A', description: 'tester' }],
  scenarios: [
    { id: 's', title: 'S', worldId: 'w', steps: [{ id: 'x', actorId: 'a', goal: 'Ask.', effect: 'read', maxTurns: 1, dependsOn: [] }] },
  ],
  ...extra,
});

test('the judge sees the rules after the goal, and only when a campaign sets them', () => {
  assert.equal(judgedGoal('Ask.', undefined), 'Ask.');
  assert.equal(judgedGoal('Ask.', []), 'Ask.');
  assert.equal(judgedGoal('Ask.', ['No ids.', 'No jargon.']), 'Ask. No ids. No jargon.');
});

test('answerRules are validated', () => {
  assert.deepEqual(validateCampaign(brief({ answerRules: ['No ids.'] })).answerRules, ['No ids.']);
  assert.equal(validateCampaign(brief()).answerRules, undefined);
  for (const bad of [[], 'No ids.', [''], ['x'.repeat(501)], Array(11).fill('No ids.')])
    assert.throws(() => validateCampaign(brief({ answerRules: bad })), /answerRules/);
});

test('every other example brief declares no rules, so its grading is unchanged', () => {
  for (const name of readdirSync(new URL('../examples/', import.meta.url))) {
    if (!name.endsWith('.json')) continue;
    const campaign = JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8'));
    if (campaign.version !== 1 || !campaign.scenarios) continue;
    if (name === 'kemory-ask2-own-corpus.json') {
      assert.equal(validateCampaign(campaign).answerRules.length, 2);
      continue;
    }
    assert.equal(campaign.answerRules, undefined, name);
  }
});
