---
name: add-tests
description: Add focused regression tests for existing behaviour without changing production code semantics.
---

# 补测试

本技能只提供方法，不授予任何权限；能用的工具、路径和命令以平台授权快照与闸门为准。

1. 先读被测代码和已有测试的组织方式、命名和夹具，沿用现有测试框架，不引入新依赖。
2. 按行为列用例：正常路径、边界值、错误路径、并发或重复调用（如适用）。每个用例只断言一件事。
3. 测试必须基于当前代码的真实行为；发现疑似缺陷时如实记录，不为了让测试通过而修改断言或业务代码。
4. 不放宽、跳过或删除已有测试。
5. 交付说明列出新增用例覆盖了哪些行为，以及仍未覆盖、需要人工判断的部分。
