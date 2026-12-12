---
name: regression-evidence
description: Interpret independently executed project checks, tie evidence to the verified SHA, and leave unmeasured criteria unverified.
---

# 回归与证据

识别改动应影响的行为及原来失败的具体场景。测试命令来自平台版本化配置，模型不能用自报通过替代平台复跑，也不能通过Skill启用shell、下载依赖或改命令。

读取平台验证回执，区分通过、失败、未执行和未知。只把实际关联命令及候选 SHA 的证据映射到对应验收项；没有性能、权限或业务证据时保持未验证。

Review 不执行测试，只可阅读已有测试代码并明确“静态检查，未运行”。测试源码表明覆盖意图，不证明本次测试已通过。
