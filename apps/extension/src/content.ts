/**
 * DevBrain 浏览器划词扩展 Content Script（content.ts）。
 * 刻意不引入任何 ES Module import/export，确保编译后的 dist/content.js 可直接以 MV3 classic content script 注入任意网页。
 * 核心能力：
 * 1. 普通网页划词松手后，在选区附近弹出 Shadow DOM 隔离的轻量「存入 DevBrain」悬浮胶囊；
 * 2. 点击悬浮胶囊（或右键菜单 / Alt+Shift+D 触发）后弹出带原文预览与字数统计的二次确认浮窗，
 *    允许一眼核对或微调划词文本再点「确认收录」（或 Cmd/Ctrl+Enter），彻底防止手滑误发；
 * 3. 监听 background.ts 的 GET_SELECTION_OR_CLIPBOARD 与 OPEN_CONFIRM_CLIP 请求，支持飞书等 Canvas 富文本剪贴板兜底；
 * 4. 在页面右下角渲染非侵入式轻量 Toast 反馈发送与成卡排队状态。
 */
(() => {
  const MIN_SELECTION_LENGTH = 12;
  const CAPSULE_HOST_ID = '__devbrain_clip_capsule_host__';
  const CONFIRM_HOST_ID = '__devbrain_clip_confirm_host__';
  const TOAST_HOST_ID = '__devbrain_clip_toast_host__';

  let capsuleEnabled = true;
  let selectionTimer: number | null = null;
  let toastTimer: number | null = null;
  let currentSelectionText = '';
  let lastSelectionRect: DOMRect | null = null;
  let confirmOpen = false;
  let confirmMeta: { url: string; pageTitle: string } = {
    url: window.location.href,
    pageTitle: document.title,
  };

  // 初始化读取悬浮胶囊开关，并监听设置热更新
  try {
    void chrome.storage.sync.get(['capsuleEnabled']).then((res) => {
      if (typeof res.capsuleEnabled === 'boolean') {
        capsuleEnabled = res.capsuleEnabled;
      }
    });
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'sync' && changes.capsuleEnabled) {
        capsuleEnabled = Boolean(changes.capsuleEnabled.newValue);
        if (!capsuleEnabled) {
          hideCapsule();
        }
      }
    });
  } catch {
    // 忽略受限沙箱环境中的 storage 访问异常
  }

  function isEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    const tag = target.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }

  function isInsideExtensionUi(target: EventTarget | null): boolean {
    if (!(target instanceof Node)) return false;
    const capsuleHost = document.getElementById(CAPSULE_HOST_ID);
    if (capsuleHost && (target === capsuleHost || capsuleHost.contains(target))) {
      return true;
    }
    const confirmHost = document.getElementById(CONFIRM_HOST_ID);
    if (confirmHost && (target === confirmHost || confirmHost.contains(target))) {
      return true;
    }
    return false;
  }

  function ensureCapsuleHost(): {
    host: HTMLDivElement;
    button: HTMLButtonElement;
  } {
    let host = document.getElementById(CAPSULE_HOST_ID) as HTMLDivElement | null;
    if (host && host.shadowRoot) {
      const existingBtn = host.shadowRoot.querySelector('button');
      if (existingBtn) {
        return { host, button: existingBtn };
      }
    }

    host = document.createElement('div');
    host.id = CAPSULE_HOST_ID;
    host.style.position = 'fixed';
    host.style.zIndex = '2147483646';
    host.style.display = 'none';
    host.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .db-capsule {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 11px;
        border: 1px solid rgba(16, 185, 129, 0.35);
        border-radius: 999px;
        background: #18181b;
        color: #fafafa;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.2;
        letter-spacing: 0.01em;
        cursor: pointer;
        box-shadow: 0 8px 24px -6px rgba(9, 9, 11, 0.42), 0 2px 6px rgba(9, 9, 11, 0.22);
        transition: transform 120ms ease, background-color 120ms ease, border-color 120ms ease;
        user-select: none;
      }
      .db-capsule:hover {
        background: #09090b;
        border-color: rgba(16, 185, 129, 0.7);
        transform: translateY(-1px);
      }
      .db-capsule:active {
        transform: translateY(0);
      }
      .db-dot {
        width: 7px;
        height: 7px;
        border-radius: 999px;
        background: #10b981;
        box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.22);
        flex-shrink: 0;
      }
    `;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'db-capsule';
    button.title = '预览并确认存入 DevBrain（快捷键 Alt+Shift+D）';

    const dot = document.createElement('span');
    dot.className = 'db-dot';
    const label = document.createElement('span');
    label.textContent = '存入 DevBrain';

    button.appendChild(dot);
    button.appendChild(label);

    // mousedown 阻止默认行为，避免点击胶囊前清空当前网页选区
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const text = currentSelectionText.trim();
      const anchor = lastSelectionRect;
      hideCapsule();
      if (!text) return;
      openConfirmDialog(
        {
          text,
          url: window.location.href,
          pageTitle: document.title,
        },
        anchor,
      );
    });

    shadow.appendChild(style);
    shadow.appendChild(button);
    document.documentElement.appendChild(host);
    return { host, button };
  }

  function ensureConfirmHost(): {
    host: HTMLDivElement;
    textarea: HTMLTextAreaElement;
    countEl: HTMLSpanElement;
    sourceEl: HTMLDivElement;
    confirmBtn: HTMLButtonElement;
  } {
    let host = document.getElementById(CONFIRM_HOST_ID) as HTMLDivElement | null;
    if (host && host.shadowRoot) {
      const textarea = host.shadowRoot.querySelector('textarea')!;
      const countEl = host.shadowRoot.querySelector('.db-count') as HTMLSpanElement;
      const sourceEl = host.shadowRoot.querySelector('.db-source') as HTMLDivElement;
      const confirmBtn = host.shadowRoot.querySelector('.db-confirm-btn') as HTMLButtonElement;
      return { host, textarea, countEl, sourceEl, confirmBtn };
    }

    host = document.createElement('div');
    host.id = CONFIRM_HOST_ID;
    host.style.position = 'fixed';
    host.style.zIndex = '2147483647';
    host.style.display = 'none';
    host.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; }
      .db-card {
        width: 348px;
        max-width: calc(100vw - 24px);
        background: #ffffff;
        color: #18181b;
        border: 1px solid #d4d4d8;
        border-radius: 12px;
        box-shadow: 0 18px 42px -10px rgba(9, 9, 11, 0.28), 0 4px 12px rgba(9, 9, 11, 0.1);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
        overflow: hidden;
      }
      .db-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        background: #fafafa;
        border-bottom: 1px solid #e4e4e7;
      }
      .db-title-wrap {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      .db-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #059669;
      }
      .db-title {
        font-size: 12.5px;
        font-weight: 600;
        color: #09090b;
      }
      .db-count {
        font-size: 11px;
        color: #71717a;
        background: #f4f4f5;
        padding: 1px 6px;
        border-radius: 999px;
      }
      .db-close {
        border: none;
        background: transparent;
        color: #71717a;
        font-size: 16px;
        line-height: 1;
        padding: 2px 5px;
        border-radius: 6px;
        cursor: pointer;
      }
      .db-close:hover {
        background: #e4e4e7;
        color: #18181b;
      }
      .db-body {
        padding: 10px 12px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .db-source {
        font-size: 11px;
        color: #71717a;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .db-textarea {
        width: 100%;
        min-height: 92px;
        max-height: 220px;
        resize: vertical;
        border: 1px solid #d4d4d8;
        border-radius: 8px;
        padding: 8px 9px;
        font-size: 12.5px;
        line-height: 1.5;
        font-family: inherit;
        color: #18181b;
        background: #ffffff;
        outline: none;
      }
      .db-textarea:focus {
        border-color: #047857;
        box-shadow: 0 0 0 2px rgba(4, 120, 87, 0.14);
      }
      .db-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 12px 10px;
        background: #fafafa;
        border-top: 1px solid #f4f4f5;
      }
      .db-hint {
        font-size: 10.5px;
        color: #a1a1aa;
      }
      .db-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .db-cancel-btn,
      .db-confirm-btn {
        border-radius: 7px;
        font-size: 12px;
        font-weight: 500;
        padding: 5px 11px;
        cursor: pointer;
        transition: background-color 120ms ease;
      }
      .db-cancel-btn {
        border: 1px solid #d4d4d8;
        background: #ffffff;
        color: #3f3f46;
      }
      .db-cancel-btn:hover {
        background: #f4f4f5;
      }
      .db-confirm-btn {
        border: 1px solid #047857;
        background: #047857;
        color: #ffffff;
      }
      .db-confirm-btn:hover {
        background: #065f46;
      }
      .db-confirm-btn:disabled {
        opacity: 0.6;
        cursor: wait;
      }
    `;

    const card = document.createElement('div');
    card.className = 'db-card';

    const head = document.createElement('div');
    head.className = 'db-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'db-title-wrap';
    const dot = document.createElement('span');
    dot.className = 'db-dot';
    const title = document.createElement('span');
    title.className = 'db-title';
    title.textContent = '确认存入 DevBrain';
    const countEl = document.createElement('span');
    countEl.className = 'db-count';
    titleWrap.appendChild(dot);
    titleWrap.appendChild(title);
    titleWrap.appendChild(countEl);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'db-close';
    closeBtn.textContent = '×';
    closeBtn.title = '取消 (Esc)';
    closeBtn.addEventListener('click', () => closeConfirmDialog());

    head.appendChild(titleWrap);
    head.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'db-body';
    const sourceEl = document.createElement('div');
    sourceEl.className = 'db-source';
    const textarea = document.createElement('textarea');
    textarea.className = 'db-textarea';
    textarea.placeholder = '确认或微调要收录的文本内容…';
    body.appendChild(sourceEl);
    body.appendChild(textarea);

    const foot = document.createElement('div');
    foot.className = 'db-foot';
    const hint = document.createElement('span');
    hint.className = 'db-hint';
    hint.textContent = '⌘/Ctrl + Enter 确认 · Esc 取消';

    const actions = document.createElement('div');
    actions.className = 'db-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'db-cancel-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => closeConfirmDialog());

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'db-confirm-btn';
    confirmBtn.textContent = '确认收录';

    const submitConfirmed = () => {
      const text = textarea.value.trim();
      if (!text) {
        closeConfirmDialog();
        return;
      }
      confirmBtn.disabled = true;
      confirmBtn.textContent = '发送中…';
      void chrome.runtime
        .sendMessage({
          type: 'CLIP_TEXT',
          payload: {
            text,
            url: confirmMeta.url,
            pageTitle: confirmMeta.pageTitle,
          },
        })
        .finally(() => {
          confirmBtn.disabled = false;
          confirmBtn.textContent = '确认收录';
          closeConfirmDialog();
        });
    };

    confirmBtn.addEventListener('click', submitConfirmed);
    textarea.addEventListener('input', () => {
      const len = textarea.value.trim().length;
      countEl.textContent = `共 ${len} 字`;
      confirmBtn.disabled = len === 0;
    });
    textarea.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        submitConfirmed();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        closeConfirmDialog();
      }
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    foot.appendChild(hint);
    foot.appendChild(actions);

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(foot);
    shadow.appendChild(style);
    shadow.appendChild(card);
    document.documentElement.appendChild(host);

    return { host, textarea, countEl, sourceEl, confirmBtn };
  }

  function openConfirmDialog(
    payload: { text: string; url?: string; pageTitle?: string },
    anchorRect: DOMRect | null,
  ): void {
    const { host, textarea, countEl, sourceEl, confirmBtn } = ensureConfirmHost();
    const cleaned = payload.text.trim();
    if (!cleaned) return;

    confirmMeta = {
      url: payload.url || window.location.href,
      pageTitle: payload.pageTitle || document.title,
    };

    textarea.value = cleaned;
    countEl.textContent = `共 ${cleaned.length} 字`;
    sourceEl.textContent = `来源：${confirmMeta.pageTitle || confirmMeta.url}`;
    confirmBtn.disabled = false;
    confirmBtn.textContent = '确认收录';

    const dialogW = Math.min(348, window.innerWidth - 24);
    const dialogH = 230;
    const margin = 12;

    if (anchorRect) {
      let left = anchorRect.left + anchorRect.width / 2 - dialogW / 2;
      left = Math.max(margin, Math.min(window.innerWidth - dialogW - margin, left));
      let top = anchorRect.bottom + 10;
      if (top + dialogH > window.innerHeight - margin) {
        top = Math.max(margin, anchorRect.top - dialogH - 10);
      }
      host.style.left = `${Math.round(left)}px`;
      host.style.top = `${Math.round(top)}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
    } else {
      host.style.left = 'auto';
      host.style.top = '20px';
      host.style.right = '20px';
      host.style.bottom = 'auto';
    }

    host.style.display = 'block';
    confirmOpen = true;
    requestAnimationFrame(() => {
      textarea.focus();
      textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    });
  }

  function closeConfirmDialog(): void {
    const host = document.getElementById(CONFIRM_HOST_ID);
    if (host) {
      host.style.display = 'none';
    }
    confirmOpen = false;
  }

  function hideCapsule(): void {
    const host = document.getElementById(CAPSULE_HOST_ID);
    if (host) {
      host.style.display = 'none';
    }
    currentSelectionText = '';
    lastSelectionRect = null;
  }

  function showCapsuleAtRect(rect: DOMRect, text: string): void {
    const { host } = ensureCapsuleHost();
    currentSelectionText = text;
    lastSelectionRect = rect;

    const capsuleWidth = 128;
    const capsuleHeight = 32;
    const margin = 10;

    let left = rect.left + rect.width / 2 - capsuleWidth / 2;
    left = Math.max(
      margin,
      Math.min(window.innerWidth - capsuleWidth - margin, left),
    );

    let top = rect.top - capsuleHeight - 8;
    if (top < margin) {
      top = Math.min(window.innerHeight - capsuleHeight - margin, rect.bottom + 8);
    }

    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
    host.style.display = 'block';
  }

  function showToast(
    variant: 'success' | 'info' | 'error',
    message: string,
  ): void {
    let host = document.getElementById(TOAST_HOST_ID) as HTMLDivElement | null;
    if (!host) {
      host = document.createElement('div');
      host.id = TOAST_HOST_ID;
      host.style.position = 'fixed';
      host.style.right = '20px';
      host.style.bottom = '20px';
      host.style.zIndex = '2147483647';
      host.style.pointerEvents = 'none';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        .db-toast {
          display: flex;
          align-items: center;
          gap: 8px;
          max-width: 340px;
          padding: 10px 14px;
          border-radius: 12px;
          background: #18181b;
          color: #fafafa;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
          font-size: 12.5px;
          line-height: 1.45;
          border: 1px solid rgba(255, 255, 255, 0.12);
          box-shadow: 0 12px 30px -8px rgba(9, 9, 11, 0.45);
          opacity: 0;
          transform: translateY(6px);
          transition: opacity 160ms ease, transform 160ms ease;
        }
        .db-toast.visible {
          opacity: 1;
          transform: translateY(0);
        }
        .db-toast-dot {
          width: 8px;
          height: 8px;
          border-radius: 999px;
          flex-shrink: 0;
        }
        .db-toast[data-variant="success"] .db-toast-dot { background: #10b981; }
        .db-toast[data-variant="info"] .db-toast-dot { background: #a1a1aa; }
        .db-toast[data-variant="error"] .db-toast-dot { background: #f59e0b; }
      `;
      const box = document.createElement('div');
      box.className = 'db-toast';
      const dot = document.createElement('span');
      dot.className = 'db-toast-dot';
      const textEl = document.createElement('span');
      textEl.className = 'db-toast-text';
      box.appendChild(dot);
      box.appendChild(textEl);
      shadow.appendChild(style);
      shadow.appendChild(box);
      document.documentElement.appendChild(host);
    }

    const box = host.shadowRoot?.querySelector('.db-toast') as HTMLDivElement | null;
    const textEl = host.shadowRoot?.querySelector('.db-toast-text') as HTMLSpanElement | null;
    if (!box || !textEl) return;

    box.dataset.variant = variant;
    textEl.textContent = message;
    requestAnimationFrame(() => {
      box.classList.add('visible');
    });

    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
    }
    const duration = variant === 'error' ? 3800 : 2400;
    toastTimer = window.setTimeout(() => {
      box.classList.remove('visible');
    }, duration);
  }

  function evaluateSelection(): void {
    if (!capsuleEnabled || confirmOpen) {
      hideCapsule();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      hideCapsule();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < MIN_SELECTION_LENGTH) {
      hideCapsule();
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideCapsule();
      return;
    }
    showCapsuleAtRect(rect, text);
  }

  document.addEventListener('mouseup', (event) => {
    if (isInsideExtensionUi(event.target)) {
      return;
    }
    if (isEditableElement(event.target)) {
      hideCapsule();
      return;
    }
    if (selectionTimer !== null) {
      window.clearTimeout(selectionTimer);
    }
    selectionTimer = window.setTimeout(evaluateSelection, 140);
  });

  document.addEventListener('mousedown', (event) => {
    if (isInsideExtensionUi(event.target)) {
      return;
    }
    hideCapsule();
    if (confirmOpen) {
      closeConfirmDialog();
    }
  });

  document.addEventListener('scroll', () => hideCapsule(), { passive: true });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideCapsule();
      closeConfirmDialog();
    }
  });

  // 响应来自 Service Worker 的选区读取（含飞书 Canvas 剪贴板兜底）、二次确认弹窗与 Toast 指令
  chrome.runtime.onMessage.addListener((rawMsg, _sender, sendResponse) => {
    const msg = rawMsg as
      | { type: 'GET_SELECTION_OR_CLIPBOARD' }
      | {
          type: 'OPEN_CONFIRM_CLIP';
          payload: { text: string; url?: string; pageTitle?: string };
        }
      | {
          type: 'SHOW_TOAST';
          variant: 'success' | 'info' | 'error';
          message: string;
        }
      | undefined;
    if (!msg) return;

    if (msg.type === 'SHOW_TOAST') {
      showToast(msg.variant, msg.message);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'OPEN_CONFIRM_CLIP') {
      hideCapsule();
      const sel = window.getSelection();
      const rect =
        sel && sel.rangeCount > 0 && !sel.isCollapsed
          ? sel.getRangeAt(0).getBoundingClientRect()
          : null;
      openConfirmDialog(msg.payload, rect);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'GET_SELECTION_OR_CLIPBOARD') {
      void (async () => {
        let text = window.getSelection()?.toString().trim() ?? '';
        // 飞书文档等 Canvas 富文本编辑器在 DOM 中无原生选区，尝试先触发一次复制或直接读取剪贴板
        if (!text) {
          try {
            document.execCommand('copy');
          } catch {
            // 忽略不允许 execCommand 的场景
          }
          try {
            if (navigator.clipboard && navigator.clipboard.readText) {
              const clipText = (await navigator.clipboard.readText()).trim();
              if (clipText) {
                text = clipText;
              }
            }
          } catch {
            // 若页面未聚焦或浏览器限制剪贴板读取，由 background 给出清晰引导提示
          }
        }
        sendResponse({
          text,
          url: window.location.href,
          pageTitle: document.title,
        });
      })();
      return true;
    }
  });
})();
