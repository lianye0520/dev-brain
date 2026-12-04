/**
 * 根目录 Vitest 测试配置。
 * 统一在 Node 环境下发现并运行 packages/* 与 apps/* 中的全部单元/集成测试。
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts'],
  },
});
