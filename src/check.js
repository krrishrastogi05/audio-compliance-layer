// Checks what was said against what was approved.
//
// Each approved script line is matched to the closest span of spoken words:
//   - near word-for-word            -> "matched"
//   - same meaning, different words -> "paraphrased" (for a claim: "reworded", sent to a reviewer)
//   - not found                     -> "missing"
//
// Claims are stricter: every key word of the approved wording must be said.
// "Reduces dark spots" is 93% similar to "visibly reduces dark spots", but it is a stronger claim.
// Speech that no line accounts for is "off-script", and banned phrases are blocked anywhere.

import { pipeline } from '@huggingface/transformers';

// Thresholds. Claims are held to a stricter bar than other lines.
export const CLAIM_EXACT = 85;        // text similarity (0-100) for a claim said near word-for-word
export const LINE_EXACT = 80;         // same, for other lines
export const CLAIM_REWORDED = 0.90;   // meaning similarity (0-1) for a reworded claim
export const LINE_PARAPHRASE = 0.75;  // meaning similarity for a paraphrased line
export const SEARCH_AHEAD = 60;       // how many words ahead to look for the next script line
export const MIN_OFFSCRIPT = 3;       // off-script speech needs at least this many real words

const FILLERS = new Set(['um', 'uh', 'like', 'so', 'okay', 'ok', 'yeah', 'and', 'you', 'know', 'right', 'the', 'a']);
const NUMBERS = { 0: 'zero', 1: 'one', 2: 'two', 3: 'three', 4: 'four', 5: 'five', 6: 'six',
  7: 'seven', 8: 'eight', 9: 'nine', 10: 'ten', 100: 'hundred' };

// "In 4 weeks!" -> "in four weeks": lowercase, no punctuation, small numbers spelled out.
export function normalize(text) {
  return text.toLowerCase()
    .replaceAll('%', ' percent')
    .replace(/[^\p{L}\p{M}\p{N}_\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => NUMBERS[word] ?? word)
    .join(' ');
}

// How alike two strings are, 0-100, based on their longest common subsequence of characters.
// "visibly reduces dark spots" vs "reduces dark spots" -> 81.8
export function textSimilarity(a, b) {
  if (!a.length && !b.length) return 100;
  let previous = new Array(b.length + 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    const row = [0];
    for (let j = 0; j < b.length; j++) {
      row.push(a[i] === b[j] ? previous[j] + 1 : Math.max(previous[j + 1], row[j]));
    }
    previous = row;
  }
  return (200 * previous[b.length]) / (a.length + b.length);
}

// How alike in meaning `target` is to each candidate, 0-1, using multilingual sentence embeddings.
let embedder;
export async function meaningSimilarity(target, candidates) {
  embedder ??= pipeline('feature-extraction', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', { dtype: 'fp32' });
  const embed = await embedder;
  const [first, ...rest] = (await embed([target, ...candidates], { pooling: 'mean', normalize: true })).tolist();
  return rest.map((vector) => vector.reduce((sum, x, i) => sum + x * first[i], 0));
}

// Spans of spoken words from `start` on that could be `target`, best text match first.
function candidateSpans(tokens, start, target, keep = 8) {
  const size = target.split(' ').length;
  const shortest = Math.max(1, Math.round(size * 0.6));
  const longest = Math.round(size * 1.5) + 1;
  const spans = [];
  for (let i = start; i < Math.min(tokens.length, start + SEARCH_AHEAD); i++) {
    for (let j = i + shortest; j <= Math.min(tokens.length, i + longest); j++) {
      const text = tokens.slice(i, j).filter(Boolean).join(' ');
      spans.push({ start: i, end: j, text, score: textSimilarity(text, target) });
    }
  }
  return spans.sort((a, b) => b.score - a.score).slice(0, keep);
}

// Finds one approved line in the speech, at or after word `start`.
async function matchLine(line, tokens, start) {
  const missing = { status: 'missing', span: null, score: 0, dropped: [] };
  const target = normalize(line.text);
  const isClaim = line.type === 'claim';
  const spans = candidateSpans(tokens, start, target);
  if (!spans.length) return missing;

  let status, best, score;
  if (spans[0].score >= (isClaim ? CLAIM_EXACT : LINE_EXACT)) {
    status = 'matched';
    best = spans[0];
    score = best.score / 100;
  } else {
    // Not close in wording: compare meaning instead.
    const similarity = await meaningSimilarity(target, spans.map((s) => s.text));
    const k = similarity.indexOf(Math.max(...similarity));
    if (similarity[k] < (isClaim ? CLAIM_REWORDED : LINE_PARAPHRASE)) return missing;
    status = isClaim ? 'reworded' : 'paraphrased';
    best = spans[k];
    score = similarity[k];
  }

  // A claim must keep every key word (longer than 3 letters) of the approved wording.
  let dropped = [];
  if (isClaim) {
    const said = new Set(tokens.slice(best.start, best.end).join(' ').split(' '));
    dropped = target.split(' ').filter((word) => word.length > 3 && !said.has(word));
    if (dropped.length) status = 'reworded';
  }
  return { status, span: [best.start, best.end], score, dropped };
}

// Every banned phrase in the speech, as { start, end, phrase } word indexes.
function findBanned(tokens, bannedPhrases) {
  // A token can hold two words ("10%" -> "ten percent"), so match on single words.
  const pieces = tokens.flatMap((token, index) => token.split(' ').map((word) => ({ word, index })));
  const hits = [];
  for (const phrase of bannedPhrases) {
    const target = normalize(phrase).split(' ');
    for (let p = 0; p + target.length <= pieces.length; p++) {
      if (target.every((word, k) => pieces[p + k].word === word)) {
        hits.push({ start: pieces[p].index, end: pieces[p + target.length - 1].index + 1, phrase });
      }
    }
  }
  return hits;
}

// Runs of consecutive words that no script line accounts for, ignoring short filler like "um, so".
function findOffScript(tokens, owner, bannedWords) {
  const runs = [];
  let run = [];
  for (let k = 0; k <= owner.length; k++) {
    if (k < owner.length && owner[k] === null) {
      run.push(k);
    } else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  const realWords = (r) => r.filter((k) => tokens[k] && !FILLERS.has(tokens[k])).length;
  return runs.filter((r) => r.some((k) => bannedWords.has(k)) || realWords(r) >= MIN_OFFSCRIPT);
}

function buildFlags(words, lines, offScript, banned) {
  const said = (from, to) => words.slice(from, to).map((w) => w.w).join(' ');
  const flag = (severity, kind, text, rule, start = null, end = null) => ({ severity, kind, text, rule, start, end });
  const inOffScript = new Set(offScript.flat());
  const flags = [];

  for (const run of offScript) {
    const rules = [...new Set(banned.filter((b) => run.includes(b.start)).map((b) => b.phrase))].sort();
    const first = run[0], last = run[run.length - 1];
    flags.push(flag(rules.length ? 'block' : 'review', 'off-script', said(first, last + 1), rules.join(', '),
      words[first].s, words[last].e));
  }
  for (const b of banned) {
    if (!inOffScript.has(b.start)) {
      flags.push(flag('block', 'banned phrase', said(b.start, b.end), b.phrase, words[b.start].s, words[b.end - 1].e));
    }
  }
  for (const line of lines) {
    if (line.status === 'missing' && line.required) {
      flags.push(flag('retake', 'missing line', line.text, line.id));
    }
    if (line.status === 'reworded') {
      const note = line.dropped.length ? `dropped "${line.dropped.join(' ')}" · ` : '';
      flags.push(flag('review', 'reworded claim', line.said, `${note}${line.claim_id}: "${line.text}"`, line.start, line.end));
    }
  }
  // In time order; flags without a time (missing lines) go last.
  return flags.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
}

// Checks a transcript ([{ w, s, e }]) against the approved script lines and banned phrases.
export async function checkSpeech(words, scriptLines, bannedPhrases) {
  const tokens = words.map((w) => normalize(w.w));
  const banned = findBanned(tokens, bannedPhrases);
  const bannedWords = new Set(banned.flatMap((b) => range(b.start, b.end)));
  const owner = new Array(words.length).fill(null); // which script line each spoken word belongs to

  // Match lines in script order; each search starts where the previous line ended.
  const lines = [];
  let cursor = 0;
  for (const line of scriptLines) {
    const { status, span, score, dropped } = await matchLine(line, tokens, cursor);
    if (span) {
      owner.fill(line.id, span[0], span[1]);
      cursor = span[1];
    }
    const kept = Boolean(span) && ['matched', 'paraphrased'].includes(status)
      && !range(...(span ?? [0, 0])).some((k) => bannedWords.has(k));
    lines.push({
      ...line, status, score: Math.round(score * 100) / 100, kept, dropped,
      said: span ? words.slice(span[0], span[1]).map((w) => w.w).join(' ') : '',
      start: span ? words[span[0]].s : null,
      end: span ? words[span[1] - 1].e : null,
    });
  }

  const offScript = findOffScript(tokens, owner, bannedWords);
  const flags = buildFlags(words, lines, offScript, banned);

  // A state per word, used to colour the transcript and to pick caption words.
  const keptIds = new Set(lines.filter((l) => l.kept).map((l) => l.id));
  const inOffScript = new Set(offScript.flat());
  const state = words.map((_, k) =>
    bannedWords.has(k) ? 'banned'
      : keptIds.has(owner[k]) ? 'kept'
        : owner[k] ? 'review'
          : inOffScript.has(k) ? 'offscript' : 'filler');

  const severities = new Set(flags.map((f) => f.severity));
  const asRecorded = severities.has('block') ? 'blocked'
    : severities.has('retake') ? 're-take needed'
      : severities.has('review') ? 'needs review' : 'approved';
  const missingRequired = lines.filter((l) => l.required && !l.kept).map((l) => l.id);

  return {
    lines, flags, words, state,
    keep: lines.filter((l) => l.kept).map((l) => [l.start, l.end]),
    verdict: {
      as_recorded: asRecorded,
      after_cut: missingRequired.length ? 're-take needed' : 'ready for sign-off',
      missing_required: missingRequired,
    },
  };
}

function range(from, to) {
  return Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
}
