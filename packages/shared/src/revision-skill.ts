import { BUILTIN_REVISION_SKILL_SOURCES } from './revision-skills.generated.js';

export const DEFAULT_REVISION_SKILL_ID = 'baseline';

export interface RevisionSkillTrace {
  revisionSkillId: string;
  revisionSkillVersion: string;
  revisionSkillHash: string;
  revisionSkillSource: string;
  revisionSkillChars: number;
}

export class RevisionSkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevisionSkillError';
  }
}

export const REQUIRED_REVISION_SKILL_SECTIONS = [
  'revise.base',
  'revise.closing',
  'explore.header',
  'explore.code_intro.java',
  'explore.code_intro.typescript',
  'explore.markdown_intro',
  'explore.reading_tools',
  'explore.hard_constraints',
  'explore.commit_only',
  'explore.work_strategy',
  'explore.preview_variants',
  'explore.delegate_review',
  'explore.finish',
  'todo.directive',
  'todo.directive_pending',
  'todo.commit_only_hint',
  'todo.review_priority',
  'todo.preview_hint',
  'todo.suggest_finish',
  'todo.timing.work_after_read',
  'todo.timing.commit_only_dynamic',
  'todo.timing.commit_only_fixed',
  'todo.timing.last_edit_final_round',
  'todo.timing.last_edit_budget',
  'todo.timing.last_edit_fixed',
  'todo.runtime',
  'todo.code_fidelity',
  'todo.hard_blockers',
  'todo.soft_blockers',
  'todo.reads',
  'todo.pages',
  'todo.fixed_mode_done',
  'todo.repeats',
  'todo.retry.truncated_plain',
  'todo.retry.truncated_commit_only',
  'todo.retry.truncated_work',
  'todo.finish_rejected',
  'todo.auto_review_gate_hint',
  'todo.auto_review_fallback',
  'todo.soft.overflow',
  'todo.soft.thin',
  'todo.soft.image_gap',
  'todo.soft.image_excess',
  'todo.soft.cards_range',
  'todo.soft.copy_style',
  'tool.measure_layout.description',
  'tool.revise_blocks.description',
  'tool.revise_cover.description',
  'tool.adjust_settings.description',
  'tool.finish.description',
  'tool.outline_source.description',
  'tool.read_source.description',
  'tool.inspect_deck.description',
  'tool.split_code.description',
  'tool.checkpoint.description',
  'tool.checkpoint.variants_note',
  'tool.preview_variants.description',
  'tool.delegate_review.description',
] as const;

export type RequiredRevisionSection = (typeof REQUIRED_REVISION_SKILL_SECTIONS)[number];

const KNOWN_FIELDS = new Set(['id', 'version', 'description', 'preview_shot_hint', 'suggest_finish']);
const FLAG_VALUES = new Set(['enabled', 'disabled']);
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let cp = input.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(bytes);
}

/** 同步 SHA-256，前后端共用，不依赖 node:crypto。输入按 UTF-8 编码。 */
export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (h! + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d! + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0]! + a!) >>> 0;
    hash[1] = (hash[1]! + b!) >>> 0;
    hash[2] = (hash[2]! + c!) >>> 0;
    hash[3] = (hash[3]! + d!) >>> 0;
    hash[4] = (hash[4]! + e!) >>> 0;
    hash[5] = (hash[5]! + f!) >>> 0;
    hash[6] = (hash[6]! + g!) >>> 0;
    hash[7] = (hash[7]! + h!) >>> 0;
  }
  return Array.from(hash, (word) => word.toString(16).padStart(8, '0')).join('');
}

function normalizeMarkdown(markdown: string): string {
  return markdown.replace(/\r\n?/g, '\n');
}

interface ParsedSkillParts {
  fields: Record<string, string>;
  sections: Record<string, string>;
}

function parseMarkdownParts(markdown: string, source: string): ParsedSkillParts {
  const normalized = normalizeMarkdown(markdown);
  if (!normalized.trim()) throw new RevisionSkillError(`修版 Skill 内容为空：${source}`);
  if (!normalized.startsWith('---\n')) {
    throw new RevisionSkillError(`修版 Skill 缺少 front matter（需以 --- 开头）：${source}`);
  }
  const end = normalized.indexOf('\n---\n', 4);
  if (end < 0) throw new RevisionSkillError(`修版 Skill front matter 未闭合：${source}`);
  const headerText = normalized.slice(4, end);
  const body = normalized.slice(end + 5);

  const fields: Record<string, string> = {};
  for (const rawLine of headerText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new RevisionSkillError(`修版 Skill front matter 行格式错误：${rawLine}`);
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!KNOWN_FIELDS.has(key)) throw new RevisionSkillError(`修版 Skill 未知前置字段：${key}`);
    if (key in fields) throw new RevisionSkillError(`修版 Skill 前置字段重复：${key}`);
    if (!value) throw new RevisionSkillError(`修版 Skill 前置字段为空：${key}`);
    fields[key] = value;
  }

  const sections: Record<string, string> = {};
  let current: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (current === undefined) return;
    const text = lines.join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
    if (!text.trim()) throw new RevisionSkillError(`修版 Skill 段落为空：${current}`);
    sections[current] = text;
  };
  for (const line of body.split('\n')) {
    const heading = line.match(/^##\s+([a-z0-9][a-z0-9_.-]*)\s*$/);
    if (heading) {
      flush();
      const name = heading[1]!;
      if (name in sections) throw new RevisionSkillError(`修版 Skill 段名重复：${name}`);
      current = name;
      lines = [];
      continue;
    }
    if (current !== undefined) lines.push(line);
  }
  flush();
  return { fields, sections };
}

export interface RevisionSkillInit {
  id: string;
  version: string;
  description: string;
  config: Readonly<Record<string, string>>;
  sections: Readonly<Record<string, string>>;
  source: string;
  raw: string;
}

export class RevisionSkill {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly config: Readonly<Record<string, string>>;
  readonly sections: Readonly<Record<string, string>>;
  readonly raw: string;
  readonly metadata: RevisionSkillTrace;

  constructor(init: RevisionSkillInit) {
    this.id = init.id;
    this.version = init.version;
    this.description = init.description;
    this.config = Object.freeze({ ...init.config });
    this.sections = Object.freeze({ ...init.sections });
    this.raw = init.raw;
    const normalized = normalizeMarkdown(init.raw);
    this.metadata = Object.freeze({
      revisionSkillId: init.id,
      revisionSkillVersion: init.version,
      revisionSkillHash: sha256Hex(normalized),
      revisionSkillSource: init.source,
      revisionSkillChars: normalized.length,
    });
  }

  has(section: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.sections, section);
  }

  section(name: string): string {
    const value = this.sections[name];
    if (value === undefined) throw new RevisionSkillError(`修版 Skill ${this.id} 缺少段落：${name}`);
    return value;
  }

  isEnabled(flag: 'preview_shot_hint' | 'suggest_finish'): boolean {
    return this.config[flag] !== 'disabled';
  }

  render(name: string, vars: Record<string, string | number> = {}): string {
    const template = this.section(name);
    return template.replace(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_match, key: string) => {
      if (!Object.prototype.hasOwnProperty.call(vars, key) || vars[key] === undefined) {
        throw new RevisionSkillError(`修版 Skill ${this.id} 段落 ${name} 缺少运行时变量：${key}`);
      }
      return String(vars[key]);
    });
  }
}

export function parseRevisionSkillMarkdown(markdown: string, source: string): RevisionSkill {
  const normalized = normalizeMarkdown(markdown);
  const { fields, sections } = parseMarkdownParts(normalized, source);
  const id = fields.id;
  if (!id) throw new RevisionSkillError(`修版 Skill 缺少版本标识 id：${source}`);
  if (!ID_PATTERN.test(id)) throw new RevisionSkillError(`修版 Skill id 不合法：${id}`);
  const version = fields.version;
  if (!version) throw new RevisionSkillError(`修版 Skill 缺少 version：${source}`);
  const config: Record<string, string> = {};
  for (const flag of ['preview_shot_hint', 'suggest_finish'] as const) {
    const raw = fields[flag] ?? 'enabled';
    if (!FLAG_VALUES.has(raw)) {
      throw new RevisionSkillError(`修版 Skill 配置 ${flag} 只支持 enabled/disabled：${raw}`);
    }
    config[flag] = raw;
  }
  const missing = REQUIRED_REVISION_SKILL_SECTIONS.filter((name) => !(name in sections));
  if (missing.length) {
    throw new RevisionSkillError(`修版 Skill ${id} 缺少必需段落：${missing.join('、')}`);
  }
  return new RevisionSkill({
    id,
    version,
    description: fields.description ?? '',
    config,
    sections,
    source,
    raw: normalized,
  });
}

export class RevisionSkillRegistry {
  private readonly skills: ReadonlyMap<string, RevisionSkill>;

  constructor(skills: RevisionSkill[]) {
    const map = new Map<string, RevisionSkill>();
    for (const skill of skills) {
      if (map.has(skill.id)) throw new RevisionSkillError(`修版 Skill id 重复：${skill.id}`);
      map.set(skill.id, skill);
    }
    if (!map.has(DEFAULT_REVISION_SKILL_ID)) {
      throw new RevisionSkillError(`修版 Skill 注册表缺少默认 Skill：${DEFAULT_REVISION_SKILL_ID}`);
    }
    this.skills = map;
  }

  ids(): string[] {
    return [...this.skills.keys()].sort();
  }

  has(id: string): boolean {
    return this.skills.has(id);
  }

  get(id: string): RevisionSkill {
    if (!ID_PATTERN.test(id)) throw new RevisionSkillError(`修版 Skill id 不合法：${id}`);
    const skill = this.skills.get(id);
    if (!skill) {
      throw new RevisionSkillError(`修版 Skill 不存在：${id}（可用：${this.ids().join('、')}）`);
    }
    return skill;
  }
}

/** 从 { 来源标签: Markdown 文本 } 构建不可变注册表；每个实例独立，不共享可变状态。 */
export function createRevisionSkillRegistry(sources: Record<string, string>): RevisionSkillRegistry {
  const skills = Object.entries(sources).map(([source, markdown]) => parseRevisionSkillMarkdown(markdown, source));
  return new RevisionSkillRegistry(skills);
}

let builtinRegistry: RevisionSkillRegistry | undefined;

/** 内置 Skill 只读注册表（baseline 等随构建内嵌）。返回对象不可变，切换 Skill 一律显式按请求解析。 */
export function builtinRevisionSkillRegistry(): RevisionSkillRegistry {
  if (!builtinRegistry) builtinRegistry = createRevisionSkillRegistry(BUILTIN_REVISION_SKILL_SOURCES);
  return builtinRegistry;
}

export function resolveRevisionSkill(id: string = DEFAULT_REVISION_SKILL_ID): RevisionSkill {
  return builtinRevisionSkillRegistry().get(id);
}

export function resolveRevisionSkillWithRegistry(
  id: string | undefined,
  registry?: RevisionSkillRegistry,
): RevisionSkill {
  const skillId = id === undefined || id === '' ? DEFAULT_REVISION_SKILL_ID : id;
  return (registry ?? builtinRevisionSkillRegistry()).get(skillId);
}

export function revisionSkillTrace(skill: RevisionSkill): RevisionSkillTrace {
  return { ...skill.metadata };
}

export function builtinRevisionSkillMarkdown(id: string = DEFAULT_REVISION_SKILL_ID): string {
  const suffix = `/${id}.md`;
  const entry = Object.entries(BUILTIN_REVISION_SKILL_SOURCES).find(([file]) => file.endsWith(suffix));
  if (!entry) throw new RevisionSkillError(`没有内置修版 Skill Markdown：${id}`);
  return entry[1];
}
