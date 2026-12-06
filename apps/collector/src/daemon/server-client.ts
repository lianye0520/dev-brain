/**
 * 采集器与个人服务端的单向 HTTP 上报客户端。
 * 严格遵循单向推送契约（只主动向上推，不接收云端反控），
 * 本机开发指向 http://127.0.0.1:3100，以后迁上云服务器只需修改 SERVER_URL 与 API_TOKEN。
 */
import {
  CollectorHeartbeatSchema,
  IngestSegmentsRequestSchema,
  IngestSegmentsResponseSchema,
  type CollectorHeartbeat,
  type IngestSegmentsResponse,
  type NormalizedSessionSegment,
} from '@devbrain/shared';

export class CollectorServerClient {
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;

  constructor(
    serverUrl: string,
    private readonly apiToken?: string,
    fetcher?: typeof fetch,
  ) {
    this.baseUrl = serverUrl.replace(/\/+$/, '');
    this.fetcher = fetcher ?? fetch;
  }

  /** 批量上传已脱敏的会话增量段 */
  async ingestSegments(
    segments: NormalizedSessionSegment[],
  ): Promise<IngestSegmentsResponse> {
    const payload = IngestSegmentsRequestSchema.parse({ segments });
    const res = await this.fetcher(`${this.baseUrl}/api/ingest/segments`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Server ingest failed (${res.status}): ${errText || res.statusText}`,
      );
    }

    const json = await res.json();
    return IngestSegmentsResponseSchema.parse(json);
  }

  /** 发送采集器在线与队列状态心跳 */
  async sendHeartbeat(heartbeat: CollectorHeartbeat): Promise<void> {
    const payload = CollectorHeartbeatSchema.parse(heartbeat);
    const res = await this.fetcher(`${this.baseUrl}/api/collector/heartbeat`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Server heartbeat failed (${res.status}): ${errText || res.statusText}`,
      );
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };
    if (this.apiToken) {
      headers.authorization = `Bearer ${this.apiToken}`;
    }
    return headers;
  }
}
