/**
 * 双端响应式应用外壳（AppShell）。
 * - 桌面端（md 及以上）：左侧固定 240px 导航栏 + 右侧工作区 + 采集器在线状态卡；
 * - 移动端（< md，如手机 PWA 睡前审阅）：顶部紧凑状态栏 + 底部安全区固定四标签切换栏；
 * - 全局 Toast 横幅用于展示编译完成、保存成功或报错反馈。
 */
import type { ReactNode } from 'react';
import {
  BookOpenText,
  Brain,
  CheckCircle,
  LockKey,
  Newspaper,
  PlusCircle,
  Pulse,
  Sliders,
  Warning,
  X,
} from '@phosphor-icons/react';
import type { CollectorStatus } from '@devbrain/shared';

export type AppTab = 'briefing' | 'capture' | 'wiki' | 'runs';

export interface ToastNotice {
  type: 'success' | 'error';
  message: string;
}

interface AppShellProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  collectorStatus: CollectorStatus | null;
  hasCustomServer: boolean;
  onOpenAuth: () => void;
  toast: ToastNotice | null;
  onDismissToast: () => void;
  children: ReactNode;
}

const NAV_ITEMS: Array<{
  id: AppTab;
  label: string;
  shortLabel: string;
  icon: typeof Newspaper;
}> = [
  { id: 'briefing', label: '今日简报', shortLabel: '简报', icon: Newspaper },
  { id: 'capture', label: '快捷投喂', shortLabel: '投喂', icon: PlusCircle },
  { id: 'wiki', label: 'Wiki 知识库', shortLabel: 'Wiki', icon: BookOpenText },
  { id: 'runs', label: '追踪与设置', shortLabel: '设置', icon: Sliders },
];

export function AppShell({
  activeTab,
  onTabChange,
  collectorStatus,
  hasCustomServer,
  onOpenAuth,
  toast,
  onDismissToast,
  children,
}: AppShellProps) {
  const isCollectorFresh = isRecentHeartbeat(collectorStatus?.lastHeartbeatAt);

  return (
    <div className="min-h-[100dvh] bg-slate-50 text-slate-900 flex flex-col md:flex-row">
      {/* 桌面端左侧固定侧边栏 */}
      <aside className="hidden md:flex md:w-60 md:flex-col md:fixed md:inset-y-0 bg-white border-r border-slate-200 px-4 py-5 justify-between">
        <div>
          <div className="flex items-center gap-2.5 px-2 mb-6">
            <div className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0">
              <Brain size={19} weight="duotone" />
            </div>
            <div>
              <div className="text-sm font-semibold text-slate-900 leading-tight">
                DevBrain
              </div>
              <div className="text-[11px] text-slate-500">
                工程资产外置大脑
              </div>
            </div>
          </div>

          <nav className="space-y-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onTabChange(item.id)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium transition cursor-pointer ${
                    active
                      ? 'bg-emerald-50 text-emerald-700'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  <Icon
                    size={18}
                    weight={active ? 'fill' : 'regular'}
                    className={active ? 'text-emerald-600' : 'text-slate-500'}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-3">
          {/* 采集器状态卡片 */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-xs">
            <div className="flex items-center justify-between mb-1.5">
              <span className="font-medium text-slate-700 flex items-center gap-1.5">
                <Pulse size={14} className="text-slate-500" />
                本地采集器
              </span>
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  isCollectorFresh ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    isCollectorFresh ? 'bg-emerald-500' : 'bg-slate-300'
                  }`}
                />
                {isCollectorFresh ? '在线' : '离线/待机'}
              </span>
            </div>
            <div className="text-slate-500 truncate">
              {collectorStatus?.hostname ?? '尚未收到心跳'}
            </div>
            <div className="text-slate-400 mt-0.5">
              最近同步：{formatRelativeTime(collectorStatus?.lastSyncAt)}
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenAuth}
            className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900 transition cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <LockKey size={15} />
              {hasCustomServer ? '已连接远程服务' : '连接与口令设置'}
            </span>
          </button>
        </div>
      </aside>

      {/* 移动端顶部紧凑标题栏 */}
      <header className="md:hidden sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-slate-200 px-4 h-13 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-emerald-600 text-white flex items-center justify-center">
            <Brain size={16} weight="duotone" />
          </div>
          <span className="text-sm font-semibold text-slate-900">DevBrain</span>
        </div>

        <div className="flex items-center gap-2.5">
          <span
            className={`inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded-full border ${
              isCollectorFresh
                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                : 'border-slate-200 bg-slate-50 text-slate-500'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isCollectorFresh ? 'bg-emerald-500' : 'bg-slate-400'
              }`}
            />
            {isCollectorFresh ? '采集器在线' : '采集器待机'}
          </span>
          <button
            type="button"
            onClick={onOpenAuth}
            aria-label="连接与口令"
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"
          >
            <LockKey size={18} />
          </button>
        </div>
      </header>

      {/* 主内容区（桌面端避开左侧栏，移动端留出底部导航空间） */}
      <main className="flex-1 md:pl-60 pb-24 md:pb-10">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-5 sm:py-7">
          {toast && (
            <div
              className={`mb-4 flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
                toast.type === 'success'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-800'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {toast.type === 'success' ? (
                  <CheckCircle size={18} className="shrink-0 text-emerald-600" />
                ) : (
                  <Warning size={18} className="shrink-0 text-rose-600" />
                )}
                <span className="break-words">{toast.message}</span>
              </div>
              <button
                type="button"
                onClick={onDismissToast}
                aria-label="关闭提示"
                className="p-1 rounded hover:bg-black/5 shrink-0 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
          )}

          {children}
        </div>
      </main>

      {/* 移动端底部固定 4 标签栏（适配 iPhone 刘海/Home 条安全区，方便单手批复） */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-slate-200 pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-4 h-14">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition ${
                  active ? 'text-emerald-700' : 'text-slate-500'
                }`}
              >
                <Icon
                  size={20}
                  weight={active ? 'fill' : 'regular'}
                  className={active ? 'text-emerald-600' : 'text-slate-500'}
                />
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

function isRecentHeartbeat(iso: string | null | undefined): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return false;
  // 3 分钟内有心跳即视为在线
  return Date.now() - ts < 3 * 60_000;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return '暂无';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return iso.slice(0, 10);
}
