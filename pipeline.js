// One take in -> transcript -> speech check -> cut to approved lines -> one ad per product × format.
//
//   node pipeline.js takes/sample_offscript.mp4
//   node pipeline.js takes/sample_offscript.mp4 --check-only

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORMATS, cardHtml, renderPngs } from './src/cards.js';
import { checkSpeech } from './src/check.js';
import { transcribe } from './src/transcribe.js';
import { assembleAd, cutToLines, writeCaptions } from './src/video.js';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const BRAND_DIR = path.join(ROOT, 'brand');
export const OUT_DIR = path.join(ROOT, 'out');

const readJson = (file) => JSON.parse(fs.readFileSync(path.join(BRAND_DIR, file), 'utf8'));

// brand.json: claims, banned phrases, ad template. script.json: approved lines. products.json: product feed.
export function loadBrand() {
  return { brand: readJson('brand.json'), script: readJson('script.json'), products: readJson('products.json') };
}

const slug = (format) => format.replace(':', 'x'); // "9:16" -> "9x16" for file names
const cardFile = (product, kind, format) => `card_${product.sku}_${kind}_${slug(format)}.png`;

// Runs the pipeline on one take and writes everything to out/<take name>/.
// Ads are only made when the check says the take is usable after cutting.
// onStep(step, detail) reports progress (the studio uses it for its step list).
export async function processTake(take, { full = true, onStep = () => {} } = {}) {
  const name = path.parse(take).name;
  const out = path.join(OUT_DIR, name);
  fs.mkdirSync(out, { recursive: true });
  const { brand, script, products } = loadBrand();
  const timings = {};

  // Runs one named step, reporting its start and timing it.
  async function step(stepName, work) {
    onStep(stepName, '');
    const started = performance.now();
    const result = await work();
    timings[stepName] = Math.round(performance.now() - started) / 1000;
    return result;
  }

  const vocabulary = [...new Set([brand.name, ...products.map((p) => p.name), ...(brand.vocabulary ?? [])])];
  const words = await step('transcribe', () =>
    transcribe(take, path.join(out, 'words.json'), { language: script.language, vocabulary }));
  const result = await step('check', () => checkSpeech(words, script.lines, brand.banned_phrases));
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 1));

  if (full && result.verdict.after_cut === 'ready for sign-off') {
    const template = brand.template;
    const segments = template.segments.filter((s) => s.on !== false || s.type === 'creator');
    const formats = template.formats.filter((f) => FORMATS[f]);
    if (!formats.length) formats.push('9:16');
    const cardKinds = segments.filter((s) => s.type !== 'creator').map((s) => s.type);

    await step('cut', async () => {
      const clip = await cutToLines(take, result.keep, path.join(out, 'clean.mp4'));
      const keptWords = result.words.filter((_, k) => result.state[k] === 'kept');
      for (const format of formats) {
        writeCaptions(keptWords, clip, path.join(out, `captions_${slug(format)}.ass`), ...FORMATS[format]);
      }
    });

    await step('cards', async () => {
      for (const file of fs.readdirSync(out)) {
        if (/^(ad_.*\.mp4|card_.*\.png)$/.test(file)) fs.unlinkSync(path.join(out, file));
      }
      const jobs = formats.flatMap((format) => products.flatMap((product) => cardKinds.map((kind) => ({
        html: cardHtml(kind, brand, product, format, ROOT), format, file: path.join(out, cardFile(product, kind, format)),
      }))));
      await renderPngs(jobs);
    });

    await step('ads', async () => {
      const jobs = formats.flatMap((format) => products.map((product) => () => renderAd(out, segments, format, product, brand)));
      let done = 0;
      onStep('ads', `0/${jobs.length}`);
      // Three encodes at a time: each ffmpeg already uses several cores, and a laptop stays usable.
      await runInParallel(jobs, 3, () => onStep('ads', `${++done}/${jobs.length}`));
    });
  }

  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ timings, full }));
  return result;
}

// Builds one ad from the template segments: the captioned clip plus the still cards.
function renderAd(out, segments, format, product, brand) {
  const parts = segments.map((s) => s.type === 'creator'
    ? { video: 'clean.mp4', captions: `captions_${slug(format)}.ass` }
    : { image: cardFile(product, s.type, format), seconds: s.dur });
  return assembleAd(out, parts, ...FORMATS[format], `ad_${product.sku}_${slug(format)}.mp4`, {
    comment: `${brand.disclosure} | speech checked and cut to approved lines`,
    description: `sku=${product.sku} claim=${product.claim_id} format=${format}`,
  });
}

// Runs async tasks with at most `limit` running at once.
async function runInParallel(tasks, limit, onDone) {
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      await tasks[next++]();
      onDone();
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
}

// Command line: node pipeline.js <take.mp4> [--check-only]
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const take = process.argv[2];
  if (!take) {
    console.log('usage: node pipeline.js <take.mp4> [--check-only]');
    process.exit(1);
  }
  const result = await processTake(take, {
    full: !process.argv.includes('--check-only'),
    onStep: (step, detail) => console.log(`· ${step} ${detail}`),
  });
  for (const f of result.flags) {
    const at = f.start === null ? '-' : `${f.start.toFixed(1)}s`;
    console.log(`  [${f.severity}] ${f.kind} at ${at}: ${f.text.slice(0, 70)}`);
  }
  console.log(`as recorded: ${result.verdict.as_recorded} | after cut: ${result.verdict.after_cut}`);
  console.log(`outputs: ${path.join(OUT_DIR, path.parse(take).name)}`);
}
