import type { CodeLanguage, CodeSourceMeta } from '@rcs/shared';
import { initJavaAst, parseJavaSource } from './java-ast';
import { initTypeScriptAst, parseTypeScriptSource } from './ts-ast';

export async function initCodeAst(language: CodeLanguage): Promise<void> {
  if (language === 'typescript') {
    await initTypeScriptAst();
    return;
  }
  await initJavaAst();
}

export function parseCodeSource(
  language: CodeLanguage,
  code: string,
  fileName: string,
  instruction?: string,
): CodeSourceMeta {
  return language === 'typescript'
    ? parseTypeScriptSource(code, fileName, instruction)
    : parseJavaSource(code, fileName, instruction);
}

export function inferCodeLanguage(fileName: string | undefined, explicit?: CodeLanguage): CodeLanguage {
  if (explicit) return explicit;
  return /\.(?:ts|tsx)$/i.test(fileName ?? '') ? 'typescript' : 'java';
}

export function normalizeCodeFileName(name: string | undefined, language: CodeLanguage): string {
  const base = (name ?? '').trim().split(/[\\/]/).pop()?.trim() ?? '';
  if (language === 'typescript') {
    if (!base) return 'Source.ts';
    return /\.(?:ts|tsx)$/i.test(base) ? base : `${base}.ts`;
  }
  if (!base) return 'Source.java';
  return /\.java$/i.test(base) ? base : `${base}.java`;
}
