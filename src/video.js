// ffmpeg steps: cut a take to its approved lines, caption it, and assemble ads.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const FPS = 30;
const PAD = 0.12; // seconds of air kept around each approved line
const AUDIO = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

// Runs ffmpeg inside `cwd` and throws its error output if it fails.
async function ffmpeg(args, cwd) {
  try {
    await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd, maxBuffer: 1 << 26 });
  } catch (error) {
    throw new Error(`ffmpeg failed: ${String(error.stderr || error.message).trim().slice(-600)}`);
  }
}

// Filter that scales and centre-crops video to exactly width × height.
function fill(width, height) {
  return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${FPS},setsar=1`;
}

// Joins only the approved [start, end] ranges of the take into a 9:16 clip at `out`.
// Returns the kept segments as { from, to, offset } so captions can be re-timed onto the clip.
export async function cutToLines(take, keep, out) {
  if (!keep.length) throw new Error('nothing approved to keep: a re-take is needed');
  const segments = [];
  let offset = 0;
  for (const [start, end] of keep) {
    const from = Math.max(0, start - PAD), to = end + PAD;
    segments.push({ from, to, offset });
    offset += to - from;
  }

  let graph = segments.map((s, i) =>
    `[0:v]trim=${s.from}:${s.to},setpts=PTS-STARTPTS,${fill(1080, 1920)}[v${i}];` +
    `[0:a]atrim=${s.from}:${s.to},asetpts=PTS-STARTPTS,${AUDIO}[a${i}];`).join('');
  graph += segments.map((_, i) => `[v${i}][a${i}]`).join('');
  graph += `concat=n=${segments.length}:v=1:a=1[v][a];[a]loudnorm=I=-16:TP=-1.5[an]`;

  await ffmpeg(['-i', path.resolve(take), '-filter_complex', graph, '-map', '[v]', '-map', '[an]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.basename(out)], path.dirname(out));
  return segments;
}

// Writes ASS subtitles for the kept words, re-timed onto the cut clip and sized for the format.
export function writeCaptions(words, segments, out, width, height, wordsPerLine = 4) {
  const time = (t) => `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}`;

  // Move each word from its time in the take to its time in the cut clip.
  const timed = [];
  for (const word of words) {
    const segment = segments.find((s) => s.from <= word.s && word.s < s.to);
    if (segment) {
      timed.push({ text: word.w, start: segment.offset + word.s - segment.from, end: segment.offset + Math.min(word.e, segment.to) - segment.from });
    }
  }

  const events = [];
  for (let i = 0; i < timed.length; i += wordsPerLine) {
    const group = timed.slice(i, i + wordsPerLine);
    events.push(`Dialogue: 0,${time(group[0].start)},${time(group.at(-1).end)},Cap,,0,0,0,,${group.map((w) => w.text).join(' ')}`);
  }

  const size = Math.round(64 * Math.max(0.8, height / 1920));
  const margin = Math.round(height * 0.2);
  fs.writeFileSync(out, `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Noto Sans,${size},&H00FFFFFF,&H00FFFFFF,&H00171B2B,&H80000000,-1,0,0,0,100,100,0,0,1,5,0,2,80,80,${margin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`);
}

// Joins the parts in order into one ad. File names are relative to `folder`.
// A part is either { video, captions } (the cut clip) or { image, seconds } (a template card).
export async function assembleAd(folder, parts, width, height, outName, metadata) {
  const inputs = [];
  let graph = '';
  parts.forEach((part, i) => {
    if (part.video) {
      inputs.push('-i', part.video);
      graph += `[${i}:v]${fill(width, height)},subtitles=${part.captions},format=yuv420p[v${i}];[${i}:a]${AUDIO}[a${i}];`;
    } else {
      // A still image shown for `seconds`, with silence so every part has audio for concat.
      inputs.push('-framerate', String(FPS), '-loop', '1', '-t', String(part.seconds), '-i', part.image);
      graph += `[${i}:v]${fill(width, height)},format=yuv420p,fade=t=in:d=0.2[v${i}];` +
        `anullsrc=r=48000:cl=stereo,atrim=0:${part.seconds},${AUDIO}[a${i}];`;
    }
  });
  graph += parts.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${parts.length}:v=1:a=1[v][a]`;
  const tags = Object.entries(metadata).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]);

  await ffmpeg([...inputs, '-filter_complex', graph, '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-movflags', '+faststart', ...tags, outName], folder);
}
