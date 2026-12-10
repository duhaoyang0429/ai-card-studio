import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';

/**
 * 可选的 OpenAI 兼容 Embedding 服务：
 * - 配置 EMBEDDING_MODEL 且有可用 API Key 时，返回浮点向量用于余弦混合检索；
 * - 未配置或接口异常时静默返回 null，上层自动平滑降级为本地关键词/字符混合检索。
 */
@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly client: OpenAI | null;
  readonly model: string | null;

  constructor(config: ConfigService) {
    const model = config.get<string>('EMBEDDING_MODEL')?.trim() || '';
    const apiKey = (config.get<string>('EMBEDDING_API_KEY') || config.get<string>('LLM_API_KEY') || '').trim();
    const baseURL = normalizeBaseUrl(
      config.get<string>('EMBEDDING_BASE_URL')?.trim() || config.get<string>('LLM_BASE_URL')?.trim(),
    );

    if (model && apiKey) {
      this.model = model;
      this.client = new OpenAI({ baseURL, apiKey, timeout: 15_000, maxRetries: 1 });
    } else {
      this.model = null;
      this.client = null;
    }
  }

  get enabled(): boolean {
    return Boolean(this.client && this.model);
  }

  async embed(text: string): Promise<number[] | null> {
    if (!this.client || !this.model || !text.trim()) return null;
    try {
      const res = await this.client.embeddings.create({
        model: this.model,
        input: text.slice(0, 4000),
      });
      const vec = res.data[0]?.embedding;
      return Array.isArray(vec) && vec.length > 0 ? vec : null;
    } catch (err) {
      this.logger.warn(`Embedding 调用失败，已自动降级为关键词检索：${(err as Error).message}`);
      return null;
    }
  }
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw;
  const url = raw.replace(/\/+$/, '');
  if (/dashscope(-intl)?\.aliyuncs\.com$/i.test(url)) return `${url}/compatible-mode/v1`;
  return url;
}
