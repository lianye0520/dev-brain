/**
 * 前端知识大目录显示与配色辅助工具。
 * 将底层目录 slug（如 career、knowledge 或用户自定义目录）映射为中文名、归档标记和徽章样式。
 */
import type { KnowledgeCategoryConfig } from '@devbrain/shared';

export interface CategoryDisplayMeta {
  slug: string;
  name: string;
  archived: boolean;
  badgeClassName: string;
}

const CUSTOM_BADGE_PALETTE = [
  'bg-sky-50 text-sky-700 border-sky-200',
  'bg-amber-50 text-amber-800 border-amber-200',
  'bg-indigo-50 text-indigo-700 border-indigo-200',
  'bg-teal-50 text-teal-700 border-teal-200',
  'bg-rose-50 text-rose-700 border-rose-200',
] as const;

/**
 * 获取指定目录 slug 的前端展示元信息；若该目录尚未出现在当前配置中则回退显示原 slug。
 */
export function getCategoryMeta(
  slug: string,
  categories: KnowledgeCategoryConfig[],
): CategoryDisplayMeta {
  const index = categories.findIndex((c) => c.slug === slug);
  const found = index >= 0 ? categories[index] : undefined;

  let badgeClassName = 'bg-slate-100 text-slate-700 border-slate-200';
  if (slug === 'career') {
    badgeClassName = 'bg-emerald-50 text-emerald-700 border-emerald-200';
  } else if (slug !== 'knowledge') {
    const paletteIdx =
      index >= 0
        ? index % CUSTOM_BADGE_PALETTE.length
        : hashSlug(slug) % CUSTOM_BADGE_PALETTE.length;
    badgeClassName = CUSTOM_BADGE_PALETTE[paletteIdx] ?? badgeClassName;
  }

  return {
    slug,
    name: found?.name ?? slug,
    archived: found?.archived ?? false,
    badgeClassName,
  };
}

/** 获取尚未归档的活跃大目录列表 */
export function getActiveCategories(
  categories: KnowledgeCategoryConfig[],
): KnowledgeCategoryConfig[] {
  return categories.filter((c) => !c.archived);
}

function hashSlug(slug: string): number {
  let acc = 0;
  for (let i = 0; i < slug.length; i += 1) {
    acc = (acc * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return acc;
}
