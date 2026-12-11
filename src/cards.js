// Template cards (hook, product, claim, end) as HTML, rendered to PNG with headless Chromium.
// Cards are designed on a 1080-wide canvas and zoomed per format,
// so one template covers every product and every format.

import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

export const FORMATS = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080] };

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// The uploaded product photo if there is one, otherwise a simple CSS bottle.
function packshot(product, accent, root) {
  const file = product.image ? path.join(root, product.image) : '';
  if (file && fs.existsSync(file)) {
    const type = IMAGE_TYPES[path.extname(file).toLowerCase()] ?? 'image/png';
    const data = fs.readFileSync(file).toString('base64');
    return `<img src="data:${type};base64,${data}" style="max-width:680px;max-height:760px;object-fit:contain;filter:drop-shadow(0 30px 40px rgba(0,0,0,.18))">`;
  }
  return `<div style="width:260px;height:120px;background:#2B1B17;border-radius:24px 24px 8px 8px"></div>
<div style="width:380px;height:620px;background:${accent};border-radius:40px;display:flex;flex-direction:column;justify-content:center;padding:0 30px;box-sizing:border-box;color:#fff">
<div style="font-size:52px;font-weight:700;line-height:1.1">${escape(product.name)}</div>
<div style="font-size:32px;margin-top:40px">${escape(product.size)}</div></div>`;
}

// HTML for one card of the template, for one product, in one format.
export function cardHtml(kind, brand, product, format, root = '.') {
  const [width, height] = FORMATS[format];
  const zoom = Math.max(0.6, height / 1920);
  const { colors, template } = brand;
  const accent = product.color || colors.primary;
  const claim = brand.claims[product.claim_id] ?? { card: '', footnote: '' };

  let body, footer = '';
  if (kind === 'hook') {
    body = `<div style="font-size:130px;font-weight:800;letter-spacing:-3px;color:${accent}">${escape(brand.name)}</div>
<div style="font-size:76px;font-weight:700;line-height:1.15;padding:0 100px;margin-top:30px">${escape(template.hook_text)}</div>`;
  } else if (kind === 'product') {
    body = `${packshot(product, accent, root)}
<div style="font-size:72px;font-weight:700;margin-top:60px">${escape(product.name)}</div>
<div style="font-size:56px;margin-top:10px">${escape(product.size)} · <b style="color:${accent}">${escape(product.price)}</b></div>`;
  } else if (kind === 'claim') {
    body = `<div style="font-size:92px;font-weight:700;line-height:1.15;padding:0 100px;max-width:1000px">${escape(claim.card)}</div>`;
    footer = claim.footnote;
  } else if (kind === 'end') {
    body = `<div style="font-size:84px;font-weight:700">Use code <span style="color:${accent}">${escape(template.offer_code)}</span></div>
<div style="font-size:56px;margin-top:16px">${escape(template.offer_text)} · ${escape(product.price)}</div>
<div style="margin-top:80px;background:${accent};color:#fff;font-size:56px;font-weight:700;padding:28px 80px;border-radius:80px">${escape(template.cta)}</div>`;
    footer = brand.disclosure;
  } else {
    throw new Error(`unknown card type: ${kind}`);
  }

  const footerHtml = footer
    ? `<div style="position:absolute;bottom:130px;left:100px;right:100px;font-size:34px;opacity:.75">${escape(footer)}</div>`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;zoom:${zoom};width:${Math.round(width / zoom)}px;height:${Math.round(height / zoom)}px;position:relative;overflow:hidden;
background:${colors.bg};color:${colors.text};font-family:'Noto Sans','Nirmala UI',sans-serif;
display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center">
<div style="position:absolute;top:90px;left:0;right:0;font-size:44px;letter-spacing:12px;font-weight:700;color:${accent}">${escape(brand.name).toUpperCase()}</div>
${body}
${footerHtml}
<div style="position:absolute;bottom:0;left:0;right:0;height:18px;background:${accent}"></div>
</body></html>`;
}

// Renders [{ html, format, file }] to PNG files with one headless Chromium.
export async function renderPngs(jobs) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const { html, format, file } of jobs) {
      const [width, height] = FORMATS[format];
      await page.setViewportSize({ width, height });
      await page.setContent(html);
      await page.screenshot({ path: file });
    }
  } finally {
    await browser.close();
  }
}
