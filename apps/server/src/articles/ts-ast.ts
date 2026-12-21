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
let typescriptLanguage: Language | undefined;
let tsxLanguage: Language | undefined;
let initializing: Promise<Parser> | undefined;

function resolveWasm(fileName: string): string {
  const requesters = [] as ReturnType<typeof createRequire>[];
  if (typeof __filename === 'string' && __filename) requesters.push(createRequire(__filename));
  requesters.push(createRequire(join(process.cwd(), 'apps/server/package.json')));
  requesters.push(createRequire(join(process.cwd(), 'package.json')));
  for (const req of requesters) {
    try {
      return req.resolve(`tree-sitter-wasms/out/${fileName}`);
    } catch {
      try {
        const pkg = req.resolve('tree-sitter-wasms/package.json');
        return join(dirname(pkg), 'out', fileName);
      } catch {
        // try next resolution root
      }
    }
  }
  throw new Error(`找不到 tree-sitter-wasms/out/${fileName}，请确认已安装 TypeScript WASM 语法包`);
}

async function getParser(): Promise<Parser> {
  if (!initializing) {
    initializing = (async () => {
      await Parser.init();
      const [ts, tsx] = await Promise.all([
        Language.load(resolveWasm('tree-sitter-typescript.wasm')),
        Language.load(resolveWasm('tree-sitter-tsx.wasm')),
      ]);
      typescriptLanguage = ts;
      tsxLanguage = tsx;
      const parser = new Parser();
      parser.setLanguage(ts);
      activeParser = parser;
      return parser;
    })().catch((err: unknown) => {
      initializing = undefined;
      throw err;
    });
  }
  return initializing;
}

/** 进程级单例初始化；完成后再调用同步的 parseTypeScriptSource。 */
export async function initTypeScriptAst(): Promise<void> {
  await getParser();
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function lineRange(startNode: AstNode, endNode: AstNode = startNode): { startLine: number; endLine: number } {
  const startLine = startNode.startPosition.row + 1;
  const rawEnd = endNode.endPosition.row + 1;
  const endLine = endNode.endPosition.column === 0 && rawEnd > startLine ? rawEnd - 1 : rawEnd;
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function decoratorNodes(node: AstNode): AstNode[] {
  return node.children.filter((c): c is AstNode => c?.type === 'decorator');
}

function decoratorTexts(nodes: (AstNode | null)[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    if (!node || node.type !== 'decorator') continue;
    const text = collapse(node.text);
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

function sliceExcluding(code: string, start: number, end: number, excluded: AstNode[]): string {
  const ranges = excluded
    .filter((node) => node.endIndex > start && node.startIndex < end)
    .sort((a, b) => a.startIndex - b.startIndex);
  let out = '';
  let cursor = start;
  for (const node of ranges) {
    const from = Math.max(start, node.startIndex);
    const to = Math.min(end, node.endIndex);
    if (from > cursor) out += code.slice(cursor, from);
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) out += code.slice(cursor, end);
  return out;
}

function declarationSignature(
  code: string,
  decl: AstNode,
  wrapper: AstNode | undefined,
  body: AstNode | null,
): string {
  let prefix = '';
  if (wrapper) {
    prefix = collapse(sliceExcluding(code, wrapper.startIndex, decl.startIndex, decoratorNodes(wrapper)));
  }
  const headerEnd = body ? body.startIndex : decl.endIndex;
  const header = sliceExcluding(code, decl.startIndex, headerEnd, decoratorNodes(decl));
  return collapse(`${prefix} ${header.replace(/;\s*$/, '')}`);
}

function memberSignature(code: string, node: AstNode, body: AstNode | null): string {
  const end = body ? body.startIndex : node.endIndex;
  return collapse(sliceExcluding(code, node.startIndex, end, decoratorNodes(node)).replace(/;\s*$/, ''));
}

function callNames(body: AstNode): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const call of body.descendantsOfType('call_expression')) {
    const fn = call.childForFieldName('function');
    if (!fn) continue;
    let name: string | undefined;
    if (fn.type === 'identifier' || fn.type === 'property_identifier' || fn.type === 'private_property_identifier') {
      name = fn.text.trim();
    } else if (fn.type === 'member_expression') {
      name = fn.childForFieldName('property')?.text.trim();
    }
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

const DECLARATION_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'function_declaration',
  'lexical_declaration',
  'variable_declaration',
]);

const FUNCTION_VALUE_TYPES = new Set(['arrow_function', 'function_expression']);

function collectSymbols(code: string, root: AstNode): CodeSymbol[] {
  const symbols: CodeSymbol[] = [];
  const add = (symbol: Omit<CodeSymbol, 'id'>): CodeSymbol => {
    const created: CodeSymbol = { id: `sym_${symbols.length}`, ...symbol };
    symbols.push(created);
    return created;
  };

  const visitClassMembers = (classNode: AstNode, parent: CodeSymbol) => {
    const body = classNode.childForFieldName('body');
    if (!body) return;
    let pendingDecorators: AstNode[] = [];
    for (const member of body.namedChildren) {
      if (!member) continue;
      if (member.type === 'decorator') {
        pendingDecorators.push(member);
        continue;
      }
      const ownDecorators = decoratorNodes(member);
      const allDecorators = [...pendingDecorators, ...ownDecorators];
      pendingDecorators = [];

      if (member.type === 'method_definition') {
        const simple = member.childForFieldName('name')?.text.trim();
        if (!simple) continue;
        const methodBody = member.childForFieldName('body');
        const annotations = decoratorTexts(allDecorators);
        const calls = methodBody ? callNames(methodBody) : [];
        const range = lineRange(allDecorators[0] ?? member, member);
        add({
          kind: simple === 'constructor' ? 'constructor' : 'method',
          name: `${parent.name}.${simple}`,
          signature: memberSignature(code, member, methodBody),
          ...range,
          parentId: parent.id,
          ...(annotations.length && { annotations }),
          ...(calls.length && { calls }),
        });
        continue;
      }

      if (member.type === 'public_field_definition') {
        const simple = member.childForFieldName('name')?.text.trim();
        if (!simple) continue;
        const annotations = decoratorTexts(allDecorators);
        const range = lineRange(allDecorators[0] ?? member, member);
        add({
          kind: 'field',
          name: `${parent.name}.${simple}`,
          signature: memberSignature(code, member, null),
          ...range,
          parentId: parent.id,
          ...(annotations.length && { annotations }),
        });
      }
    }
  };

  const visitDeclaration = (decl: AstNode, wrapper?: AstNode) => {
    const wrapperDecorators = wrapper ? decoratorNodes(wrapper) : [];
    const ownDecorators = decoratorNodes(decl);
    const annotations = decoratorTexts([...wrapperDecorators, ...ownDecorators]);
    const startNode = wrapper ?? decl;
    const body = decl.childForFieldName('body');

    switch (decl.type) {
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'interface_declaration':
      case 'type_alias_declaration':
      case 'enum_declaration': {
        const simple = decl.childForFieldName('name')?.text.trim();
        if (!simple) return;
        const kind = decl.type === 'interface_declaration' ? 'interface'
          : decl.type === 'type_alias_declaration' ? 'type'
          : decl.type === 'enum_declaration' ? 'enum' : 'class';
        const symbol = add({
          kind,
          name: simple,
          signature: declarationSignature(code, decl, wrapper, body),
          ...lineRange(startNode, decl),
          ...(annotations.length && { annotations }),
        });
        if (kind === 'class') visitClassMembers(decl, symbol);
        return;
      }

      case 'function_declaration': {
        const simple = decl.childForFieldName('name')?.text.trim();
        if (!simple) return;
        const calls = body ? callNames(body) : [];
        add({
          kind: 'function',
          name: simple,
          signature: declarationSignature(code, decl, wrapper, body),
          ...lineRange(startNode, decl),
          ...(annotations.length && { annotations }),
          ...(calls.length && { calls }),
        });
        return;
      }

      case 'lexical_declaration':
      case 'variable_declaration': {
        const keyword = decl.children.find((c) => c && ['const', 'let', 'var'].includes(c.text))?.text ?? 'const';
        let prefix = '';
        if (wrapper) {
          prefix = collapse(sliceExcluding(code, wrapper.startIndex, decl.startIndex, wrapperDecorators));
        }
        for (const child of decl.namedChildren) {
          if (!child || child.type !== 'variable_declarator') continue;
          const nameNode = child.childForFieldName('name');
          const valueNode = child.childForFieldName('value');
          if (!nameNode || nameNode.type !== 'identifier') continue;
          const simple = nameNode.text.trim();
          if (!simple) continue;
          if (valueNode && FUNCTION_VALUE_TYPES.has(valueNode.type)) {
            const valueBody = valueNode.childForFieldName('body');
            const valueEnd = valueBody ? valueBody.startIndex : valueNode.endIndex;
            const core = code.slice(valueNode.startIndex, valueEnd).replace(/\s*$/, '');
            const calls = valueBody ? callNames(valueBody) : [];
            add({
              kind: 'function',
              name: simple,
              signature: collapse(`${prefix} ${keyword} ${simple} = ${core}`),
              ...lineRange(child),
              ...(calls.length && { calls }),
            });
            continue;
          }
          if (wrapper && keyword === 'const') {
            add({
              kind: 'const',
              name: simple,
              signature: collapse(`${prefix} const ${child.text.replace(/;\s*$/, '')}`),
              ...lineRange(child),
            });
          }
        }
      }
    }
  };

  for (const child of root.namedChildren) {
    if (!child) continue;
    if (child.type === 'export_statement') {
      for (const inner of child.namedChildren) {
        if (!inner || !DECLARATION_TYPES.has(inner.type)) continue;
        visitDeclaration(inner, child);
      }
      continue;
    }
    if (DECLARATION_TYPES.has(child.type)) visitDeclaration(child);
  }
  return symbols;
}

function collectImports(root: AstNode): string[] {
  const out: string[] = [];
  for (const node of root.descendantsOfType('import_statement')) {
    if (out.length >= MAX_IMPORTS) break;
    const text = collapse(node.text);
    if (text) out.push(text);
  }
  return out;
}

/**
 * 同步解析 TypeScript / TSX 源码为确定性结构大纲。调用前必须至少 await 一次 initTypeScriptAst()。
 * 局部语法错误不会抛出：hasSyntaxError 置真，并尽量返回已解析的符号。
 */
export function parseTypeScriptSource(code: string, fileName: string, instruction?: string): CodeSourceMeta {
  const parser = activeParser;
  if (!parser) throw new Error('TypeScript AST 解析器尚未初始化，请先 await initTypeScriptAst()');
  const language = /\.tsx$/i.test(fileName) ? tsxLanguage : typescriptLanguage;
  if (!language) throw new Error('TypeScript WASM 语法尚未加载');
  const lineCount = codeLines(code).length;
  let hasSyntaxError = false;
  let imports: string[] = [];
  let symbols: CodeSymbol[] = [];
  let tree: ReturnType<Parser['parse']> | null = null;
  try {
    parser.setLanguage(language);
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
    language: 'typescript',
    fileName,
    ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
    lineCount,
    hasSyntaxError,
    imports,
    symbols,
  };
}
