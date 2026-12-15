// Updates assets/this-week.json from the current Hotplate drop.
// Run by .github/workflows/this-week.yml every hour. Usage: node scripts/this-week.mjs [--dry]
// Opens hotplate.com/cabinboulangerie; if there's a current drop, opens it and reads the pickup date and the breads
// (name + price). No current drop: the file gets "closed": true, so the homepage offers sign-up for the next bake.
// If the page can't be read (Hotplate changed), it exits with an error and leaves the file alone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'assets/this-week.json');
const CHEF = 'https://www.hotplate.com/cabinboulangerie';
const SKIP = [/bread bag/i]; // not breads
// Thumbnails, matched by the start of the bread's name (longest first wins).
const PHOTOS = [
  ['pain de campagne', 'campagne'], ['pain nutritionnel', 'pain-nutritionnel'], ['marguerite', 'marguerite'],
  ['epi baguette', 'epi-baguette'], ['baguette au sarrasin', 'baguette-au-sarrasin'], ['baguette', 'baguette'],
  ['pain au sarrasin', 'pain-au-sarrasin'], ['boule de lotus', 'boule-de-lotus'],
  ['pain au lait', 'pain-au-lait'],
];
// Breads that always use their Hotplate photo, even if a local thumbnail would match. Any bread with no local
// thumbnail also gets its Hotplate photo.
const HOTPLATE_PHOTO = [/^pain aux noix et figues/i, /^petits? pains? au lait aux pépites/i];
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// Hotplate's photo URL (Uploadcare), resized for the 48 px thumbnail.
function hotplatePhoto(url) {
  if (!url || !/^https:\/\/[^/]*(ucarecdn\.com|ucarecd\.net)\//.test(url)) return '';
  return url.replace(/-\/scale_crop\/\d+x\d+\/center\/?$/, '') .replace(/\/?$/, '/') + '-/scale_crop/160x160/center/';
}

function photoFor(name, hotplate = {}) {
  const hp = hotplatePhoto(hotplate[name]);
  if (hp && HOTPLATE_PHOTO.some((re) => re.test(name))) return hp;
  const local = localPhoto(name);
  return local || hp;
}

function localPhoto(name) {
  const n = name.toLowerCase();
  const hit = PHOTOS.filter(([p]) => n.startsWith(p)).sort((a, b) => b[0].length - a[0].length)[0];
  return hit && fs.existsSync(path.join(ROOT, 'content/images/thumbs', hit[1] + '.jpg')) ? 'content/images/thumbs/' + hit[1] + '.jpg' : '';
}

// "Fri, Dec 4" → "2026-12-04": the year that puts it nearest to today.
function isoDate(text, now = new Date()) {
  const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/.exec(text.replace(/^[A-Za-z]+,\s*/, ''));
  if (!m || !(m[1].toLowerCase() in MONTHS)) return null;
  let best = null;
  for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
    const d = new Date(Date.UTC(y, MONTHS[m[1].toLowerCase()], +m[2]));
    if (!best || Math.abs(d - now) < Math.abs(best - now)) best = d;
  }
  return best.toISOString().slice(0, 10);
}

// The drop page's visible text → { pickup, when, items }.
export function parseDrop(text, now, hotplate = {}) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const dateLine = lines.find((l) => /^(pickup|delivery)\b.*\bon\b/i.test(l));
  if (!dateLine) throw new Error('no pickup line on the drop page');
  const kind = dateLine.split(/\s+on\s+/i)[0];
  const day = dateLine.split(/\s+on\s+/i).slice(1).join(' on ');
  const pickup = isoDate(day, now);
  if (!pickup) throw new Error('could not read the pickup date: ' + dateLine);
  const start = lines.indexOf('Menu');
  const items = [];
  for (let i = Math.max(start, 0) + 1; i < lines.length; i++) {
    const price = /^\$(\d+)(?:\.(\d\d))?$/.exec(lines[i]);
    if (!price) continue;
    const name = lines[i - 1];
    if (SKIP.some((re) => re.test(name))) continue;
    const cents = price[2] && price[2] !== '00' ? '.' + price[2] : '';
    items.push({ name, price: '$' + price[1] + cents, photo: photoFor(name, hotplate) });
  }
  if (!items.length) throw new Error('no breads found on the drop page');
  const label = kind.charAt(0).toUpperCase() + kind.slice(1).toLowerCase();
  return { pickup, when: label + ' · ' + day, items };
}

async function readHotplate() {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(CHEF, { waitUntil: 'networkidle', timeout: 60000 });
    await page.getByText('Cabin Boulangerie').first().waitFor({ timeout: 30000 });
    const order = page.getByText('Click to order').first();
    if (!(await order.count())) {
      const body = await page.innerText('body');
      if (!/Current Drop/i.test(body)) return { closed: true };
      throw new Error('there is a current drop but no "Click to order"');
    }
    await Promise.all([page.waitForURL(/cabinboulangerie\/[0-9a-f-]{36}/, { timeout: 30000 }), order.click()]);
    await page.getByText(/^\$\d/).first().waitFor({ timeout: 30000 });
    // Each bread's photo on the drop page: alt "Amazing photo of <name>".
    const photos = Object.fromEntries(await page.$$eval('img[alt^="Amazing photo of "]', (imgs) =>
      imgs.map((i) => [i.alt.replace(/^Amazing photo of /, '').trim(), i.currentSrc || i.getAttribute('src') || ''])));
    const drop = parseDrop(await page.innerText('body'), undefined, photos);
    return { ...drop, orderUrl: page.url().split('?')[0] };
  } finally {
    await browser.close();
  }
}

async function main() {
  const old = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
  const got = await readHotplate();
  const next = got.closed ? { ...old, closed: true } : { pickup: got.pickup, when: got.when, orderUrl: got.orderUrl, items: got.items };
  const out = JSON.stringify(next, null, 2) + '\n';
  if (out === JSON.stringify(old, null, 2) + '\n') { console.log('no change'); return; }
  console.log(out);
  if (!process.argv.includes('--dry')) fs.writeFileSync(FILE, out);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((e) => { console.error('this-week: ' + e.message); process.exit(1); });
}
