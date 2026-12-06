/**
 * 本地自定义脱敏黑名单规则定义与加载器。
 * 隐私边界护栏：该文件只存放在用户工作电脑本机（默认 ~/.devbrain/sanitize-rules.json），
 * 绝不上传云端也不设 Web 编辑页，由用户按需填写公司名、内部项目代号和核心表前缀。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/** 纯文本替换条目 */
export const CustomTermRuleSchema = z.object({
  term: z.string().min(1),
  placeholder: z.string().min(1),
});

/** 自定义正则替换条目 */
export const CustomRegexRuleSchema = z.object({
  name: z.string().min(1),
  pattern: z.string().min(1),
  placeholder: z.string().min(1),
});

/** 本地自定义脱敏黑名单结构 */
export const CustomSanitizeRulesSchema = z.object({
  companyNames: z.array(z.string().min(1)).default([]),
  projectCodenames: z.array(z.string().min(1)).default([]),
  tablePrefixes: z.array(z.string().min(1)).default([]),
  customTerms: z.array(CustomTermRuleSchema).default([]),
  customRegexes: z.array(CustomRegexRuleSchema).default([]),
});
export type CustomSanitizeRules = z.infer<typeof CustomSanitizeRulesSchema>;

/** 首次运行自动生成的空模板 */
export const EMPTY_SANITIZE_RULES: CustomSanitizeRules = {
  companyNames: [],
  projectCodenames: [],
  tablePrefixes: [],
  customTerms: [],
  customRegexes: [],
};

/**
 * 读取本地黑名单文件；若尚不存在则以 0600 权限自动初始化一份空模板。
 */
export async function loadOrInitLocalBlacklist(
  filePath: string,
): Promise<CustomSanitizeRules> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return CustomSanitizeRulesSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (!isEnoent(error)) {
      throw error;
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      `${JSON.stringify(EMPTY_SANITIZE_RULES, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    return { ...EMPTY_SANITIZE_RULES };
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === 'ENOENT'
  );
}
