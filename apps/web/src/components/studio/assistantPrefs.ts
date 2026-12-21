export const ASSISTANT_PREFS_KEY = 'rcs.studio.assistantPrefs';
export const ASSISTANT_WIDTH_MIN = 304;
export const ASSISTANT_WIDTH_MAX = 720;
export const ASSISTANT_WIDTH_DEFAULT = 304;
export const ASSISTANT_WIDTH_VIEWPORT_RATIO = 0.45;
export const ASSISTANT_FONT_MIN = 12;
export const ASSISTANT_FONT_MAX = 18;
export const ASSISTANT_FONT_DEFAULT = 13;

export interface AssistantPrefs {
  width: number;
  fontSize: number;
}

export function assistantWidthLimit(viewportWidth = typeof window === 'undefined' ? 1440 : window.innerWidth): number {
  return Math.max(
    ASSISTANT_WIDTH_MIN,
    Math.min(ASSISTANT_WIDTH_MAX, Math.floor(viewportWidth * ASSISTANT_WIDTH_VIEWPORT_RATIO)),
  );
}

export function clampAssistantWidth(value: number, viewportWidth?: number): number {
  const numeric = Number(value);
  const width = Number.isFinite(numeric) ? numeric : ASSISTANT_WIDTH_DEFAULT;
  return Math.round(Math.min(assistantWidthLimit(viewportWidth), Math.max(ASSISTANT_WIDTH_MIN, width)));
}

export function clampAssistantFontSize(value: number): number {
  const numeric = Number(value);
  const size = Number.isFinite(numeric) ? numeric : ASSISTANT_FONT_DEFAULT;
  return Math.min(ASSISTANT_FONT_MAX, Math.max(ASSISTANT_FONT_MIN, Math.round(size)));
}

export function readAssistantPrefs(): AssistantPrefs {
  const fallback = { width: ASSISTANT_WIDTH_DEFAULT, fontSize: ASSISTANT_FONT_DEFAULT };
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(ASSISTANT_PREFS_KEY);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    const record = parsed as Partial<AssistantPrefs>;
    return {
      width: clampAssistantWidth(Number(record.width)),
      fontSize: clampAssistantFontSize(Number(record.fontSize)),
    };
  } catch {
    return fallback;
  }
}

export function writeAssistantPrefs(prefs: AssistantPrefs): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ASSISTANT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // localStorage 不可用（隐私模式/配额）时只影响记忆，不影响本次使用
  }
}
