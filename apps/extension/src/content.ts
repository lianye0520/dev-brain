/**
 * DevBrain 浏览器划词扩展 Content Script（content.ts）。
 * 刻意不引入任何 ES Module import/export，确保编译后的 dist/content.js 可直接以 MV3 classic content script 注入任意网页。
 * 核心能力：
 * 1. 普通网页划词松手后，在选区附近弹出 Shadow DOM 隔离的轻量「存入 DevBrain」悬浮胶囊，点击即静默发送不打断阅读；
 * 2. 监听 background.ts 的 GET_SELECTION_OR_CLIPBOARD 请求：优先读取 DOM 选区，若在飞书文档等 Canvas 富文本中 DOM 选区为空，自动回退读取剪贴板文本；
 * 3. 在页面右下角渲染非侵入式轻量 Toast 反馈发送与成卡排队状态。
 */
(() => {
  const MIN_SELECTION_LENGTH = 12;
  const CAPSULE_HOST_ID = '__devbrain_clip_capsule_host__';
  const TOAST_HOST_ID = '__devbrain_clip_toast_host__';

  let capsuleEnabled = true;
  let selectionTimer: number | null = null;
  let toastTimer: number | null = null;
  let currentSelectionText = '';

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
      .db-capsule:disabled {
        opacity: 0.7;
        cursor: wait;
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
    button.title = '一键存入 DevBrain 后台提炼成卡（快捷键 Alt+Shift+D）';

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
      if (!text) {
        hideCapsule();
        return;
      }
      button.disabled = true;
      label.textContent = '发送中…';
      void chrome.runtime
        .sendMessage({
          type: 'CLIP_TEXT',
          payload: {
            text,
            url: window.location.href,
            pageTitle: document.title,
          },
        })
        .finally(() => {
          button.disabled = false;
          label.textContent = '存入 DevBrain';
          hideCapsule();
        });
    });

    shadow.appendChild(style);
    shadow.appendChild(button);
    document.documentElement.appendChild(host);
    return { host, button };
  }

  function hideCapsule(): void {
    const host = document.getElementById(CAPSULE_HOST_ID);
    if (host) {
      host.style.display = 'none';
    }
    currentSelectionText = '';
  }

  function showCapsuleAtRect(rect: DOMRect, text: string): void {
    const { host } = ensureCapsuleHost();
    currentSelectionText = text;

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
    if (!capsuleEnabled) {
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
    const host = document.getElementById(CAPSULE_HOST_ID);
    if (host && (event.target === host || host.contains(event.target as Node))) {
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
    const host = document.getElementById(CAPSULE_HOST_ID);
    if (host && (event.target === host || host.contains(event.target as Node))) {
      return;
    }
    hideCapsule();
  });

  document.addEventListener('scroll', () => hideCapsule(), { passive: true });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideCapsule();
    }
  });

  // 响应来自 Service Worker 的选区读取（含飞书 Canvas 剪贴板兜底）与 Toast 指令
  chrome.runtime.onMessage.addListener((rawMsg, _sender, sendResponse) => {
    const msg = rawMsg as
      | { type: 'GET_SELECTION_OR_CLIPBOARD' }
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
