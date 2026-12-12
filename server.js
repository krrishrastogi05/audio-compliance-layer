// Local web studio for the pipeline (Node's built-in http module, no framework).
//
//   node server.js   ->  http://127.0.0.1:8765

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import * as check from './src/check.js';
import { FORMATS, cardHtml } from './src/cards.js';
import { BRAND_DIR, OUT_DIR, ROOT, loadBrand, processTake } from './pipeline.js';

const run = promisify(execFile);
const PORT = Number(process.argv[2]) || 8765;
const TAKES = path.join(ROOT, 'takes');
const PACKSHOTS = path.join(BRAND_DIR, 'packshots');
const SERVED_DIRS = [TAKES, OUT_DIR, PACKSHOTS, path.join(ROOT, 'web')]; // only these folders are served
const PRODUCT_FIELDS = ['sku', 'name', 'size', 'price', 'color', 'claim_id', 'image'];
const THRESHOLDS = ['CLAIM_EXACT', 'CLAIM_REWORDED', 'LINE_EXACT', 'LINE_PARAPHRASE', 'SEARCH_AHEAD', 'MIN_OFFSCRIPT'];
const TYPES = { '.html': 'text/html; charset=utf-8', '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const safeName = (name) => String(name).replace(/[^A-Za-z0-9_-]+/g, '_');

// One pipeline run at a time. The page polls /api/job to show progress.
let job = { running: false, take: null, steps: [], error: null };

function fileUrl(file) {
  return `/files/${path.relative(ROOT, file).split(path.sep).join('/')}?v=${Math.floor(fs.statSync(file).mtimeMs)}`;
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

function listTakes() {
  return fs.readdirSync(TAKES).filter((f) => f.endsWith('.mp4')).sort().map((file) => {
    const name = path.parse(file).name;
    const out = path.join(OUT_DIR, name);
    const ads = fs.existsSync(out) ? fs.readdirSync(out).filter((f) => /^ad_.*\.mp4$/.test(f)).length : 0;
    return { name, url: fileUrl(path.join(TAKES, file)), verdict: readJson(path.join(out, 'result.json'))?.verdict ?? null, ads };
  });
}

// The saved check result for a take, plus links to its cut clip and ads.
function loadResult(name) {
  const out = path.join(OUT_DIR, name);
  const result = readJson(path.join(out, 'result.json'));
  if (!result) return null;
  result.run = readJson(path.join(out, 'run.json')) ?? {};
  const clean = path.join(out, 'clean.mp4');
  result.clean = fs.existsSync(clean) ? fileUrl(clean) : null;
  result.ads = fs.readdirSync(out).filter((f) => /^ad_.*\.mp4$/.test(f)).sort().map((file) => {
    const [, sku, format] = file.match(/^ad_(.+)_(\d+x\d+)\.mp4$/); // ad_<sku>_<9x16>.mp4
    return { url: fileUrl(path.join(out, file)), sku, fmt: format.replace('x', ':') };
  });
  return result;
}

// Writes edits from the studio back to brand/, after checking their shape.
function save(data) {
  const write = (file, value) => fs.writeFileSync(path.join(BRAND_DIR, file), JSON.stringify(value, null, 2) + '\n');
  if (data.brand) {
    if (typeof data.brand.claims !== 'object' || typeof data.brand.template !== 'object') throw new Error('brand needs claims and template');
    write('brand.json', data.brand);
  }
  if (data.script) {
    if (!(data.script.lines ?? []).every((l) => l.id && l.type && l.text)) throw new Error('every script line needs id, type and text');
    write('script.json', data.script);
  }
  if (data.products) {
    const products = data.products.map((p) => Object.fromEntries(PRODUCT_FIELDS.map((k) => [k, String(p[k] ?? '')])));
    for (const p of products) p.sku = p.sku.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'SKU';
    if (new Set(products.map((p) => p.sku)).size !== products.length) throw new Error('SKUs must be unique');
    write('products.json', products);
  }
}

async function runJob(name, full) {
  // Marks `stepName` as running and any other running step as done.
  const onStep = (stepName, detail = '') => {
    for (const s of job.steps) {
      if (s.status === 'running' && s.name !== stepName) {
        s.status = 'done';
        s.secs = Math.round((Date.now() - s.startedAt) / 100) / 10;
      }
      if (s.name === stepName) {
        if (s.status !== 'running') Object.assign(s, { status: 'running', startedAt: Date.now() });
        s.detail = detail;
      }
    }
  };
  try {
    await processTake(path.join(TAKES, `${name}.mp4`), { full, onStep });
    onStep(null);
    // Steps that never ran were skipped (the check said a re-take is needed).
    for (const s of job.steps) if (s.status === 'pending') s.status = 'skipped';
  } catch (error) {
    console.error(error);
    job.error = error.message;
    for (const s of job.steps) if (s.status === 'running') s.status = 'error';
  } finally {
    job.running = false;
  }
}

const jobStatus = () => ({ ...job, steps: job.steps.map(({ startedAt, ...s }) => s) });

// Saves an uploaded take. Re-encodes it to H.264 MP4 unless the browser can already play it.
async function saveUpload(body, filename) {
  const stem = safeName(path.parse(filename).name).slice(0, 50).replace(/^_+|_+$/g, '') || 'take';
  let name = stem;
  for (let n = 2; fs.existsSync(path.join(TAKES, `${name}.mp4`)); n++) name = `${stem}_${n}`;
  const ext = path.extname(filename).toLowerCase().slice(0, 6);
  const tmp = path.join(TAKES, `.upload${ext}`);
  const dest = path.join(TAKES, `${name}.mp4`);
  fs.writeFileSync(tmp, body);
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', tmp]);
  if (stdout.trim() === 'h264' && ext === '.mp4') {
    fs.renameSync(tmp, dest);
  } else {
    await run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-i', tmp, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', dest]);
    fs.unlinkSync(tmp);
  }
  return name;
}

function savePackshot(body, sku, filename) {
  const ext = path.extname(filename).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) throw new Error('packshot must be png, jpg or webp');
  sku = sku.replace(/[^A-Za-z0-9_-]+/g, '-');
  fs.mkdirSync(PACKSHOTS, { recursive: true });
  for (const old of fs.readdirSync(PACKSHOTS).filter((f) => path.parse(f).name === sku)) fs.unlinkSync(path.join(PACKSHOTS, old));
  fs.writeFileSync(path.join(PACKSHOTS, sku + ext), body);
  return `brand/packshots/${sku}${ext}`;
}

// Sends a file, honouring HTTP Range requests so the <video> player can seek.
function sendFile(req, res, file) {
  const size = fs.statSync(file).size;
  let start = 0, end = size - 1, status = 200;
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : size - Number(range[2]);
    end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    status = 206;
  }
  const headers = {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
  };
  if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(status, headers);
  fs.createReadStream(file, { start, end }).pipe(res);
}

function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const query = (key, fallback) => url.searchParams.get(key) ?? fallback;

  if (req.method === 'GET') {
    if (url.pathname === '/') return sendFile(req, res, path.join(ROOT, 'web', 'index.html'));
    if (url.pathname === '/api/state') {
      return sendJson(res, { ...loadBrand(), takes: listTakes(), formats: FORMATS, job: jobStatus(),
        rules: Object.fromEntries(THRESHOLDS.map((k) => [k, check[k]])) });
    }
    if (url.pathname === '/api/job') return sendJson(res, jobStatus());
    if (url.pathname === '/api/result') return sendJson(res, loadResult(safeName(query('take', ''))));
    if (url.pathname.startsWith('/files/')) {
      const file = path.resolve(ROOT, decodeURIComponent(url.pathname.slice('/files/'.length)));
      const allowed = SERVED_DIRS.some((dir) => file.startsWith(dir + path.sep));
      if (allowed && fs.existsSync(file) && fs.statSync(file).isFile()) return sendFile(req, res, file);
    }
  }

  if (req.method === 'POST') {
    const body = await readBody(req);
    if (url.pathname === '/api/save') {
      save(JSON.parse(body));
      return sendJson(res, { ok: true });
    }
    if (url.pathname === '/api/preview') {
      const { kind, brand, product, fmt } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(cardHtml(kind, brand, product, fmt, ROOT));
    }
    if (url.pathname === '/api/run') {
      const request = JSON.parse(body);
      const name = safeName(request.take), full = Boolean(request.full);
      if (!fs.existsSync(path.join(TAKES, `${name}.mp4`))) return sendJson(res, { error: 'no such take' }, 404);
      if (job.running) return sendJson(res, { error: `already processing ${job.take}` }, 409);
      const steps = ['transcribe', 'check', ...(full ? ['cut', 'cards', 'ads'] : [])];
      job = { running: true, take: name, full, error: null,
        steps: steps.map((s) => ({ name: s, status: 'pending', secs: null, detail: '' })) };
      runJob(name, full); // runs in the background
      return sendJson(res, { ok: true });
    }
    if (url.pathname === '/api/upload') return sendJson(res, { name: await saveUpload(body, query('name', 'take.mp4')) });
    if (url.pathname === '/api/packshot') return sendJson(res, { image: savePackshot(body, query('sku', 'SKU'), query('name', 'x.png')) });
  }

  res.writeHead(404).end('not found');
}

http.createServer((req, res) => {
  handle(req, res).catch((error) => sendJson(res, { error: error.message }, 400));
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Audio compliance studio → http://127.0.0.1:${PORT}`);
  check.meaningSimilarity('warm up', ['warm up']); // load the similarity model now so the first check is quick
});
