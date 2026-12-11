// Speech-check rules on hand-made transcripts (no audio needed). Run: npm test

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkSpeech, normalize, textSimilarity } from '../src/check.js';

const SCRIPT = [
  { id: 'hook', type: 'hook', required: true, text: 'I need to tell you about this serum.' },
  { id: 'claim', type: 'claim', required: false, claim_id: 'C1', text: 'It visibly reduces dark spots in four weeks.' },
  { id: 'cta', type: 'cta', required: true, text: 'Tap the link to try it.' },
];
const BANNED = ['permanently'];

// Turns a sentence into a transcript with made-up timings.
const words = (text) => text.split(' ').map((w, i) => ({ w, s: i * 0.4, e: i * 0.4 + 0.3 }));

test('normalize spells out numbers and drops punctuation', () => {
  assert.equal(normalize('In 4 weeks, 10% off!'), 'in four weeks ten percent off');
});

test('text similarity matches the usual ratio', () => {
  assert.equal(textSimilarity('abc', 'abc'), 100);
  assert.equal(Math.round(textSimilarity('visibly reduces dark spots', 'reduces dark spots')), 82);
});

test('following the script is approved', async () => {
  const result = await checkSpeech(words('I need to tell you about this serum. It visibly reduces dark spots in 4 weeks. Tap the link to try it.'), SCRIPT, BANNED);
  assert.deepEqual(result.verdict, { as_recorded: 'approved', after_cut: 'ready for sign-off', missing_required: [] });
});

test('a banned phrase is blocked and cut out', async () => {
  const result = await checkSpeech(words('I need to tell you about this serum. It removes dark spots permanently overnight trust me. Tap the link to try it.'), SCRIPT, BANNED);
  assert.equal(result.verdict.as_recorded, 'blocked');
  assert.equal(result.verdict.after_cut, 'ready for sign-off');
  const kept = result.words.filter((_, k) => result.state[k] === 'kept').map((w) => w.w);
  assert.ok(!kept.includes('permanently'));
});

test('a claim with a dropped qualifier goes to review', async () => {
  const result = await checkSpeech(words('I need to tell you about this serum. It reduces dark spots in 4 weeks. Tap the link to try it.'), SCRIPT, BANNED);
  const claim = result.lines[1];
  assert.equal(claim.status, 'reworded');
  assert.deepEqual(claim.dropped, ['visibly']);
  assert.equal(claim.kept, false);
  assert.equal(result.verdict.as_recorded, 'needs review');
});

test('a missing required line needs a re-take', async () => {
  const result = await checkSpeech(words("I need to tell you about this serum. Anyway that's it."), SCRIPT, BANNED);
  assert.equal(result.verdict.after_cut, 're-take needed');
  assert.ok(result.verdict.missing_required.includes('cta'));
});
