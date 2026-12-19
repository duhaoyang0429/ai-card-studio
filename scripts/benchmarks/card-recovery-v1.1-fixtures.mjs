// Fresh, source-deduplicated benchmark fixtures for Phase 1.1 (BeIR SciFact corpus).
// Completely disjoint from Phase 1 SHP (askbaking/askculinary) diagnostic datasets.
// Measures text and SVG figure blocks once in headless Edge/Chromium DOM.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { out } from './common.mjs';

export const fonts = [30, 32, 34, 36, 38, 40, 42, 44, 46];
export const FRESH_SEED = 20261213;

function seededShuffle(items, seed) {
  const arr = [...items];
  let s = seed >>> 0;
  const next = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function splitParagraphs(text) {
  const sents = text
    .trim()
    .replace(/\s+/gu, ' ')
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sents.length <= 1) return [text.trim()];
  const groups = sents.length >= 5 ? 3 : 2;
  const outParas = [];
  for (let i = 0; i < groups; i++) {
    const start = Math.floor((i * sents.length) / groups);
    const end = Math.floor(((i + 1) * sents.length) / groups);
    const chunk = sents.slice(start, end).join(' ');
    if (chunk) outParas.push(chunk);
  }
  return outParas;
}

function makeSectionBlocks(doc, secIndex) {
  const title = (doc.title || 'Untitled').trim().replace(/\s+/gu, ' ').slice(0, 64);
  const paras = splitParagraphs(doc.text);
  return [
    { id: `h${secIndex}`, kind: 'h2', text: title, sources: [`s${secIndex}`] },
    ...paras.map((text, k) => ({ id: `p${secIndex}-${k}`, kind: 'p', text })),
  ];
}

function figureSvgDataUri(w, h) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#cbd5e1"/></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/**
 * Deterministic, source-deduplicated 60-deck fresh suite from BeIR SciFact corpus.json.
 * Every SciFact document _id is used at most once across all 60 decks (230 unique docs total).
 * Strata are constructed purely from length buckets & deterministic slots BEFORE any layout/solver run.
 */
export function buildFreshScifactDecks() {
  const sources = JSON.parse(readFileSync(out + 'sources.json', 'utf8'));
  const parquetSha = createHash('sha256').update(readFileSync(out + 'data/corpus.parquet')).digest('hex');
  assert.equal(parquetSha, sources['corpus.parquet'].sha256, 'corpus.parquet SHA-256 mismatch');
  const corpusBuf = readFileSync(out + 'data/corpus.json');
  const corpusSha = createHash('sha256').update(corpusBuf).digest('hex');

  const raw = JSON.parse(corpusBuf.toString('utf8'));
  const byId = new Map();
  for (const doc of raw) {
    const id = String(doc._id);
    const text = String(doc.text ?? '').trim();
    const title = String(doc.title ?? '').trim();
    if (!id || !title || text.length < 240 || text.length > 1500) continue;
    if (!byId.has(id)) byId.set(id, { id, title, text });
  }

  const all = seededShuffle([...byId.values()], FRESH_SEED);
  const shortPool = all.filter((d) => d.text.length >= 240 && d.text.length <= 680);
  const medPool = all.filter((d) => d.text.length > 680 && d.text.length <= 1350);
  const usedIds = new Set();
  const take = (pool, count) => {
    const picked = [];
    for (const d of pool) {
      if (usedIds.has(d.id)) continue;
      usedIds.add(d.id);
      picked.push(d);
      if (picked.length === count) break;
    }
    assert.equal(picked.length, count, 'Insufficient unique SciFact docs');
    return picked;
  };

  const tasks = [];

  // Stratum 1 (30 decks): 4-section mixed short+medium text decks (120 unique docs)
  for (let i = 0; i < 30; i++) {
    const pattern = i % 3;
    const docs =
      pattern === 0
        ? [...take(medPool, 2), ...take(shortPool, 2)]
        : pattern === 1
          ? [...take(shortPool, 2), ...take(medPool, 2)]
          : [...take(medPool, 1), ...take(shortPool, 2), ...take(medPool, 1)];
    const blocks = docs.flatMap((doc, j) => makeSectionBlocks(doc, j));
    tasks.push({
      id: 'sf4:' + docs.map((d) => d.id).join('/'),
      docIds: docs.map((d) => d.id),
      stratum: 'multi-section-text',
      blocks,
      images: [],
    });
  }

  // Stratum 2a (15 decks): 3-section decks with 1-2 embedded figure images (45 unique docs)
  for (let i = 0; i < 15; i++) {
    const docs = i % 2 === 0 ? [...take(medPool, 2), ...take(shortPool, 1)] : [...take(shortPool, 2), ...take(medPool, 1)];
    const images = [];
    const blocks = [];
    for (let j = 0; j < docs.length; j++) {
      const sec = makeSectionBlocks(docs[j], j);
      blocks.push(sec[0], sec[1]);
      if (j === 0 || (i % 2 === 1 && j === 1)) {
        const w = 936;
        const h = j === 0 ? (i % 3 === 0 ? 440 : 340) : 320;
        const imgId = `fig-${i}-${j}`;
        images.push({ id: imgId, origin: 'source', url: figureSvgDataUri(w, h), width: w, height: h, source: `s${j}`, embedded: true });
        blocks.push({ id: `img${j}`, kind: 'image', imageId: imgId, text: '' });
      }
      blocks.push(...sec.slice(2));
    }
    tasks.push({
      id: 'sfimg:' + docs.map((d) => d.id).join('/'),
      docIds: docs.map((d) => d.id),
      stratum: 'with-images-embedded',
      blocks,
      images,
    });
  }

  // Stratum 2b (5 decks): 3-section decks with 1 unused source image (15 unique docs)
  // Tests auto-shots (fillWithShots) and documents the imageGap boundary for restricted actions.
  for (let i = 0; i < 5; i++) {
    const docs = [...take(shortPool, 1), ...take(medPool, 2)];
    const blocks = docs.flatMap((doc, j) => makeSectionBlocks(doc, j));
    const imgId = `shot-${i}-0`;
    const images = [{ id: imgId, origin: 'source', url: figureSvgDataUri(936, 360), width: 936, height: 360, source: 's0', embedded: false }];
    tasks.push({
      id: 'sfshot:' + docs.map((d) => d.id).join('/'),
      docIds: docs.map((d) => d.id),
      stratum: 'with-images-unused',
      blocks,
      images,
    });
  }

  // Stratum 3 (10 decks): 5-section short-abstract decks (50 unique docs)
  // Naturally creates thin single-section pages where joining chapters is essential.
  for (let i = 0; i < 10; i++) {
    const docs = take(shortPool, 5);
    const blocks = docs.flatMap((doc, j) => makeSectionBlocks(doc, j));
    tasks.push({
      id: 'sf5:' + docs.map((d) => d.id).join('/'),
      docIds: docs.map((d) => d.id),
      stratum: 'five-short-chapters',
      blocks,
      images: [],
    });
  }

  // Strict source deduplication assertion
  const flatIds = tasks.flatMap((t) => t.docIds);
  assert.equal(new Set(flatIds).size, flatIds.length, 'Duplicate SciFact _id found across fresh tasks');
  assert.equal(tasks.length, 60);
  return { tasks, corpusSha, uniqueDocs: flatIds.length };
}

/**
 * Measure text blocks AND figure image blocks in real headless Edge/Chromium DOM
 * at all 9 fonts (30..46 even). Matches card.css / Measurer.tsx geometry.
 */
export function measureBlocksWithImages(cases, width = 936) {
  const texts = [
    ...new Set(
      cases.flatMap((c) => c.blocks.filter((b) => b.kind !== 'image').map((b) => JSON.stringify([b.kind, b.text]))),
    ),
  ];
  const imgSpecs = [
    ...new Set(
      cases.flatMap((c) => (c.images ?? []).map((im) => JSON.stringify([im.width ?? 936, im.height ?? 360]))),
    ),
  ];

  const folder = mkdtempSync(join(tmpdir(), 'card-recovery-v11-'));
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
      `<!doctype html><meta charset=utf-8><style>
#b{width:${width}px;font-family:Arial;white-space:pre-line;overflow-wrap:anywhere}
#imgbox{width:${width}px;display:flex;flex-direction:column;align-items:center}
#imgbox img{width:100%;max-width:100%;max-height:620px;height:auto;display:block;object-fit:contain}
</style><div id=b></div><div id=imgbox></div><pre id=s></pre><script>
const input=${JSON.stringify(texts.map((t) => JSON.parse(t))).replaceAll('<', '\\u003c')};
const imgs=${JSON.stringify(imgSpecs.map((t) => JSON.parse(t)))};
const fonts=${JSON.stringify(fonts)};
const textSizes=input.map(([kind,text])=>{
  b.textContent=text;
  return fonts.map(f=>{
    const h=kind==="h2";
    b.style.fontSize=(h?1.72*f:f)+"px";
    b.style.lineHeight=h?"1.2":"1.62";
    b.style.fontWeight=h?"600":"400";
    return b.getBoundingClientRect().height;
  });
});
const imgSizes=imgs.map(([w,h])=>{
  const cap=Math.round(Math.min(${width}, w*1.6, (620*w)/h));
  const im=document.createElement('img');
  im.style.width=(cap<${width}?cap:${width})+'px';
  im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"><rect width="'+w+'" height="'+h+'"/></svg>');
  imgbox.replaceChildren(im);
  const box=im.getBoundingClientRect();
  const renderedH=box.height || Math.round((Math.min(${width},cap)*h)/w);
  const renderedW=box.width || Math.min(${width},cap);
  const grow=renderedW>0?Math.min(${width}, w*1.6)/renderedW:1;
  return [renderedH, grow > 1 ? grow : 1];
});
s.textContent=JSON.stringify({textSizes,imgSizes});
</script>`,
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
      { encoding: 'utf8', maxBuffer: 32e6, timeout: 90000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const parsed = JSON.parse(html.match(/<pre id="s">([\s\S]+?)<\/pre>/u)[1]);
    const textLookup = new Map(texts.map((key, i) => [key, parsed.textSizes[i]]));
    const imgLookup = new Map(imgSpecs.map((key, i) => [key, parsed.imgSizes[i]]));

    const imgMetaById = new Map();
    for (const c of cases) {
      for (const im of c.images ?? []) imgMetaById.set(im.id, im);
    }

    const measure = (blocks, font) => {
      if (!fonts.includes(font)) throw Error('Unmeasured font size: ' + font);
      const fi = fonts.indexOf(font);
      const heights = {};
      const tails = {};
      const pictures = {};
      const grows = {};
      for (const b of blocks) {
        if (b.kind === 'image') {
          const meta = imgMetaById.get(b.imageId);
          const spec = JSON.stringify([meta?.width ?? 936, meta?.height ?? 360]);
          const [picH, grow] = imgLookup.get(spec) ?? [360, 1];
          tails[b.id] = 26;
          heights[b.id] = picH + 26;
          pictures[b.id] = picH;
          if (grow > 1) grows[b.id] = grow;
        } else {
          tails[b.id] = b.kind === 'h2' ? 30 : 22;
          heights[b.id] = textLookup.get(JSON.stringify([b.kind, b.text]))[fi] + tails[b.id];
        }
      }
      return { heights, tails, pictures, grows };
    };
    measure.domReads = texts.length * fonts.length + imgSpecs.length;
    return measure;
  } finally {
    if (dirname(resolve(folder)) === resolve(tmpdir()))
      rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 });
  }
}

export function sourceForDeck(deck) {
  const images = new Map();
  const imageUnits = new Map();
  for (const im of deck.images ?? []) {
    images.set(im.id, { id: im.id, origin: im.origin ?? 'source', url: im.url, width: im.width, height: im.height });
    imageUnits.set(im.id, im.source);
  }
  return {
    images,
    imageUnits,
    markdown: deck.blocks.map((b) => b.text ?? '').join('\n'),
  };
}
