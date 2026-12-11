/**
 * DevBrain 浏览器划词扩展 Popup 控制器（popup.ts）。
 * 提供近期收录任务状态轮询、剪贴板/手动快捷收录（飞书 Canvas 文档与 PDF 兜底）、
 * 以及服务端地址、访问口令、悬浮胶囊与默认待入库开关配置。
 */
import {
  DEFAULT_EXTENSION_SETTINGS,
  formatJobStatusLabel,
  formatShortHost,
  type ClipJobSummary,
  type ExtensionSettings,
} from './clip-logic.js';

const connBadge = document.getElementById('conn-badge') as HTMLDivElement;
const openWebBtn = document.getElementById('open-web-btn') as HTMLButtonElement;
const tabRecent = document.getElementById('tab-recent') as HTMLButtonElement;
const tabSettings = document.getElementById('tab-settings') as HTMLButtonElement;
const panelRecent = document.getElementById('panel-recent') as HTMLElement;
const panelSettings = document.getElementById('panel-settings') as HTMLElement;

const pasteClipBtn = document.getElementById('paste-clip-btn') as HTMLButtonElement;
const quickText = document.getElementById('quick-text') as HTMLTextAreaElement;
const quickSubmitBtn = document.getElementById('quick-submit-btn') as HTMLButtonElement;
const quickFeedback = document.getElementById('quick-feedback') as HTMLDivElement;
const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;
const jobsList = document.getElementById('jobs-list') as HTMLDivElement;

const settingsForm = document.getElementById('settings-form') as HTMLFormElement;
const inputServerUrl = document.getElementById('input-server-url') as HTMLInputElement;
const inputWebUrl = document.getElementById('input-web-url') as HTMLInputElement;
const inputToken = document.getElementById('input-token') as HTMLInputElement;
const inputCapsule = document.getElementById('input-capsule') as HTMLInputElement;
const inputAutoApprove = document.getElementById(
  'input-auto-approve',
) as HTMLInputElement;
const testConnBtn = document.getElementById('test-conn-btn') as HTMLButtonElement;
const settingsFeedback = document.getElementById(
  'settings-feedback',
) as HTMLDivElement;

let currentSettings: ExtensionSettings = { ...DEFAULT_EXTENSION_SETTINGS };
let pollTimer: number | null = null;

function setFeedback(
  el: HTMLDivElement,
  kind: 'ok' | 'err' | null,
  message = '',
): void {
  if (!kind || !message) {
    el.className = 'feedback hidden';
    el.textContent = '';
    return;
  }
  el.className = `feedback ${kind}`;
  el.textContent = message;
}

function setConnectionStatus(connected: boolean, detail?: string): void {
  if (connected) {
    connBadge.className = 'conn-badge conn-ok';
    connBadge.textContent = `● 已连接 · ${formatShortHost(currentSettings.serverUrl)}`;
  } else {
    connBadge.className = 'conn-badge conn-err';
    connBadge.textContent = detail ? `● 未连接（${detail}）` : '● 未连接服务端';
  }
}

function switchTab(tab: 'recent' | 'settings'): void {
  const isRecent = tab === 'recent';
  tabRecent.classList.toggle('active', isRecent);
  tabSettings.classList.toggle('active', !isRecent);
  panelRecent.classList.toggle('hidden', !isRecent);
  panelSettings.classList.toggle('hidden', isRecent);
}

function populateSettingsForm(settings: ExtensionSettings): void {
  currentSettings = settings;
  inputServerUrl.value = settings.serverUrl;
  inputWebUrl.value = settings.webUrl;
  inputToken.value = settings.accessToken;
  inputCapsule.checked = settings.capsuleEnabled;
  inputAutoApprove.checked = settings.autoApprove;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function renderJobs(jobs: ClipJobSummary[]): void {
  jobsList.innerHTML = '';
  if (jobs.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent =
      '暂无划词记录。在任意技术博客划选内容，或在飞书文档复制后按 Alt+Shift+D 即可自动成卡。';
    jobsList.appendChild(empty);
    return;
  }

  for (const job of jobs) {
    const card = document.createElement('div');
    card.className = 'job-card';

    const top = document.createElement('div');
    top.className = 'job-top';

    const badges = document.createElement('div');
    badges.className = 'job-badges';

    const statusPill = document.createElement('span');
    statusPill.className = `pill pill-${job.status}`;
    statusPill.textContent = formatJobStatusLabel(job.status);
    badges.appendChild(statusPill);

    if (job.category) {
      const catPill = document.createElement('span');
      catPill.className = 'pill pill-cat';
      catPill.textContent = job.category;
      badges.appendChild(catPill);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'job-time';
    timeEl.textContent = `${job.briefingDate.slice(5)} ${formatClock(job.createdAt)}`;

    top.appendChild(badges);
    top.appendChild(timeEl);
    card.appendChild(top);

    const titleEl = document.createElement('div');
    titleEl.className = 'job-title';
    titleEl.textContent = job.cardTitle || job.snippet;
    titleEl.title = job.cardTitle || job.snippet;
    card.appendChild(titleEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'job-meta';
    const host = formatShortHost(job.url);
    metaEl.textContent = job.pageTitle ? `${host} · ${job.pageTitle}` : host;
    card.appendChild(metaEl);

    if (job.errorMessage) {
      const errEl = document.createElement('div');
      errEl.className = 'job-err';
      errEl.textContent = job.errorMessage;
      card.appendChild(errEl);
    }

    jobsList.appendChild(card);
  }
}

async function refreshRecentClips(): Promise<void> {
  const resp = await chrome.runtime.sendMessage<{
    ok: boolean;
    connected: boolean;
    error?: string;
    jobs: ClipJobSummary[];
    settings: ExtensionSettings;
  }>({ type: 'FETCH_RECENT_CLIPS' });

  if (resp?.settings) {
    populateSettingsForm(resp.settings);
  }
  setConnectionStatus(Boolean(resp?.connected), resp?.error);
  const jobs = Array.isArray(resp?.jobs) ? resp.jobs : [];
  renderJobs(jobs);

  // 若仍有正在提炼中的任务，每 2 秒自动轻轮询刷新进度
  const hasActive = jobs.some(
    (j) => j.status === 'queued' || j.status === 'processing',
  );
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (hasActive) {
    pollTimer = window.setTimeout(() => {
      void refreshRecentClips();
    }, 2000);
  }
}

async function getActiveTabMeta(): Promise<{ url?: string; pageTitle?: string }> {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = tabs[0];
    return {
      url: active?.url,
      pageTitle: active?.title,
    };
  } catch {
    return {};
  }
}

tabRecent.addEventListener('click', () => switchTab('recent'));
tabSettings.addEventListener('click', () => switchTab('settings'));

openWebBtn.addEventListener('click', () => {
  void chrome.tabs.create({ url: currentSettings.webUrl });
});

refreshBtn.addEventListener('click', () => {
  void refreshRecentClips();
});

pasteClipBtn.addEventListener('click', () => {
  void (async () => {
    setFeedback(quickFeedback, null);
    try {
      const clipText = (await navigator.clipboard.readText()).trim();
      if (!clipText) {
        setFeedback(quickFeedback, 'err', '剪贴板为空，请先复制内容');
        return;
      }
      quickText.value = clipText;
      quickText.focus();
    } catch {
      setFeedback(
        quickFeedback,
        'err',
        '浏览器未授予自动读取剪贴板权限，请直接在文本框内 Cmd+V 粘贴',
      );
    }
  })();
});

quickSubmitBtn.addEventListener('click', () => {
  void (async () => {
    const text = quickText.value.trim();
    if (!text) {
      setFeedback(quickFeedback, 'err', '请先粘贴或读取要收录的文本');
      return;
    }
    quickSubmitBtn.disabled = true;
    setFeedback(quickFeedback, null);
    try {
      const meta = await getActiveTabMeta();
      const res = await chrome.runtime.sendMessage<{
        ok: boolean;
        deduplicated?: boolean;
        error?: string;
      }>({
        type: 'CLIP_TEXT',
        payload: {
          text,
          url: meta.url,
          pageTitle: meta.pageTitle,
        },
      });
      if (!res?.ok) {
        setFeedback(quickFeedback, 'err', res?.error || '发送失败');
      } else {
        quickText.value = '';
        setFeedback(
          quickFeedback,
          'ok',
          res.deduplicated
            ? '今日已收录过相同内容（已自动去重）'
            : '已送入后台提炼，稍后自动出现在今日简报',
        );
        await refreshRecentClips();
      }
    } finally {
      quickSubmitBtn.disabled = false;
    }
  })();
});

testConnBtn.addEventListener('click', () => {
  void (async () => {
    setFeedback(settingsFeedback, null);
    testConnBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage<{
        ok: boolean;
        serverUrl?: string;
        error?: string;
      }>({
        type: 'CHECK_HEALTH',
        settings: {
          serverUrl: inputServerUrl.value,
          accessToken: inputToken.value,
        },
      });
      if (res?.ok) {
        setFeedback(settingsFeedback, 'ok', `连接成功：${res.serverUrl}`);
        setConnectionStatus(true);
      } else {
        setFeedback(settingsFeedback, 'err', res?.error || '连接失败');
        setConnectionStatus(false, res?.error);
      }
    } finally {
      testConnBtn.disabled = false;
    }
  })();
});

settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void (async () => {
    setFeedback(settingsFeedback, null);
    const resp = await chrome.runtime.sendMessage<{
      ok: boolean;
      settings: ExtensionSettings;
    }>({
      type: 'SAVE_SETTINGS',
      settings: {
        serverUrl: inputServerUrl.value,
        webUrl: inputWebUrl.value,
        accessToken: inputToken.value,
        capsuleEnabled: inputCapsule.checked,
        autoApprove: inputAutoApprove.checked,
      },
    });
    if (resp?.ok) {
      populateSettingsForm(resp.settings);
      setFeedback(settingsFeedback, 'ok', '设置已保存');
      await refreshRecentClips();
    }
  })();
});

void refreshRecentClips();
