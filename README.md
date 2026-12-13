# Audio compliance layer

Checks what's **said** in a video, not just what's shown.

Brands give creators an approved script. This takes the recorded video and does the following:

1. Checks the speech against the approved lines, claims and banned phrases, with timestamps.
2. Cuts the video down to the approved lines.
3. Re-templates the cut into one ad per product and format.

Everything is deterministic and runs locally, with no LLM involved.

The demo case is creator (UGC) video. The same check works for voiceovers, AI-generated voices and dubs.

## Architecture

```mermaid
flowchart TD
    take[/"take.mp4"/] --> T["<b>1. Transcribe</b><br/>Whisper → word timestamps"]
    T --> C["<b>2. Check</b><br/>text + meaning similarity<br/>per approved line and claim"]
    script[("script.json<br/>claims · banned phrases")] -.-> C
    C --> V{"verdict"}
    V -- "re-take needed" --> R(["flags + report only"])
    V -- "ready for sign-off" --> X["<b>3. Cut</b><br/>ffmpeg keeps approved lines,<br/>loudness, captions"]
    V -- "ready for sign-off" --> K["<b>4. Cards</b><br/>HTML template → headless Chromium<br/>per product × format"]
    feed[("products.json<br/>template")] -.-> K
    X --> A["<b>5. Assemble</b><br/>ffmpeg: clip + cards"]
    K --> A
    A --> ads[/"one ad per product × format<br/>9:16 · 4:5 · 1:1"/]
```

| Step | File | What it does |
|---|---|---|
| Transcribe | `src/transcribe.js` | Speech → words with start/end times. Primed with brand names only, never the script, so it can't "hear" lines that weren't said. |
| Check | `src/check.js` | Matches each approved line to the spoken words; flags reworded claims, off-script speech, banned phrases, missing lines. |
| Cut + assemble | `src/video.js` | ffmpeg filter graphs: trim to approved lines, loudness, burned-in captions, join clip and cards. |
| Cards | `src/cards.js` | Hook, product, claim and end cards as HTML, rendered per product and format. |
| Pipeline | `pipeline.js` | Runs the steps above; CLI entry point. |
| Studio | `server.js`, `web/index.html` | Local web UI over the pipeline (Node's built-in `http`, vanilla JS). |

## How the check decides

For each approved line, in order, it finds the closest span of spoken words:

| What was said | Result |
|---|---|
| Near word-for-word (text similarity ≥ 80, claims ≥ 85) | `matched`, kept |
| Same meaning, other words (MiniLM similarity ≥ 0.75) | `paraphrased`, kept |
| A claim in other words, or with a key word dropped | `reworded`, sent to review, cut |
| Not said | `missing`; a re-take if the line is required |
| Speech no line accounts for (3+ real words) | `off-script`, sent to review, cut |
| A banned phrase, anywhere | `blocked`, cut |

The dropped-word rule matters for claims. *"Reduces dark spots in 4 weeks"* is 93% similar to *"Visibly reduces dark spots in 4 weeks"*, but it is a stronger claim, so every claim word longer than three letters must be spoken.

Two verdicts come out:
- **As recorded:** approved, needs review, re-take needed, or blocked.
- **After cut:** ready for sign-off, if every required line survives the cut.

Claims also appear on the template's claim card with their footnote, so the ad is compliant even when the creator skips them.

## Run it

Requires [Node.js](https://nodejs.org/) 20+ and [ffmpeg](https://ffmpeg.org/download.html) on `PATH`.

```bash
npm install
npx playwright install chromium
```

**Command line.** The first run downloads the speech and similarity models (about 700 MB).

```bash
node pipeline.js takes/sample_offscript.mp4               # full run → out/sample_offscript/
node pipeline.js takes/sample_offscript.mp4 --check-only  # speech check only
npm test                                                  # check rules, no audio needed
```

```
  [block] off-script at 5.5s: Honestly, this stuff removes dark spots permanently, like overnight.
  [review] off-script at 15.5s: By the way, my cat also hates mornings, so that is a whole thing.
as recorded: blocked | after cut: ready for sign-off
```

**Studio.** Run `npm start`, then open http://127.0.0.1:8765. In the studio you can:
- upload a take, run the check or the full pipeline, click a flag to jump to that moment, and play the generated ads;
- edit the template, script, claims and product feed, with a live card preview.

The two sample takes in `takes/` use a computer-generated voice: one follows the script, one goes off it.

Outputs in `out/<take>/`:
- `result.json`: lines, flags, verdicts and per-word states
- `clean.mp4`: the take cut to approved lines
- `card_*.png`: the rendered template cards
- `ad_<sku>_<format>.mp4`: the finished ads
- `run.json`: step timings

## Limits

- Thresholds are hand-tuned on a few takes from one speaker, not fitted on a dataset.
- English only so far; Indian languages would need dedicated speech models such as IndicConformer.
- All off-script speech goes to review. Nothing yet separates harmless chat from a possible claim.
