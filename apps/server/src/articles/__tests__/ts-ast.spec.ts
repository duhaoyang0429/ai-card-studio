import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CodeSymbol } from '@rcs/shared';
import { inferCodeLanguage, normalizeCodeFileName, parseCodeSource } from '../code-ast';
import { initTypeScriptAst, parseTypeScriptSource } from '../ts-ast';

const repoRoot = resolve(process.cwd());
const readRepoFile = (path: string) => readFileSync(resolve(repoRoot, path), 'utf8');
const byName = (symbols: CodeSymbol[], name: string) => symbols.find((s) => s.name === name);

const sampleLines = [
  "import { Injectable } from '@nestjs/common';", // 1
  "import type { Foo } from './foo';", // 2
  '', // 3
  'export const MAX_RETRY = 3;', // 4
  'export type Id = string | number;', // 5
  'export interface Runner { run(id: Id): Promise<void>; }', // 6
  'export enum Mode { Fast, Safe }', // 7
  'export const makeRunner = (id: Id): Runner => { return new RunnerImpl(id); };', // 8
  'export const legacy = function (x: number) { return helper(x); };', // 9
  'function helper(x: number) { return x; }', // 10
  '@Injectable()', // 11
  'export class Service {', // 12
  '  @Inject(TOKEN)', // 13
  '  private readonly dep: Dep;', // 14
  "  constructor(private readonly name: string) {}", // 15
  "  @Get(':id')", // 16
  '  @UseGuards(Auth)', // 17
  '  async find(id: string): Promise<void> {', // 18
  '    const local = id;', // 19
  '    this.dep.load(local);', // 20
  '    helper(1);', // 21
  '  }', // 22
  "  static create() { return new Service('x'); }", // 23
  '  count = 0;', // 24
  '}', // 25
  'export abstract class Base { run() {} }', // 26
  'class Local { run() {} }', // 27
  'const localArrow = () => 1;', // 28
];
const sample = sampleLines.join('\n');

beforeAll(async () => {
  await initTypeScriptAst();
});

describe('parseTypeScriptSource (web-tree-sitter WASM)', () => {
  it('extracts imports, top-level declarations, class members, decorators, 1-based ranges and syntax calls', () => {
    const meta = parseTypeScriptSource(sample, 'Sample.ts', '讲清楚依赖注入与执行流程');
    expect(meta).toMatchObject({
      language: 'typescript',
      fileName: 'Sample.ts',
      instruction: '讲清楚依赖注入与执行流程',
      lineCount: 28,
      hasSyntaxError: false,
    });
    expect(meta.imports).toEqual([
      "import { Injectable } from '@nestjs/common';",
      "import type { Foo } from './foo';",
    ]);

    const maxRetry = byName(meta.symbols, 'MAX_RETRY')!;
    expect(maxRetry).toMatchObject({ kind: 'const', startLine: 4, endLine: 4 });
    expect(maxRetry.signature).toContain('export const MAX_RETRY = 3');

    expect(byName(meta.symbols, 'Id')).toMatchObject({ kind: 'type', startLine: 5, endLine: 5 });
    expect(byName(meta.symbols, 'Runner')).toMatchObject({ kind: 'interface', startLine: 6, endLine: 6 });
    expect(byName(meta.symbols, 'Runner')!.signature).toContain('export interface Runner');
    expect(byName(meta.symbols, 'Mode')).toMatchObject({ kind: 'enum', startLine: 7, endLine: 7 });

    const makeRunner = byName(meta.symbols, 'makeRunner')!;
    expect(makeRunner).toMatchObject({ kind: 'function', startLine: 8, endLine: 8 });
    expect(makeRunner.signature).toContain('export const makeRunner = (id: Id): Runner =>');
    expect(makeRunner.signature).not.toContain('new RunnerImpl');

    const legacy = byName(meta.symbols, 'legacy')!;
    expect(legacy).toMatchObject({ kind: 'function', startLine: 9, endLine: 9, calls: ['helper'] });
    expect(legacy.signature).toContain('export const legacy = function (x: number)');

    expect(byName(meta.symbols, 'helper')).toMatchObject({ kind: 'function', startLine: 10, endLine: 10 });

    const service = byName(meta.symbols, 'Service')!;
    expect(service).toMatchObject({
      kind: 'class',
      startLine: 11,
      endLine: 25,
      annotations: ['@Injectable()'],
    });
    expect(service.signature).toContain('export class Service');
    expect(service.signature).not.toContain('@Injectable');

    const dep = byName(meta.symbols, 'Service.dep')!;
    expect(dep).toMatchObject({
      kind: 'field',
      startLine: 13,
      endLine: 14,
      parentId: service.id,
      annotations: ['@Inject(TOKEN)'],
    });
    expect(dep.signature).toContain('private readonly dep: Dep');
    expect(dep.signature).not.toContain('@Inject');

    const ctor = byName(meta.symbols, 'Service.constructor')!;
    expect(ctor).toMatchObject({ kind: 'constructor', startLine: 15, endLine: 15, parentId: service.id });

    const find = byName(meta.symbols, 'Service.find')!;
    expect(find).toMatchObject({
      kind: 'method',
      startLine: 16,
      endLine: 22,
      parentId: service.id,
      annotations: ["@Get(':id')", '@UseGuards(Auth)'],
    });
    expect(find.signature).toContain('async find(id: string): Promise<void>');
    expect(find.signature).not.toContain('this.dep.load');
    expect(find.calls).toEqual(['load', 'helper']);

    expect(byName(meta.symbols, 'Service.create')).toMatchObject({
      kind: 'method', startLine: 23, endLine: 23, parentId: service.id,
    });
    expect(byName(meta.symbols, 'Service.count')).toMatchObject({
      kind: 'field', startLine: 24, endLine: 24, parentId: service.id,
    });

    expect(byName(meta.symbols, 'Base')).toMatchObject({ kind: 'class', startLine: 26, endLine: 26 });
    expect(byName(meta.symbols, 'Base')!.signature).toContain('export abstract class Base');
    expect(byName(meta.symbols, 'Local')).toMatchObject({ kind: 'class', startLine: 27, endLine: 27 });
    expect(byName(meta.symbols, 'localArrow')).toMatchObject({ kind: 'function', startLine: 28, endLine: 28 });
    expect(byName(meta.symbols, 'local')).toBeUndefined();

    expect(new Set(meta.symbols.map((s) => s.id)).size).toBe(meta.symbols.length);
    meta.symbols.forEach((s, i) => expect(s.id).toBe(`sym_${i}`));
    expect(meta.symbols.every((s) => s.startLine >= 1 && s.endLine >= s.startLine && s.endLine <= meta.lineCount)).toBe(true);
  });

  it('parses TSX files with the tsx grammar and extracts JSX components', () => {
    const raw = [
      'export function App({ title }: { title: string }) {',
      '  return <div className="x">{title}</div>;',
      '}',
      'export const Badge = () => <span>ok</span>;',
    ].join('\n');
    const meta = parseTypeScriptSource(raw, 'App.tsx');
    expect(meta).toMatchObject({ language: 'typescript', fileName: 'App.tsx', lineCount: 4, hasSyntaxError: false });
    expect(byName(meta.symbols, 'App')).toMatchObject({ kind: 'function', startLine: 1, endLine: 3 });
    expect(byName(meta.symbols, 'Badge')).toMatchObject({ kind: 'function', startLine: 4, endLine: 4 });
  });

  it('recovers from local syntax errors without throwing and reports hasSyntaxError', () => {
    const broken = [
      'export class Broken {',
      '  ok() { helper(); }',
      '  broken(: number) {',
      '}',
    ].join('\n');
    const meta = parseTypeScriptSource(broken, 'Broken.ts');
    expect(meta.hasSyntaxError).toBe(true);
    expect(meta.lineCount).toBe(4);
    expect(meta.symbols.some((s) => s.name.includes('Broken'))).toBe(true);
  });

  it('caps imports at 40 and handles empty input and CRLF line endings', () => {
    const imports = Array.from({ length: 45 }, (_, i) => `import { x${i} } from './m${i}';`).join('\n');
    const meta = parseTypeScriptSource(`${imports}\nexport class Many {}\n`, 'Many.ts');
    expect(meta.imports).toHaveLength(40);
    expect(meta.imports[0]).toBe("import { x0 } from './m0';");
    expect(meta.hasSyntaxError).toBe(false);

    const empty = parseTypeScriptSource('', 'Empty.ts');
    expect(empty).toMatchObject({ lineCount: 0, hasSyntaxError: false, imports: [], symbols: [] });

    const crlf = parseTypeScriptSource('export class A {\r\n  run() { helper(); }\r\n}\r\n', 'A.ts');
    expect(crlf).toMatchObject({ lineCount: 3, hasSyntaxError: false });
    expect(byName(crlf.symbols, 'A')).toMatchObject({ startLine: 1, endLine: 3 });
    const run = byName(crlf.symbols, 'A.run')!;
    expect(run).toMatchObject({ startLine: 2, endLine: 2, calls: ['helper'] });
    expect(run.signature).not.toMatch(/\r|\n/);
  });

  it('dispatches through code-ast and infers/normalizes file names by language', () => {
    expect(inferCodeLanguage('Demo.java')).toBe('java');
    expect(inferCodeLanguage('demo.ts')).toBe('typescript');
    expect(inferCodeLanguage('App.tsx')).toBe('typescript');
    expect(inferCodeLanguage('App.tsx', 'java')).toBe('java');
    expect(inferCodeLanguage(undefined)).toBe('java');
    expect(normalizeCodeFileName('src/MyService', 'typescript')).toBe('MyService.ts');
    expect(normalizeCodeFileName('src/App.tsx', 'typescript')).toBe('App.tsx');
    expect(normalizeCodeFileName(undefined, 'typescript')).toBe('Source.ts');
    expect(normalizeCodeFileName('src/Demo', 'java')).toBe('Demo.java');
    expect(normalizeCodeFileName(undefined, 'java')).toBe('Source.java');

    const meta = parseCodeSource('typescript', sample, 'Sample.ts');
    expect(meta.language).toBe('typescript');
    expect(meta.symbols.some((s) => s.name === 'Service')).toBe(true);
  });
});

describe('TypeScript self-bootstrap on real repository files', () => {
  it('parses apps/web/src/agent/runner.ts and reports exact runAgent/interface/const ranges', () => {
    const raw = readRepoFile('apps/web/src/agent/runner.ts');
    const meta = parseTypeScriptSource(raw, 'runner.ts');
    expect(meta.hasSyntaxError).toBe(false);
    expect(meta.language).toBe('typescript');
    expect(meta.lineCount).toBe(1411);

    const runAgent = byName(meta.symbols, 'runAgent')!;
    expect(runAgent).toMatchObject({ kind: 'function', startLine: 251, endLine: 1272 });
    expect(runAgent.signature).toContain('export async function runAgent(ctx: AgentContext, opts: RunOptions): Promise<void>');

    expect(byName(meta.symbols, 'ESTIMATED_REVIEW_TOKENS')).toMatchObject({
      kind: 'const', startLine: 59, endLine: 59,
    });
    expect(byName(meta.symbols, 'explorationKey')).toMatchObject({
      kind: 'function', startLine: 117, endLine: 119,
    });
    expect(byName(meta.symbols, 'DeckCheckpoint')).toMatchObject({
      kind: 'type', startLine: 114, endLine: 114,
    });
    expect(byName(meta.symbols, 'AgentContext')).toMatchObject({
      kind: 'interface', startLine: 128, endLine: 150,
    });
    expect(byName(meta.symbols, 'RunOptions')).toMatchObject({
      kind: 'interface', startLine: 167, endLine: 231,
    });
  });

  it('parses packages/shared/src/exploration-context.ts with class methods and deduplicated calls', () => {
    const raw = readRepoFile('packages/shared/src/exploration-context.ts');
    const meta = parseTypeScriptSource(raw, 'exploration-context.ts');
    expect(meta.hasSyntaxError).toBe(false);
    expect(meta.lineCount).toBe(454);

    expect(byName(meta.symbols, 'MAX_EXPLORATION_CHARS')).toMatchObject({
      kind: 'const', startLine: 7, endLine: 7,
    });
    expect(byName(meta.symbols, 'observationPage')).toMatchObject({
      kind: 'function', startLine: 13, endLine: 25,
    });
    expect(byName(meta.symbols, 'ContextInput')).toMatchObject({
      kind: 'interface', startLine: 27, endLine: 39,
    });

    const cls = byName(meta.symbols, 'ExplorationContext')!;
    expect(cls).toMatchObject({ kind: 'class', startLine: 223, endLine: 454 });

    const setSourceVersion = byName(meta.symbols, 'ExplorationContext.setSourceVersion')!;
    expect(setSourceVersion).toMatchObject({
      kind: 'method', startLine: 233, endLine: 242, parentId: cls.id,
    });
    expect(setSourceVersion.calls).toEqual(expect.arrayContaining(['clear']));
    expect(setSourceVersion.signature).toContain('setSourceVersion(version: string | undefined)');
    expect(setSourceVersion.signature).not.toContain('this.sources.clear');

    const record = byName(meta.symbols, 'ExplorationContext.record')!;
    expect(record).toMatchObject({
      kind: 'method', startLine: 275, endLine: 331, parentId: cls.id,
    });
    expect(record.calls).toEqual(expect.arrayContaining([
      'pairResults', 'succeeded', 'setSourceVersion', 'expirePreview', 'expireReview', 'forEach',
      'hasValidReviewReport', 'changesCanvas', 'sourceKey',
    ]));
    expect(new Set(record.calls).size).toBe(record.calls!.length);

    expect(byName(meta.symbols, 'ExplorationContext.build')).toMatchObject({
      kind: 'method', startLine: 333, endLine: 453, parentId: cls.id,
    });
    expect(byName(meta.symbols, 'ExplorationContext.expirePreview')).toMatchObject({
      kind: 'method', startLine: 244, endLine: 250, parentId: cls.id,
    });
  });

  it('parses apps/web/src/render/BlockView.tsx with the tsx grammar and exact component/interface ranges', () => {
    const raw = readRepoFile('apps/web/src/render/BlockView.tsx');
    const meta = parseTypeScriptSource(raw, 'BlockView.tsx');
    expect(meta.hasSyntaxError).toBe(false);
    expect(meta.lineCount).toBe(234);

    expect(byName(meta.symbols, 'BlockLive')).toMatchObject({
      kind: 'interface', startLine: 7, endLine: 16,
    });
    expect(byName(meta.symbols, 'BlockViewProps')).toMatchObject({
      kind: 'interface', startLine: 18, endLine: 24,
    });
    const blockView = byName(meta.symbols, 'BlockView')!;
    expect(blockView).toMatchObject({ kind: 'function', startLine: 26, endLine: 154 });
    expect(blockView.signature).toContain('export function BlockView({ block: b, images, scale = 1, live }: BlockViewProps)');
    expect(blockView.signature).not.toContain('useState');

    expect(byName(meta.symbols, 'SourceRefHead')).toMatchObject({
      kind: 'function', startLine: 156, endLine: 167,
    });
    expect(byName(meta.symbols, 'SourceCodeLines')).toMatchObject({
      kind: 'function', startLine: 169, endLine: 187,
    });
    expect(byName(meta.symbols, 'SourceCodeLines')!.calls).toEqual(
      expect.arrayContaining(['replace', 'split', 'map']),
    );
    expect(byName(meta.symbols, 'imageStyle')).toMatchObject({
      kind: 'function', startLine: 225, endLine: 234,
    });
  });
});
