---
name: evidence-report
description: Submit a structured report with fixed-baseline file and line evidence, explicit deferrals, and honest verification limits.
---

# 证据汇报

报告包含摘要、需求覆盖章节、可行动发现、引用证据与限制。每条证据声明来源类型 design/code/test/scope、仓库相对路径、准确一基起止行和支持的结论。引文必须是文件中的实际连续内容，不用解释文字冒充引文。

发现引用现有证据 ID，说明触发条件、实际影响和建议；对推断明确标注。没有发现允许空发现列表，但评审范围和证据仍须完整。

只经平台完成工具提交结构化产物，不能自行选磁盘路径或写被评审仓库。平台核验基线和证据后才进入待验收；缺证据时按失败原因补全，不输出虚构测试、MR或提交。
