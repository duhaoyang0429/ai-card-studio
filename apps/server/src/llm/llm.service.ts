import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import type { AgentMessage, AgentStepResponse, AgentToolCall, AgentToolName } from '@rcs/shared';

const MAX_OUTPUT_TOKENS = 8192;
/** 解析失败时把模型的完整输出存到这里，方便排查模型到底返回了什么 */
const LOG_DIR = resolve(process.cwd(), 'logs/llm');

export interface ChatOptions {
  model?: string;
  tools?: OpenAI.Chat.ChatCompletionTool[];
  /** 要求模型只输出 JSON。不是所有厂商都支持，不支持时退回靠提示词约束 */
  jsonMode?: boolean;
  temperature?: number;
}

/**
 * 所有厂商统一走 OpenAI 兼容协议，换模型只改环境变量里的 baseURL / key / model。
 * 这样同一篇文章可以用不同模型跑同一套提示词做横向对比。
 */
@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);
  private readonly client: OpenAI;
  private readonly defaultModel: string;
  /** 思考模式开关，undefined 表示不传这个参数，由厂商决定 */
  private readonly thinking: boolean | undefined;
  private readonly deepSeek: boolean;

  constructor(config: ConfigService) {
    const baseURL = normalizeBaseUrl(config.get<string>('LLM_BASE_URL'));
    this.deepSeek = !!baseURL && /^https:\/\/api\.deepseek\.com(?:\/|$)/i.test(baseURL);
    this.client = new OpenAI({
      baseURL,
      apiKey: config.get<string>('LLM_API_KEY') ?? '',
      timeout: 180_000,
      maxRetries: 1,
    });
    this.defaultModel = config.get<string>('LLM_MODEL', 'gpt-4o-mini');
    this.thinking = parseThinking(config.get<string>('LLM_ENABLE_THINKING'));
  }

  async chat(messages: AgentMessage[], opts: ChatOptions = {}): Promise<AgentStepResponse> {
    let res: OpenAI.Chat.ChatCompletion;
    const startedAt = Date.now();
    try {
      res = await this.client.chat.completions.create({
        model: opts.model || this.defaultModel,
        messages: messages.map(toOpenAiMessage),
        temperature: opts.temperature ?? 0.7,
        // 初稿和一轮修版的补丁都很长，厂商默认的输出上限会把 JSON 截成半截
        max_tokens: MAX_OUTPUT_TOKENS,
        ...(opts.tools ? { tools: opts.tools, tool_choice: 'auto' as const } : {}),
        ...(opts.jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
        // 通义 Qwen 这类带思考模式的模型用 enable_thinking 开关，思考模式下很多厂商不支持 JSON mode
        ...(this.thinking === undefined ? {} : this.deepSeek
          ? { thinking: { type: this.thinking ? 'enabled' : 'disabled' } }
          : { enable_thinking: this.thinking }),
      });
    } catch (err) {
      throw new InternalServerErrorException(describeLlmError(err));
    }

    const choice = res.choices[0];
    if (!choice) throw new InternalServerErrorException('模型没有返回内容');

    const latencyMs = Date.now() - startedAt;
    const outputChars = choice.message.content?.length ?? 0;
    this.logger.log(
      `模型 ${res.model} 返回 ${outputChars} 字，用时 ${(latencyMs / 1000).toFixed(1)} 秒，finish_reason=${choice.finish_reason}`,
    );
    if (choice.finish_reason === 'length') {
      this.logger.warn(`输出达到了 max_tokens=${MAX_OUTPUT_TOKENS} 的上限，JSON 很可能被截断`);
    }

    const toolCalls: AgentToolCall[] = (choice.message.tool_calls ?? []).flatMap((call) => {
      if (call.type !== 'function') return [];
      const parsed = parseArgs(call.function.arguments);
      if (parsed.error) this.logger.warn(`工具参数解析失败 ${call.function.name}（${call.function.arguments.length} 字）：${parsed.error}`);
      return [
        {
          id: call.id,
          name: call.function.name as AgentToolName,
          args: parsed.args,
          ...(parsed.error ? { parseError: parsed.error } : {}),
        },
      ];
    });

    return {
      message: {
        role: 'assistant',
        content: choice.message.content ?? undefined,
        ...(toolCalls.length ? { toolCalls } : {}),
      },
      finishReason: choice.finish_reason === 'tool_calls' ? 'tool_calls' : choice.finish_reason === 'length' ? 'length' : 'stop',
      usage: res.usage
        ? { promptTokens: res.usage.prompt_tokens, completionTokens: res.usage.completion_tokens }
        : undefined,
      latencyMs,
      model: res.model || opts.model || this.defaultModel,
    };
  }

  /**
   * 模型偶尔会把 JSON 包在代码围栏里，或者在前后多说两句。
   * 有的模型（比如通义 Qwen）还会省掉外层对象，直接输出块数组 [...]，这时包成 { blocks: [...] }
   */
  parseJson<T>(raw: string | undefined): T {
    if (!raw) throw new InternalServerErrorException('模型返回为空');

    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    const candidate = fenced?.[1] ?? raw;
    // 先按对象找；数组出现在对象前面时（模型省掉了外层对象），先按数组试
    const objStart = candidate.indexOf('{');
    const arrStart = candidate.indexOf('[');
    const tries: Array<'array' | 'object'> =
      arrStart !== -1 && (objStart === -1 || arrStart < objStart) ? ['array', 'object'] : ['object'];

    let lastError = '找不到 JSON';
    for (const kind of tries) {
      const start = kind === 'array' ? arrStart : objStart;
      const end = candidate.lastIndexOf(kind === 'array' ? ']' : '}');
      if (start === -1 || end <= start) continue;
      try {
        const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
        if (Array.isArray(parsed)) {
          this.logger.warn('模型直接返回了数组，按 { blocks: [...] } 处理');
          return { blocks: parsed } as T;
        }
        return parsed as T;
      } catch (err) {
        lastError = (err as Error).message;
      }
    }

    const file = this.dumpRaw(raw);
    this.logger.error(`模型输出解析失败（${lastError}），完整输出已保存到 ${file}`);
    throw new InternalServerErrorException('模型没有返回可解析的 JSON，请重试或换个模型');
  }

  /** 把模型的原始输出写进 logs/llm 目录，返回文件路径 */
  private dumpRaw(raw: string): string {
    try {
      mkdirSync(LOG_DIR, { recursive: true });
      const file = join(LOG_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
      writeFileSync(file, raw, 'utf8');
      return file;
    } catch {
      return '（写入失败）';
    }
  }
}

function toOpenAiMessage(m: AgentMessage): OpenAI.Chat.ChatCompletionMessageParam {
  if (m.role === 'tool') {
    return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content ?? '' };
  }
  if (m.role === 'assistant') {
    return {
      role: 'assistant',
      content: m.content ?? null,
      ...(m.toolCalls?.length
        ? {
            tool_calls: m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
            })),
          }
        : {}),
    };
  }
  return { role: m.role, content: m.content ?? '' };
}

/** LLM_ENABLE_THINKING 填 true / false 时才传给厂商，不填就不传 */
function parseThinking(raw: string | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

/** 通义只写了主机名时，补上 OpenAI 兼容路径，否则会打到不存在的 /chat/completions */
function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  const url = raw.replace(/\/+$/, '');
  if (/dashscope(-intl)?\.aliyuncs\.com$/i.test(url)) return `${url}/compatible-mode/v1`;
  return url;
}

function describeLlmError(err: unknown): string {
  const status = (err as { status?: number }).status;
  const message = err instanceof Error ? err.message : '未知错误';
  if (status === 404) {
    return '大模型接口 404：检查 LLM_BASE_URL 是否是 OpenAI 兼容地址（通义应为 …/compatible-mode/v1）';
  }
  if (status === 401) return '大模型鉴权失败：检查 LLM_API_KEY';
  if (/timeout|timed out|aborted/i.test(message)) return '大模型响应超时，点「生成初稿」再试一次';
  return `调用大模型失败：${message}`;
}

/**
 * 参数太长时模型输出会被截断成半截 JSON。不能悄悄当成空参数执行——那样模型以为改了，其实什么都没发生，
 * 下一轮还会原样再犯。解析失败要带着原因回给它
 */
function parseArgs(raw: string): { args: unknown; error?: string } {
  try {
    return { args: JSON.parse(raw) };
  } catch (err) {
    return { args: {}, error: err instanceof Error ? err.message : 'JSON 解析失败' };
  }
}
