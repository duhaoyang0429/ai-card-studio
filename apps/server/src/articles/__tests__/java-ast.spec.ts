import { beforeAll, describe, expect, it } from 'vitest';
import { initJavaAst, parseJavaSource } from '../java-ast';

const sampleLines = [
  'package com.example.order;', // 1
  '', // 2
  'import java.util.List;', // 3
  'import java.util.Map;', // 4
  '', // 5
  '@Service', // 6
  'public class OrderService {', // 7
  '  private static final int MAX_RETRY = 3;', // 8
  '', // 9
  '  private final OrderMapper mapper;', // 10
  '', // 11
  '  @Transactional', // 12
  '  public OrderService(OrderMapper mapper) {', // 13
  '    this.mapper = mapper;', // 14
  '  }', // 15
  '', // 16
  '  @Override', // 17
  '  public <T extends Order> List<T> fetchAll(List<T> orders, T sample) {', // 18
  '    validate(orders);', // 19
  '    Map<String, T> byId = mapper.index(orders);', // 20
  '    return List.copyOf(byId.values());', // 21
  '  }', // 22
  '', // 23
  '  private void validate(List<?> orders) {', // 24
  '    if (orders == null) throw new IllegalArgumentException("orders");', // 25
  '  }', // 26
  '', // 27
  '  static class Helper {', // 28
  '    int count() { return MAX_RETRY; }', // 29
  '  }', // 30
  '', // 31
  '  enum Status { NEW, PAID }', // 32
  '', // 33
  '  record Order(String id, int amount) {}', // 34
  '}', // 35
];
const sample = sampleLines.join('\n');

beforeAll(async () => {
  await initJavaAst();
});

describe('parseJavaSource (web-tree-sitter WASM)', () => {
  it('extracts package, imports, annotations, declarations, 1-based ranges and syntax calls', () => {
    const meta = parseJavaSource(sample, 'OrderService.java', '讲清楚事务自调用');
    expect(meta).toMatchObject({
      language: 'java', fileName: 'OrderService.java', instruction: '讲清楚事务自调用',
      lineCount: 35, hasSyntaxError: false,
    });
    expect(meta.imports).toEqual(['import java.util.List;', 'import java.util.Map;']);

    const byKind = (kind: string) => meta.symbols.filter((s) => s.kind === kind);
    expect(byKind('package')).toEqual([expect.objectContaining({
      name: 'com.example.order', startLine: 1, endLine: 1,
    })]);

    const cls = byKind('class').find((s) => s.name === 'OrderService')!;
    expect(cls).toMatchObject({ kind: 'class', startLine: 6, endLine: 35, annotations: ['@Service'] });
    expect(cls.signature).toContain('public class OrderService');
    expect(cls.signature).not.toContain('@Service');

    const constant = byKind('field').find((s) => s.name === 'OrderService.MAX_RETRY')!;
    expect(constant).toMatchObject({ startLine: 8, endLine: 8, parentId: cls.id, signature: expect.stringContaining('MAX_RETRY') });
    expect(constant.signature).toContain('static final int');

    const mapper = byKind('field').find((s) => s.name === 'OrderService.mapper')!;
    expect(mapper).toMatchObject({ startLine: 10, endLine: 10, parentId: cls.id });

    const ctor = byKind('constructor').find((s) => s.name === 'OrderService.OrderService')!;
    expect(ctor).toMatchObject({
      startLine: 12, endLine: 15, parentId: cls.id, annotations: ['@Transactional'],
    });
    expect(ctor.signature).toContain('public OrderService(OrderMapper mapper)');

    const fetchAll = byKind('method').find((s) => s.name === 'OrderService.fetchAll')!;
    expect(fetchAll).toMatchObject({
      startLine: 17, endLine: 22, parentId: cls.id, annotations: ['@Override'],
    });
    expect(fetchAll.signature).toContain('public <T extends Order> List<T> fetchAll(List<T> orders, T sample)');
    expect(fetchAll.signature).not.toContain('validate(orders)');
    expect(fetchAll.calls).toEqual(expect.arrayContaining(['validate', 'index', 'copyOf', 'values']));

    const validate = byKind('method').find((s) => s.name === 'OrderService.validate')!;
    expect(validate).toMatchObject({ startLine: 24, endLine: 26, parentId: cls.id });
    expect(validate.calls).toBeUndefined();

    const inner = byKind('class').find((s) => s.name === 'OrderService.Helper')!;
    expect(inner).toMatchObject({ startLine: 28, endLine: 30, parentId: cls.id });
    const innerMethod = byKind('method').find((s) => s.name === 'OrderService.Helper.count')!;
    expect(innerMethod).toMatchObject({ startLine: 29, endLine: 29, parentId: inner.id });

    expect(byKind('enum').find((s) => s.name === 'OrderService.Status')).toMatchObject({ startLine: 32, endLine: 32, parentId: cls.id });
    expect(byKind('record').find((s) => s.name === 'OrderService.Order')).toMatchObject({ startLine: 34, endLine: 34, parentId: cls.id });

    expect(new Set(meta.symbols.map((s) => s.id)).size).toBe(meta.symbols.length);
    meta.symbols.forEach((s, i) => expect(s.id).toBe(`sym_${i}`));
    expect(meta.symbols.every((s) => s.startLine >= 1 && s.endLine >= s.startLine && s.endLine <= meta.lineCount)).toBe(true);
  });

  it('recovers from local syntax errors without throwing and reports hasSyntaxError', () => {
    const broken = [
      'package demo;',
      'public class Broken {',
      '  void ok() { helper(); }',
      '  void bad( { missing brace',
      '}',
    ].join('\n');
    const meta = parseJavaSource(broken, 'Broken.java');
    expect(meta.hasSyntaxError).toBe(true);
    expect(meta.lineCount).toBe(5);
    expect(meta.symbols.some((s) => s.name.includes('Broken'))).toBe(true);
  });

  it('caps imports at 40 and handles empty input and CRLF line endings', () => {
    const imports = Array.from({ length: 45 }, (_, i) => `import java.util.Type${i};`).join('\n');
    const meta = parseJavaSource(`${imports}\npublic class Many {}\n`, 'Many.java');
    expect(meta.imports).toHaveLength(40);
    expect(meta.imports[0]).toBe('import java.util.Type0;');
    expect(meta.hasSyntaxError).toBe(false);

    const empty = parseJavaSource('', 'Empty.java');
    expect(empty).toMatchObject({ lineCount: 0, hasSyntaxError: false, imports: [], symbols: [] });

    const crlf = parseJavaSource('class A {\r\n  void f() { g(); }\r\n}\r\n', 'A.java');
    expect(crlf).toMatchObject({ lineCount: 3, hasSyntaxError: false });
    expect(crlf.symbols.find((s) => s.kind === 'method')).toMatchObject({ startLine: 2, endLine: 2, calls: ['g'] });
  });
});
