/**
 * 双端响应式应用外壳（AppShell）。
 * - 桌面端（md 及以上）：左侧固定 240px 浅灰导航栏（Surface Inversion）+ 右侧纯净白色工作区 + 采集器在线状态卡；
 * - 移动端（< md，如手机 PWA 睡前审阅）：顶部紧凑状态栏 + 底部安全区固定五标签切换栏；
 * - 全局 Toast 横幅（带克制入场动效）用于展示编译完成、保存成功或报错反馈。
 */
import type { ReactNode } from 'react';
import {
  BookOpenText,
  Brain,
  CheckCircle,
  GearSix,
  LockKey,
  Newspaper,
  PlusCircle,
  Pulse,
  TerminalWindow,
  Warning,
  X,
} from '@phosphor-icons/react';
import type { CollectorStatus } from '@devbrain/shared';

export type AppTab = 'briefing' | 'capture' | 'wiki' | 'runs' | 'settings';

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
  { id: 'runs', label: '运行追踪', shortLabel: '追踪', icon: TerminalWindow },
  { id: 'settings', label: '系统设置', shortLabel: '设置', icon: GearSix },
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
    <div className="min-h-[100dvh] bg-white text-zinc-950 flex flex-col md:flex-row">
      {/* 桌面端左侧浅灰固定侧边栏，与右侧纯净白画布形成层级反转 */}
      <aside className="hidden md:flex md:w-60 md:flex-col md:fixed md:inset-y-0 bg-zinc-50/80 border-r border-zinc-200/80 px-3.5 py-5 justify-between">
        <div>
          <div className="flex items-center gap-2.5 px-2 mb-6">
            <div className="w-8 h-8 rounded-lg bg-emerald-700 text-white flex items-center justify-center shrink-0 shadow-xs">
              <Brain size={19} weight="duotone" />
            </div>
            <div className="text-sm font-semibold tracking-tight text-zinc-950 leading-tight">
              DevBrain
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
                      ? 'bg-white text-zinc-950 shadow-xs ring-1 ring-zinc-950/6'
                      : 'text-zinc-600 hover:bg-zinc-200/50 hover:text-zinc-950'
                  }`}
                >
                  <Icon
                    size={18}
                    weight={active ? 'fill' : 'regular'}
                    className={active ? 'text-emerald-700' : 'text-zinc-500'}
                  />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-2.5">
          {/* 采集器状态卡片 */}
          <div className="rounded-xl border border-zinc-200/80 bg-white p-3 text-xs">
            <div className="flex items-center justify-between mb-1.5">
              <span className="font-medium text-zinc-700 flex items-center gap-1.5">
                <Pulse size={14} className="text-zinc-500" />
                本地采集器
              </span>
              <span
                className={`inline-flex items-center gap-1.5 font-medium ${
                  isCollectorFresh ? 'text-emerald-700' : 'text-zinc-500'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full ${
                    isCollectorFresh ? 'bg-emerald-600' : 'bg-zinc-300'
                  }`}
                />
                {isCollectorFresh ? '在线' : '离线/待机'}
              </span>
            </div>
            <div className="text-zinc-600 truncate">
              {collectorStatus?.hostname ?? '尚未收到心跳'}
            </div>
            <div className="text-zinc-400 mt-0.5 tabular-nums">
              最近同步：{formatRelativeTime(collectorStatus?.lastSyncAt)}
            </div>
          </div>

          <button
            type="button"
            onClick={onOpenAuth}
            className="w-full flex items-center justify-between px-3 py-2 rounded-lg border border-zinc-200/80 bg-white text-xs font-medium text-zinc-600 hover:bg-zinc-100/70 hover:text-zinc-950 transition cursor-pointer"
          >
            <span className="flex items-center gap-1.5">
              <LockKey size={15} />
              {hasCustomServer ? '已连接远程服务' : '连接与口令设置'}
            </span>
          </button>
        </div>
      </aside>

      {/* 移动端顶部紧凑标题栏 */}
      <header className="md:hidden sticky top-0 z-20 bg-white/95 backdrop-blur border-b border-zinc-200/80 px-4 h-13 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-emerald-700 text-white flex items-center justify-center shadow-xs">
            <Brain size={16} weight="duotone" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-zinc-950">
            DevBrain
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <span
            className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-0.5 rounded-full border tabular-nums ${
              isCollectorFresh
                ? 'border-emerald-200/80 bg-emerald-50/80 text-emerald-800'
                : 'border-zinc-200/80 bg-zinc-50 text-zinc-500'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isCollectorFresh ? 'bg-emerald-600' : 'bg-zinc-400'
              }`}
            />
            {isCollectorFresh ? '采集器在线' : '采集器待机'}
          </span>
          <button
            type="button"
            onClick={onOpenAuth}
            aria-label="连接与口令"
            className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 transition cursor-pointer"
          >
            <LockKey size={18} />
          </button>
        </div>
      </header>

      {/* 主内容区（桌面端避开左侧栏，移动端留出底部导航空间） */}
      <main className="flex-1 md:pl-60 pb-24 md:pb-12 bg-white">
        <div className="max-w-6xl mx-auto px-5 sm:px-8 lg:px-10 py-6 sm:py-8">
          {toast && (
            <div
              className={`animate-toast-in mb-5 flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${
                toast.type === 'success'
                  ? 'border-emerald-200/80 bg-emerald-50/80 text-emerald-900'
                  : 'border-rose-200/80 bg-rose-50/80 text-rose-900'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {toast.type === 'success' ? (
                  <CheckCircle size={18} className="shrink-0 text-emerald-700" />
                ) : (
                  <Warning size={18} className="shrink-0 text-rose-600" />
                )}
                <span className="break-words">{toast.message}</span>
              </div>
              <button
                type="button"
                onClick={onDismissToast}
                aria-label="关闭提示"
                className="p-1 rounded-md hover:bg-black/5 shrink-0 cursor-pointer transition"
              >
                <X size={16} />
              </button>
            </div>
          )}

          {children}
        </div>
      </main>

      {/* 移动端底部固定 5 标签栏（适配 iPhone 刘海/Home 条安全区，方便单手批复） */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-zinc-200/80 pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-5 h-14">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onTabChange(item.id)}
                className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium transition cursor-pointer ${
                  active ? 'text-emerald-700' : 'text-zinc-500'
                }`}
              >
                <Icon
                  size={20}
                  weight={active ? 'fill' : 'regular'}
                  className={active ? 'text-emerald-700' : 'text-zinc-500'}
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
