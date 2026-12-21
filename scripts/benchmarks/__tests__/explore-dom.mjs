// node scripts/benchmarks/__tests__/explore-dom.mjs
// Real browser, Runner and DOM measurements. Only the model turns are scripted.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { withExploreBrowser } from '../explore-browser.mjs';
import { exploreCases } from '../explore-cases.mjs';

const windowCase = exploreCases.find(c => c.id === 'overflow-window');
const creditCase = exploreCases.find(c => c.id === 'decimal-tail');
const code = windowCase.draft.blocks.find(b => b.kind === 'code');
const credit = creditCase.draft.blocks.find(b => b.text?.includes('12 积分'));
const correctText = credit.text.replace('12 积分', '17 积分');
const split = { name: 'split_code', args: { blockId: code.id, afterLines: [11, 22, 35, 43, 47] } };
const finish = { name: 'finish', args: { summary: '已核对正文和版面' } };
const replace = (blockId, block) => ({
  name: 'revise_blocks', args: { patches: [{ op: 'replace', blockId, block }], reason: '离线回归' },
});
const correct = replace(credit.id, { text: correctText });

function lastResult(messages) {
  const previous = messages.at(-2);
  assert.equal(previous.role, 'tool');
  return JSON.parse(previous.content);
}

await withExploreBrowser(async run => {
  async function scenario(fixture, turns, options = {}) {
    const { id, article, draft } = fixture;
    let round = 0;
    const result = await run({
      id, article, mode: 'explore', ...options,
      api: {
        draft: async () => draft,
        step: async (_, messages, _model, _signal, mode, phase) => {
          assert.equal(mode, 'explore');
          const action = turns[round++];
          assert.ok(action, 'Unexpected extra round ' + round);
          const call = typeof action === 'function' ? action(messages, phase) : action;
          return { finishReason: 'tool_calls', message: {
            role: 'assistant', toolCalls: [{ id: 'local-' + round, ...call }],
          } };
        },
      },
    });
    assert.equal(round, turns.length, result.state.note);
    assert.equal(result.state.exitStatus, 'completed', result.state.note);
    assert.deepEqual(result.snapshot.report.overflowPages, []);
    assert.equal(fixture.checks(result).keyFact, true);
    return result;
  }

  const repaired = await scenario(windowCase, [split, finish], { codeFidelity: 'verbatim_full' });
  const { report } = repaired.initialSnapshot;
  assert.equal(report.overflowPages.length, 1);
  const peak = Math.max(...report.fills);
  assert.ok(peak > 1, 'The initial code must overflow');
  const fragments = repaired.deck.blocks.filter(b => b.kind === 'code');
  assert.equal(fragments.length, split.args.afterLines.length + 1);
  assert.equal(fragments.map(b => b.code).join(''), code.code);
  assert.ok(fragments.every(b => b.lang === code.lang));
  assert.deepEqual(repaired.snapshot.report.thinPages, []);
  console.log('PASS split_code', (peak * 100).toFixed(1) + '% ->', repaired.snapshot.report.fills, 'exact source');

  // Only the threshold changes. A layout-only check would accept this manuscript.
  const head = fragments[0];
  const corrupt = head.code.replace('MIN_HITS = 4', 'MIN_HITS = 5');
  assert.notEqual(corrupt, head.code);
  const restored = await scenario(windowCase, [
    split, replace(head.id, { code: corrupt }), finish,
    messages => {
      const rejection = lastResult(messages);
      assert.equal(rejection.ok, false);
      assert.ok(rejection.violations.some(s => s.includes('CODE_FIDELITY')));
      assert.ok(!rejection.violations.some(s => s.includes('CONTENT_CLIPPED')));
      return replace(head.id, { code: head.code });
    },
    finish,
  ], { codeFidelity: 'excerpt_allowed' });
  assert.equal(restored.deck.blocks.filter(b => b.kind === 'code').map(b => b.code).join(''), code.code);
  console.log('PASS Finish Gate rejected MIN_HITS mutation and accepted repaired code');

  const checks = [[0], [1], [2], [0, 1], [1, 2], [0, 2], [0, 1, 2], undefined]
    .map(pageIndexes => ({ name: 'inspect_deck', args: { pageIndexes } }));
  await scenario(creditCase, [
    ...checks,
    (_, phase) => { assert.notEqual(phase, 'commit_only'); return correct; },
    (messages, phase) => {
      assert.equal(phase, 'commit_only');
      assert.equal(lastResult(messages).applied, 1);
      return finish;
    },
  ], { reserveFinalCommitRound: true });
  console.log('PASS round 9 write, round 10 commit_only finish');

  const missing = '夜间重印补偿请看对账函数最后一个有效事件分支。';
  const recovered = await scenario(creditCase, [
    correct, replace(credit.id, { kind: 'p', text: '  ' + missing + '  ' }),
    messages => {
      const diff = lastResult(messages).changes.find(c => c.blockId === credit.id);
      assert.equal(diff.before.text, correctText);
      assert.equal(diff.after.text, missing); // TidyBlock already removed the requested spaces.
      assert.doesNotMatch(diff.after.text, /17/);
      return correct;
    },
    finish,
  ]);
  assert.equal(recovered.deck.blocks.find(b => b.id === credit.id).text, correctText);
  console.log('PASS committed diff exposed missing 17 points, restored in final text');

  const { defaultDeckSettings, defaultCover, metricsKeyOfSettings, isLayoutHealthy, verifyCodeGrounding } =
    createRequire(new URL('../../../apps/server/package.json', import.meta.url))('@rcs/shared');
  const settings = defaultDeckSettings();
  const blocks = [
    { id:'h1', kind:'h2', text:'第一节' }, { id:'p1', kind:'p', text:'一段说明文字。'.repeat(53) },
    { id:'h2', kind:'h2', text:'第二节' }, { id:'p2', kind:'p', text:'下一步。' },
  ];
  const originalPages = [['h1','p1'], ['h2','p2']];
  const initialDeck = { settings, cover:defaultCover('锁页'), contentType:'opinion', blocks,
    lockedPages:[{ id:'first', pageIndex:0, blockIds:originalPages[0], metricsKey:metricsKeyOfSettings(settings) }] };
  const lockedFixture = {
    id:'locked-join', article:{ ...creditCase.article, blocks }, draft:creditCase.draft,
    checks: r => ({ keyFact:JSON.stringify(r.deck.blocks) === JSON.stringify(blocks) }),
  };
  const locked = await scenario(lockedFixture, [
    { name:'revise_blocks', args:{ patches:[{ op:'setBreak', blockId:'h2', hint:'join' }] } },
    messages => {
      const conflict = lastResult(messages);
      assert.equal(conflict.code, 'LOCKED_PAGE_VIOLATION');
      assert.deepEqual(conflict.actualBlockIds, originalPages.flat());
      return finish;
    },
  ], { initialDeck });
  assert.deepEqual(locked.initialSnapshot.pages.map(p => p.blocks.map(b => b.id)), originalPages);
  assert.deepEqual(locked.trialPages, [[originalPages.flat()]]);
  assert.deepEqual(locked.snapshot, locked.initialSnapshot);
  assert.equal(locked.commits, 0);
  console.log('PASS locked [h1,p1] rejects h2 join, offscreen 2 -> 1, zero writes', locked.snapshot.report.fills);

  const applyVariant = variantId => ({ name:'checkpoint', args:{ action:'apply_variant', variantId } });
  const blocked = await scenario(lockedFixture, [
    { name:'preview_variants', args:{ includeSplitMerge:false, reason:'验证相邻章节并页', candidates:[
      { label:'第二节并入第一页', patches:[{ op:'setBreak', blockId:'h2', hint:'join' }] },
    ] } },
    messages => {
      const result = lastResult(messages);
      assert.equal(result.ok, true);
      assert.equal(result.variants.length, 1);
      const [candidate] = result.variants;
      assert.equal(candidate.lockOk, false);
      assert.ok(candidate.blockedReason && candidate.variantId);
      return applyVariant(candidate.variantId);
    },
    messages => {
      assert.equal(lastResult(messages).code, 'LOCKED_PAGE_VIOLATION');
      return finish;
    },
  ], { initialDeck });
  assert.deepEqual(blocked.trialPages, [[originalPages.flat()]]);
  assert.deepEqual(blocked.snapshot, blocked.initialSnapshot);
  assert.equal(blocked.commits, 0);
  console.log('PASS preview_variants flagged the locked page and apply_variant rejected the handle');

  // A short continuation survives either single edit. Moving the last chapter's
  // heading up AND splitting its body removes the extra page without rewriting text.
  const paragraph = (id, n) => ({ id, kind:'p', text:'一段说明文字。'.repeat(n) });
  const articleBlocks = [
    { id:'h1', kind:'h2', text:'第一节' }, paragraph('p1', 56),
    { id:'h2', kind:'h2', text:'第二节' }, paragraph('p2', 53),
    { id:'h3', kind:'h2', text:'第三节' }, paragraph('p3', 1),
    paragraph('p4', 38), paragraph('p5', 8), paragraph('p6', 14),
  ];
  const structural = await scenario({
    id:'thin-continuation', article:{ id:'src-continuation', title:'拆组并页', blocks:articleBlocks,
      images:[], createdAt:'', updatedAt:'', markdown:articleBlocks.map(b => b.text).join('\n\n') },
    draft:{ cover:defaultCover('拆组并页'), contentType:'opinion', targetCards:4, blocks:articleBlocks },
    checks: r => ({ keyFact:JSON.stringify(r.deck.blocks.map(({ breakHint, ...b }) => b)) === JSON.stringify(articleBlocks) }),
  }, [
    { name:'preview_variants', args:{ includeSplitMerge:true, reason:'消除偏空续页', candidates:[
      { label:'只合并', patches:[{ op:'setBreak', blockId:'h3', hint:'join' }] },
      { label:'只拆组', patches:[{ op:'setBreak', blockId:'p4', hint:'break' }] },
    ] } },
    messages => {
      const result = lastResult(messages);
      assert.equal(result.ok, true);
      assert.ok(messages.at(-2).content.length <= 3000);
      assert.doesNotMatch(messages.at(-2).content, /"(snapshot|pages|blocks|report)":/);
      assert.match(JSON.stringify(messages), /canvasVersion=0/);
      assert.equal(result.variants.length, 3);
      const automatic = result.variants.find(v => v.source === 'split_merge');
      assert.ok(automatic?.variantId && automatic.layoutHealthy && automatic.lockOk && automatic.codeOk);
      assert.equal(automatic.cardsDelta, -1);
      const controls = result.variants.filter(v => v.source === 'patches');
      assert.equal(controls.length, 2);
      assert.ok(controls.every(v => !v.layoutHealthy && v.thinPages.length));
      return applyVariant(automatic.variantId);
    },
    messages => {
      const applied = lastResult(messages);
      assert.equal(applied.canvasVersion, 1);
      assert.deepEqual(applied.changes.map(c => c.blockId), ['h3','p4']);
      return finish;
    },
  ], { trackCommits:true });
  assert.deepEqual(structural.initialSnapshot.report.thinPages, [3]);
  assert.deepEqual(structural.initialSnapshot.pages[3].blocks.map(b => b.id), ['p6']);
  // 两个手工对照各测一次，申请应用时复核一次。自动结构搜索只读取正式稿已有高度。
  assert.equal(structural.trialPages.length, 3);
  assert.equal(structural.commits, 1);
  assert.deepEqual(structural.committedStates[0].blocks, structural.deck.blocks);
  assert.deepEqual(structural.snapshot.pages.map(p => p.blocks.map(b => b.id)),
    [['h1','p1'], ['h2','p2','h3','p3'], ['p4','p5','p6']]);
  assert.equal(isLayoutHealthy(structural.snapshot.report), true);
  console.log('PASS preview_variants SplitMerge -> apply_variant, one commit, exact text',
    structural.initialSnapshot.report.fills, '->', structural.snapshot.report.fills);

  let cp;
  const restoredSplit = await scenario(windowCase, [
    { name:'checkpoint', args:{ action:'save', label:'原始代码' } },
    messages => {
      cp = lastResult(messages).checkpointId;
      assert.ok(cp);
      return { name:'split_code', args:{blockId:code.id, afterLines:[12,35]} };
    },
    messages => {
      assert.equal(lastResult(messages).blockIds.length, 3);
      return { name:'checkpoint', args:{action:'restore',checkpointId:cp} };
    },
    messages => {
      assert.equal(lastResult(messages).checkpointId, cp);
      assert.equal(lastResult(messages).canvasVersion, 2);
      return split;
    },
    finish,
  ], { codeFidelity:'verbatim_full' });
  assert.equal(restoredSplit.commits, 3);
  assert.equal(restoredSplit.deck.blocks.filter(b => b.kind === 'code').map(b => b.code).join(''), code.code);
  assert.deepEqual(restoredSplit.snapshot.report.fills, repaired.snapshot.report.fills);
  console.log('PASS checkpoint save -> split -> restore -> split -> finish, exact source and layout');

  // M3.1 Java 源码讲解：带 sourceRef / highlightLines 的代码块在真实 Edge DOM 中渲染、测高与按 sourceRef 水合。
  const javaLines = [
    'package demo;', '',
    'public class OrderService {',
    '  @Transactional',
    '  public void create(Order order) {',
    '    save(order);',
    '    audit(order);',
    '  }',
    '  private void save(Order order) {}',
    '  private void audit(Order order) {}',
    '}',
  ];
  const javaRaw = javaLines.join('\n');
  const javaCode = {
    id: 'code', kind: 'code', lang: 'java', code: javaRaw,
    sourceRef: { file: 'OrderService.java', startLine: 1, endLine: javaLines.length, symbol: 'OrderService.create' },
    highlightLines: [5, 6],
  };
  const javaBlocks = [
    { id: 'h', kind: 'h2', text: '事务自调用', sources: ['s0'] },
    { id: 'p', kind: 'p', text: '下单方法在同一个类内调用 save 与 audit，这里节选核心实现并高亮关键行。' },
    javaCode,
  ];
  const javaArticle = {
    id: 'java-source-1', title: 'OrderService', markdown: javaRaw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: {
      language: 'java', fileName: 'OrderService.java', instruction: '讲清楚事务自调用',
      lineCount: javaLines.length, hasSyntaxError: false, imports: [],
      symbols: [
        { id: 'sym_0', kind: 'class', name: 'OrderService', signature: 'public class OrderService', startLine: 3, endLine: 11 },
        { id: 'sym_1', kind: 'method', name: 'OrderService.create', signature: 'public void create(Order order)', startLine: 5, endLine: 8, parentId: 'sym_0', annotations: ['@Transactional'], calls: ['save', 'audit'] },
      ],
    },
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'OrderService.java' },
      { id: 'sb1', kind: 'code', lang: 'java', code: javaRaw },
    ],
  };
  const satisfy = {
    label: '聚焦核心行',
    patches: [{
      op: 'replace', blockId: 'code',
      block: { kind: 'code', sourceRef: { file: 'OrderService.java', startLine: 5, endLine: 8 }, highlightLines: [6] },
    }],
  };
  let javaDraft = { cover: defaultCover('事务自调用'), contentType: 'opinion', targetCards: 4, blocks: javaBlocks };
  const splitJava = { name: 'split_code', args: { blockId: 'code', afterLines: [2] } };
  const javaResult = await scenario({
    id: 'java-source-ref', article: javaArticle,
    draft: javaDraft,
    checks: r => {
      const codeBlocks = r.deck.blocks.filter(b => b.kind === 'code');
      const head = codeBlocks.find(b => b.sourceRef?.startLine === 5);
      const tail = codeBlocks.find(b => b.sourceRef?.startLine === 7);
      return {
        keyFact: codeBlocks.length === 2 &&
          head?.lang === 'java' &&
          head?.code === javaLines.slice(4, 6).join('\n') + '\n' &&
          head?.sourceRef?.file === 'OrderService.java' &&
          head?.sourceRef?.startLine === 5 && head?.sourceRef?.endLine === 6 &&
          JSON.stringify(head?.highlightLines) === '[6]' &&
          tail?.lang === 'java' &&
          tail?.code === javaLines.slice(6, 8).join('\n') &&
          tail?.sourceRef?.startLine === 7 && tail?.sourceRef?.endLine === 8 &&
          tail?.highlightLines === undefined,
      };
    },
  }, [
    { name: 'revise_blocks', args: { reason: '聚焦核心行', patches: satisfy.patches } },
    splitJava,
    finish,
  ]);
  assert.deepEqual(javaResult.initialSnapshot.report.overflowPages, []);
  assert.ok(javaResult.snapshot.report.fills.every(fill => fill > 0));
  const renderedCodeBlocks = javaResult.deck.blocks.filter(b => b.kind === 'code');
  assert.equal(renderedCodeBlocks.length, 2);
  assert.ok(renderedCodeBlocks.some(b => b.code.endsWith('\n')), 'expected a split code block ending with newline');
  for (const block of renderedCodeBlocks) {
    const dom = javaResult.domCodeLines?.find(item => item.blockId === block.id);
    const expectedLineCount = block.sourceRef.endLine - block.sourceRef.startLine + 1;
    assert.ok(dom, 'missing rendered .b-code-line rows for ' + block.id);
    assert.equal(dom.count, expectedLineCount, 'ghost or missing .b-code-line rows for ' + block.id);
    assert.deepEqual(dom.lineNumbers,
      Array.from({ length: expectedLineCount }, (_, i) => block.sourceRef.startLine + i));
  }
  console.log('PASS Java sourceRef/highlightLines rendered in Edge DOM, hydrated from real source', javaResult.snapshot.report.fills);

  // M3.2 TypeScript 源码讲解：使用真实 exploration-context.ts 片段验证 sourceRef 水合、split_code 与 Edge DOM 绝对行号。
  const tsRawFile = readFileSync(new URL('../../../packages/shared/src/exploration-context.ts', import.meta.url), 'utf8')
    .replace(/\r\n?/g, '\n');
  const tsLines = tsRawFile.replace(/\n$/, '').split('\n');
  const lineOf = (needle) => {
    const index = tsLines.findIndex(line => line.includes(needle));
    assert.ok(index >= 0, 'missing real source line: ' + needle);
    return index + 1;
  };
  const classLine = lineOf('export class ExplorationContext {');
  const initialStart = lineOf('  setSourceVersion(version: string | undefined) {');
  const initialEnd = initialStart + 9;
  const recordLine = lineOf('  record(assistant: AgentMessage, results: AgentMessage[]): void {');
  const recordEnd = recordLine + 56;
  const tsRaw = tsLines.join('\n');
  const tsCodeBlock = {
    id: 'code', kind: 'code', lang: 'typescript',
    code: tsLines.slice(initialStart - 1, initialEnd).join('\n'),
    sourceRef: {
      file: 'exploration-context.ts', startLine: initialStart, endLine: initialEnd,
      symbol: 'ExplorationContext.setSourceVersion',
    },
    highlightLines: [initialStart + 3],
  };
  const tsBlocks = [
    { id: 'h', kind: 'h2', text: 'ExplorationContext 状态失效', sources: ['s0'] },
    { id: 'p', kind: 'p', text: '这里节选 ExplorationContext.record 的核心分支并高亮关键行，其余实现见完整源码。' },
    tsCodeBlock,
  ];
  const tsArticle = {
    id: 'ts-source-1', title: 'ExplorationContext', markdown: tsRaw, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: {
      language: 'typescript', fileName: 'exploration-context.ts',
      instruction: '讲清楚 ExplorationContext 在版本变化时如何失效旧证据',
      lineCount: tsLines.length, hasSyntaxError: false,
      imports: tsLines.slice(0, 5).filter(line => line.startsWith('import ')).map(line => line.trim()),
      symbols: [
        {
          id: 'sym_0', kind: 'class', name: 'ExplorationContext',
          signature: 'export class ExplorationContext', startLine: classLine, endLine: tsLines.length,
        },
        {
          id: 'sym_1', kind: 'method', name: 'ExplorationContext.setSourceVersion',
          signature: 'setSourceVersion(version: string | undefined)',
          startLine: initialStart, endLine: initialEnd, parentId: 'sym_0',
        },
        {
          id: 'sym_2', kind: 'method', name: 'ExplorationContext.record',
          signature: 'record(assistant: AgentMessage, results: AgentMessage[]): void',
          startLine: recordLine, endLine: recordEnd, parentId: 'sym_0',
        },
      ],
    },
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'exploration-context.ts' },
      { id: 'sb1', kind: 'code', lang: 'typescript', code: tsRaw },
    ],
  };
  const tsRevise = {
    name: 'revise_blocks',
    args: {
      reason: '聚焦 record 的核心分支',
      patches: [{
        op: 'replace', blockId: 'code',
        block: {
          kind: 'code',
          sourceRef: {
            file: 'exploration-context.ts', startLine: recordLine, endLine: recordLine + 14,
            symbol: 'ExplorationContext.record',
          },
          highlightLines: [recordLine + 2, recordLine + 11],
        },
      }],
    },
  };
  const tsSplit = { name: 'split_code', args: { blockId: 'code', afterLines: [7] } };
  const tsDraft = { cover: defaultCover('状态失效'), contentType: 'opinion', targetCards: 4, blocks: tsBlocks };
  const tsResult = await scenario({
    id: 'ts-source-ref', article: tsArticle, draft: tsDraft,
    checks: r => {
      const codeBlocks = r.deck.blocks.filter(b => b.kind === 'code');
      const head = codeBlocks.find(b => b.sourceRef?.startLine === recordLine);
      const tail = codeBlocks.find(b => b.sourceRef?.startLine === recordLine + 7);
      return {
        keyFact: codeBlocks.length === 2 &&
          codeBlocks.every(b => b.lang === 'typescript') &&
          head?.code === tsLines.slice(recordLine - 1, recordLine + 6).join('\n') + '\n' &&
          head?.sourceRef?.file === 'exploration-context.ts' &&
          head?.sourceRef?.startLine === recordLine && head?.sourceRef?.endLine === recordLine + 6 &&
          JSON.stringify(head?.highlightLines) === JSON.stringify([recordLine + 2]) &&
          tail?.code === tsLines.slice(recordLine + 6, recordLine + 14).join('\n') &&
          tail?.sourceRef?.file === 'exploration-context.ts' &&
          tail?.sourceRef?.startLine === recordLine + 7 && tail?.sourceRef?.endLine === recordLine + 14 &&
          JSON.stringify(tail?.highlightLines) === JSON.stringify([recordLine + 11]) &&
          verifyCodeGrounding(r.deck.blocks, tsArticle).length === 0,
      };
    },
  }, [tsRevise, tsSplit, finish]);
  assert.deepEqual(tsResult.initialSnapshot.report.overflowPages, []);
  assert.ok(tsResult.snapshot.report.fills.every(fill => fill > 0));
  assert.equal(verifyCodeGrounding(tsResult.deck.blocks, tsArticle).length, 0);
  const renderedTsCodeBlocks = tsResult.deck.blocks.filter(b => b.kind === 'code');
  assert.equal(renderedTsCodeBlocks.length, 2);
  assert.ok(renderedTsCodeBlocks.every(b => b.lang === 'typescript'));
  assert.ok(renderedTsCodeBlocks.some(b => b.code.endsWith('\n')), 'expected a split TS code block ending with newline');
  for (const block of renderedTsCodeBlocks) {
    const dom = tsResult.domCodeLines?.find(item => item.blockId === block.id);
    const expectedLineCount = block.sourceRef.endLine - block.sourceRef.startLine + 1;
    assert.ok(dom, 'missing rendered .b-code-line rows for ' + block.id);
    assert.equal(dom.count, expectedLineCount, 'ghost or missing .b-code-line rows for ' + block.id);
    assert.deepEqual(dom.lineNumbers,
      Array.from({ length: expectedLineCount }, (_, i) => block.sourceRef.startLine + i));
  }
  console.log('PASS TypeScript sourceRef/highlightLines rendered in Edge DOM, hydrated from real source', tsResult.snapshot.report.fills);
});
