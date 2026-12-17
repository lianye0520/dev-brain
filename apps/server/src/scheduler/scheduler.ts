/**
 * 服务端定时调度引擎（DevBrainScheduler）。
 * 基于 node-cron 实现每日两条核心自动化流水线：
 * 1. 自动蒸馏任务（默认每天 18:30）：按滚动水位线拉取未蒸馏的本地/手动会话段，生成今日待审简报；
 * 2. 晚间未审阅兜底提醒（默认每天 22:00）：仅在今天仍有 pending 卡片且尚未推送过时，
 *    通过用户配置的飞书/Bark/Webhook 发送直达提醒，并写回 notified_at 避免同日重复打扰。
 *    （注：若同日稍后又有新卡片追加，ServerRepository.appendCardsToBriefing 会重置 notifiedAt=null，
 *    因此后续提醒可按预期重新触发。）
 */
import cron, { type ScheduledTask } from 'node-cron';
import type { ScheduleConfig } from '@devbrain/shared';
import type { ServerRepository } from '../db/repositories.js';
import { BadRequestError, ConflictError } from '../errors.js';
import { dispatchNotification } from '../notifiers/notifiers.js';
import type { AgentOrchestrator } from '../services/orchestrator.js';

/** 调度器当前运行快照（暴露给 /api/health 与前端状态徽章） */
export interface SchedulerStatus {
  running: boolean;
  distillCron: string;
  reminderCron: string;
  dreamingEnabled: boolean;
  dreamingCron: string;
  timezone: string;
  lastDistillRunAt: string | null;
  lastReminderCheckAt: string | null;
  lastReminderSentAt: string | null;
  lastDreamingRunAt: string | null;
}

/** 单次自动蒸馏触发结果 */
export interface DistillTriggerResult {
  status: 'ok' | 'skipped_busy' | 'error';
  briefingDate: string;
  generatedCardCount?: number;
  processedSegmentCount?: number;
  error?: string;
}

/** 单次晚间提醒检查结果 */
export interface ReminderCheckResult {
  sent: boolean;
  reason:
    | 'sent'
    | 'notifier_disabled'
    | 'no_briefing'
    | 'already_notified'
    | 'no_pending_cards'
    | 'error';
  briefingDate: string;
  pendingCount?: number;
  sentAt?: string;
  error?: string;
}

export interface DevBrainSchedulerDeps {
  userId: string;
  repo: ServerRepository;
  orchestrator: AgentOrchestrator;
  fetcher?: typeof fetch;
  now?: () => Date;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

/**
 * 校验 Cron 表达式与 IANA 时区是否合法。
 * 护栏：在 PUT /api/settings 保存配置前调用，避免错误表达式写库后导致调度器崩溃。
 */
export function validateScheduleConfig(
  schedule: Pick<ScheduleConfig, 'distillCron' | 'reminderCron' | 'timezone'> &
    Partial<Pick<ScheduleConfig, 'dreamingEnabled' | 'dreamingCron'>>,
): void {
  if (!cron.validate(schedule.distillCron)) {
    throw new BadRequestError(
      `Invalid distillCron expression: "${schedule.distillCron}"`,
    );
  }
  if (!cron.validate(schedule.reminderCron)) {
    throw new BadRequestError(
      `Invalid reminderCron expression: "${schedule.reminderCron}"`,
    );
  }
  if (schedule.dreamingCron && !cron.validate(schedule.dreamingCron)) {
    throw new BadRequestError(
      `Invalid dreamingCron expression: "${schedule.dreamingCron}"`,
    );
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: schedule.timezone }).format(
      new Date(),
    );
  } catch {
    throw new BadRequestError(
      `Invalid IANA timezone: "${schedule.timezone}"`,
    );
  }
}

/**
 * 按指定 IANA 时区将时间戳格式化为 YYYY-MM-DD 自然日字符串。
 */
export function formatDateInTimezone(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}

/**
 * 计算指定 IANA 时区下某自然日（YYYY-MM-DD）的精确 UTC 左闭右开区间 `[fromIso, toExclusiveIso)`。
 * 通过两轮 Intl 时区反推修正，确保在夏令时切换日与任意时区下均精确无偏差。
 */
export function getDayBoundsInTimezone(
  dateStr: string,
  timezone: string,
): { fromIso: string; toExclusiveIso: string } {
  const parts = dateStr.split('-').map(Number);
  const year = parts[0] ?? 1970;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;

  const nextUtc = new Date(Date.UTC(year, month - 1, day + 1));
  const nextDateStr = [
    String(nextUtc.getUTCFullYear()).padStart(4, '0'),
    String(nextUtc.getUTCMonth() + 1).padStart(2, '0'),
    String(nextUtc.getUTCDate()).padStart(2, '0'),
  ].join('-');

  return {
    fromIso: resolveLocalMidnightUtc(dateStr, timezone).toISOString(),
    toExclusiveIso: resolveLocalMidnightUtc(nextDateStr, timezone).toISOString(),
  };
}

function resolveLocalMidnightUtc(dateStr: string, timezone: string): Date {
  const [year, month, day] = dateStr.split('-').map(Number);
  const desiredUtcMs = Date.UTC(year!, month! - 1, day!, 0, 0, 0, 0);

  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return new Date(desiredUtcMs);
  }

  const computeRenderedAsUtcMs = (utcMs: number): number => {
    const map = new Map<string, number>();
    for (const part of fmt.formatToParts(new Date(utcMs))) {
      if (part.type !== 'literal') {
        map.set(part.type, Number(part.value));
      }
    }
    return Date.UTC(
      map.get('year') ?? year!,
      (map.get('month') ?? month!) - 1,
      map.get('day') ?? day!,
      map.get('hour') ?? 0,
      map.get('minute') ?? 0,
      map.get('second') ?? 0,
      0,
    );
  };

  let guess = desiredUtcMs;
  for (let i = 0; i < 2; i += 1) {
    const diffMs = desiredUtcMs - computeRenderedAsUtcMs(guess);
    guess += diffMs;
    if (diffMs === 0) break;
  }
  return new Date(guess);
}

/**
 * DevBrain 动态 Cron 调度器，支持运行时热重载与幂等防重入。
 */
export class DevBrainScheduler {
  private running = false;
  private currentSchedule: ScheduleConfig;
  private distillTask: ScheduledTask | null = null;
  private reminderTask: ScheduledTask | null = null;
  private dreamingTask: ScheduledTask | null = null;
  private lastDistillRunAt: string | null = null;
  private lastReminderCheckAt: string | null = null;
  private lastReminderSentAt: string | null = null;
  private lastDreamingRunAt: string | null = null;
  private readonly getNow: () => Date;
  private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void;

  constructor(private readonly deps: DevBrainSchedulerDeps) {
    this.getNow = deps.now ?? (() => new Date());
    this.log =
      deps.onLog ??
      ((level, msg) => {
        if (level === 'error') {
          console.error(msg);
        } else if (level === 'warn') {
          console.warn(msg);
        } else {
          console.log(msg);
        }
      });
    this.currentSchedule = deps.repo.getSettings(deps.userId).schedule;
  }

  /** 启动调度器并按数据库当前配置注册两个 Cron 任务 */
  start(): void {
    const settings = this.deps.repo.getSettings(this.deps.userId);
    validateScheduleConfig(settings.schedule);
    this.currentSchedule = settings.schedule;
    this.registerTasks();
    this.running = true;
    this.log(
      'info',
      `[devbrain-scheduler] started (distill="${this.currentSchedule.distillCron}", reminder="${this.currentSchedule.reminderCron}", tz=${this.currentSchedule.timezone})`,
    );
  }

  /**
   * 热重载调度规则（由 PUT /api/settings 在保存合法新配置后立即触发）。
   */
  reload(schedule: ScheduleConfig): void {
    validateScheduleConfig(schedule);
    this.currentSchedule = schedule;
    if (this.running) {
      this.registerTasks();
      this.log(
        'info',
        `[devbrain-scheduler] reloaded (distill="${schedule.distillCron}", reminder="${schedule.reminderCron}", tz=${schedule.timezone})`,
      );
    }
  }

  /** 优雅停止全部 Cron 任务 */
  stop(): void {
    this.stopTasks();
    this.running = false;
    this.log('info', '[devbrain-scheduler] stopped');
  }

  /** 获取调度器当前状态与最近执行时间戳 */
  getStatus(): SchedulerStatus {
    return {
      running: this.running,
      distillCron: this.currentSchedule.distillCron,
      reminderCron: this.currentSchedule.reminderCron,
      dreamingEnabled: this.currentSchedule.dreamingEnabled ?? false,
      dreamingCron: this.currentSchedule.dreamingCron ?? '0 21 * * 0',
      timezone: this.currentSchedule.timezone,
      lastDistillRunAt: this.lastDistillRunAt,
      lastReminderCheckAt: this.lastReminderCheckAt,
      lastReminderSentAt: this.lastReminderSentAt,
      lastDreamingRunAt: this.lastDreamingRunAt,
    };
  }

  /** 触发一次周期性 Wiki 反刍整理巡检（默认自治执行并推送事后战报） */
  async triggerDreamingNow(): Promise<{
    status: 'ok' | 'skipped_busy' | 'error';
    proposalCount?: number;
    commitHash?: string | null;
    error?: string;
  }> {
    this.lastDreamingRunAt = this.getNow().toISOString();
    try {
      const result = await this.deps.orchestrator.runDreaming(this.deps.userId);
      const commitHash = result.autoApplied?.commitHash ?? null;
      const changedCount = result.autoApplied?.changedFiles.length ?? 0;
      const createdCardCount = result.autoApplied?.createdCardIds.length ?? 0;

      this.log(
        'info',
        `[devbrain-scheduler] dreaming complete: proposals=${result.proposals.length}, commit=${commitHash ?? 'none'}, cards=${createdCardCount}`,
      );

      if (commitHash || createdCardCount > 0) {
        const settings = this.deps.repo.getSettings(this.deps.userId);
        if (settings.notifier.enabled && settings.notifier.type !== 'none') {
          const base = settings.notifier.publicBaseUrl?.trim().replace(/\/+$/, '');
          const linkUrl = base ? `${base}/` : undefined;
          const details: string[] = [];
          if (commitHash) {
            details.push(
              `自动整理并提交 Wiki（${commitHash.slice(0, 7)}，变更 ${changedCount} 个文件，可随时查看 Diff 或一键撤销）`,
            );
          }
          if (createdCardCount > 0) {
            details.push(`生成 ${createdCardCount} 张阶段性履历亮点草稿待确认`);
          }
          void dispatchNotification(
            settings.notifier,
            {
              event: 'reminder',
              title: 'DevBrain 自动反刍整理战报',
              body: details.join('；'),
              linkUrl,
            },
            this.deps.fetcher,
          ).catch(() => {});
        }
      }

      return {
        status: 'ok',
        proposalCount: result.proposals.length,
        commitHash,
      };
    } catch (error) {
      if (error instanceof ConflictError) {
        return { status: 'skipped_busy' };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `[devbrain-scheduler] dreaming failed: ${message}`);
      return { status: 'error', error: message };
    }
  }

  /**
   * 立即执行一次每日简报蒸馏（供 Cron 回调及单测直接驱动）。
   * 护栏：若前台用户刚手动触发导致互斥锁被占用，安静跳过，绝不抛出未捕获异常弄挂守护进程。
   */
  async triggerDistillNow(): Promise<DistillTriggerResult> {
    const now = this.getNow();
    const briefingDate = formatDateInTimezone(
      now,
      this.currentSchedule.timezone,
    );
    this.lastDistillRunAt = now.toISOString();

    try {
      const result = await this.deps.orchestrator.generateDailyBriefing(
        this.deps.userId,
        briefingDate,
      );
      this.log(
        'info',
        `[devbrain-scheduler] distill complete (${briefingDate}): segments=${result.processedSegmentCount}, cards=${result.generatedCardCount}`,
      );
      return {
        status: 'ok',
        briefingDate,
        generatedCardCount: result.generatedCardCount,
        processedSegmentCount: result.processedSegmentCount,
      };
    } catch (error) {
      if (error instanceof ConflictError) {
        this.log(
          'warn',
          `[devbrain-scheduler] distill skipped (${briefingDate}): manual run already in progress`,
        );
        return {
          status: 'skipped_busy',
          briefingDate,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.log(
        'error',
        `[devbrain-scheduler] distill failed (${briefingDate}): ${message}`,
      );
      return {
        status: 'error',
        briefingDate,
        error: message,
      };
    }
  }

  /**
   * 立即执行一次晚间未审阅兜底检查（供 Cron 回调及单测直接驱动）。
   */
  async triggerReminderCheckNow(): Promise<ReminderCheckResult> {
    const settings = this.deps.repo.getSettings(this.deps.userId);
    const now = this.getNow();
    const briefingDate = formatDateInTimezone(now, settings.schedule.timezone);
    this.lastReminderCheckAt = now.toISOString();

    if (!settings.notifier.enabled || settings.notifier.type === 'none') {
      return {
        sent: false,
        reason: 'notifier_disabled',
        briefingDate,
      };
    }

    const briefing = this.deps.repo.getBriefingByDate(
      this.deps.userId,
      briefingDate,
    );
    if (!briefing) {
      return {
        sent: false,
        reason: 'no_briefing',
        briefingDate,
      };
    }

    if (briefing.notifiedAt !== null) {
      return {
        sent: false,
        reason: 'already_notified',
        briefingDate,
      };
    }

    const pendingCount = (briefing.cards ?? []).filter(
      (c) => c.reviewStatus === 'pending',
    ).length;
    if (pendingCount === 0) {
      return {
        sent: false,
        reason: 'no_pending_cards',
        briefingDate,
        pendingCount: 0,
      };
    }

    const base = settings.notifier.publicBaseUrl?.trim().replace(/\/+$/, '');
    const linkUrl = base ? `${base}/?date=${briefingDate}` : undefined;

    try {
      const delivery = await dispatchNotification(
        settings.notifier,
        {
          event: 'reminder',
          title: `DevBrain 今日简报待审阅（${briefingDate}）`,
          body: `今天还有 ${pendingCount} 张工程资产草稿卡片待处理，花 2 分钟审阅即可沉淀入库。`,
          linkUrl,
        },
        this.deps.fetcher,
      );

      this.deps.repo.updateBriefingStatus(this.deps.userId, briefing.id, {
        notifiedAt: delivery.sentAt,
      });
      this.lastReminderSentAt = delivery.sentAt;
      this.log(
        'info',
        `[devbrain-scheduler] reminder sent (${briefingDate}, channel=${delivery.channel}, pending=${pendingCount})`,
      );

      return {
        sent: true,
        reason: 'sent',
        briefingDate,
        pendingCount,
        sentAt: delivery.sentAt,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(
        'error',
        `[devbrain-scheduler] reminder failed (${briefingDate}): ${message}`,
      );
      return {
        sent: false,
        reason: 'error',
        briefingDate,
        pendingCount,
        error: message,
      };
    }
  }

  private registerTasks(): void {
    this.stopTasks();

    const tzOption = {
      timezone: this.currentSchedule.timezone,
    };

    this.distillTask = cron.schedule(
      this.currentSchedule.distillCron,
      () => {
        void this.triggerDistillNow();
      },
      tzOption,
    );

    this.reminderTask = cron.schedule(
      this.currentSchedule.reminderCron,
      () => {
        void this.triggerReminderCheckNow();
      },
      tzOption,
    );

    if (this.currentSchedule.dreamingEnabled && this.currentSchedule.dreamingCron) {
      this.dreamingTask = cron.schedule(
        this.currentSchedule.dreamingCron,
        () => {
          void this.triggerDreamingNow();
        },
        tzOption,
      );
    }
  }

  private stopTasks(): void {
    if (this.distillTask) {
      this.distillTask.stop();
      this.distillTask = null;
    }
    if (this.reminderTask) {
      this.reminderTask.stop();
      this.reminderTask = null;
    }
    if (this.dreamingTask) {
      this.dreamingTask.stop();
      this.dreamingTask = null;
    }
  }
}
