/**
 * 统一消息推送实现模块：
 * 支持三种常见的移动端/团队推送通道：
 * 1. `feishu_webhook`：飞书自定义机器人 Webhook（可选 HMAC-SHA256 加签）；
 * 2. `bark`：iOS Bark 推送服务端接口（支持点击跳转简报 URL）；
 * 3. `generic_webhook`：通用 JSON Webhook（可选 `X-DevBrain-Signature` 签名头）。
 */
import crypto from 'node:crypto';
import type { NotifierConfig } from '@devbrain/shared';
import { BadGatewayError, BadRequestError } from '../errors.js';
import type {
  NotificationDeliveryResult,
  NotificationPayload,
  Notifier,
} from './types.js';

const DEFAULT_FETCH: typeof fetch = (input, init) => globalThis.fetch(input, init);

/**
 * 飞书自定义机器人 Webhook 推送器。
 * 护栏：若用户在飞书机器人安全设置中启用了“签名校验”，此处自动按飞书规范
 * 以 `timestamp + "\n" + secret` 作为密钥做 HMAC-SHA256（空串签名）并附带在请求体中。
 */
export class FeishuWebhookNotifier implements Notifier {
  readonly channel = 'feishu_webhook' as const;

  constructor(
    private readonly webhookUrl: string,
    private readonly secret?: string,
    private readonly fetcher: typeof fetch = DEFAULT_FETCH,
  ) {}

  async send(payload: NotificationPayload): Promise<void> {
    const lines = [payload.title, payload.body];
    if (payload.linkUrl) {
      lines.push(`查看简报：${payload.linkUrl}`);
    }

    const requestBody: Record<string, unknown> = {
      msg_type: 'text',
      content: {
        text: lines.join('\n\n'),
      },
    };

    const trimmedSecret = this.secret?.trim();
    if (trimmedSecret) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const stringToSign = `${timestamp}\n${trimmedSecret}`;
      const sign = crypto
        .createHmac('sha256', stringToSign)
        .update('')
        .digest('base64');
      requestBody.timestamp = timestamp;
      requestBody.sign = sign;
    }

    let res: Response;
    try {
      res = await this.fetcher(this.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
    } catch (error) {
      throw new BadGatewayError(
        `Feishu webhook request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new BadGatewayError(
        `Feishu webhook returned HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
    }

    // 飞书机器人有时会返回 HTTP 200 但在 JSON 中携带非 0 的 code/StatusCode 表示加签或频率校验失败
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text) as {
          code?: number;
          StatusCode?: number;
          msg?: string;
        };
        if (
          (parsed.code !== undefined && parsed.code !== 0) ||
          (parsed.StatusCode !== undefined && parsed.StatusCode !== 0)
        ) {
          throw new BadGatewayError(
            `Feishu webhook rejected message (code=${parsed.code ?? parsed.StatusCode}): ${parsed.msg ?? text.slice(0, 200)}`,
          );
        }
      } catch (err) {
        if (err instanceof BadGatewayError) {
          throw err;
        }
        // 非 JSON 文本响应（部分中转网关）且 HTTP 2xx 视为投递成功
      }
    }
  }
}

/**
 * iOS Bark 推送器。
 * 将标题、正文与可选跳转 URL 通过 POST JSON 投递到用户自建或官方 Bark 节点。
 */
export class BarkNotifier implements Notifier {
  readonly channel = 'bark' as const;

  constructor(
    private readonly barkUrl: string,
    private readonly fetcher: typeof fetch = DEFAULT_FETCH,
  ) {}

  async send(payload: NotificationPayload): Promise<void> {
    const targetUrl = this.barkUrl.replace(/\/+$/, '');
    const body = {
      title: payload.title,
      body: payload.body,
      group: 'DevBrain',
      ...(payload.linkUrl ? { url: payload.linkUrl } : {}),
    };

    let res: Response;
    try {
      res = await this.fetcher(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new BadGatewayError(
        `Bark push request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new BadGatewayError(
        `Bark push returned HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
    }
  }
}

/**
 * 通用 JSON Webhook 推送器。
 * 适合对接自建中转服务、n8n、企业微信代理或推送网关；若配置了 secret，
 * 会在请求头附加 `X-DevBrain-Signature: sha256=<hex>` 供接收方验签。
 */
export class GenericWebhookNotifier implements Notifier {
  readonly channel = 'generic_webhook' as const;

  constructor(
    private readonly webhookUrl: string,
    private readonly secret?: string,
    private readonly fetcher: typeof fetch = DEFAULT_FETCH,
  ) {}

  async send(payload: NotificationPayload): Promise<void> {
    const serialized = JSON.stringify({
      event: payload.event ?? 'reminder',
      title: payload.title,
      body: payload.body,
      ...(payload.linkUrl ? { linkUrl: payload.linkUrl } : {}),
      sentAt: new Date().toISOString(),
    });

    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };

    const trimmedSecret = this.secret?.trim();
    if (trimmedSecret) {
      const sig = crypto
        .createHmac('sha256', trimmedSecret)
        .update(serialized)
        .digest('hex');
      headers['X-DevBrain-Signature'] = `sha256=${sig}`;
    }

    let res: Response;
    try {
      res = await this.fetcher(this.webhookUrl, {
        method: 'POST',
        headers,
        body: serialized,
      });
    } catch (error) {
      throw new BadGatewayError(
        `Generic webhook request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new BadGatewayError(
        `Generic webhook returned HTTP ${res.status}: ${text.slice(0, 200)}`,
      );
    }
  }
}

/**
 * 根据 NotifierConfig 实例化具体推送器，同时检查必要 URL 是否已配置。
 */
export function createNotifier(
  config: NotifierConfig,
  fetcher: typeof fetch = DEFAULT_FETCH,
): Notifier {
  switch (config.type) {
    case 'none':
      throw new BadRequestError('Notifier type is set to none');
    case 'feishu_webhook': {
      const url = config.webhookUrl?.trim();
      if (!url) {
        throw new BadRequestError(
          'Feishu webhook URL is required when notifier type is feishu_webhook',
        );
      }
      return new FeishuWebhookNotifier(url, config.secret, fetcher);
    }
    case 'bark': {
      const url = config.barkUrl?.trim();
      if (!url) {
        throw new BadRequestError(
          'Bark URL is required when notifier type is bark',
        );
      }
      return new BarkNotifier(url, fetcher);
    }
    case 'generic_webhook': {
      const url = config.webhookUrl?.trim();
      if (!url) {
        throw new BadRequestError(
          'Webhook URL is required when notifier type is generic_webhook',
        );
      }
      return new GenericWebhookNotifier(url, config.secret, fetcher);
    }
  }
}

/**
 * 统一发送通知入口，返回生效渠道与 ISO 发送时间戳。
 */
export async function dispatchNotification(
  config: NotifierConfig,
  payload: NotificationPayload,
  fetcher: typeof fetch = DEFAULT_FETCH,
): Promise<NotificationDeliveryResult> {
  const notifier = createNotifier(config, fetcher);
  await notifier.send(payload);
  return {
    channel: notifier.channel,
    sentAt: new Date().toISOString(),
  };
}
