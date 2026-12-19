import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { out, sample } from './common.mjs';

export const fonts = [30, 32, 34, 36, 38, 40, 42, 44, 46];
export function decks(limit, offset = 0) {
  const posts = new Map();
  for (const name of ['askbaking', 'askculinary']) {
    for (const line of readFileSync(out + 'data/' + name + '.json', 'utf8')
      .trim()
      .split(/\r?\n/u)) {
      const row = JSON.parse(line);
      const size = row.history.length + row.human_ref_A.length;
      if (size < 250 || size > 1500 || Math.min(row.history.length, row.human_ref_A.length) <= 30) continue;
      if (!posts.has(row.post_id)) posts.set(row.post_id, row);
    }
  }
  const ordered = sample([...posts.values()], (offset + Math.min(60, limit)) * 3).slice(offset * 3);
  const result = [];
  for (let i = 0; i + 2 < ordered.length; i += 3) {
    const group = ordered.slice(i, i + 3);
    const blocks = group.flatMap((post, j) => [
      { id: 'h' + j, kind: 'h2', text: 'Kitchen Q&A ' + (j + 1) },
      ...[post.history, post.human_ref_A].flatMap((text, part) =>
        text
          .trim()
          .split(/\n\s*\n/u)
          .map((text, k) => ({ id: 'p' + j + '-' + part + '-' + k, kind: 'p', text })),
      ),
    ]);
    result.push({ id: group.map((p) => p.post_id).join('/'), blocks });
  }
  return result;
}

// Only layout metadata changes during an episode. Measure each immutable block
// at every allowed font once in Chromium, then reuse those DOM measurements.
export function measureBlocks(cases, width = createRequire(import.meta.url)('../../packages/shared/dist/index.cjs').CONTENT_W) {
  const texts = [...new Set(cases.flatMap((c) => c.blocks.map((b) => JSON.stringify([b.kind, b.text]))))];
  const folder = mkdtempSync(join(tmpdir(), 'card-repair-'));
  try {
    const page = join(folder, 'measure.html');
    const browser =
      process.env.BENCH_CHROME ??
      [
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        '/usr/bin/chromium',
        '/usr/bin/google-chrome',
      ].find(existsSync);
    if (!browser) throw Error('Set BENCH_CHROME');
    writeFileSync(
      page,
      '<!doctype html><meta charset=utf-8><style>#b{width:' +
        width +
        'px;font-family:Arial;white-space:pre-line;overflow-wrap:anywhere}</style><div id=b></div><pre id=s></pre><script>const input=' +
        JSON.stringify(texts.map((t) => JSON.parse(t))).replaceAll('<', '\\u003c') +
        ';s.textContent=JSON.stringify(input.map(([kind,text])=>{b.textContent=text;return ' +
        JSON.stringify(fonts) +
        '.map(f=>{const h=kind==="h2";b.style.fontSize=(h?1.72*f:f)+"px";b.style.lineHeight=h?"1.2":"1.62";b.style.fontWeight=h?"600":"400";return b.getBoundingClientRect().height})}));</script>',
    );
    const html = execFileSync(
      browser,
      [
        '--headless',
        '--disable-gpu',
        '--no-first-run',
        '--user-data-dir=' + join(folder, 'profile'),
        '--dump-dom',
        pathToFileURL(page).href,
      ],
      { encoding: 'utf8', maxBuffer: 16e6, timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const sizes = JSON.parse(html.match(/<pre id="s">([\d.,\[\]]+)<\/pre>/u)[1]);
    const lookup = new Map(texts.map((key, i) => [key, sizes[i]]));
    if (sizes.length !== texts.length || sizes.some(row => row.length !== fonts.length || !row.every(Number.isFinite)))
      throw Error('Incomplete Chromium measurement');
    const measure = (blocks, font) => {
      if (!fonts.includes(font)) throw Error('Unmeasured font size');
      const heights = {},
        tails = {};
      for (const b of blocks) {
        tails[b.id] = b.kind === 'h2' ? 30 : 22;
        heights[b.id] = lookup.get(JSON.stringify([b.kind, b.text]))[fonts.indexOf(font)] + tails[b.id];
      }
      return { heights, tails, pictures: {}, grows: {} };
    };
    measure.domReads = texts.length * fonts.length;
    return measure;
  } finally {
    if (dirname(resolve(folder)) === resolve(tmpdir()))
      rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 });
  }
}
