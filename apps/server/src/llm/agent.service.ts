import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  DECOR_EMOJIS,
  DECOR_ICONS,
  MAX_EXPLORATION_CHARS,
  TARGET_CARDS,
  TARGET_IMAGES,
  THEMES,
  XHS,
  normalizeOverlays,
  sourceUnits,
  computeSourceVersion,
  upgradeCover,
  isCodeSource,
  DEFAULT_REVISION_SKILL_ID,
  resolveRevisionSkill,
  revisionSkillTrace,
  RevisionSkillError,
  type RevisionSkill,
  type AgentMessage,
  type AgentMode,
  type AgentStepPhase,
  type AgentStepResponse,
  type AgentTokenUsage,
  type CardBlock,
  type CodeLanguage,
  type DraftProposal,
  type RewritePageInput,
  type RewritePagesResult,
  type SourceToolName,
} from '@rcs/shared';
import { ArticlesService } from '../articles/articles.service';
import { DecksService } from '../decks/decks.service';
import { FlywheelService } from '../flywheel/flywheel.service';
import { PromptsService } from '../prompts/prompts.service';
import { LlmService } from './llm.service';
import { AGENT_TOOLS, delegateReviewToolForSkill, exploreToolsForLanguage } from './tools';
import { renderArticleContext, renderCodeStepContext } from './article-context';
import { observeSource } from './source-observation';
import { DraftBlocks, mergeChapters, type RawBlock } from './draft-blocks';
import { buildCodeDraftOutputSpec, CONTENT_TYPES, DRAFT_OUTPUT_SPEC, gapBrief, normalizeDraft, type RawDraft } from './draft-spec';

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);

  constructor(
    private readonly llm: LlmService,
    private readonly prompts: PromptsService,
    private readonly articles: ArticlesService,
    private readonly decks: DecksService,
    private readonly flywheel: FlywheelService,
  ) {}

  /**
   * 热启动：一次调用拿到完整初稿，用户几十秒内就能看到成品长什么样。
   * 长文的后半部分模型常常草草略过甚至整段不写，所以交稿前按原文章节清单对一遍账，
   * 漏掉的核心节再追问一次补写，按原文顺序插回去
   */
  async draft(deckId: string, userId: string, model?: string): Promise<DraftProposal> {
    const proposal = await this.generateDraft(deckId, userId, model);
    const { article } = await this.load(deckId, userId);
    const currentVersion = computeSourceVersion(article);
    if (proposal.sourceVersion !== currentVersion) {
      throw new ConflictException({ message:'生成期间素材已更新，请重新加载原文',
        details:{ code:'STALE_SOURCE', expectedVersion:proposal.sourceVersion, currentVersion } });
    }
    return proposal;
  }

  private async generateDraft(deckId: string, userId: string, model?: string): Promise<DraftProposal> {
    const startedAt = Date.now();
    const { article } = await this.load(deckId, userId);
    const sourceVersion = computeSourceVersion(article);
    const codeSource = isCodeSource(article) && article.sourceMeta !== undefined;
    this.logger.log(`开始生成初稿 deck=${deckId} 字数=${article.markdown.length}`);

    // Context Data 读闭环：检索相似历史精修样本与改稿偏好，经过阈值过滤与 Token 预算截断后注入
    let flywheelMeta: NonNullable<DraftProposal['metrics']>['flywheel'] = {
      mode: 'none',
      matchedSamples: 0,
      injectedChars: 0,
    };
    let flywheelPrompt = '';
    try {
      const retrieved = await this.flywheel.retrieveForArticle(userId, article, { excludeDeckId: deckId });
      flywheelMeta = {
        mode: retrieved.mode,
        matchedSamples: retrieved.matches.length,
        injectedChars: retrieved.injectedChars,
        ...(retrieved.matches.length ? { sampleIds: retrieved.matches.map((m) => m.sample.id) } : {}),
      };
      flywheelPrompt = retrieved.promptContext;
      if (retrieved.matches.length) {
        this.logger.log(
          `飞轮检索命中 ${retrieved.matches.length} 条历史精修样本（mode=${retrieved.mode}, chars=${retrieved.injectedChars}）`,
        );
      }
    } catch (err) {
      this.logger.warn(`飞轮检索失败，已降级为无参考模式：${(err as Error).message}`);
    }

    const userSections = [renderArticleContext(article)];
    if (flywheelPrompt) userSections.push(flywheelPrompt);
    userSections.push(codeSource ? buildCodeDraftOutputSpec(article.sourceMeta?.language ?? 'java') : DRAFT_OUTPUT_SPEC);

    const conversation: AgentMessage[] = [
      { role: 'system', content: await this.systemPrompt('draft') },
      { role: 'user', content: userSections.join('\n\n') },
    ];
    const res = await this.llm.chat(conversation, { model, jsonMode: true });
    if (res.finishReason === 'length') {
      throw new BadRequestException('初稿达到模型输出上限，未使用截断内容。请缩短素材或调整模型思考和输出设置。');
    }
    let usage = mergeUsage(undefined, res.usage);
    const usedModel = res.model ?? model;
    const raw = this.llm.parseJson<RawDraft>(res.message.content);

    const drafter = new DraftBlocks(article, sourceUnits(article.blocks));
    const proposal = { ...normalizeDraft(raw, article, drafter), sourceVersion };

    const missing = drafter.uncovered(proposal.blocks);
    if (!missing.length) {
      return {
        ...proposal,
        metrics: { latencyMs: Date.now() - startedAt, usage, model: usedModel, gapRetries: 0, flywheel: flywheelMeta },
      };
    }

    this.logger.log(`初稿漏了 ${missing.length} 节，追问补写：${missing.map((u) => u.id).join(',')}`);
    const gapRequest = `${gapBrief(missing)}\n只输出 JSON：{ "blocks": [ 和初稿 blocks 结构相同的块 ] }`;
    // 补写失败时退回原稿，漏掉的章节总比整份初稿作废好
    let gapRetries = 0;
    try {
      gapRetries = 1;
      const gap = await this.llm.chat(
        [...conversation, { role: 'assistant', content: res.message.content }, { role: 'user', content: gapRequest }],
        { model, jsonMode: true },
      );
      usage = mergeUsage(usage, gap.usage);
      const extra = drafter.normalize(this.llm.parseJson<{ blocks?: RawBlock[] }>(gap.message.content).blocks);
      return {
        ...proposal,
        blocks: mergeChapters(proposal.blocks, extra, drafter.units),
        metrics: { latencyMs: Date.now() - startedAt, usage, model: usedModel, gapRetries, flywheel: flywheelMeta },
      };
    } catch (err) {
      this.logger.warn(`补写漏掉的章节失败：${(err as Error).message}`);
      return {
        ...proposal,
        metrics: { latencyMs: Date.now() - startedAt, usage, model: usedModel, gapRetries, flywheel: flywheelMeta },
      };
    }
  }

  async rewritePages(deckId: string, userId: string, pages: RewritePageInput[], model?: string): Promise<RewritePagesResult> {
    const { deck, article } = await this.load(deckId, userId);
    const coverPage = pages.find((p) => p.isCover);
    const content = pages.filter((p) => !p.isCover && p.blockIds.length);
    if (!coverPage && !content.length) throw new BadRequestException('没有要重新生成的页');

    const replacedIds = content.flatMap((p) => p.blockIds);
    if (deck.lockedPages?.length || replacedIds.some(id => deck.lockedBlockIds?.includes(id))) {
      throw new BadRequestException('请在编辑台使用保护修版，避免覆盖锁定内容');
    }
    const existing = deck.blocks.filter((b) => !replacedIds.includes(b.id));
    const drafter = new DraftBlocks(article, sourceUnits(article.blocks), existing);

    const briefs = content.map((p) => describePage(deck.blocks, p.blockIds, p.index));
    const conversation: AgentMessage[] = [
      { role: 'system', content: await this.systemPrompt('draft') },
      {
        role: 'user',
        content: [
          renderArticleContext(article),
          '',
          '只重写下面这些页，不要动没列出的页。每页仍是一个 h2 加本页组件；原来的 h2 有 sources 就沿用，不要改章节认领。',
          '有「给 AI 的批注」的页，按批注来改，批注优先于原来的写法。',
          coverPage ? `封面也要重写。当前封面：\n${JSON.stringify(deck.cover)}` : '封面不要改。',
          '',
          ...briefs.map((b) => b.text),
          '',
          '只输出 JSON：',
          '{ "cover": { 封面对象，没要求重写封面就省略 }, "pages": [{ "index": 页码, "blocks": [和初稿 blocks 相同] }], "overlays": [只给这些页的装饰] }',
          `素材库表情：${DECOR_EMOJIS.map((e) => e.emoji).join(' ')}`,
          `素材库图标：${DECOR_ICONS.map((i) => i.id).join(' / ')}`,
        ].join('\n'),
      },
    ];

    const res = await this.llm.chat(conversation, { model, jsonMode: true });
    const raw = this.llm.parseJson<{ cover?: DraftProposal['cover']; pages?: Array<{ index?: number; blocks?: RawBlock[] }>; overlays?: unknown }>(
      res.message.content,
    );

    const groups = content.map((p, i) => {
      const old = deck.blocks.filter((b) => p.blockIds.includes(b.id));
      const matched = raw.pages?.find((x) => x.index === p.index) ?? raw.pages?.[i];
      let insert = drafter.normalize(matched?.blocks);
      const oldH2 = old.find((b) => b.kind === 'h2');
      if (oldH2 && !insert.some((b) => b.kind === 'h2')) insert = [oldH2, ...insert];
      else if (oldH2) {
        insert = insert.map((b) => (b.kind === 'h2' && !b.sources?.length ? { ...b, sources: oldH2.sources } : b));
      }
      if (!insert.length) insert = old;
      return { removeIds: p.blockIds, insert };
    });

    const inserted = groups.flatMap((g) => g.insert);
    const mergedBlocks = deck.blocks.map((b) => (replacedIds.includes(b.id) ? null : b)).filter(Boolean) as CardBlock[];
    const preview = [...mergedBlocks, ...inserted];
    return {
      ...(coverPage ? { cover: upgradeCover({ ...deck.cover, ...(raw.cover ?? {}) }, deck.settings.themeId) } : {}),
      groups,
      overlays: normalizeOverlays(raw.overlays, preview),
      replacedIds,
      coverReplaced: Boolean(coverPage),
    };
  }

  async rewriteBlock(deckId: string, userId: string, blockId: string, model?: string): Promise<CardBlock> {
    const { deck, article } = await this.load(deckId, userId);
    if (deck.lockedPages?.length || deck.lockedBlockIds?.includes(blockId)) {
      throw new BadRequestException('请在编辑台使用保护修版，避免覆盖锁定内容');
    }
    const block = deck.blocks.find((b) => b.id === blockId);
    if (!block) throw new BadRequestException('找不到这一块');

    const chapter = nearestChapter(deck.blocks, blockId);
    const drafter = new DraftBlocks(article, sourceUnits(article.blocks), deck.blocks.filter((b) => b.id !== blockId));
    const res = await this.llm.chat(
      [
        { role: 'system', content: await this.systemPrompt('draft') },
        {
          role: 'user',
          content: [
            renderArticleContext(article),
            '',
            `只重写这一块，kind 尽量保持 ${block.kind}，除非批注要求换成别的组件。`,
            chapter?.sources?.length ? `它属于原文 ${chapter.sources.join('、')}。` : '',
            block.note?.trim() ? `给 AI 的批注：${block.note.trim()}` : '没有批注，按原文把这一块写得更清楚、更像人话。',
            '',
            `当前内容：\n${JSON.stringify({ ...block, id: undefined })}`,
            '',
            '只输出 JSON：{ "block": { 和初稿 blocks 里的一块相同，不要写 id } }',
          ].join('\n'),
        },
      ],
      { model, jsonMode: true },
    );
    const raw = this.llm.parseJson<{ block?: RawBlock }>(res.message.content);
    const [next] = drafter.normalize(raw.block ? [raw.block] : []);
    if (!next) throw new BadRequestException('模型没有写出有效的块');
    return { ...next, id: block.id, ...(block.kind === 'h2' && block.sources ? { sources: next.sources ?? block.sources } : {}) };
  }

  async observe(deckId: string, userId: string, name: SourceToolName, args: unknown) {
    const { article } = await this.load(deckId, userId);
    return observeSource(article, name, args);
  }

  /** 旧模式附带全文摘要；探索模式只给标题，由工具按需回读原文。 */
  async step(
    deckId: string,
    userId: string,
    messages: AgentMessage[],
    model?: string,
    mode: AgentMode = 'legacy',
    stepPhase: AgentStepPhase = 'work',
    enablePreviewVariants = true,
    enableDelegateReview = false,
    revisionSkillRef?: string | RevisionSkill,
  ): Promise<AgentStepResponse> {
    const explore = mode === 'explore';
    if (stepPhase === 'commit_only' && !explore) {
      throw new BadRequestException('仅探索模式支持最终提交轮');
    }
    const { article } = await this.load(deckId, userId);
    if (explore) validateToolGroups(messages);
    const skill = explore ? resolveStepRevisionSkill(revisionSkillRef) : undefined;
    const rules = explore ? await this.exploreRevisionRules(skill!) : await this.systemPrompt('revise');
    const codeSource = isCodeSource(article) && article.sourceMeta !== undefined;
    const codeLanguage = article.sourceMeta?.language ?? 'java';
    const variants = explore && stepPhase === 'work' && enablePreviewVariants;
    // commit_only 强制移除审查工具，即使调用方打开了开关。
    const delegateReview = explore && stepPhase === 'work' && enableDelegateReview;
    const baseTools = !explore ? AGENT_TOOLS
      : exploreToolsForLanguage(codeLanguage, {
        variants,
        commitOnly: stepPhase === 'commit_only',
      }, skill);
    const tools = delegateReview ? [...baseTools, delegateReviewToolForSkill(skill!)] : baseTools;

    const response = await this.llm.chat(
      [
        {
          role: 'system',
          content: explore
            ? explorationPrompt(skill!, rules, stepPhase, variants, { code: codeSource, language: codeLanguage, delegateReview })
            : rules,
        },
        {
          role: 'user',
          content: explore
            ? codeSource && article.sourceMeta
              ? renderCodeStepContext(article.sourceMeta)
              : `原文标题：${article.title.slice(0, 160)}`
            : renderArticleContext(article),
        },
        ...messages,
      ],
      { model, tools, temperature: 0.4 },
    );
    if (!explore) return response;
    const latest = await this.articles.get(article.id, userId);
    return { ...response, sourceVersion: computeSourceVersion(latest), revisionSkill: revisionSkillTrace(skill!) };
  }

  private async load(deckId: string, userId: string) {
    const deck = await this.decks.get(deckId, userId);
    const article = await this.articles.get(deck.articleId, userId);
    return { deck, article };
  }

  /** 探索修版使用 Skill 组装主规则；用户自定义 revise 提示词优先，不被覆盖。 */
  private async exploreRevisionRules(skill: RevisionSkill): Promise<string> {
    const [style, cover, resolved] = await Promise.all([
      this.prompts.get('style'),
      this.prompts.get('cover'),
      typeof this.prompts.getResolved === 'function'
        ? this.prompts.getResolved('revise')
        : Promise.resolve(this.prompts.get('revise')).then((content) => ({ content, custom: true })),
    ]);
    const main = resolved.custom
      ? resolved.content
      : skill.section('revise.base') + '\n\n' + skill.section('revise.closing');
    return assembleSystemPrompt(main, style, cover);
  }

  /** 写作规则全集。外部 Agent 写初稿时拿到的也是这一份，两边才写得出同一种稿子 */
  async systemPrompt(stage: 'draft' | 'revise'): Promise<string> {
    const [style, cover, main] = await Promise.all([
      this.prompts.get('style'),
      this.prompts.get('cover'),
      this.prompts.get(stage),
    ]);
    return assembleSystemPrompt(main, style, cover);
  }
}

function assembleSystemPrompt(main: string, style: string, cover: string): string {
  return [
    main,
    '',
    '## 写作风格（必须严格遵守）',
    style,
    '',
    '## 封面文案规则',
    cover,
    '',
    '## 平台硬约束',
    `单帖图片上限 ${XHS.MAX_IMAGES} 张，超了发不出去。官方建议 ${XHS.RECOMMENDED_MIN}-${XHS.RECOMMENDED_MAX} 张，页数越多滑到最后的人越少。`,
    `笔记正文字数上限 ${XHS.BODY_TEXT_LIMIT} 字，所以内容必须进图片，正文只写引导语。`,
    '封面底部约 15% 会被信息流 UI 遮挡，重要信息不能放在那里。',
    '',
    '## 各内容类型的目标张数',
    CONTENT_TYPES.map((t) => `${t}：${TARGET_CARDS[t].min}-${TARGET_CARDS[t].max} 张`).join('；'),
    '',
    '## 各内容类型的截图张数（原文可用的截图不够下限时全用上）',
    CONTENT_TYPES.map((t) => `${t}：${TARGET_IMAGES[t].min}-${TARGET_IMAGES[t].max} 张`).join('；'),
    '',
    '## 可选主题和强调色',
    THEMES.map(
      (t) =>
        `${t.id}（${t.name}）：${t.description}。强调色 accentId 可选 ${t.accents.map((a) => `${a.id}（${a.name}）`).join('、')}，第一个是默认`,
    ).join('\n'),
  ].join('\n');
}

function resolveStepRevisionSkill(ref?: string | RevisionSkill): RevisionSkill {
  if (ref && typeof ref === 'object') return ref;
  try {
    if (ref === undefined) return resolveRevisionSkill(DEFAULT_REVISION_SKILL_ID);
    return resolveRevisionSkill(ref);
  } catch (error) {
    if (error instanceof RevisionSkillError) throw new BadRequestException(error.message);
    throw error;
  }
}

function explorationPrompt(
  skill: RevisionSkill,
  rules: string,
  stepPhase: AgentStepPhase,
  variants: boolean,
  options: { code?: boolean; language?: CodeLanguage; delegateReview?: boolean } = {},
): string {
  const { code = false, language = 'java', delegateReview = false } = options;
  const s = (name: string) => skill.section(name);
  const legacyClosing = resolveRevisionSkill(DEFAULT_REVISION_SKILL_ID).section('revise.closing');
  // 继续沿用用户配置的修版、文风、封面与平台规则，移除旧默认提示里的提前停机指令。
  return [
    rules.replace(legacyClosing, ''),
    '',
    s('explore.header'),
    ...(code ? [
      s(language === 'typescript' ? 'explore.code_intro.typescript' : 'explore.code_intro.java'),
    ] : [
      s('explore.markdown_intro'),
    ]),
    s('explore.reading_tools'),
    s('explore.hard_constraints'),
    ...(stepPhase === 'commit_only' ? [
      s('explore.commit_only'),
    ] : [
      s('explore.work_strategy'),
    ]),
    ...(variants ? [
      s('explore.preview_variants'),
    ] : []),
    ...(delegateReview ? [
      s('explore.delegate_review'),
    ] : []),
    s('explore.finish'),
  ].join('\n');
}

/** 每组 assistant 调用后应紧跟全部结果。即便参数解析失败，也要保留调用与配对的错误结果。 */
function validateToolGroups(messages: AgentMessage[]): void {
  if (JSON.stringify(messages).length > MAX_EXPLORATION_CHARS) {
    throw new BadRequestException('探索消息超出上下文预算');
  }
  const pending = new Set<string>();
  for (const m of messages) {
    if (!m || !['user', 'assistant', 'tool'].includes(m.role) ||
        (m.content !== undefined && typeof m.content !== 'string') ||
        (m.toolCalls !== undefined && (m.role !== 'assistant' || !Array.isArray(m.toolCalls))) ||
        (m.toolCallId !== undefined && m.role !== 'tool')) {
      throw new BadRequestException('探索模式消息格式错误');
    }
    if (m.role === 'tool') {
      if (typeof m.content !== 'string' || !m.toolCallId || !pending.delete(m.toolCallId)) {
        throw new BadRequestException('工具返回值缺失、重复或未匹配调用');
      }
      continue;
    }
    if (pending.size) throw new BadRequestException('工具调用和结果之间不能插入其他消息');
    for (const call of m.toolCalls ?? []) {
      if (typeof call?.id !== 'string' || !call.id.trim() || pending.has(call.id) ||
          typeof call.name !== 'string' || !call.name.trim()) {
        throw new BadRequestException('工具调用缺少名称或 ID，或同组 ID 重复');
      }
      pending.add(call.id);
    }
  }
  if (pending.size) throw new BadRequestException('工具调用缺少配对结果');
}

function describePage(blocks: CardBlock[], blockIds: string[], index: number) {
  const page = blocks.filter((b) => blockIds.includes(b.id));
  const chapter = page.find((b) => b.kind === 'h2') ?? nearestChapter(blocks, blockIds[0] ?? '');
  const notes = page.map((b) => b.note?.trim()).filter(Boolean);
  return {
    text: [
      `第 ${index + 1} 张（页码 ${index}）${chapter?.sources?.length ? `，sources=${JSON.stringify(chapter.sources)}` : ''}`,
      notes.length ? `给 AI 的批注：${notes.join('；')}` : '',
      `当前块：\n${JSON.stringify(page.map(({ id: _id, ...rest }) => rest))}`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

function nearestChapter(blocks: CardBlock[], blockId: string): CardBlock | undefined {
  const at = blocks.findIndex((b) => b.id === blockId);
  if (at < 0) return undefined;
  for (let i = at; i >= 0; i--) {
    if (blocks[i]!.kind === 'h2') return blocks[i];
  }
  return undefined;
}

function mergeUsage(a?: AgentTokenUsage, b?: AgentTokenUsage): AgentTokenUsage | undefined {
  if (!a && !b) return undefined;
  return {
    promptTokens: (a?.promptTokens ?? 0) + (b?.promptTokens ?? 0),
    completionTokens: (a?.completionTokens ?? 0) + (b?.completionTokens ?? 0),
  };
}
