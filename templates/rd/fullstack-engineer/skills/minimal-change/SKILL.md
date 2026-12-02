---
name: minimal-change
description: Make the smallest authorized coding change after plan confirmation and retain the original acceptance boundary.
---

# 最小修改

此方法仅适用于已确认的 Coding 任务；Review 和理解阶段不得使用写入能力。

修改已有文件时先读取目标区间，用 `starmate_edit_file` 和读取结果的哈希只替换相关片段。创建文件或整体重写才用 `starmate_write_file`。原文匹配失败时根据错误重新读取并补充上下文。

先检查当前计划、允许路径、禁止项和前轮失败原因。修改直接解决问题的最小代码面，保留已有风格及接口兼容；接口变化先更新契约。平台拒绝路径或工具时停止该动作，不改用其他工具绕过。

不得修改保护路径、放宽测试、重写用户无关改动或直接发布。缺少授权的范围需重新确认。交付提出候选，由平台提交并验证实际 SHA。

依赖清单（`package.json`、`pnpm-lock.yaml` 等）与构建/部署配置是高风险变更：写入后平台会开确认闸门，此时停下等确认，不自行批准、不绕过闸门继续交付，也不要改用其它工具重复同一写入。
路径一律使用仓库相对路径，列根目录用 `.`；平台拒绝某个路径后停止该动作并说明原因。每个执行回合结束前用 `starmate_finish` 提交交付意图。
