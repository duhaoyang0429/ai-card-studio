import { computeSourceVersion, observationPage, sourceUnits, type ReadObservation, type SourceArticle, type SourceBlock, type SourceToolName } from '@rcs/shared';

function blockText(b: SourceBlock): string {
  switch (b.kind) {
    case 'code':
      return `[code|${b.id}|${b.lang ?? ''}]\n${b.code ?? ''}`;
    case 'image':
      return `[image|${b.id}|${b.imageId ?? ''}] ${b.text ?? ''}`;
    case 'ul':
    case 'ol':
      return `[${b.kind}|${b.id}]\n${(b.items ?? []).join('\n')}`;
    default:
      return `[${b.kind}|${b.id}] ${b.text ?? ''}`;
  }
}

/** 沿用初稿 sources 的章节编号，不按正文长度过滤，纯代码或纯图片章节同样可读。 */
export function observeSource(article: SourceArticle, name: SourceToolName, args: unknown): ReadObservation {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '工具参数必须是对象' };
  }
  const { offset = 0, unitId } = args as Record<string, unknown>;
  const units = sourceUnits(article.blocks);
  const page = (text: string, unit?: string) => {
    const result = observationPage(text, offset, unit);
    if (result.ok) result.data.sourceVersion = computeSourceVersion(article);
    return result;
  };
  if (name === 'outline_source') {
    return page(units.map((u) => `[${u.id}] ${u.title}（${u.blockIds.length} 块，${u.imageIds.length} 图）`).join('\n'));
  }
  if (name !== 'read_source') return { ok: false, error: '不支持的原文工具' };
  const unit = units.find((u) => u.id === unitId);
  if (!unit) return { ok: false, error: '章节编号不存在，请先用 outline_source 查看 unitId' };
  const ids = new Set(unit.blockIds);
  const blocks = article.blocks.filter((b) => ids.has(b.id)).map(blockText);
  return page([`[${unit.id}] ${unit.title}`, ...blocks].join('\n'), unit.id);
}
