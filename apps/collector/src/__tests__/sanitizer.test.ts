/**
 * 本地第一层硬脱敏器单元测试。
 * 重点验证全部内置高危正则、本地黑名单模板初始化与加载，以及命中统计绝不泄露原文的红线要求。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrInitLocalBlacklist } from '../sanitizer/rules.js';
import { LocalSanitizer } from '../sanitizer/sanitizer.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('LocalSanitizer & local blacklist', () => {
  it('redacts all built-in secret, network, and PII patterns without leaking originals in meta', () => {
    const sanitizer = new LocalSanitizer();
    const secrets = [
      'sk-proj-1234567890abcdef1234567890abcdef',
      'sk-ant-api03-abcdef1234567890abcdef123456',
      'ghp_1234567890abcdef1234567890abcdef12',
      'AKIAIOSFODNN7EXAMPLE',
      'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'Bearer mySecretTokenValue999',
      'postgres://admin:superpass123@10.20.30.40:5432/prod_db',
      'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123-def-456',
      '192.168.10.25',
      'git.corp.internal',
      'dev@company.com',
      '13812345678',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA12345\n-----END RSA PRIVATE KEY-----',
    ];

    const rawInput = secrets.join('\n');
    const { sanitized, meta } = sanitizer.sanitizeText(rawInput);

    // 确认全部敏感原值均已从输出文本中彻底移除
    for (const secret of secrets) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).not.toContain('superpass123');
    expect(sanitized).not.toContain('MIIEowIBAAKCAQEA12345');

    // 确认命中统计只记录规则分类与次数，不包含任何敏感原值
    const metaJson = JSON.stringify(meta);
    for (const secret of secrets) {
      expect(metaJson).not.toContain(secret);
    }
    expect(meta.totalHits).toBeGreaterThanOrEqual(secrets.length);
    expect(meta.ruleCounts.openai_api_key).toBe(1);
    expect(meta.ruleCounts.anthropic_api_key).toBe(1);
    expect(meta.ruleCounts.github_token).toBe(1);
    expect(meta.ruleCounts.aws_access_key).toBe(1);
    expect(meta.ruleCounts.google_api_key).toBe(1);
    expect(meta.ruleCounts.jwt_token).toBe(1);
    expect(meta.ruleCounts.bearer_token).toBe(1);
    expect(meta.ruleCounts.db_connection_url).toBe(1);
    expect(meta.ruleCounts.feishu_webhook).toBe(1);
    expect(meta.ruleCounts.private_ip).toBe(1);
    expect(meta.ruleCounts.internal_domain).toBe(1);
    expect(meta.ruleCounts.email).toBe(1);
    expect(meta.ruleCounts.cn_phone).toBe(1);
    expect(meta.ruleCounts.pem_private_key).toBe(1);
  });

  it('initializes empty local blacklist template when absent and applies custom company/project/table rules', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devbrain-rules-'));
    tempDirs.push(dir);
    const rulesPath = path.join(dir, 'nested', 'sanitize-rules.json');

    const initial = await loadOrInitLocalBlacklist(rulesPath);
    expect(initial.companyNames).toEqual([]);

    const custom = {
      companyNames: ['AcmeCorp'],
      projectCodenames: ['ProjectApollo'],
      tablePrefixes: ['t_biz_'],
      customTerms: [{ term: 'CoreGateway', placeholder: '[API_GATEWAY]' }],
      customRegexes: [
        { name: 'ticket_id', pattern: 'ACME-\\d{4,6}', placeholder: '[TICKET]' },
      ],
    };
    await fs.writeFile(rulesPath, JSON.stringify(custom), 'utf8');

    const loaded = await loadOrInitLocalBlacklist(rulesPath);
    const sanitizer = new LocalSanitizer(loaded);

    const { sanitized, meta } = sanitizer.sanitizeText(
      '在 AcmeCorp 的 ProjectApollo 里重构了 CoreGateway，查询 t_biz_order_detail 表解决 ACME-12345 故障。',
    );

    expect(sanitized).toBe(
      '在 [REDACTED_COMPANY_1] 的 [REDACTED_PROJECT_1] 里重构了 [API_GATEWAY]，查询 [REDACTED_TABLE] 表解决 [TICKET] 故障。',
    );
    expect(meta.totalHits).toBe(5);
    expect(meta.ruleCounts.custom_company).toBe(1);
    expect(meta.ruleCounts.custom_project).toBe(1);
    expect(meta.ruleCounts.custom_table_prefix).toBe(1);
    expect(meta.ruleCounts.custom_term).toBe(1);
    expect(meta.ruleCounts['custom_regex:ticket_id']).toBe(1);
  });
});
