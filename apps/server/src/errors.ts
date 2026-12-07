/**
 * 服务端通用业务 HTTP 异常定义。
 * 供仓储层与 Agent 编排器抛出语义化错误，并由 Hono 全局 app.onError 统一映射为对应 HTTP 状态码。
 */

/** 带 HTTP 状态码的业务异常基类 */
export class HttpError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409 | 422 | 502,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** 请求参数或状态不合法（HTTP 400） */
export class BadRequestError extends HttpError {
  constructor(message: string) {
    super(400, message);
    this.name = 'BadRequestError';
  }
}

/** 目标资源不存在（HTTP 404） */
export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(404, message);
    this.name = 'NotFoundError';
  }
}

/** 状态冲突或并发互斥锁被占用（HTTP 409） */
export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'ConflictError';
  }
}

/** 上游推送网关或外部服务调用失败（HTTP 502） */
export class BadGatewayError extends HttpError {
  constructor(message: string) {
    super(502, message);
    this.name = 'BadGatewayError';
  }
}
