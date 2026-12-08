/**
 * Web 访问口令与服务端连接门禁组件（AuthGate）。
 * 当服务端启用了 WEB_ACCESS_TOKEN 并返回 401 时展示：
 * 支持填写可选的远程 Server URL（适配日后迁上云服务器后从手机端接入）以及访问口令，
 * 校验通过后才持久化到 localStorage 并解锁工作台。
 */
import { useState, type FormEvent } from 'react';
import { Brain, LockKey, Warning } from '@phosphor-icons/react';
import {
  DevBrainApiClient,
  ApiError,
} from '../lib/api-client.js';
import {
  saveConnectionConfig,
  type ConnectionConfig,
} from '../lib/connection.js';

interface AuthGateProps {
  initialConnection: ConnectionConfig;
  onUnlocked: (nextConfig: ConnectionConfig) => void;
}

export function AuthGate({ initialConnection, onUnlocked }: AuthGateProps) {
  const [serverUrl, setServerUrl] = useState(initialConnection.serverUrl);
  const [accessToken, setAccessToken] = useState(initialConnection.accessToken);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);

    const candidate: ConnectionConfig = {
      serverUrl: serverUrl.trim(),
      accessToken: accessToken.trim(),
    };

    try {
      // 使用临时客户端探测 /api/settings，确认口令与服务地址真实有效后再落盘
      const probeClient = new DevBrainApiClient(() => candidate);
      await probeClient.getSettings();
      const saved = saveConnectionConfig(candidate);
      onUnlocked(saved);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setErrorMsg('访问口令不正确，请核对 WEB_ACCESS_TOKEN 后重试。');
      } else {
        setErrorMsg(
          err instanceof Error
            ? `无法连接服务端：${err.message}`
            : '连接服务端失败，请检查地址与网络状态。',
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-[100dvh] bg-zinc-50 flex items-center justify-center p-4">
      <div className="animate-modal-in w-full max-w-md bg-white border border-zinc-200/85 rounded-xl shadow-[0_12px_32px_-8px_rgba(9,9,11,0.08)] p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-lg bg-emerald-700 text-white flex items-center justify-center shrink-0 shadow-xs">
            <Brain size={22} weight="duotone" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-950">
            解锁 DevBrain
          </h1>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="auth-server-url"
              className="block text-sm font-medium text-zinc-700 mb-1.5"
            >
              服务端地址（可选）
            </label>
            <input
              id="auth-server-url"
              type="url"
              value={serverUrl}
              onChange={(e) => setServerUrl(e.target.value)}
              placeholder="留空默认连接当前同源 /api"
              className="w-full rounded-lg border border-zinc-200/90 bg-white px-3 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-700/15"
            />
          </div>

          <div>
            <label
              htmlFor="auth-token"
              className="block text-sm font-medium text-zinc-700 mb-1.5"
            >
              访问口令（WEB_ACCESS_TOKEN）
            </label>
            <div className="relative">
              <input
                id="auth-token"
                type="password"
                value={accessToken}
                onChange={(e) => setAccessToken(e.target.value)}
                placeholder="请输入服务端配置的访问口令"
                autoFocus
                className="w-full rounded-lg border border-zinc-200/90 bg-white pl-3 pr-9 py-2 text-sm text-zinc-950 placeholder:text-zinc-400 focus:border-emerald-700 focus:outline-none focus:ring-2 focus:ring-emerald-700/15"
              />
              <LockKey
                size={16}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400"
              />
            </div>
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2 rounded-lg border border-rose-200/80 bg-rose-50/80 px-3 py-2.5 text-xs text-rose-700">
              <Warning size={16} className="shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-medium text-white shadow-xs hover:bg-emerald-800 active:scale-[0.98] transition disabled:opacity-60 cursor-pointer"
          >
            {submitting ? '正在验证连接...' : '验证并进入工作台'}
          </button>
        </form>
      </div>
    </div>
  );
}
