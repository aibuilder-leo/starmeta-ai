import { describe, expect, it } from 'vitest';
import { acceptanceMappingProblem } from '../src/acceptance-mapping';

/**
 * Y1-2（第三轮复核问题 1）：只读评审或项目未配置命令时，不能用“必须列出已配置命令”
 * 这种模型做不到的指引，否则模型在同一轮反复改计划仍被拒（Y5 回放 `v2_review_readonly`）。
 */
describe('acceptance mapping rejection copy', () => {
  const requiredMapping = { text: '运行测试', commandIds: [], required: true };

  it('says the platform has no configured command and asks to drop or unrequire the mapping', () => {
    const message = acceptanceMappingProblem(['运行测试'], [requiredMapping], []);
    expect(message).toContain('计划验收项与命令映射不一致');
    expect(message).toContain('当前没有平台已配置的命令：请去掉该映射，或改为 required:false，由人工核对');
    expect(message).not.toContain('至少列出一个平台已配置的命令 id');
  });

  it('keeps the existing command guidance when commands are configured', () => {
    const message = acceptanceMappingProblem(['运行测试'], [requiredMapping], ['test-1']);
    expect(message).toContain('计划验收项与命令映射不一致');
    expect(message).toContain('required:true 的映射必须至少列出一个平台已配置的命令 id');
    expect(message).not.toContain('当前没有平台已配置的命令');
  });

  it('keeps the generic copy when the caller does not know the configured commands', () => {
    const message = acceptanceMappingProblem(['运行测试'], [requiredMapping]);
    expect(message).toContain('required:true 的映射必须至少列出一个平台已配置的命令 id');
  });

  it('keeps the no-command copy for read-only reviews rejected on unknown commands', () => {
    const message = acceptanceMappingProblem(['引用 README 行'], [{ text: '引用 README 行', commandIds: ['missing-command'], required: true }], []);
    expect(message).toContain('当前没有平台已配置的命令：请去掉该映射，或改为 required:false，由人工核对');
  });

  it('accepts a compliant mapping', () => {
    expect(acceptanceMappingProblem(['运行测试'], [{ text: '运行测试', commandIds: ['test-1'], required: true }], ['test-1'])).toBeNull();
  });
});
