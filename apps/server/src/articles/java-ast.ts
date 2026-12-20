import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Language, Parser } from 'web-tree-sitter';
import { codeLines, type CodeSourceMeta, type CodeSymbol } from '@rcs/shared';

/** 与 web-tree-sitter 解耦的最小节点结构，避免不同版本的类型命名差异。 */
interface AstNode {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  hasError: boolean;
  children: (AstNode | null)[];
  namedChildren: (AstNode | null)[];
  childForFieldName(name: string): AstNode | null;
  descendantsOfType(type: string): AstNode[];
}

const MAX_IMPORTS = 40;

let activeParser: Parser | undefined;
let initializing: Promise<Parser> | undefined;

function resolveJavaWasm(): string {
  const requesters = [] as ReturnType<typeof createRequire>[];
  if (typeof __filename === 'string' && __filename) requesters.push(createRequire(__filename));
  requesters.push(createRequire(join(process.cwd(), 'apps/server/package.json')));
  requesters.push(createRequire(join(process.cwd(), 'package.json')));
  for (const req of requesters) {
    try {
      return req.resolve('tree-sitter-wasms/out/tree-sitter-java.wasm');
    } catch {
      try {
        const pkg = req.resolve('tree-sitter-wasms/package.json');
        return join(dirname(pkg), 'out', 'tree-sitter-java.wasm');
      } catch {
        // try next resolution root
      }
    }
  }
  throw new Error('找不到 tree-sitter-wasms/out/tree-sitter-java.wasm，请确认已安装 Java WASM 语法包');
}

async function getParser(): Promise<Parser> {
  if (!initializing) {
    initializing = (async () => {
      await Parser.init();
      const language = await Language.load(resolveJavaWasm());
      const parser = new Parser();
      parser.setLanguage(language);
      activeParser = parser;
      return parser;
    })().catch((err: unknown) => {
      initializing = undefined;
      throw err;
    });
  }
  return initializing;
}

/** 进程级单例初始化；完成后再调用同步的 parseJavaSource。 */
export async function initJavaAst(): Promise<void> {
  await getParser();
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function lineRange(node: AstNode): { startLine: number; endLine: number } {
  const startLine = node.startPosition.row + 1;
  const rawEnd = node.endPosition.row + 1;
  const endLine = node.endPosition.column === 0 && rawEnd > startLine ? rawEnd - 1 : rawEnd;
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function annotationsOf(node: AstNode): string[] {
  const modifiers = node.children.find((c): c is AstNode => c?.type === 'modifiers') ??
    node.namedChildren.find((c): c is AstNode => c?.type === 'modifiers');
  if (!modifiers) return [];
  const out: string[] = [];
  for (const child of modifiers.namedChildren) {
    if (!child) continue;
    if (child.type === 'annotation' || child.type === 'marker_annotation') {
      const text = collapse(child.text);
      if (text) out.push(text);
    }
  }
  return out;
}

function methodInvocationNames(body: AstNode): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const call of body.descendantsOfType('method_invocation')) {
    const name = call.childForFieldName('name')?.text.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

function headerSignature(code: string, node: AstNode, annotations: string[]): string {
  const body = node.childForFieldName('body');
  let header = code.slice(node.startIndex, body ? body.startIndex : node.endIndex);
  for (const annotation of annotations) {
    const at = header.indexOf(annotation);
    if (at >= 0) header = header.slice(0, at) + header.slice(at + annotation.length);
  }
  return collapse(header.replace(/;\s*$/, ''));
}

function fieldSignature(code: string, node: AstNode, declarator: AstNode, annotations: string[]): string {
  const first = node.children.find((c): c is AstNode => c?.type === 'variable_declarator') ?? declarator;
  let prefix = code.slice(node.startIndex, first.startIndex);
  for (const annotation of annotations) {
    const at = prefix.indexOf(annotation);
    if (at >= 0) prefix = prefix.slice(0, at) + prefix.slice(at + annotation.length);
  }
  return collapse(`${prefix} ${declarator.text}`);
}

function collectSymbols(code: string, root: AstNode): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const add = (symbol: Omit<CodeSymbol, 'id'>): CodeSymbol => {
    const created: CodeSymbol = { id: `sym_${symbols.length}`, ...symbol };
    symbols.push(created);
    return created;
  };

  const visit = (node: AstNode, parent?: CodeSymbol) => {
    switch (node.type) {
      case 'package_declaration': {
        const name = collapse(
          node.text.replace(/^\s*package\s+/, '').replace(/;\s*$/, ''),
        );
        if (name) add({ kind: 'package', name, signature: collapse(node.text), ...lineRange(node) });
        return;
      }

      case 'class_declaration':
      case 'interface_declaration':
      case 'enum_declaration':
      case 'record_declaration':
      case 'annotation_type_declaration': {
        const simple = node.childForFieldName('name')?.text.trim();
        if (!simple) break;
        const kind = node.type === 'class_declaration' ? 'class'
          : node.type === 'interface_declaration' || node.type === 'annotation_type_declaration' ? 'interface'
          : node.type === 'enum_declaration' ? 'enum' : 'record';
        const annotations = annotationsOf(node);
        const symbol = add({
          kind,
          name: parent ? `${parent.name}.${simple}` : simple,
          signature: headerSignature(code, node, annotations),
          ...lineRange(node),
          ...(parent && { parentId: parent.id }),
          ...(annotations.length && { annotations }),
        });
        for (const child of node.namedChildren) if (child) visit(child, symbol);
        return;
      }

      case 'method_declaration':
      case 'constructor_declaration':
      case 'compact_constructor_declaration':
      case 'annotation_type_element_declaration': {
        const simple = node.childForFieldName('name')?.text.trim();
        if (!simple || !parent) break;
        const annotations = annotationsOf(node);
        const body = node.childForFieldName('body');
        const calls = body ? methodInvocationNames(body) : [];
        const isConstructor = node.type === 'constructor_declaration' || node.type === 'compact_constructor_declaration';
        add({
          kind: isConstructor ? 'constructor' : 'method',
          name: `${parent.name}.${simple}`,
          signature: headerSignature(code, node, annotations),
          ...lineRange(node),
          parentId: parent.id,
          ...(annotations.length && { annotations }),
          ...(calls.length && { calls }),
        });
        return;
      }

      case 'field_declaration': {
        if (!parent) break;
        const annotations = annotationsOf(node);
        for (const child of node.children) {
          if (!child || child.type !== 'variable_declarator') continue;
          const name = child.childForFieldName('name')?.text.trim();
          if (!name) continue;
          add({
            kind: 'field',
            name: `${parent.name}.${name}`,
            signature: fieldSignature(code, node, child, annotations),
            ...lineRange(child),
            parentId: parent.id,
            ...(annotations.length && { annotations }),
          });
        }
        return;
      }
    }
    for (const child of node.namedChildren) if (child) visit(child, parent);
  };

  for (const child of root.namedChildren) if (child) visit(child);
  return symbols;
}

function collectImports(root: AstNode): string[] {
  const out: string[] = [];
  for (const node of root.descendantsOfType('import_declaration')) {
    if (out.length >= MAX_IMPORTS) break;
    const text = collapse(node.text);
    if (text) out.push(text);
  }
  return out;
}

/**
 * 同步解析 Java 源码为确定性结构大纲。调用前必须至少 await 一次 initJavaAst()。
 * 局部语法错误不会抛出：hasSyntaxError 置真，并尽量返回已解析的符号。
 */
export function parseJavaSource(code: string, fileName: string, instruction?: string): CodeSourceMeta {
  const parser = activeParser;
  if (!parser) throw new Error('Java AST 解析器尚未初始化，请先 await initJavaAst()');
  const lineCount = codeLines(code).length;
  let hasSyntaxError = false;
  let imports: string[] = [];
  let symbols: CodeSymbol[] = [];
  let tree: ReturnType<Parser['parse']> | null = null;
  try {
    tree = parser.parse(code);
    if (!tree) {
      hasSyntaxError = true;
    } else {
      const root = tree.rootNode as unknown as AstNode;
      hasSyntaxError = Boolean(root.hasError);
      imports = collectImports(root);
      symbols = collectSymbols(code, root);
    }
  } catch {
    hasSyntaxError = true;
  } finally {
    tree?.delete();
  }
  return {
    language: 'java',
    fileName,
    ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
    lineCount,
    hasSyntaxError,
    imports,
    symbols,
  };
}
