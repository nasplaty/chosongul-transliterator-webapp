/**
 * Finds the newest 혁명활동소식 headline and saves it in news.json, which the start screen shows.
 *
 *   node .github/scripts/news.mjs        (GitHub runs this a few times a day: see ../workflows/news.yml)
 *
 * Visitors only ever load news.json from our own site, never the slow news sites.
 * If no site answers, or a page looks odd, the headline we already have stays.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

/** Tried from the top; the next one is used only when the one before fails. Swap them to change which comes first. */
export const SOURCES = [
  {
    name: 'KCNA',
    page: 'http://kcna.kp/kp/article/list/b0721b9f23054ddc7fe56c2811a12715',
    list: 'http://kcna.kp/kp/article/list/b0721b9f23054ddc7fe56c2811a12715',
    item: /<a\b[^>]*href="(\/kp\/article\/detail\/[0-9a-f]{32})"[^>]*>(.*?)<\/a>(.*?)<\/h5>/gs,
  },
  {
    name: 'VOK',
    page: 'http://www.vok.rep.kp/',
    list: 'http://www.vok.rep.kp/',
    item: /<h4 class='item'[^>]*><a href='(http:\/\/www\.vok\.rep\.kp\/index\.php\/revo_de\/getDetail\/\w+\/ko)'>(.*?)<\/a>()/gs,
  },
];

const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = html => html.replace(/<!--.*?-->/gs, '').replace(/<[^>]*>/g, '')
  .replace(/&(?:#(\d{1,6})|(\w+));/g, (m, n, w) => (n ? String.fromCodePoint(Math.min(+n, 0x10ffff)) : NAMED[w] ?? ' '))
  .replace(/\s+/g, ' ').trim();

/** The headlines on a page, in its own order. Anything without a proper title, date and link is left out. */
export function parse(html, source, now = new Date()) {
  const out = [];
  for (const [, href, name, after] of html.matchAll(source.item)) {
    const text = plain(name + ' ' + after), d = text.match(/[[(]\s*(\d{4})\.\s?(\d{1,2})\.\s?(\d{1,2})\.?\s*[\])]/);
    if (!d) continue;
    const title = text.slice(0, d.index).replace(/^[-–·\s]+/, '').trim();
    const date = [d[1], d[2].padStart(2, '0'), d[3].padStart(2, '0')].join('-'), t = Date.parse(date);
    if (!(t <= +now + 864e5) || new Date(t).toISOString().slice(0, 10) !== date) continue; // no such day, or in the future
    if (title.length > 200 || /[<>]/.test(title) || (title.match(/[가-힣]/g) || []).length < 5) continue;
    out.push({ title, date, url: new URL(href, source.page).href, list: source.list, source: source.name });
  }
  return out;
}
/** The newest by date; on the same day, the one the site puts first. */
export const newest = items => items.reduce((a, b) => (!a || b.date > a.date ? b : a), null);
const bare = s => String(s).replace(/\s/g, '');
/** Whether a headline should replace the one we have: never an older one, and not the same one from another site. */
export const better = (a, old) => !!a && (!old?.date || (a.date >= old.date && bare(a.title) !== bare(old.title)));

const wait = ms => new Promise(r => setTimeout(r, ms));
export async function read(source, { tries = 3, pause = 8000, get = fetch } = {}) {
  for (let i = 1; ; i++) {
    try {
      const res = await get(source.page, { signal: AbortSignal.timeout(60000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; headline-check/1.0)', 'accept-language': 'ko' } });
      if (!res.ok) throw new Error('answered ' + res.status);
      const top = newest(parse(await res.text(), source));
      if (!top) throw new Error('no headline found on the page');
      return top;
    } catch (err) {
      console.log(`${source.name}, try ${i} of ${tries}: ${err.cause?.code || err.message}`);
      if (i >= tries) return null;
      await wait(pause * i);
    }
  }
}

export async function update(file, options = {}) {
  const old = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  let found = null;
  for (const s of options.sources || SOURCES) if ((found = await read(s, options))) break;
  if (better(found, old)) {
    await writeFile(file, JSON.stringify(found, null, 1) + '\n');
    return { state: 'new', now: found };
  }
  return { state: found ? 'same' : 'failed', now: old };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const { state, now } = await update(new URL('../../news.json', import.meta.url));
  console.log({ new: 'New headline:', same: 'Nothing newer. Still:', failed: 'No site answered. Keeping:' }[state], now ? `${now.title} [${now.date}] ${now.url}` : 'nothing yet');
  // One failed visit is normal. Two weeks without a headline is not: fail, so GitHub sends an email
  if (state === 'failed' && !(Date.now() - Date.parse(now?.date) < 14 * 864e5)) process.exitCode = 1;
}
