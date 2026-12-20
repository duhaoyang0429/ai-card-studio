import type OpenAI from 'openai';
import { CARD_BLOCK_KINDS, COVER_VARIANTS } from '@rcs/shared';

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
                    code: { type: 'string' },
                    lang: { type: 'string' },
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

/** 仅探索模式开放按需阅读。原文由服务端按归属读取，画布由浏览器读取。 */
export const EXPLORE_TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
  ...AGENT_TOOLS.map((tool) => {
    const fn = tool.function;
    if (fn.name === 'measure_layout') {
      return { ...tool, function: { ...fn, description: '复测页数、填充率和溢出情况。修改后会自动复测，无需重复调用。' } };
    }
    if (fn.name === 'revise_blocks') {
      return { ...tool, function: { ...fn, description: fn.description + '根据 changes 核对真实落稿差异，过长代码优先用 split_code 原样切分。' } };
    }
    if (fn.name === 'finish') {
      return { ...tool, function: { ...fn, description: '单独调用，提交完成申请。总结已核查和修改的内容，说明仍无法确认的问题。' } };
    }
    return tool;
  }),
  {
    type: 'function',
    function: {
      name: 'outline_source',
      description: '按原文顺序列出章节编号、标题和块数，包括纯代码章。用章节编号调用 read_source。',
      parameters: { type: 'object', properties: { offset }, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_source',
      description: '按章节读取原文，保留代码、图片 ID 和图说。返回 text 片段。hasMore 为真时可用同一 unitId 和 nextOffset 续读。',
      parameters: {
        type: 'object',
        properties: { unitId: { type: 'string', description: '原文章节编号，例如 s0' }, offset },
        required: ['unitId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_deck',
      description: '传 pageIndex 查看单页，或传 pageIndexes 批量查看多页，二者互斥。按快照正文页 index（从 0 开始）取块 JSON。都省略时查看概览。续读时保持原页号、顺序不变，传入 nextOffset 作为 offset。',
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
      description: '在当前画布代码块的指定行后原样切分，保留缩进、空行、换行符和语言。选择切点即可，不要重抄代码。可按新块 ID 继续拆分。',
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
  {
    type: 'function',
    function: {
      name: 'checkpoint',
      description: '保存当前画布或恢复本次运行的检查点。恢复须传 checkpointId。初始稿 cp_initial 常驻，另保留最近 4 个保存点。',
      parameters: {
        type: 'object', additionalProperties: false, required: ['action'],
        properties: {
          action: { type: 'string', enum: ['save', 'restore'] },
          checkpointId: { type: 'string' }, label: { type: 'string', maxLength: 40 },
        },
      },
    },
  },
];

// 最后一轮只开放已知的只读工具和提交，新增工具不会意外获得写入权限。
export const COMMIT_ONLY_TOOLS = EXPLORE_TOOLS.filter(({ function: fn }) =>
  ['measure_layout', 'outline_source', 'read_source', 'inspect_deck', 'finish'].includes(fn.name),
);
