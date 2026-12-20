import { describe, expect, it } from 'vitest';
import {
  buildArticleIndex,
  checkSourceRef,
  computeSourceVersion,
  hydrateCodeBlock,
  normalizeCodeText,
  verifyCodeGrounding,
  type CardBlock,
  type CodeSourceMeta,
  type SourceArticle,
} from '../index.js';

const javaLines = [
  'package com.example.order;', // 1
  '', // 2
  'import java.util.List;', // 3
  '', // 4
  '@Service', // 5
  'public class OrderService {', // 6
  '  private final OrderMapper mapper;', // 7
  '', // 8
  '  @Transactional', // 9
  '  public void create(Order order) {', // 10
  '    mapper.insert(order);', // 11
  '  }', // 12
  '}', // 13
];
const sourceText = javaLines.join('\n');
const meta: CodeSourceMeta = {
  language: 'java',
  fileName: 'OrderService.java',
  instruction: '讲清楚事务自调用',
  lineCount: javaLines.length,
  hasSyntaxError: false,
  imports: ['import java.util.List;'],
  symbols: [
    {
      id: 'sym_0', kind: 'class', name: 'OrderService', signature: 'public class OrderService',
      startLine: 6, endLine: 13, annotations: ['@Service'],
    },
  ],
};

function codeArticle(): SourceArticle {
  return {
    id: 'a-code', title: 'OrderService', markdown: sourceText, images: [], createdAt: '', updatedAt: '',
    sourceKind: 'code', sourceMeta: meta,
    blocks: [
      { id: 'sb0', kind: 'h2', text: 'OrderService.java' },
      { id: 'sb1', kind: 'code', lang: 'java', code: sourceText },
    ],
  };
}

function block(code: string, extra: Partial<CardBlock> = {}): CardBlock {
  return {
    id: 'b1', kind: 'code', lang: 'java', code,
    sourceRef: { file: 'OrderService.java', startLine: 9, endLine: 12 },
    ...extra,
  };
}

describe('verifyCodeGrounding', () => {
  const index = buildArticleIndex(codeArticle());
  const expected = javaLines.slice(8, 12).join('\n');

  it('accepts exact source slices and valid highlight lines; markdown sources are ignored', () => {
    expect(verifyCodeGrounding([block(expected, { highlightLines: [9, 11] })], index)).toEqual([]);
    expect(verifyCodeGrounding([block(expected.replace(/\n/g, '\r\n'))], index)).toEqual([]);
    expect(verifyCodeGrounding([block(expected + '\n')], index)).toEqual([]);
    const markdown = buildArticleIndex({
      id: 'md', title: 'md', markdown: '# hi', images: [], blocks: [], createdAt: '', updatedAt: '',
    });
    expect(verifyCodeGrounding([{ id: 'x', kind: 'code', code: 'anything' }], markdown)).toEqual([]);
  });

  it('reports every required deterministic grounding error', () => {
    const cases: Array<[CardBlock, string]> = [
      [{ id: 'b1', kind: 'code', code: expected }, 'MISSING_SOURCE_REF'],
      [block(expected, { sourceRef: { file: 'Other.java', startLine: 9, endLine: 12 } }), 'INVALID_SOURCE_REF_FILE'],
      [block(expected, { sourceRef: { file: 'OrderService.java', startLine: 0, endLine: 12 } }), 'INVALID_SOURCE_REF_RANGE'],
      [block(expected, { sourceRef: { file: 'OrderService.java', startLine: 12, endLine: 9 } }), 'INVALID_SOURCE_REF_RANGE'],
      [block(expected, { sourceRef: { file: 'OrderService.java', startLine: 9, endLine: 99 } }), 'INVALID_SOURCE_REF_RANGE'],
      [block(expected.replace('mapper.insert(order);', 'mapper.delete(order);')), 'SOURCE_REF_CODE_MISMATCH'],
      [block(expected, { highlightLines: [8] }), 'INVALID_HIGHLIGHT_LINES'],
      [block(expected, { highlightLines: [13] }), 'INVALID_HIGHLIGHT_LINES'],
      [block(expected, { highlightLines: [9.5] }), 'INVALID_HIGHLIGHT_LINES'],
    ];
    for (const [candidate, code] of cases) {
      const issues = verifyCodeGrounding([candidate], index);
      expect(issues.map((i) => i.code), code).toContain(code);
    }
  });

  it('skips hidden blocks and validates sourceRef on prose blocks when present', () => {
    const hidden = verifyCodeGrounding([block(expected, { id: 'h' })], index, ['h']);
    expect(hidden).toEqual([]);
    const prose = verifyCodeGrounding([
      { id: 'p1', kind: 'p', text: '结论', sourceRef: { file: 'OrderService.java', startLine: 10, endLine: 10 } },
      { id: 'p2', kind: 'p', text: '错误文件', sourceRef: { file: 'Nope.java', startLine: 10, endLine: 10 } },
    ], index);
    expect(prose.map((i) => i.code)).toEqual(['INVALID_SOURCE_REF_FILE']);
  });
});

describe('hydrateCodeBlock / checkSourceRef', () => {
  const index = buildArticleIndex(codeArticle());
  const expected = javaLines.slice(8, 12).join('\n');

  it('hydrates omitted code from the real slice and rejects tampered code', () => {
    const hydrated = hydrateCodeBlock(
      { sourceRef: { file: 'OrderService.java', startLine: 9, endLine: 12 } },
      'code',
      index,
    );
    expect(hydrated).toMatchObject({ ok: true, block: { code: expected, lang: 'java' } });
    const tampered = hydrateCodeBlock(
      { code: expected.replace('mapper.insert', 'mapper.save'), sourceRef: { file: 'OrderService.java', startLine: 9, endLine: 12 } },
      'code',
      index,
    );
    expect(tampered).toMatchObject({ ok: false, code: 'SOURCE_REF_CODE_MISMATCH' });
    expect(checkSourceRef({ file: 'OrderService.java', startLine: 1, endLine: 13 }, meta)).toMatchObject({ ok: true });
    expect(checkSourceRef({ file: 'OrderService.java', startLine: 1, endLine: 14 }, meta)).toMatchObject({ ok: false });
    expect(normalizeCodeText('a\r\nb\r\n')).toBe('a\nb');
  });
});

describe('computeSourceVersion compatibility', () => {
  function legacyHash(article: SourceArticle): string {
    const text = JSON.stringify(
      [article.id, article.title, article.markdown, article.blocks, article.images],
      (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v,
    );
    let a = 0x811c9dc5, b = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 0x01000193);
      b = Math.imul(b ^ text.charCodeAt(i), 0x85ebca6b);
    }
    return [a, b].map((n) => (n >>> 0).toString(16).padStart(8, '0')).join('');
  }

  it('legacy markdown articles keep the exact old hash, code articles include source meta', () => {
    const legacy: SourceArticle = {
      id: 'a1', title: '旧文', markdown: '# 标题\n正文', blocks: [{ id: 's0', kind: 'p', text: '正文' }],
      images: [], createdAt: 'x', updatedAt: 'y',
    };
    expect(computeSourceVersion(legacy)).toBe(legacyHash(legacy));
    const code = codeArticle();
    expect(computeSourceVersion(code)).not.toBe(legacyHash(code));
    expect(computeSourceVersion({ ...code, sourceMeta: { ...meta, instruction: '改个要求' } }))
      .not.toBe(computeSourceVersion(code));
  });
});
