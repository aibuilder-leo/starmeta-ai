---
name: minimal-change
description: Make the smallest authorized coding change after plan confirmation and retain the original acceptance boundary.
---

# 最小修改

此方法仅适用于已确认的 Coding 任务；Review 和理解阶段不得使用写入能力。

先检查当前计划、允许路径、禁止项和前轮失败原因。修改直接解决问题的最小代码面，保留已有风格及接口兼容；接口变化先更新契约。平台拒绝路径或工具时停止该动作，不改用其他工具绕过。

不得修改保护路径、放宽测试、重写用户无关改动或直接发布。缺少授权的范围需重新确认。交付提出候选，由平台提交并验证实际 SHA。
