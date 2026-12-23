import type OpenAI from 'openai';
import { CARD_BLOCK_KINDS, COVER_VARIANTS, DEFAULT_REVISION_SKILL_ID, resolveRevisionSkill, type CodeLanguage, type RevisionSkill } from '@rcs/shared';

/**
 * 旧版修版工具。全部在浏览器里执行——
 * 测高依赖真实 DOM，后端没有渲染环境也不需要有。
 */
export const AGENT_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'measure_layout',
      description:
        '测量当前卡片稿的真实排版结果，返回总张数、每页填充率、溢出页、过空页。这是唯一的客观反馈来源，改完内容后必须调用它确认效果。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'revise_blocks',
      description: '增量修改卡片内容。只改有问题的块，不要重写已经合格的部分。一次最多 4 个补丁，要改的多就分几次调用，写太长会被截断而整次失效。',
      parameters: {
        type: 'object',
        properties: {
          patches: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                op: {
                  type: 'string',
                  enum: ['replace', 'remove', 'insert', 'setBreak'],
                  description:
                    'replace 覆盖指定块；remove 删除指定块；insert 在指定块之后插入新块；setBreak 只调整分页意图',
                },
                blockId: {
                  type: 'string',
                  description: 'insert 时表示插入位置的锚点块，留空则插到最前面',
                },
                block: {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', enum: CARD_BLOCK_KINDS },
                    text: {
                      type: 'string',
                      description:
                        '正文内容；kind 为 image 时这里是印在截图下方的图注，15 到 30 字，只能复述原文前后文，不能写原文没有的按钮名、数字等画面细节。原文没讲这张图是什么就留空，不要猜',
                    },
                    label: {
                      type: 'string',
                      description: 'callout 的小标签，或 chart 的图题。h2 不写 label',
                    },
                    items: { type: 'array', items: { type: 'string' }, description: '只给 ul / ol 用，组件块的条目放 entries' },
                    entries: {
                      type: 'array',
                      description:
                        '组件条目。steps / flow 用 title + text；stats 用 label + value + text；cards 用 label + title + text；chart 用 label + value，value 是带单位的单个数字，不能写区间',
                      items: {
                        type: 'object',
                        properties: {
                          label: { type: 'string' },
                          title: { type: 'string' },
                          value: { type: 'string' },
                          text: { type: 'string' },
                        },
                      },
                    },
                    rows: {
                      type: 'array',
                      description: 'table 的行，第一行是表头',
                      items: { type: 'array', items: { type: 'string' } },
                    },
                    tone: { type: 'string', enum: ['accent', 'dark', 'warn'] },
                    marker: { type: 'string', enum: ['number', 'arrow'] },
                    highlight: { type: 'number', description: 'cards / flow / chart 里高亮的那一项，从 0 开始' },
                    imageId: { type: 'string', description: '只能用 unusedImages 里的截图，同一张图全篇只能用一次' },
                    code: {
                      type: 'string',
                      description: 'code 块源码。源码模式下携带 sourceRef 时可省略，由系统按真实源码切片原样水合；手传内容必须与真实切片一致',
                    },
                    lang: { type: 'string' },
                    sourceRef: {
                      type: 'object',
                      description:
                        '源码讲解模式：声明对应的真实源码行范围（1-based 绝对行号）。file 必须等于 sourceMeta.fileName；code 块必须携带，讲解正文块可按需携带以声明结论依据',
                      properties: {
                        file: { type: 'string' },
                        startLine: { type: 'integer', minimum: 1, description: '1-based 源码绝对起始行（含）' },
                        endLine: { type: 'integer', minimum: 1, description: '1-based 源码绝对结束行（含），>= startLine' },
                        symbol: { type: 'string', description: '可选：关联符号名或 symbolId' },
                      },
                      required: ['file', 'startLine', 'endLine'],
                    },
                    highlightLines: {
                      type: 'array',
                      items: { type: 'integer', minimum: 1 },
                      description: '源码讲解模式：需要高亮的 1-based 源码绝对行号，必须全部落在 sourceRef.startLine..endLine 内',
                    },
                    section: { type: 'string', description: '章节中文短名，2 到 6 字，印在卡片页眉' },
                    sources: {
                      type: 'array',
                      items: { type: 'string' },
                      description: '只给 h2 用：这一页讲的是原文章节清单里的哪几节，如 ["s3"]。replace 已有的 h2 时省略，保持原样',
                    },
                  },
                },
                hint: {
                  type: ['string', 'null'],
                  enum: ['break', 'join', null],
                  description: 'break 另起一页；join 必须和上一块同页；null 清除意图',
                },
              },
              required: ['op', 'blockId'],
            },
          },
          reason: { type: 'string', description: '这次改动解决的是哪个体检问题' },
        },
        required: ['patches', 'reason'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'revise_cover',
      description: '修改封面文案。标题用 \\n 手动断行。只传要改的字段。',
      parameters: {
        type: 'object',
        properties: {
          cover: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              kicker: { type: 'string' },
              lead: { type: 'string' },
              chips: { type: 'array', items: { type: 'string' } },
              points: { type: 'array', items: { type: 'string' } },
              note: { type: 'string' },
              variant: { type: 'string', enum: COVER_VARIANTS },
            },
          },
          reason: { type: 'string' },
        },
        required: ['cover', 'reason'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'adjust_settings',
      description:
        '调整排版参数。注意全篇字号必须统一，不要试图靠缩字号把内容塞进页面，那会让连续翻页时显得业余。',
      parameters: {
        type: 'object',
        properties: {
          fontSize: { type: 'number', description: '正文字号，30 到 46 之间' },
          imageScale: { type: 'number', description: '配图宽度百分比，60 到 100' },
          targetCards: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'finish',
      description: '指标达标或确实改不动时调用，结束本次迭代。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '这一稿做了什么、还有什么已知问题' },
        },
        required: ['summary'],
      },
    },
  },
];

const offset = { type: 'integer', minimum: 0, description: '首次省略，续读时原样传入上次返回的 nextOffset。' };

const baselineSkill = resolveRevisionSkill(DEFAULT_REVISION_SKILL_ID);

function withDescription(tool: OpenAI.Chat.ChatCompletionTool, description: string): OpenAI.Chat.ChatCompletionTool {
  return { ...tool, function: { ...tool.function, description } };
}

/** 仅探索模式开放按需阅读。原文由服务端按归属读取，画布由浏览器读取。 */
function buildExploreBase(skill: RevisionSkill): OpenAI.Chat.ChatCompletionTool[] {
  const desc = (key: string) => skill.section(key);
  const base: OpenAI.Chat.ChatCompletionTool[] = AGENT_TOOLS.map((tool) => {
    switch (tool.function.name) {
      case 'measure_layout':
        return withDescription(tool, desc('tool.measure_layout.description'));
      case 'revise_blocks':
        return withDescription(tool, desc('tool.revise_blocks.description'));
      case 'revise_cover':
        return withDescription(tool, desc('tool.revise_cover.description'));
      case 'adjust_settings':
        return withDescription(tool, desc('tool.adjust_settings.description'));
      case 'finish':
        return withDescription(tool, desc('tool.finish.description'));
      default:
        return tool;
    }
  });
  return [
    ...base,
    {
      type: 'function',
      function: {
        name: 'outline_source',
        description: desc('tool.outline_source.description'),
        parameters: { type: 'object', properties: { offset }, additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'read_source',
        description: desc('tool.read_source.description'),
        parameters: {
          type: 'object',
          properties: {
            unitId: { type: 'string', description: 'Markdown 原文章节编号，例如 s0；源码模式改用 symbolId、startLine+endLine 或 query' },
            symbolId: { type: 'string', description: '源码模式：AST 符号编号，例如 sym_2' },
            startLine: { type: 'integer', minimum: 1, description: '源码模式：1-based 源码起始行，需与 endLine 成对，单次最多 120 行' },
            endLine: { type: 'integer', minimum: 1, description: '源码模式：1-based 源码结束行（含）' },
            query: { type: 'string', minLength: 1, description: '源码模式：纯字面量子串搜索，最多返回 20 条命中行及上下文' },
            contextLines: { type: 'integer', minimum: 0, maximum: 5, description: '源码模式：附加前后上下文行数 0 到 5' },
            offset,
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'inspect_deck',
        description: desc('tool.inspect_deck.description'),
        parameters: {
          type: 'object',
          properties: {
            pageIndex: { type: 'integer', minimum: 0 },
            pageIndexes: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'integer', minimum: 0 } },
            offset,
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'split_code',
        description: desc('tool.split_code.description'),
        parameters: {
          type: 'object',
          properties: {
            blockId: { type: 'string', description: '当前稿件的 code 块 ID，非原文 ID' },
            afterLines: {
              type: 'array', minItems: 1, uniqueItems: true,
              items: { type: 'integer', minimum: 1 },
              description: '相对于当前块的行号，首行为 1，空行计入。严格递增，每个切点均须小于该块行数。',
            },
          },
          required: ['blockId', 'afterLines'],
          additionalProperties: false,
        },
      },
    },
  ];
}

function checkpointTool(variants: boolean, skill: RevisionSkill): OpenAI.Chat.ChatCompletionTool {
  const description = skill.section('tool.checkpoint.description') +
    (variants ? skill.section('tool.checkpoint.variants_note') : '');
  return {
    type: 'function',
    function: {
      name: 'checkpoint',
      description,
      parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
          action: { type: 'string', enum: variants ? ['save', 'restore', 'apply_variant'] : ['save', 'restore'] },
          checkpointId: { type: 'string' }, label: { type: 'string', maxLength: 40 },
          ...(variants && { variantId: { type: 'string', minLength: 1 } }),
        },
      },
    },
  };
}

function previewVariantsTool(skill: RevisionSkill): OpenAI.Chat.ChatCompletionTool {
  return {
    type: 'function',
    function: {
      name: 'preview_variants',
      description: skill.section('tool.preview_variants.description'),
      parameters: {
        type: 'object', additionalProperties: false, required: ['reason'],
        properties: {
          includeSplitMerge: { type: 'boolean', description: '自动尝试 1 到 2 个拆组、合并分页方案。' },
          candidates: {
            type: 'array', minItems: 1, maxItems: 3,
            items: {
              type: 'object', additionalProperties: false, required: ['label'],
              description: '每个方案至少提供 patches 或 settings 之一。',
              properties: {
                label: { type: 'string', minLength: 1 },
                patches: {
                  type: 'array', minItems: 1, description: '与 revise_blocks 的 patches 格式相同。',
                  items: {
                    type: 'object', required: ['op', 'blockId'], additionalProperties: false,
                    properties: {
                      op: { type: 'string', enum: ['replace', 'remove', 'insert', 'setBreak'] },
                      blockId: { type: 'string' }, block: { type: 'object' },
                      hint: { type: ['string', 'null'], enum: ['break', 'join', null] },
                    },
                  },
                },
                settings: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    fontSize: { type: 'number' }, imageScale: { type: 'number' }, targetCards: { type: 'number' },
                  },
                },
              },
            },
          },
          reason: { type: 'string', minLength: 1 },
        },
      },
    },
  };
}

/** 独立技术审查：只读、无写工具，Schema 保持扁平（禁用 if/then/oneOf/anyOf）。 */
export const DELEGATE_REVIEW_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'delegate_review',
    description:
      '请求隔离式独立技术审查 Sub-Agent 核对当前可见画布与真实源码。返回结构化建议（verdict/summary/issues），仅作核验参考，不是硬阻断；每次运行最多 2 次，commit_only 不可调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        focus: {
          type: 'string',
          maxLength: 300,
          description: '可选：希望审查重点核对的技术风险或知识点，如事务自调用、锁释放边界、缺失实现标注。',
        },
      },
    },
  },
};

export function delegateReviewToolForSkill(skill: RevisionSkill): OpenAI.Chat.ChatCompletionTool {
  if (skill.metadata.revisionSkillHash === baselineSkill.metadata.revisionSkillHash) return DELEGATE_REVIEW_TOOL;
  return withDescription(DELEGATE_REVIEW_TOOL, skill.section('tool.delegate_review.description'));
}

// 每种策略使用独立的 checkpoint 声明，避免并发请求互相改写工具。
export const EXPLORE_TOOLS_WITHOUT_VARIANTS = buildExploreTools('java', { variants: false, commitOnly: false }, baselineSkill);
export const EXPLORE_TOOLS = buildExploreTools('java', { variants: true, commitOnly: false }, baselineSkill);
// 最后一轮只开放已知的只读工具和提交，新增工具不会意外获得写入权限。
export const COMMIT_ONLY_TOOLS = buildExploreTools('java', { variants: true, commitOnly: true }, baselineSkill);

/** 源码工具说明按语言动态表述，只替换描述文本，Schema 保持完全扁平。 */
function localizeSourceTools(
  tools: OpenAI.Chat.ChatCompletionTool[],
  language: CodeLanguage,
): OpenAI.Chat.ChatCompletionTool[] {
  if (language === 'java') return tools;
  return tools.map((tool) => {
    const fn = tool.function;
    if (fn.name !== 'outline_source' && fn.name !== 'read_source') return tool;
    return {
      ...tool,
      function: {
        ...fn,
        description: (fn.description ?? '').replace(/（Java）/g, '（TypeScript）'),
      },
    };
  });
}

function exploreToolNamesForCommitOnly(call: OpenAI.Chat.ChatCompletionTool): boolean {
  return ['measure_layout', 'outline_source', 'read_source', 'inspect_deck', 'finish'].includes(call.function.name);
}

function buildExploreTools(
  language: CodeLanguage,
  options: { variants: boolean; commitOnly: boolean },
  skill: RevisionSkill,
): OpenAI.Chat.ChatCompletionTool[] {
  const base = localizeSourceTools(buildExploreBase(skill), language);
  if (options.commitOnly) return base.filter(exploreToolNamesForCommitOnly);
  return [
    ...base,
    checkpointTool(options.variants, skill),
    ...(options.variants ? [previewVariantsTool(skill)] : []),
  ];
}

const TS_EXPLORE_TOOLS_WITHOUT_VARIANTS = localizeSourceTools(EXPLORE_TOOLS_WITHOUT_VARIANTS, 'typescript');
const TS_EXPLORE_TOOLS = localizeSourceTools(EXPLORE_TOOLS, 'typescript');
const TS_COMMIT_ONLY_TOOLS = localizeSourceTools(COMMIT_ONLY_TOOLS, 'typescript');

/** Java 复用既有常量引用以保持旧测试与调用方零破坏；TypeScript 使用本地化描述副本。 */
export function exploreToolsForLanguage(
  language: CodeLanguage,
  options: { variants: boolean; commitOnly: boolean },
  skill?: RevisionSkill,
): OpenAI.Chat.ChatCompletionTool[] {
  const effective = skill ?? baselineSkill;
  const isBaseline = effective.metadata.revisionSkillHash === baselineSkill.metadata.revisionSkillHash;
  if (isBaseline) {
    if (language === 'typescript') {
      return options.commitOnly ? TS_COMMIT_ONLY_TOOLS
        : options.variants ? TS_EXPLORE_TOOLS : TS_EXPLORE_TOOLS_WITHOUT_VARIANTS;
    }
    return options.commitOnly ? COMMIT_ONLY_TOOLS
      : options.variants ? EXPLORE_TOOLS : EXPLORE_TOOLS_WITHOUT_VARIANTS;
  }
  return buildExploreTools(language, options, effective);
}
