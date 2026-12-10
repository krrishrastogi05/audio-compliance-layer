// Speech to words with start and end times, using Whisper (runs locally on CPU).

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { pipeline } from '@huggingface/transformers';

const run = promisify(execFile);
let recognizer;

// Decodes the audio track to 16 kHz mono samples, the format Whisper expects.
async function decodeAudio(video) {
  const { stdout } = await run('ffmpeg',
    ['-nostdin', '-loglevel', 'error', '-i', video, '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 30 });
  return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / 4);
}

// Returns [{ w: word, s: start, e: end }], cached in `cacheFile` until the video changes.
//
// `vocabulary` (brand and product names) is given to Whisper as "previous text", so it spells
// them right instead of guessing ("Lumariglow"). It must never contain the script:
// Whisper would then "hear" approved lines that were never said.
export async function transcribe(video, cacheFile, { language = 'en', vocabulary = [] } = {}) {
  if (fs.existsSync(cacheFile) && fs.statSync(cacheFile).mtimeMs > fs.statSync(video).mtimeMs) {
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  }
  recognizer ??= pipeline('automatic-speech-recognition', 'onnx-community/whisper-small_timestamped', { dtype: 'q8' });
  const recognize = await recognizer;

  // Whisper's prompt format: <|startofprev|> previous text, then the usual start tokens.
  const prompt = `<|startofprev|> ${vocabulary.join(', ')}<|startoftranscript|><|${language}|><|transcribe|>`;
  const result = await recognize(await decodeAudio(video), {
    language, task: 'transcribe', return_timestamps: 'word', chunk_length_s: 30,
    decoder_input_ids: recognize.tokenizer.encode(prompt, { add_special_tokens: false }),
  });
  const round = (t) => Math.round(t * 100) / 100;
  const words = result.chunks
    .map((c) => ({ w: c.text.trim(), s: round(c.timestamp[0]), e: round(c.timestamp[1] ?? c.timestamp[0]) }))
    .filter((word) => word.w);
  fs.writeFileSync(cacheFile, JSON.stringify(words));
  return words;
}
