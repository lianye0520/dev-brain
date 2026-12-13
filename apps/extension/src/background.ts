/**
 * DevBrain 浏览器划词扩展 Manifest V3 Service Worker（background.ts）。
 * 负责：
 * 1. 注册右键菜单「存入 DevBrain」（支持普通选区与飞书 Canvas 页面兜底）；
 * 2. 响应全局快捷键（默认 Alt+Shift+D）与悬浮胶囊发来的划词消息；
 * 3. 在后台以跨源安全方式 POST /api/ingest/clip，避免 HTTPS 页面直连本地 HTTP 触发 Mixed Content 拦截；
 * 4. 向当前标签页回发轻量非侵入式 Toast，并短暂点亮扩展图标 Badge。
 */
import {
  buildAuthHeaders,
  buildClipRequestBody,
  DEFAULT_EXTENSION_SETTINGS,
  isCanvasRichTextHost,
  resolveExtensionSettings,
  type ClipJobSummary,
  type ClipPayload,
  type ExtensionSettings,
} from './clip-logic.js';

const CONTEXT_MENU_ID = 'devbrain-clip-selection';
const LOCAL_HISTORY_KEY = 'devbrain_local_clips';
const MAX_LOCAL_HISTORY = 25;

type RuntimeMessage =
  | { type: 'CLIP_TEXT'; payload: ClipPayload }
  | { type: 'GET_SETTINGS' }
  | { type: 'SAVE_SETTINGS'; settings: Partial<ExtensionSettings> }
  | { type: 'CHECK_HEALTH'; settings?: Partial<ExtensionSettings> }
  | { type: 'FETCH_RECENT_CLIPS' };

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: '存入 DevBrain（自动整理成卡）',
      contexts: ['selection', 'page'],
    });
  });
});

/** 从 chrome.storage.sync 读取当前扩展配置 */
async function loadSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.sync.get(null);
  return resolveExtensionSettings(stored);
}

/** 将最新一条提交记录缓存到 chrome.storage.local，断网或服务端刚重启时 Popup 仍可见历史 */
async function saveLocalHistoryItem(item: ClipJobSummary): Promise<void> {
  const data = await chrome.storage.local.get(LOCAL_HISTORY_KEY);
  const existing = Array.isArray(data[LOCAL_HISTORY_KEY])
    ? (data[LOCAL_HISTORY_KEY] as ClipJobSummary[])
    : [];
  const next = [
    item,
    ...existing.filter((x) => x.jobId !== item.jobId),
  ].slice(0, MAX_LOCAL_HISTORY);
  await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: next });
}

async function flashBadge(
  text: string,
  color: string,
  tabId?: number,
): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ color, tabId });
    await chrome.action.setBadgeText({ text, tabId });
    setTimeout(() => {
      void chrome.action.setBadgeText({ text: '', tabId });
    }, 2400);
  } catch {
    // 忽略标签页已关闭时的 badge 错误
  }
}

async function notifyTabToast(
  tabId: number | undefined,
  variant: 'success' | 'info' | 'error',
  message: string,
): Promise<void> {
  if (tabId === undefined) return;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'SHOW_TOAST',
      variant,
      message,
    });
  } catch {
    // 特殊页面（如 chrome:// 或内置 PDF）未注入 content script 时静默降级
  }
}

/** 统一执行 POST /api/ingest/clip 并返回结构化结果 */
async function submitClipToServer(
  payload: ClipPayload,
  tabId?: number,
): Promise<{
  ok: boolean;
  deduplicated?: boolean;
  jobId?: string;
  status?: string;
  cardTitle?: string | null;
  error?: string;
}> {
  const settings = await loadSettings();
  const body = buildClipRequestBody(payload, settings);

  if (!body.text) {
    const hint = isCanvasRichTextHost(payload.url)
      ? '未检测到 DOM 选区：飞书等画布文档请先 Cmd+C 复制，再按 Alt+Shift+D 或点击插件弹窗「从剪贴板收录」'
      : '请先划选要收录的内容';
    await notifyTabToast(tabId, 'info', hint);
    return { ok: false, error: hint };
  }

  try {
    const response = await fetch(`${settings.serverUrl}/api/ingest/clip`, {
      method: 'POST',
      headers: buildAuthHeaders(settings.accessToken),
      body: JSON.stringify(body),
    });

    const data = (await response.json().catch(() => ({}))) as {
      jobId?: string;
      status?: ClipJobSummary['status'];
      deduplicated?: boolean;
      briefingDate?: string;
      cardId?: string | null;
      cardTitle?: string | null;
      category?: string | null;
      error?: string;
      errorMessage?: string | null;
    };

    if (!response.ok) {
      const errMsg =
        data.error ||
        (response.status === 401
          ? '鉴权失败，请在插件设置中填写正确的访问口令'
          : `服务端返回 HTTP ${response.status}`);
      await flashBadge('!', '#d97706', tabId);
      await notifyTabToast(tabId, 'error', `收录失败：${errMsg}`);
      return { ok: false, error: errMsg };
    }

    const jobId = data.jobId ?? `local-${Date.now()}`;
    const snippet =
      body.text.length > 120 ? `${body.text.slice(0, 119)}…` : body.text;
    await saveLocalHistoryItem({
      jobId,
      status: data.status ?? 'queued',
      briefingDate: data.briefingDate ?? new Date().toISOString().slice(0, 10),
      pageTitle: body.pageTitle ?? null,
      url: body.url ?? null,
      snippet,
      autoApprove: body.autoApprove,
      cardId: data.cardId ?? null,
      cardTitle: data.cardTitle ?? null,
      category: data.category ?? null,
      errorMessage: data.errorMessage ?? null,
      createdAt: new Date().toISOString(),
      finishedAt: data.status === 'succeeded' ? new Date().toISOString() : null,
    });

    await flashBadge('✓', '#059669', tabId);
    const toastMsg = data.deduplicated
      ? '今天已收录过相同内容，已自动去重'
      : body.autoApprove
        ? '已送入 DevBrain，后台提炼后自动标为待入库'
        : '已送入 DevBrain，后台正在自动提炼成卡…';
    await notifyTabToast(tabId, 'success', toastMsg);

    return {
      ok: true,
      deduplicated: Boolean(data.deduplicated),
      jobId,
      status: data.status ?? 'queued',
      cardTitle: data.cardTitle ?? null,
    };
  } catch (error) {
    const errMsg =
      error instanceof Error && error.message
        ? `无法连接 DevBrain 服务（${settings.serverUrl}）：${error.message}`
        : `无法连接 DevBrain 服务（${settings.serverUrl}）`;
    await flashBadge('!', '#dc2626', tabId);
    await notifyTabToast(tabId, 'error', errMsg);
    return { ok: false, error: errMsg };
  }
}

/** 向当前活跃标签页请求选区文本（若为飞书等 Canvas 站点则尝试剪贴板兜底） */
async function requestSelectionFromTab(
  tabId: number,
  fallbackUrl?: string,
  fallbackTitle?: string,
): Promise<ClipPayload> {
  try {
    const resp = await chrome.tabs.sendMessage<{
      text?: string;
      url?: string;
      pageTitle?: string;
    }>(tabId, { type: 'GET_SELECTION_OR_CLIPBOARD' });
    return {
      text: resp?.text ?? '',
      url: resp?.url || fallbackUrl,
      pageTitle: resp?.pageTitle || fallbackTitle,
    };
  } catch {
    return {
      text: '',
      url: fallbackUrl,
      pageTitle: fallbackTitle,
    };
  }
}

/** 优先在当前标签页弹出带预览的二次确认浮窗；若页面无法注入 content script 再回退直发 */
async function promptConfirmOrSubmit(
  payload: ClipPayload,
  tabId?: number,
): Promise<void> {
  const cleaned = (payload.text ?? '').trim();
  if (!cleaned) {
    await submitClipToServer(payload, tabId);
    return;
  }
  if (tabId !== undefined) {
    try {
      const resp = await chrome.tabs.sendMessage<{ ok?: boolean }>(tabId, {
        type: 'OPEN_CONFIRM_CLIP',
        payload: {
          text: cleaned,
          url: payload.url,
          pageTitle: payload.pageTitle,
        },
      });
      if (resp?.ok) {
        return;
      }
    } catch {
      // 特殊页面（如内置 PDF 预览器）无 content script 时安全降级直发
    }
  }
  await submitClipToServer(payload, tabId);
}

// 右键菜单触发（普通网页直接取 info.selectionText，飞书 Canvas 兜底询问 content script，均先弹二次确认预览）
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  const tabId = tab?.id;
  const directText = (info.selectionText ?? '').trim();

  void (async () => {
    if (directText) {
      await promptConfirmOrSubmit(
        {
          text: directText,
          url: info.pageUrl || tab?.url,
          pageTitle: tab?.title,
        },
        tabId,
      );
      return;
    }

    if (tabId !== undefined) {
      const payload = await requestSelectionFromTab(
        tabId,
        info.pageUrl || tab?.url,
        tab?.title,
      );
      await promptConfirmOrSubmit(payload, tabId);
    }
  })();
});

// 快捷键触发（默认 Alt+Shift+D，先弹出预览确认防手滑）
chrome.commands.onCommand.addListener((command) => {
  if (command !== 'clip-selection') return;
  void (async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs[0];
    if (!activeTab?.id) return;
    const payload = await requestSelectionFromTab(
      activeTab.id,
      activeTab.url,
      activeTab.title,
    );
    await promptConfirmOrSubmit(payload, activeTab.id);
  })();
});

// 响应 content script 与 popup 发来的消息
chrome.runtime.onMessage.addListener((rawMsg, sender, sendResponse) => {
  const msg = rawMsg as RuntimeMessage | undefined;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'CLIP_TEXT') {
    void submitClipToServer(msg.payload, sender.tab?.id).then(sendResponse);
    return true;
  }

  if (msg.type === 'GET_SETTINGS') {
    void loadSettings().then((settings) => sendResponse({ ok: true, settings }));
    return true;
  }

  if (msg.type === 'SAVE_SETTINGS') {
    void (async () => {
      const current = await loadSettings();
      const merged = resolveExtensionSettings({
        ...current,
        ...msg.settings,
      });
      await chrome.storage.sync.set(merged as unknown as Record<string, unknown>);
      sendResponse({ ok: true, settings: merged });
    })();
    return true;
  }

  if (msg.type === 'CHECK_HEALTH') {
    void (async () => {
      const base = await loadSettings();
      const target = msg.settings
        ? resolveExtensionSettings({ ...base, ...msg.settings })
        : base;
      try {
        const healthRes = await fetch(`${target.serverUrl}/api/health`);
        if (!healthRes.ok) {
          sendResponse({
            ok: false,
            error: `健康检查失败 (HTTP ${healthRes.status})`,
          });
          return;
        }
        // 同时用带鉴权头的轻量只读接口验证口令是否正确
        const clipsRes = await fetch(
          `${target.serverUrl}/api/ingest/clips?limit=1`,
          { headers: buildAuthHeaders(target.accessToken) },
        );
        if (clipsRes.status === 401) {
          sendResponse({
            ok: false,
            error: '服务已连通，但访问口令（WEB_ACCESS_TOKEN）校验失败',
          });
          return;
        }
        sendResponse({ ok: true, serverUrl: target.serverUrl });
      } catch (error) {
        sendResponse({
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : `无法连接到 ${target.serverUrl}`,
        });
      }
    })();
    return true;
  }

  if (msg.type === 'FETCH_RECENT_CLIPS') {
    void (async () => {
      const settings = await loadSettings();
      const localData = await chrome.storage.local.get(LOCAL_HISTORY_KEY);
      const localJobs = Array.isArray(localData[LOCAL_HISTORY_KEY])
        ? (localData[LOCAL_HISTORY_KEY] as ClipJobSummary[])
        : [];
      try {
        const res = await fetch(`${settings.serverUrl}/api/ingest/clips?limit=20`, {
          headers: buildAuthHeaders(settings.accessToken),
        });
        if (!res.ok) {
          sendResponse({
            ok: false,
            connected: false,
            error: `HTTP ${res.status}`,
            jobs: localJobs,
            settings,
          });
          return;
        }
        const json = (await res.json()) as { jobs?: ClipJobSummary[] };
        const serverJobs = Array.isArray(json.jobs) ? json.jobs : [];
        // 合并服务端实时状态与本地缓存（服务端为主）
        const byId = new Map<string, ClipJobSummary>();
        for (const item of serverJobs) {
          byId.set(item.jobId, item);
        }
        for (const item of localJobs) {
          if (!byId.has(item.jobId)) {
            byId.set(item.jobId, item);
          }
        }
        const merged = [...byId.values()]
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, MAX_LOCAL_HISTORY);
        await chrome.storage.local.set({ [LOCAL_HISTORY_KEY]: merged });
        sendResponse({
          ok: true,
          connected: true,
          jobs: merged,
          settings,
        });
      } catch {
        sendResponse({
          ok: false,
          connected: false,
          jobs: localJobs,
          settings: settings ?? DEFAULT_EXTENSION_SETTINGS,
        });
      }
    })();
    return true;
  }
});
