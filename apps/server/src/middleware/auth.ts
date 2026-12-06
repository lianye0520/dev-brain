/**
 * Bearer Token 鉴权中间件。
 * 用于保护两类接口：
 * - 采集器上报接口（使用 API_TOKEN）
 * - Web 端/Wiki/配置接口（使用 WEB_ACCESS_TOKEN）
 * 在本机 127.0.0.1 开发模式下若未配置对应 Token，则允许免密访问；
 * 当绑定公网或 Docker 非回环地址时，config.ts 会强制要求配置密钥，确保接口安全。
 */
import crypto from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

/**
 * 创建校验静态访问口令的 Hono 中间件。
 * 支持标准 Authorization: Bearer <token> 与 X-DevBrain-Token 请求头。
 */
export function createTokenAuthMiddleware(
  expectedToken: string | undefined,
): MiddlewareHandler {
  return async (c, next) => {
    if (!expectedToken) {
      await next();
      return;
    }

    const authHeader = c.req.header('authorization');
    const customHeader = c.req.header('x-devbrain-token');

    let providedToken: string | undefined;
    if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
      providedToken = authHeader.slice(7).trim();
    } else if (customHeader) {
      providedToken = customHeader.trim();
    }

    if (!providedToken || !safeCompare(providedToken, expectedToken)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    await next();
  };
}

/** 使用固定时间比较字符串，避免 Token 长度一致时的时序侧信道泄露 */
function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}
