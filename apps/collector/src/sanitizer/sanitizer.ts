/**
 * 本地第一层硬脱敏引擎（LocalSanitizer）。
 * 在任何网络请求离开工作电脑之前同步执行，不可绕过：
 * 1. 内置高危凭据与网络地址正则（私钥、数据库连接串、各大平台 API Key、JWT/Bearer、飞书 Webhook、内网 IP/域名、邮箱与手机号）；
 * 2. 加载自 ~/.devbrain/sanitize-rules.json 的纯本地黑名单（公司名、项目代号、表前缀与自定义正则）。
 *
 * 输出的 RedactionMeta 仅包含规则名与命中次数统计，绝不记录替换前的敏感原文。
 */
import type { RedactionMeta, SessionMessage } from '@devbrain/shared';
import {
  EMPTY_SANITIZE_RULES,
  type CustomSanitizeRules,
} from './rules.js';

interface CompiledRule {
  name: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
}

/**
 * 本地第一层硬脱敏器。
 */
export class LocalSanitizer {
  private readonly rules: CompiledRule[];

  constructor(customRules: CustomSanitizeRules = EMPTY_SANITIZE_RULES) {
    this.rules = [
      ...buildBuiltinRules(),
      ...buildCustomRules(customRules),
    ];
  }

  /** 对单段文本执行全部脱敏规则，返回脱敏后文本及命中统计 */
  sanitizeText(input: string): { sanitized: string; meta: RedactionMeta } {
    let text = input;
    let totalHits = 0;
    const ruleCounts: Record<string, number> = {};

    for (const rule of this.rules) {
      let ruleHits = 0;
      text = text.replace(rule.regex, (...matchArgs) => {
        ruleHits += 1;
        totalHits += 1;
        return rule.replace(...(matchArgs as string[]));
      });

      if (ruleHits > 0) {
        ruleCounts[rule.name] = (ruleCounts[rule.name] ?? 0) + ruleHits;
      }
    }

    return {
      sanitized: text,
      meta: { totalHits, ruleCounts },
    };
  }

  /** 对一组归一化会话消息批量执行脱敏，并聚合整段的 RedactionMeta */
  sanitizeMessages(messages: SessionMessage[]): {
    messages: SessionMessage[];
    redactionMeta: RedactionMeta;
  } {
    let totalHits = 0;
    const ruleCounts: Record<string, number> = {};

    const sanitizedMessages = messages.map((msg) => {
      const { sanitized, meta } = this.sanitizeText(msg.content);
      totalHits += meta.totalHits;
      for (const [ruleName, count] of Object.entries(meta.ruleCounts)) {
        ruleCounts[ruleName] = (ruleCounts[ruleName] ?? 0) + count;
      }

      return {
        ...msg,
        content: sanitized,
      };
    });

    return {
      messages: sanitizedMessages,
      redactionMeta: { totalHits, ruleCounts },
    };
  }
}

/**
 * 内置高危敏感信息规则（注意匹配顺序：更长、更具体的规则放前面，防止前缀规则截胡）。
 */
function buildBuiltinRules(): CompiledRule[] {
  return [
    {
      name: 'pem_private_key',
      regex:
        /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g,
      replace: () => '[REDACTED_PRIVATE_KEY]',
    },
    {
      name: 'db_connection_url',
      regex:
        /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqp):\/\/[^\s"'`<>]+/gi,
      replace: () => '[REDACTED_DB_URL]',
    },
    {
      name: 'feishu_webhook',
      regex:
        /https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]+/g,
      replace: () => '[REDACTED_FEISHU_WEBHOOK]',
    },
    {
      name: 'anthropic_api_key',
      regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
      replace: () => '[REDACTED_API_KEY]',
    },
    {
      name: 'openai_api_key',
      regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
      replace: () => '[REDACTED_API_KEY]',
    },
    {
      name: 'github_token',
      regex:
        /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
      replace: () => '[REDACTED_GITHUB_TOKEN]',
    },
    {
      name: 'aws_access_key',
      regex: /\bAKIA[0-9A-Z]{16}\b/g,
      replace: () => '[REDACTED_AWS_KEY]',
    },
    {
      name: 'google_api_key',
      regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
      replace: () => '[REDACTED_GOOGLE_KEY]',
    },
    {
      name: 'jwt_token',
      regex:
        /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      replace: () => '[REDACTED_JWT]',
    },
    {
      name: 'bearer_token',
      regex: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
      replace: () => 'Bearer [REDACTED_TOKEN]',
    },
    {
      name: 'private_ip',
      regex:
        /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
      replace: () => '[REDACTED_INTERNAL_IP]',
    },
    {
      name: 'internal_domain',
      regex:
        /\b[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:internal|corp|local|lan|intranet)\b/gi,
      replace: () => '[REDACTED_INTERNAL_DOMAIN]',
    },
    {
      name: 'email',
      regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      replace: () => '[REDACTED_EMAIL]',
    },
    {
      name: 'cn_phone',
      regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
      replace: () => '[REDACTED_PHONE]',
    },
  ];
}

/**
 * 将本地黑名单编译为稳定的替换规则（先长词后短词，防止短词提前部分匹配）。
 */
function buildCustomRules(custom: CustomSanitizeRules): CompiledRule[] {
  const rules: CompiledRule[] = [];

  const companyIndexed = custom.companyNames
    .map((term, idx) => ({ term, idx }))
    .sort((a, b) => b.term.length - a.term.length);
  for (const item of companyIndexed) {
    rules.push({
      name: 'custom_company',
      regex: new RegExp(escapeRegExp(item.term), 'g'),
      replace: () => `[REDACTED_COMPANY_${item.idx + 1}]`,
    });
  }

  const projectIndexed = custom.projectCodenames
    .map((term, idx) => ({ term, idx }))
    .sort((a, b) => b.term.length - a.term.length);
  for (const item of projectIndexed) {
    rules.push({
      name: 'custom_project',
      regex: new RegExp(escapeRegExp(item.term), 'g'),
      replace: () => `[REDACTED_PROJECT_${item.idx + 1}]`,
    });
  }

  const sortedPrefixes = [...custom.tablePrefixes].sort(
    (a, b) => b.length - a.length,
  );
  for (const prefix of sortedPrefixes) {
    rules.push({
      name: 'custom_table_prefix',
      regex: new RegExp(`\\b${escapeRegExp(prefix)}[A-Za-z0-9_]*\\b`, 'g'),
      replace: () => '[REDACTED_TABLE]',
    });
  }

  const sortedTerms = [...custom.customTerms].sort(
    (a, b) => b.term.length - a.term.length,
  );
  for (const entry of sortedTerms) {
    rules.push({
      name: 'custom_term',
      regex: new RegExp(escapeRegExp(entry.term), 'g'),
      replace: () => entry.placeholder,
    });
  }

  for (const rx of custom.customRegexes) {
    rules.push({
      name: `custom_regex:${rx.name}`,
      regex: new RegExp(rx.pattern, 'g'),
      replace: () => rx.placeholder,
    });
  }

  return rules;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
