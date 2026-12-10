---
description: "为源码版应用的侧栏提供具身波形品牌标识。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-brand-official

[English](README.md) | 中文

## 概述

这个插件在官方构建中将具身波形图标和名称填入侧栏插槽。本地构建使用带具身波形标识的版本标签。Windows 公共版 Profile 通过公共版插件提供侧栏标识、首页图标和波形动画。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用本包

如需通过其他插件提供侧栏标识，请在客户端组合中停用本插件，再为 `sidebar.brand.mark` 和 `sidebar.brand.name` 注册组件。

<a id="model-experience"></a>
## 模型体验

无，本包负责浏览器界面。

#### KV Cache 影响

模型请求的缓存行为独立于这些插槽。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 官方客户端构建使用固定的侧栏图形。需要其他品牌时，更换插槽的注册组件。

<a id="dev-note"></a>
### 开发备注

浏览器入口将两个侧栏插槽一起注册。见 [`src/client/index.ts`](src/client/index.ts)。
