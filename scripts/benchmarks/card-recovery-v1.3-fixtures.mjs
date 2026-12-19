// Phase 1.3 Frozen Multi-Candidate Semantic Image Selection Task Set.
// Extends the frozen fresh-scifact `sfshot` family (3 solvable sfshot decks + 3 multi-section sf4/sf5 decks = 6 decks).
// Each deck has:
//   - Multiple candidate source images (same-chapter unexplained distractor listed FIRST + paragraph-grounded candidate(s)
//     + adjacent/other-chapter distractor + small non-shot icon < 480px)
//   - Round-0 auto-shots inserts 0 images (imageGap = 1 remains)
//   - Deterministic SplitMerge-B60 gets 0/6 (0%)
//   - Grounded semantic selection + confirmation card + post-confirm SplitMerge solves 6/6 (100%) in real headless DOM.
//
// Honest corpus boundary:
//   BeIR SciFact corpus.json consists of text-only biomedical abstracts without real raster screenshots.
//   Candidate images are synthetic SVG placeholders carrying verbatim excerpt metadata (`alt`) derived from source paragraphs,
//   mirroring AI Card Studio's text-only model interface (article-context.ts: models never see pixels; they select by unit + alt/context).
//   Therefore this task set tests text-grounded multi-candidate image selection, paragraph alignment, and grounded captioning,
//   NOT visual pixel recognition.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildFreshScifactDecks, fonts } from './card-recovery-v1.1-fixtures.mjs';
import { out } from './common.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

export const V13_TASKSET_SPECS = [
  {
    taskId: 'msel-01',
    baseId: 'sfshot:6532806/26501027/12956194',
    mode: 'same-chapter-multi',
    targetChap: 's0',
    crossChap: null,
    targetAnchor: 'p0-1',
    altAnchor: 'p0-0',
    oracleCaption: 'Phylogenetic c-Myc target binding sites',
  },
  {
    taskId: 'msel-02',
    baseId: 'sfshot:22545779/15659108/2958458',
    mode: 'same-chapter-multi',
    targetChap: 's0',
    crossChap: null,
    targetAnchor: 'p0-0',
    altAnchor: 'p0-1',
    oracleCaption: 'Hormones regulating NPY expression',
  },
  {
    taskId: 'msel-03',
    baseId: 'sfshot:14566771/5106691/23342686',
    mode: 'same-chapter-multi',
    targetChap: 's0',
    crossChap: null,
    targetAnchor: 'p0-1',
    altAnchor: 'p0-2',
    oracleCaption: 'Migraine stroke risk in women under 45',
  },
  {
    taskId: 'msel-04',
    baseId: 'sf4:21874414/22134353/14178995/13867350',
    mode: 'same-and-cross-chapter-multi',
    targetChap: 's0',
    crossChap: 's2',
    targetAnchor: 'p0-1',
    altAnchor: null,
    oracleCaption: null, // derived deterministically from p0-1 words <= 40 chars
  },
  {
    taskId: 'msel-05',
    baseId: 'sf4:695938/28086354/16510361/24554740',
    mode: 'same-and-cross-chapter-multi',
    targetChap: 's1',
    crossChap: 's2',
    targetAnchor: 'p1-0',
    altAnchor: null,
    oracleCaption: null,
  },
  {
    taskId: 'msel-06',
    baseId: 'sf5:29399239/8185080/143868995/20945963/7929932',
    mode: 'same-and-cross-chapter-multi',
    targetChap: 's2',
    crossChap: 's4',
    targetAnchor: 'p2-1',
    altAnchor: null,
    oracleCaption: null,
  },
];

function figureSvgDataUri(w, h) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#cbd5e1"/></svg>`;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

/** Derive a deterministic <= 38-char verbatim excerpt from a paragraph for oracle captions */
function verbatimCaptionFrom(text, maxLen = 36) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const words = clean.split(' ');
  let outStr = '';
  for (const w of words) {
    const next = outStr ? `${outStr} ${w}` : w;
    if (next.length > maxLen) break;
    outStr = next;
  }
  return outStr.replace(/[.,;:\-]+$/g, '');
}

export function buildV13SemanticSelectDecks() {
  const policyV11 = JSON.parse(readFileSync(out + 'card-recovery-v1.1/policy-v1.1.json', 'utf8'));
  const { tasks } = buildFreshScifactDecks();
  assert.equal(sha(JSON.stringify(tasks)), policyV11.freshTasksSha256, 'Fresh SciFact base drifted from policy-v1.1.json');

  const byId = new Map(tasks.map((t) => [t.id, t]));
  const decks = [];

  for (let i = 0; i < V13_TASKSET_SPECS.length; i++) {
    const spec = V13_TASKSET_SPECS[i];
    const base = byId.get(spec.baseId);
    assert.ok(base, `Missing base SciFact deck: ${spec.baseId}`);
    const blocks = structuredClone(base.blocks);
    const blockById = new Map(blocks.map((b) => [b.id, b]));
    const targetBlock = blockById.get(spec.targetAnchor);
    assert.ok(targetBlock && targetBlock.kind === 'p', `Missing target paragraph ${spec.targetAnchor} in ${spec.baseId}`);

    const targetIdx = Number(spec.targetChap.slice(1));
    const targetH2 = blocks.find((b) => b.kind === 'h2' && (b.sources ?? []).includes(spec.targetChap));
    assert.ok(targetH2, `Missing target h2 for ${spec.targetChap}`);

    const images = [];
    // Candidate 0 (listed FIRST to defeat naive first-match): same-chapter unexplained screenshot (no alt/context)
    const unexplainedId = `${spec.taskId}-unexplained`;
    images.push({
      id: unexplainedId,
      origin: 'source',
      url: figureSvgDataUri(936, 360),
      width: 936,
      height: 360,
      source: spec.targetChap,
      embedded: false,
      alt: '',
      role: 'same-chapter-unexplained',
      expectedAnchor: null,
    });

    // Candidate 1: primary semantic target screenshot grounded verbatim in targetAnchor
    const targetId = `${spec.taskId}-target`;
    images.push({
      id: targetId,
      origin: 'source',
      url: figureSvgDataUri(936, 360),
      width: 936,
      height: 360,
      source: spec.targetChap,
      embedded: false,
      alt: targetBlock.text.slice(0, 150),
      role: 'target-match',
      expectedAnchor: spec.targetAnchor,
    });

    let altCandidateId = null;
    let crossCandidateId = null;
    if (spec.mode === 'same-chapter-multi' && spec.altAnchor) {
      const altBlock = blockById.get(spec.altAnchor);
      assert.ok(altBlock && altBlock.kind === 'p');
      altCandidateId = `${spec.taskId}-other-p`;
      images.push({
        id: altCandidateId,
        origin: 'source',
        url: figureSvgDataUri(936, 360),
        width: 936,
        height: 360,
        source: spec.targetChap,
        embedded: false,
        alt: altBlock.text.slice(0, 150),
        role: 'same-chapter-other-paragraph',
        expectedAnchor: spec.altAnchor,
      });
    } else if (spec.crossChap) {
      const crossIdx = Number(spec.crossChap.slice(1));
      const crossBlock = blocks.find((b) => b.id === `p${crossIdx}-0`);
      assert.ok(crossBlock && crossBlock.kind === 'p');
      crossCandidateId = `${spec.taskId}-cross`;
      images.push({
        id: crossCandidateId,
        origin: 'source',
        url: figureSvgDataUri(936, 360),
        width: 936,
        height: 360,
        source: spec.crossChap,
        embedded: false,
        alt: crossBlock.text.slice(0, 150),
        role: 'cross-chapter-distractor',
        expectedAnchor: crossBlock.id,
      });
    }

    // Non-shot small icon (< 480px) in targetChap — filtered out by isShot
    const smallIconId = `${spec.taskId}-icon-small`;
    images.push({
      id: smallIconId,
      origin: 'source',
      url: figureSvgDataUri(120, 120),
      width: 120,
      height: 120,
      source: spec.targetChap,
      embedded: false,
      alt: 'small decorative icon',
      role: 'non-shot-small-icon',
      expectedAnchor: null,
    });

    // Pick a wrong-chapter paragraph ID for invalid-stub testing
    const wrongChap = blocks.find((b) => b.kind === 'h2' && !(b.sources ?? []).includes(spec.targetChap));
    const wrongChapIdx = blocks.indexOf(wrongChap);
    const wrongAnchor = blocks[wrongChapIdx + 1]?.id ?? 'p1-0';

    const oracleCaption = spec.oracleCaption ?? verbatimCaptionFrom(targetBlock.text, 36);
    assert.ok(oracleCaption.length > 0 && oracleCaption.length <= 40, `Invalid oracleCaption for ${spec.taskId}`);

    decks.push({
      id: `${spec.taskId}:${spec.baseId}`,
      taskId: spec.taskId,
      baseId: spec.baseId,
      docIds: base.docIds,
      stratum: spec.mode,
      targetChap: spec.targetChap,
      targetH2Id: targetH2.id,
      targetAnchor: spec.targetAnchor,
      altAnchor: spec.altAnchor,
      crossChap: spec.crossChap,
      wrongAnchor,
      targetImageId: targetId,
      unexplainedImageId: unexplainedId,
      altCandidateId,
      crossCandidateId,
      smallIconId,
      oracleCaption,
      blocks,
      images,
    });
  }

  return {
    decks,
    taskSetSha256: sha(JSON.stringify(decks)),
    corpusBoundaryNote:
      'BeIR SciFact corpus.json is text-only biomedical abstracts without raster screenshots; candidate images are synthetic SVG figures carrying verbatim paragraph context (`alt`), matching AI Card Studio text-only image selection (article-context.ts). Tests text-grounded multi-candidate image selection, chapter/paragraph alignment, and source-grounded captioning—NOT pixel-level vision.',
  };
}

export function sourceForV13Deck(deck) {
  const images = new Map();
  const imageUnits = new Map();
  for (const im of deck.images ?? []) {
    images.set(im.id, {
      id: im.id,
      origin: im.origin ?? 'source',
      url: im.url,
      width: im.width,
      height: im.height,
      ...(im.alt ? { alt: im.alt } : {}),
    });
    imageUnits.set(im.id, im.source);
  }
  return {
    images,
    imageUnits,
    markdown: deck.blocks.map((b) => b.text ?? '').join('\n'),
  };
}

/**
 * Real headless Edge/Chromium DOM measurer that measures h2/p text blocks, SVG images,
 * AND dynamic image figcaption (.b-cap) heights accurately at all 9 fonts (30..46 even).
 */
export function createV13DomMeasurer(decks, extraCaptions = [], width = 936) {
  const texts = [
    ...new Set(
      decks.flatMap((c) => c.blocks.filter((b) => b.kind !== 'image').map((b) => JSON.stringify([b.kind, b.text]))),
    ),
  ];
  const imgSpecs = [
    ...new Set(
      decks.flatMap((c) => (c.images ?? []).map((im) => JSON.stringify([im.width ?? 936, im.height ?? 360]))),
    ),
  ];
  const captionSet = new Set(['']);
  for (const d of decks) {
    if (d.oracleCaption) captionSet.add(d.oracleCaption.trim());
  }
  for (const cap of extraCaptions) {
    if (typeof cap === 'string' && cap.trim()) captionSet.add(cap.trim());
  }
  const captions = [...captionSet];

  const imgMetaById = new Map();
  for (const c of decks) {
    for (const im of c.images ?? []) imgMetaById.set(im.id, im);
  }

  const measureBatchInDom = (textKeys, imgSpecKeys, captionList) => {
    const folder = mkdtempSync(join(tmpdir(), 'card-recovery-v13-'));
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
#cap{width:${width}px;font-family:Arial;text-align:center;line-height:1.5;overflow-wrap:anywhere;margin:0}
#imgbox{width:${width}px;display:flex;flex-direction:column;align-items:center}
#imgbox img{width:100%;max-width:100%;max-height:620px;height:auto;display:block;object-fit:contain}
</style><div id=b></div><div id=cap></div><div id=imgbox></div><pre id=s></pre><script>
const input=${JSON.stringify(textKeys.map((t) => JSON.parse(t))).replaceAll('<', '\\u003c')};
const imgs=${JSON.stringify(imgSpecKeys.map((t) => JSON.parse(t)))};
const caps=${JSON.stringify(captionList).replaceAll('<', '\\u003c')};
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
const capSizes=caps.map((text)=>{
  if(!text) return fonts.map(()=>0);
  cap.textContent=text;
  return fonts.map(f=>{
    cap.style.fontSize=Math.max(20, f*0.58)+"px";
    return cap.getBoundingClientRect().height + 10; // .b-img gap: 10px
  });
});
const imgSizes=imgs.map(([w,h])=>{
  const capW=Math.round(Math.min(${width}, w*1.6, (620*w)/h));
  const im=document.createElement('img');
  im.style.width=(capW<${width}?capW:${width})+'px';
  im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"><rect width="'+w+'" height="'+h+'"/></svg>');
  imgbox.replaceChildren(im);
  const box=im.getBoundingClientRect();
  const renderedH=box.height || Math.round((Math.min(${width},capW)*h)/w);
  const renderedW=box.width || Math.min(${width},capW);
  const grow=renderedW>0?Math.min(${width}, w*1.6)/renderedW:1;
  return [renderedH, grow > 1 ? grow : 1];
});
s.textContent=JSON.stringify({textSizes,capSizes,imgSizes});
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
      return JSON.parse(html.match(/<pre id="s">([\s\S]+?)<\/pre>/u)[1]);
    } finally {
      if (dirname(resolve(folder)) === resolve(tmpdir()))
        rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 300 });
    }
  };

  const initial = measureBatchInDom(texts, imgSpecs, captions);
  const textLookup = new Map(texts.map((key, i) => [key, initial.textSizes[i]]));
  const imgLookup = new Map(imgSpecs.map((key, i) => [key, initial.imgSizes[i]]));
  const capLookup = new Map(captions.map((key, i) => [key, initial.capSizes[i]]));

  let domReads = texts.length * fonts.length + imgSpecs.length + captions.length * fonts.length;

  const ensureCaptionMeasured = (text) => {
    const clean = (text ?? '').trim();
    if (capLookup.has(clean)) return;
    const extra = measureBatchInDom([], [], [clean]);
    capLookup.set(clean, extra.capSizes[0]);
    domReads += fonts.length;
  };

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
        const capText = (b.text ?? '').trim();
        ensureCaptionMeasured(capText);
        const capH = capLookup.get(capText)?.[fi] ?? 0;
        tails[b.id] = 26;
        heights[b.id] = picH + capH + 26;
        pictures[b.id] = picH;
        if (grow > 1) grows[b.id] = grow;
      } else {
        tails[b.id] = b.kind === 'h2' ? 30 : 22;
        heights[b.id] = textLookup.get(JSON.stringify([b.kind, b.text]))[fi] + tails[b.id];
      }
    }
    return { heights, tails, pictures, grows };
  };

  Object.defineProperty(measure, 'domReads', { get: () => domReads });
  return measure;
}

if (process.argv[1] && import.meta.url === new URL('file:///' + process.argv[1].replaceAll('\\', '/')).href) {
  const { loadProduct } = await import('./card-recovery-source.mjs');
  const { runAutoShotsPrepass, runSplitMergeOperator } = await import('./card-recovery-split-merge.mjs');
  const product = await loadProduct('B');
  const { shared } = product;
  const built = buildV13SemanticSelectDecks();
  const heights = createV13DomMeasurer(built.decks, [], shared.CONTENT_W);

  const checks = [];
  for (const d of built.decks) {
    const src = sourceForV13Deck(d);
    // Verify oracleCaption passes groundedCaption
    assert.ok(shared.groundedCaption(d.oracleCaption, src.markdown), `Oracle caption failed groundedCaption: ${d.taskId}`);
    const pre = runAutoShotsPrepass(product, heights, d.blocks, shared.defaultDeckSettings(), src);
    assert.equal(pre.shotsInserted, 0, `Round-0 auto-shots inserted on ${d.taskId}`);
    assert.equal(shared.imageGap(pre.snapshot.report), 1, `Expected imageGap=1 on ${d.taskId}`);
    const det = runSplitMergeOperator(product, d, heights, 60, { includeFontOnly: true });
    assert.equal(det.fixed, false, `SplitMerge-B60 unexpectedly solved ${d.taskId}`);

    // Verify oracle insert WITH grounded caption + pure {font, setBreak} SplitMerge-B60 (no unconfirmed 2nd auto-shot) solves the deck!
    const patched = shared.applyPatches(
      d.blocks,
      [{ op: 'insert', blockId: d.targetAnchor, block: { kind: 'image', imageId: d.targetImageId, text: d.oracleCaption } }],
      src,
    );
    assert.equal(patched.applied, 1, `Oracle patch rejected on ${d.taskId}: ${patched.skipped.join(';')}`);
    assert.equal(patched.skipped.length, 0, `Oracle patch had warnings on ${d.taskId}: ${patched.skipped.join(';')}`);
    const onlyUsedDeck = {
      ...d,
      blocks: patched.blocks,
      images: d.images.filter((im) => im.id === d.targetImageId),
    };
    const smAfter = runSplitMergeOperator(product, onlyUsedDeck, heights, 60, { includeFontOnly: true });
    assert.equal(smAfter.fixed || smAfter.initialDone, true, `Oracle insert + pure SplitMerge failed on ${d.taskId}`);

    checks.push({
      taskId: d.taskId,
      id: d.id,
      mode: d.stratum,
      targetChap: d.targetChap,
      crossChap: d.crossChap,
      targetAnchor: d.targetAnchor,
      altAnchor: d.altAnchor,
      targetImageId: d.targetImageId,
      unexplainedImageId: d.unexplainedImageId,
      altCandidateId: d.altCandidateId,
      crossCandidateId: d.crossCandidateId,
      smallIconId: d.smallIconId,
      oracleCaption: d.oracleCaption,
      candidateCountUsable: d.images.filter((im) => im.width >= 480).length,
      prepassShotsInserted: pre.shotsInserted,
      initialImageGap: shared.imageGap(pre.snapshot.report),
      splitMergeB60Fixed: det.fixed,
      oracleWithCaptionPlusSplitMergeFixed: smAfter.fixed || smAfter.initialDone,
      oracleWinningLayout: smAfter.winningConfig,
    });
  }

  const outDir = out + 'card-recovery-v1.3/';
  mkdirSync(outDir, { recursive: true });
  const frozenManifest = {
    frozenAt: new Date().toISOString(),
    version: '1.3',
    taskCount: built.decks.length,
    taskSetSha256: built.taskSetSha256,
    corpusBoundaryNote: built.corpusBoundaryNote,
    acceptanceCriteria: {
      primary:
        'Model proposal -> buildSemanticImageDiff (vetImage + structureViolation + groundedCaption + dropped_content) -> Confirmation Card approve -> real headless DOM measure -> post-confirm deterministic SplitMerge -> isRevisionDone=true & vetImage 100% pass & 0 hallucinated captions & 0 cross-chapter images & 0 dropped content & 0 unconfirmed side effects.',
      strictSemanticMatch:
        'Additionally verifies that the selected candidate is an explained source figure (not the unexplained distractor) inserted after its matching paragraph with a non-empty grounded caption (<=40 chars).',
    },
    baselineCheck: {
      splitMergeB60Fixed: '0/' + built.decks.length,
      oraclePlusConfirmCardFixed: checks.filter((c) => c.oracleWithCaptionPlusSplitMergeFixed).length + '/' + built.decks.length,
    },
    tasks: checks,
  };
  writeFileSync(outDir + 'frozen-taskset-v1.3.json', JSON.stringify(frozenManifest, null, 2) + '\n');
  console.log('Frozen v1.3 task set verified:', frozenManifest.baselineCheck, 'sha256=', built.taskSetSha256);
  console.table(
    checks.map((c) => ({
      taskId: c.taskId,
      mode: c.mode,
      usableCands: c.candidateCountUsable,
      detSM: c.splitMergeB60Fixed,
      oracleOk: c.oracleWithCaptionPlusSplitMergeFixed,
      layout: JSON.stringify(c.oracleWinningLayout),
    })),
  );
}
