---
name: bug-fix
description: Reproduce a reported defect, fix the root cause inside the published plan scope, and prove it with a failing-then-passing check.
---

# 缺陷修复

本技能只提供方法，不授予任何权限；能用的工具、路径和命令以平台授权快照与闸门为准。

1. 先复现：根据描述定位入口、相关模块和最近改动，写出“输入 → 期望 → 实际”。无法复现时在计划里写明假设，不猜测修复。
2. 找根因：沿调用链确认出错位置，区分根因与症状；同一根因的其他触发点一并列出。
3. 先补一个能失败的检查（单元测试或约定命令），再做最小修改让它通过；不顺手重构无关代码。
4. 改动超出计划路径、需要改依赖或构建配置时，停下由平台闸门处理，不绕过。
5. 交付说明写清：根因、改动点、新增检查、未覆盖的场景（标为未验证）。
