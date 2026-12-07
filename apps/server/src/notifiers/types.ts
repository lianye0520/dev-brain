/**
 * 服务端消息推送通道抽象接口定义。
 * 统一规范晚间未审阅兜底提醒与手动测试推送的入参结构及投递结果。
 */
import type { NotifierType } from '@devbrain/shared';

/** 实际可发送的推送渠道类型（排除关闭状态 none） */
export type ActiveNotifierChannel = Exclude<NotifierType, 'none'>;

/** 推送消息载荷 */
export interface NotificationPayload {
  /** 通知标题 */
  title: string;
  /** 通知正文摘要 */
  body: string;
  /** 可选的 Web 简报直达链接（如 https://brain.example.com/?date=2026-12-07） */
  linkUrl?: string;
  /** 触发场景标识，方便外部 Webhook 接收端区分正式提醒与测试消息 */
  event?: 'reminder' | 'test';
}

/** 推送成功后的回执信息 */
export interface NotificationDeliveryResult {
  channel: ActiveNotifierChannel;
  sentAt: string;
}

/** 推送渠道实现接口 */
export interface Notifier {
  readonly channel: ActiveNotifierChannel;
  send(payload: NotificationPayload): Promise<void>;
}
