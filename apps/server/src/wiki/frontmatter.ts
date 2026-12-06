/**
 * Wiki Markdown Frontmatter 解析与序列化工具。
 * 保证每篇词条文件顶部都严格携带符合 WikiFrontmatterSchema 的 YAML 元数据，
 * 为后续程序确定性重建 index.md、按标签检索以及记录来源简报提供结构化基础。
 */
import YAML from 'yaml';
import { WikiFrontmatterSchema, type WikiFrontmatter } from '@devbrain/shared';

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * 解析带 YAML Frontmatter 的 Markdown 字符串，并校验必填元数据字段。
 */
export function parseWikiMarkdown(raw: string): {
  frontmatter: WikiFrontmatter;
  contentMd: string;
} {
  const match = raw.match(FRONTMATTER_REGEX);
  if (!match) {
    throw new Error('Wiki Markdown is missing valid YAML frontmatter block');
  }

  const [, yamlBlock, body] = match;
  const parsedYaml = YAML.parse(yamlBlock ?? '');
  const frontmatter = WikiFrontmatterSchema.parse(parsedYaml);

  return {
    frontmatter,
    contentMd: (body ?? '').trim(),
  };
}

/**
 * 校验元数据并序列化为标准的「YAML Frontmatter + Markdown 正文」文本。
 */
export function serializeWikiMarkdown(
  frontmatter: WikiFrontmatter,
  contentMd: string,
): string {
  const validated = WikiFrontmatterSchema.parse(frontmatter);
  const yamlText = YAML.stringify(validated, {
    lineWidth: 0,
  }).trimEnd();
  const normalizedBody = contentMd.trim();

  return `---\n${yamlText}\n---\n\n${normalizedBody}\n`;
}
