---
name: nonprod-release
description: Prepare a non-production release by verifying target, commit and pipeline state before requesting it, then watch the pipeline and record the result.
---

# 非生产发布

本文只写发布方法，不授予权限。生产发布、合并与推受保护分支不在方法范围内。

## 1 发布前核对

目标环境必须在项目的发布环境清单内且属于非生产；清单外或生产一律不做，交回平台确认。核对提交 SHA、目标分支与基线，确认工作项已通过验证且没有未处理的阻断问题。确认发布窗口与依赖（上游服务、配置、数据库迁移）就绪。

## 2 请求发布

用 `starmate_release_request` 提交目标与提交；由平台校验目标与提交并开闸门，不自行拼接发布命令、不点击页面执行发布。记录操作键（opKey）与请求参数，便于之后对账与去重。

## 3 观察流水线

用 `starmate_pipeline_status` 只读查看阶段与状态，记录开始/结束时间与失败阶段。失败时读取失败阶段日志，区分环境、依赖、代码与本轮变更导致的问题。

## 4 发布后回看

回看监控指标与错误日志是否在发布后变化；出现异常立即报告并停止后续动作。发布记录包括目标、SHA、流水线 ID、各阶段结果、观察窗口与结论。

## 5 边界

不合并、不推送受保护分支、不删除远端分支、不读取或输出凭证、不修改监控告警规则。缺少授权的目标交回平台确认，不自行扩大范围。
