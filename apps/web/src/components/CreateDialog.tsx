import { useEffect, useRef, useState } from 'react';
import type { CodeLanguage } from '@rcs/shared';
import { MIN_LENGTH, readCodeFile, useCreate, useCreateArticle, type CreateMode } from '../store/create';
import { Dialog, errorText } from '../ui/feedback';
import { Icon } from '../ui/icons';
import { Spinner } from '../ui/Logo';
import { AgentModeToggle } from './AgentModeToggle';

const ACCEPT = '.md,.markdown,.txt,text/markdown,text/plain';
const CODE_ACCEPT = '.java,.ts,.tsx,text/x-java-source,text/typescript,text/plain';
const CODE_LANGUAGE_OPTIONS: Array<{ value: CodeLanguage; label: string; defaultName: string }> = [
  { value: 'java', label: 'Java', defaultName: 'Source.java' },
  { value: 'typescript', label: 'TypeScript', defaultName: 'Source.ts' },
];

function defaultCodeName(language: CodeLanguage): string {
  return language === 'typescript' ? 'Source.ts' : 'Source.java';
}

/** 新建图文的对话框和忙碌遮罩，整个应用只挂一份 */
export function CreateHost() {
  const { dialog, busy } = useCreate();
  if (dialog) return <CreateDialog mode={dialog} />;
  return busy ? <BusyOverlay /> : null;
}

/** 隐藏的文件选择框。「导入文件」按钮直接调它，不必先开对话框 */
export function useFilePicker() {
  const { fromFile } = useCreateArticle();
  return () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ACCEPT;
    input.onchange = () => void fromFile(input.files?.[0]);
    input.click();
  };
}

function CreateDialog({ mode }: { mode: CreateMode }) {
  const { busy, error, close, open, fail } = useCreate();
  const { fromText, fromFile, fromCode } = useCreateArticle();
  const pick = useFilePicker();
  const [text, setText] = useState('');
  const [over, setOver] = useState(false);
  const [code, setCode] = useState('');
  const [codeName, setCodeName] = useState('Source.java');
  const [language, setLanguage] = useState<CodeLanguage>('java');
  const [instruction, setInstruction] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const codeInputRef = useRef<HTMLTextAreaElement>(null);
  const length = text.trim().length;
  const ready = length >= MIN_LENGTH;
  const codeLength = code.trim().length;
  const codeReady = codeLength > 0;

  useEffect(() => {
    if (mode === 'paste') inputRef.current?.focus();
    if (mode === 'java') codeInputRef.current?.focus();
  }, [mode]);

  const submit = () => ready && !busy && void fromText(text);
  const submitCode = () => codeReady && !busy && void fromCode(
    code,
    codeName.trim() || defaultCodeName(language),
    language,
    instruction,
  );

  const chooseLanguage = (next: CodeLanguage) => {
    setLanguage(next);
    setCodeName((prev) => {
      const name = prev.trim();
      if (!name || name === 'Source.java' || name === 'Source.ts') {
        return next === 'typescript' ? 'Source.ts' : 'Source.java';
      }
      return prev;
    });
  };

  const loadCode = async (file: File | undefined) => {
    if (!file) return;
    try {
      const loaded = await readCodeFile(file);
      setCode(loaded.text);
      setCodeName(loaded.fileName);
      setLanguage(loaded.language);
    } catch (err) {
      fail(errorText(err));
    }
  };

  const pickCode = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = CODE_ACCEPT;
    input.onchange = () => void loadCode(input.files?.[0]);
    input.click();
  };

  return (
    <Dialog onClose={close} width={640} label="新建图文">
      <div className="create-head">
        <div>
          <h3>新建图文</h3>
          <p>导入一篇长文，AI 会先写一版卡片初稿，再交给你逐页精修。</p>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭" onClick={close} disabled={busy}>
          <Icon name="close" />
        </button>
      </div>

      {busy ? (
        <BusyBody />
      ) : (
        <>
          <div className="seg-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={mode === 'file'} onClick={() => open('file')}>
              <Icon name="upload" />
              导入文件
            </button>
            <button type="button" role="tab" aria-selected={mode === 'paste'} onClick={() => open('paste')}>
              <Icon name="doc" />
              粘贴正文
            </button>
            <button type="button" role="tab" aria-selected={mode === 'java'} onClick={() => open('java')}>
              <Icon name="code" />
              源码讲解
            </button>
          </div>

          {mode === 'java' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8 }} role="group" aria-label="源码语言">
                {CODE_LANGUAGE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`btn is-sm${language === option.value ? ' is-primary' : ''}`}
                    aria-pressed={language === option.value}
                    onClick={() => chooseLanguage(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 10, alignItems: 'stretch' }}>
                <button
                  type="button"
                  className={`dropzone${over ? ' is-over' : ''}`}
                  style={{ minHeight: 150, flex: '0 0 220px' }}
                  onClick={pickCode}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setOver(true);
                  }}
                  onDragLeave={() => setOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setOver(false);
                    void loadCode(e.dataTransfer.files[0]);
                  }}
                >
                  <span className="dropzone-icon">
                    <Icon name="upload" size={22} />
                  </span>
                  <strong>{codeName && code ? '更换 .java / .ts / .tsx 文件' : '拖入 .java / .ts / .tsx 文件'}</strong>
                  <span>
                    或 <u>点击选择文件</u>
                  </span>
                </button>
                <div className="paste" style={{ flex: 1, display: 'flex' }}>
                  <textarea
                    ref={codeInputRef}
                    className="paste-input"
                    style={{ minHeight: 150 }}
                    placeholder={language === 'typescript'
                      ? '或直接粘贴 TypeScript / TSX 源码，例如：\nexport class Runner {\n  async run(id: string) { ... }\n}'
                      : '或直接粘贴 Java 源码，例如：\npublic class OrderService {\n  @Transactional\n  public void create(Order order) { ... }\n}'}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitCode();
                    }}
                  />
                </div>
              </div>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'var(--text-2)' }}>
                <span>文件名（sourceRef.file 将使用它）</span>
                <input
                  value={codeName}
                  onChange={(e) => setCodeName(e.target.value)}
                  placeholder={language === 'typescript' ? 'runner.ts 或 App.tsx' : 'OrderService.java'}
                  style={{
                    height: 36, padding: '0 12px', border: '1px solid var(--line-strong)',
                    borderRadius: 8, background: 'var(--surface)', fontFamily: 'var(--font-mono)', fontSize: 13,
                  }}
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, color: 'var(--text-2)' }}>
                <span>创作要求（可选）</span>
                <textarea
                  className="paste-input"
                  style={{ minHeight: 66 }}
                  placeholder={language === 'typescript'
                    ? '例如：面向有基础的 TypeScript 开发者讲清楚 run 的调用链与状态失效机制，标出源码依据'
                    : '例如：面向有基础的 Java 开发者讲清楚事务自调用为什么会失效，标出源码依据'}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                />
              </label>
              <div className="paste-foot" style={{ border: '1px solid var(--line)', borderRadius: 10 }}>
                <span className={codeReady ? 'is-ok' : ''}>
                  {codeReady ? <Icon name="check" size={14} /> : null}
                  {codeLength} 字符{codeReady ? '' : `，请导入或粘贴 ${language === 'typescript' ? 'TypeScript' : 'Java'} 源码`}
                </span>
                <span>AST 解析符号大纲，按需读取源码</span>
              </div>
            </div>
          ) : mode === 'file' ? (
            <button
              type="button"
              className={`dropzone${over ? ' is-over' : ''}`}
              onClick={pick}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                void fromFile(e.dataTransfer.files[0]);
              }}
            >
              <span className="dropzone-icon">
                <Icon name="upload" size={22} />
              </span>
              <strong>把 Markdown 文件拖到这里</strong>
              <span>
                或 <u>点击选择文件</u>，支持 .md / .markdown / .txt
              </span>
            </button>
          ) : (
            <div className="paste">
              <textarea
                ref={inputRef}
                className="paste-input"
                placeholder={'# 文章标题\n\n把公众号、博客的 Markdown 正文粘贴到这里…'}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submit();
                }}
              />
              <div className="paste-foot">
                <span className={ready ? 'is-ok' : ''}>
                  {ready ? <Icon name="check" size={14} /> : null}
                  {length} 字{ready ? '' : `，至少 ${MIN_LENGTH} 字`}
                </span>
                <span>标题取自正文里的一级标题</span>
              </div>
            </div>
          )}

          <AgentModeToggle />
          {error ? (
            <div className="form-error" role="alert">
              <Icon name="warn" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="create-foot">
            <span>
              <Icon name="info" size={14} />
              {mode === 'java'
                ? '源码原样保存，AST 与行号引用均离线确定性生成'
                : '文中配图会由服务端转存，公众号防盗链不影响导出'}
            </span>
            {mode === 'paste' ? (
              <button type="button" className="btn is-primary" disabled={!ready} onClick={submit}>
                <Icon name="generate" />
                开始生成
                <kbd>⌘↵</kbd>
              </button>
            ) : mode === 'java' ? (
              <button type="button" className="btn is-primary" disabled={!codeReady} onClick={submitCode}>
                <Icon name="generate" />
                开始生成
                <kbd>⌘↵</kbd>
              </button>
            ) : null}
          </div>
        </>
      )}
    </Dialog>
  );
}

const STEPS = ['解析正文结构', '转存文中配图', '进入编辑台，AI 开始写初稿'];

function BusyBody() {
  return (
    <div className="create-busy">
      <span className="create-busy-icon">
        <Spinner size={22} />
      </span>
      <strong>正在准备你的稿子</strong>
      <span>配图较多时需要多等一会儿，完成后会自动跳转</span>
      <ol>
        {STEPS.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <i className="progress-bar" />
    </div>
  );
}

function BusyOverlay() {
  return (
    <div className="dlg-mask">
      <div className="dlg" style={{ width: 'min(440px, calc(100vw - 32px))' }}>
        <BusyBody />
      </div>
    </div>
  );
}
