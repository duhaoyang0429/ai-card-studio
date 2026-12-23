import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REVISION_SKILL_ID,
  REQUIRED_REVISION_SKILL_SECTIONS,
  builtinRevisionSkillMarkdown,
  builtinRevisionSkillRegistry,
  createRevisionSkillRegistry,
  parseRevisionSkillMarkdown,
  resolveRevisionSkill,
  revisionSkillTrace,
  sha256Hex,
  RevisionSkillError,
} from '../revision-skill.js';

const baselineMd = builtinRevisionSkillMarkdown('baseline');

function withFrontMatter(source: string, patch: Record<string, string | null>): string {
  const end = source.indexOf('\n---\n', 4);
  const lines = source.slice(4, end).split('\n');
  for (const [key, value] of Object.entries(patch)) {
    const at = lines.findIndex((line) => line.startsWith(key + ':'));
    if (value === null) {
      if (at >= 0) lines.splice(at, 1);
    } else if (at >= 0) lines[at] = `${key}: ${value}`;
    else lines.push(`${key}: ${value}`);
  }
  return `---\n${lines.join('\n')}\n---\n` + source.slice(end + 5);
}

describe('P1 revision skill loader', () => {
  it('hashes UTF-8 content with standard SHA-256 and matches node:crypto', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const text of ['', '重试指南', 'emoji 🔍 and 中文', 'a'.repeat(1000)]) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
    }
  });

  it('parses bundled baseline with stable id, version, hash and chars', () => {
    const skill = resolveRevisionSkill();
    expect(skill.id).toBe(DEFAULT_REVISION_SKILL_ID);
    expect(skill.version).toBe('1.0.0');
    expect(skill.metadata).toMatchObject({
      revisionSkillId: 'baseline',
      revisionSkillVersion: '1.0.0',
      revisionSkillSource: 'skills/revision/baseline.md',
    });
    expect(skill.metadata.revisionSkillHash).toMatch(/^[0-9a-f]{64}$/);
    expect(skill.metadata.revisionSkillChars).toBe(skill.raw.length);
    expect(skill.metadata.revisionSkillChars).toBeGreaterThan(1000);
    expect(skill.isEnabled('preview_shot_hint')).toBe(true);
    expect(skill.isEnabled('suggest_finish')).toBe(true);
    expect(revisionSkillTrace(skill)).toEqual(skill.metadata);
    for (const section of REQUIRED_REVISION_SKILL_SECTIONS) {
      expect(skill.has(section), section).toBe(true);
      expect(skill.section(section).length, section).toBeGreaterThan(0);
    }
    // 内嵌内容必须与 skills/revision/baseline.md 源文件一致（生成物防漂移）
    const onDisk = readFileSync(resolve('skills/revision/baseline.md'), 'utf8').replace(/\r\n?/g, '\n');
    expect(baselineMd).toBe(onDisk);
  });

  it('normalizes CRLF so hashes stay stable across platforms', () => {
    const lf = parseRevisionSkillMarkdown(baselineMd, 'test:lf');
    const crlf = parseRevisionSkillMarkdown(baselineMd.replace(/\n/g, '\r\n'), 'test:crlf');
    expect(crlf.metadata.revisionSkillHash).toBe(lf.metadata.revisionSkillHash);
    expect(crlf.metadata.revisionSkillChars).toBe(lf.metadata.revisionSkillChars);
    expect(crlf.section('explore.work_strategy')).toBe(lf.section('explore.work_strategy'));
  });

  it('renders runtime variables and fails loudly when a variable is missing', () => {
    const skill = resolveRevisionSkill();
    expect(skill.render('todo.runtime', { round: 3, maxRounds: 10, remaining: 1234, timing: 'T' }))
      .toBe('第 3/10 轮，按已报告用量还剩 1234 Token。T');
    expect(skill.render('todo.preview_hint', { thinPages: '0、2' })).toContain('index 为 0、2 的页偏空');
    expect(() => skill.render('todo.preview_hint')).toThrow(RevisionSkillError);
    expect(() => skill.render('todo.preview_hint')).toThrow('缺少运行时变量：thinPages');
  });

  it('supports explicit feature flags for future candidate skills', () => {
    const md = withFrontMatter(baselineMd, {
      id: 'candidate-flags',
      version: '0.2.0',
      preview_shot_hint: 'disabled',
      suggest_finish: 'disabled',
    });
    const skill = parseRevisionSkillMarkdown(md, 'test:candidate');
    expect(skill.id).toBe('candidate-flags');
    expect(skill.version).toBe('0.2.0');
    expect(skill.isEnabled('preview_shot_hint')).toBe(false);
    expect(skill.isEnabled('suggest_finish')).toBe(false);
    expect(skill.metadata.revisionSkillHash).not.toBe(resolveRevisionSkill().metadata.revisionSkillHash);
  });

  it.each([
    ['empty content', '', /内容为空/],
    ['missing front matter', '# no front matter', /缺少 front matter/],
    ['unclosed front matter', '---\nid: baseline\n', /front matter 未闭合/],
    ['missing id', withFrontMatter(baselineMd, { id: null }), /缺少版本标识 id/],
    ['invalid id', withFrontMatter(baselineMd, { id: 'Bad/Id' }), /id 不合法/],
    ['missing version', withFrontMatter(baselineMd, { version: null }), /缺少 version/],
    ['unknown field', withFrontMatter(baselineMd, { unknown_field: 'x' }), /未知前置字段/],
    ['invalid flag', withFrontMatter(baselineMd, { preview_shot_hint: 'sometimes' }), /只支持 enabled\/disabled/],
    ['missing required section', baselineMd.replace(/## todo\.pages\n\n[^\n]+/, ''), /缺少必需段落：todo\.pages/],
    ['empty section', baselineMd.replace(/(## todo\.pages\n\n)[^\n]+/, '$1'), /段落为空：todo\.pages/],
    ['duplicate section', baselineMd + '\n## todo.pages\n\n重复\n', /段名重复：todo\.pages/],
  ] as const)('rejects invalid skill: %s', (_, markdown, message) => {
    expect(() => parseRevisionSkillMarkdown(markdown, 'test:invalid')).toThrow(message);
  });

  it('resolves skill ids strictly from fixed registries and never by file path', () => {
    const registry = builtinRevisionSkillRegistry();
    expect(registry.ids()).toEqual(['baseline']);
    expect(registry.get('baseline').metadata.revisionSkillVersion).toBe('1.0.0');
    expect(() => registry.get('missing-skill')).toThrow(/修版 Skill 不存在：missing-skill/);
    expect(() => registry.get('missing-skill')).toThrow(/可用：baseline/);
    for (const bad of ['../baseline', 'skills/revision/baseline.md', 'Baseline', '', 'a/b']) {
      expect(() => registry.get(bad), bad).toThrow(/id 不合法|不存在/);
    }
  });

  it('builds independent registries for temporary test skills', () => {
    const tempMd = withFrontMatter(baselineMd, { id: 'temp-test', version: '9.9.9' });
    const tempRegistry = createRevisionSkillRegistry({
      'skills/revision/baseline.md': baselineMd,
      'test:temp-test': tempMd,
    });
    expect(tempRegistry.ids()).toEqual(['baseline', 'temp-test']);
    expect(tempRegistry.get('temp-test').metadata.revisionSkillVersion).toBe('9.9.9');
    expect(tempRegistry.get('temp-test').metadata.revisionSkillSource).toBe('test:temp-test');
    // 内置注册表不受临时注册表影响
    expect(builtinRevisionSkillRegistry().ids()).toEqual(['baseline']);
    expect(builtinRevisionSkillRegistry().has('temp-test')).toBe(false);
    expect(() => createRevisionSkillRegistry({
      'a': tempMd,
      'b': withFrontMatter(baselineMd, { id: 'temp-test', version: '1.0.1' }),
    })).toThrow(/id 重复：temp-test/);
  });
});
