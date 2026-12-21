import { BadRequestException, Injectable, InternalServerErrorException } from '@nestjs/common';
import {
  computeSourceVersion,
  formatCodeGroundingIssue,
  isCodeSource,
  verifyCodeGrounding,
  type AgentTokenUsage,
  type CardBlock,
  type CodeLanguage,
  type CoverSpec,
  type ReviewIssue,
  type ReviewReport,
  type ReviewSeverity,
  type ReviewVerdict,
} from '@rcs/shared';
import { ArticlesService } from '../articles/articles.service';
import { DecksService } from '../decks/decks.service';
import { renderCodeOutline, renderNumberedSource } from './article-context';
import { LlmService } from './llm.service';

export interface CodeReviewInput {
  cover?: CoverSpec;
  blocks: CardBlock[];
  disabledBlockIds?: string[];
  canvasVersion?: number;
  model?: string;
  focus?: string;
}

export function buildCodeReviewSystemPrompt(language: CodeLanguage): string {
  const label = language === 'typescript' ? 'TypeScript' : 'Java';
  return `你是一名谨慎、独立的 ${label} 技术评审员。你只根据下面提供的真实源码、AST 符号大纲、用户创作要求、当前可见画布 JSON 和服务端确定性源码溯源校验结果做审查，不依赖任何主 Agent 的历史对话、工具轨迹或自述摘要。

审查原则：
1. 技术结论必须有真实源码行号支撑；逐条核对画布中的机制、边界、失败原因和数字是否与源码一致。
2. 严格区分源码中已经实现的逻辑，与源码未提供的外部调用方、配置、依赖或实现（如 Lua 脚本、Redis/数据库/容器/Kubernetes/外部服务）。源码里看不到的实现不能被当成事实，更禁止替缺席实现补写虚构逻辑；画布若编造或夸大缺失实现，必须指出。
3. 检查用户创作要求的关键知识点是否遗漏，检查代码块 sourceRef 行号范围、文件名、高亮行以及展示源码是否准确；也检查是否存在把猜测写成确定结论、把节选说成完整实现等问题。
4. 只报告有具体依据、值得主 Agent 修改的问题，不要纠缠纯文风偏好。没有实质问题时 verdict 用 "pass" 且 issues 为空数组。
5. 你的输出只作为建议，由主 Agent 自行核验后决定是否修改。

只输出 JSON，不要有任何解释文字或 Markdown 代码围栏。结构如下：
{
  "verdict": "pass | needs_fix",
  "summary": "一两句话总结审查结论",
  "issues": [
    {
      "severity": "critical | major | minor",
      "category": "technical_fact | source_reference | missing_context | knowledge_coverage | other",
      "pageIndex": 0,
      "blockId": "画布中的块 id",
      "sourceLines": [12, 13],
      "claim": "画布中的具体说法或遗漏点",
      "evidence": "对应真实源码行号与依据；若为缺失实现，说明源码中究竟缺少什么",
      "suggestion": "最小且可执行的修正建议"
    }
  ]
}
没有对应页码、块或行号时可省略该字段；issues 的每个元素都应尽量填写 claim、evidence、suggestion。`;
}

export const CODE_REVIEW_SYSTEM_PROMPT = buildCodeReviewSystemPrompt('java');

@Injectable()
export class CodeReviewService {
  constructor(
    private readonly llm: LlmService,
    private readonly articles: ArticlesService,
    private readonly decks: DecksService,
  ) {}

  /**
   * 隔离式独立技术审查：每次新建单轮对话，只输入源码、AST 大纲、创作要求、当前可见画布和
   * 服务端重算的 verifyCodeGrounding 结果；不接收主 Agent 历史消息，也不暴露任何写入工具。
   */
  async review(deckId: string, userId: string, input: CodeReviewInput): Promise<ReviewReport> {
    if (!input || !Array.isArray(input.blocks)) {
      throw new BadRequestException('审查需要当前可见画布的 blocks 数组');
    }
    const deck = await this.decks.get(deckId, userId);
    const article = await this.articles.get(deck.articleId, userId);
    if (!isCodeSource(article) || !article.sourceMeta) {
      throw new BadRequestException('仅源码讲解模式支持独立技术审查');
    }
    const meta = article.sourceMeta;
    const disabledBlockIds = Array.isArray(input.disabledBlockIds)
      ? input.disabledBlockIds.filter((id): id is string => typeof id === 'string')
      : [];
    const hidden = new Set(disabledBlockIds);
    const visibleBlocks = input.blocks.filter((block) => !hidden.has(block.id));
    // 确定性溯源结果由服务端重算，绝不信任客户端自报。
    const grounding = verifyCodeGrounding(input.blocks, article, disabledBlockIds);
    const canvasVersion = Number.isSafeInteger(input.canvasVersion) && (input.canvasVersion as number) >= 0
      ? input.canvasVersion as number
      : 0;
    const focus = typeof input.focus === 'string' && input.focus.trim() ? input.focus.trim() : undefined;
    const languageLabel = meta.language === 'typescript' ? 'TypeScript' : 'Java';

    const userContent = [
      `请独立审查下面这份 ${languageLabel} 源码讲解卡片稿，判断技术事实、源码引用、知识覆盖与缺失实现标注是否可靠。`,
      '',
      '## 用户创作要求',
      meta.instruction?.trim() || '（未提供）',
      ...(focus ? ['', '## 本次审查重点', focus] : []),
      '',
      '## AST 符号大纲',
      renderCodeOutline(meta),
      '',
      '## 真实源码（1-based 行号）',
      renderNumberedSource(article.markdown),
      '',
      '## 服务端确定性源码溯源校验（verifyCodeGrounding）',
      grounding.length
        ? grounding.map((issue) => formatCodeGroundingIssue(issue)).join('\n')
        : '通过（未发现确定性溯源问题）',
      '',
      `## 当前可见画布 JSON（canvasVersion=${canvasVersion}）`,
      JSON.stringify({ cover: input.cover ?? {}, blocks: visibleBlocks }, null, 2),
    ].join('\n');

    const response = await this.llm.chat(
      [
        { role: 'system', content: buildCodeReviewSystemPrompt(meta.language) },
        { role: 'user', content: userContent },
      ],
      { model: input.model?.trim() || undefined, jsonMode: true, temperature: 0.1 },
    );
    const parsed = this.llm.parseJson<unknown>(response.message.content);
    // 调用期间素材可能更新，返回当前真实 sourceVersion 而不是旧快照。
    const latest = await this.articles.get(article.id, userId);
    return normalizeReviewReport(parsed, {
      canvasVersion,
      sourceVersion: computeSourceVersion(latest),
      ...(response.usage ? { usage: cloneUsage(response.usage) } : {}),
    });
  }
}

export function normalizeReviewReport(
  raw: unknown,
  context: { canvasVersion: number; sourceVersion: string; usage?: AgentTokenUsage },
): ReviewReport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InternalServerErrorException('审查模型没有返回有效的评审 JSON');
  }
  const root = unwrapReport(raw as Record<string, unknown>);
  if (!root) {
    throw new InternalServerErrorException('审查模型没有返回有效的评审 JSON');
  }
  const issues = normalizeIssues(root.issues ?? root.findings ?? root.problems);
  const verdict = normalizeVerdict(root.verdict, issues);
  const summary = asString(root.summary ?? root.conclusion);
  return {
    verdict,
    summary: summary || (issues.length ? `发现 ${issues.length} 条需要核对的问题` : '未发现需要修正的问题'),
    issues,
    checkedAtCanvasVersion: context.canvasVersion,
    sourceVersion: context.sourceVersion,
    ...(context.usage ? { usage: context.usage } : {}),
  };
}

function unwrapReport(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  if ('verdict' in raw || 'issues' in raw || 'summary' in raw || 'findings' in raw) return raw;
  for (const key of ['review', 'report', 'result']) {
    const nested = raw[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const inner = nested as Record<string, unknown>;
      if ('verdict' in inner || 'issues' in inner || 'summary' in inner || 'findings' in inner) return inner;
    }
  }
  return undefined;
}

function normalizeVerdict(raw: unknown, issues: ReviewIssue[]): ReviewVerdict {
  const value = asString(raw).toLowerCase();
  if (/^(pass|passed|ok|approve|approved|clean|no_issues|none)$/.test(value)) return 'pass';
  if (/^(needs_fix|needsfix|needs_changes|needs_changes?|fail|failed|issues|reject|error|blocked)$/.test(value)) {
    return 'needs_fix';
  }
  return issues.length ? 'needs_fix' : 'pass';
}

function normalizeSeverity(raw: unknown): ReviewSeverity {
  const value = asString(raw).toLowerCase();
  if (/critical|blocker|fatal|high|严重|阻断/.test(value)) return 'critical';
  if (/minor|low|info|suggestion|轻微|建议/.test(value)) return 'minor';
  return 'major';
}

function normalizeIssues(raw: unknown): ReviewIssue[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const out: ReviewIssue[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const issue = item as Record<string, unknown>;
    const claim = asString(issue.claim ?? issue.problem ?? issue.statement ?? issue.message);
    const evidence = asString(issue.evidence ?? issue.sourceEvidence ?? issue.basis);
    const suggestion = asString(issue.suggestion ?? issue.fix ?? issue.recommendation ?? issue.advice);
    if (!claim && !evidence && !suggestion) continue;
    const pageIndex = parseNonNegativeInt(issue.pageIndex ?? issue.page);
    const blockId = asString(issue.blockId ?? issue.block);
    const sourceLines = parseSourceLines(issue.sourceLines ?? issue.lines);
    out.push({
      severity: normalizeSeverity(issue.severity ?? issue.level),
      category: asString(issue.category ?? issue.type).slice(0, 40) || 'technical_fact',
      ...(pageIndex !== undefined ? { pageIndex } : {}),
      ...(blockId ? { blockId } : {}),
      ...(sourceLines.length ? { sourceLines } : {}),
      claim,
      evidence,
      suggestion,
    });
  }
  return out;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

function parseSourceLines(value: unknown): number[] {
  const out = new Set<number>();
  const add = (n: number) => {
    if (Number.isSafeInteger(n) && n >= 1 && n <= 1_000_000) out.add(n);
  };
  const parseOne = (item: unknown) => {
    if (typeof item === 'number') return add(item);
    if (typeof item !== 'string') return;
    for (const part of item.split(/[,\s，、]+/)) {
      const range = part.match(/^(\d+)[-–~](\d+)$/);
      if (range) {
        const from = Number(range[1]);
        const to = Number(range[2]);
        if (to >= from && to - from <= 500) for (let n = from; n <= to; n++) add(n);
        continue;
      }
      if (/^\d+$/.test(part)) add(Number(part));
    }
  };
  if (Array.isArray(value)) value.forEach(parseOne);
  else if (value !== undefined && value !== null) parseOne(value);
  return [...out].sort((a, b) => a - b);
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function cloneUsage(usage: AgentTokenUsage): AgentTokenUsage {
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
  };
}
