# dsh-ZeroScript-Free · Luau 静态审计与技能插件 — 中文介绍

## 1. 它是什么
这是一个把 ZeroScript Free 纯静态能力集成到 DeepSeek Harness 的插件。它以原生 zs_* 工具提供 60 门 Luau 静态审计、19 个起步模块和 17 本 playbook，不依赖 Roblox Studio。

## 2. 主要功能
1. 使用 zs_audit_luau 对 Luau 文件、目录或内联代码执行静态审计。
2. 每条发现带门禁编号、优先级、文件和修复建议。
3. 提供 19 个经过整理的 Luau 起步模块和 17 本 playbook。
4. 附带上游 vendor 资产、NOTICE、测试与完整文档，可离线使用。

## 3. 环境与依赖
需要 DeepSeek Harness 与 Node.js ≥ 20，不需要第三方 npm 运行时包。归档包含 lib/、locale/、icon.svg、cordis.patch.yml、vendored ZeroScript-Free 资产、tests、NOTICE/许可证与文档。

## 4. 安装
下载 dsh-zeroscript-free-1.0.3.zip 并解压，按 DSH 本地插件方式加载启用。如需复核归档完整性，使用随附的 .sha256 文件与 .BUILD_INFO.json。

## 5. 使用方式
在 DSH 会话中调用 zs_audit_luau 审计 Luau 代码，使用 zs_modules 和 zs_playbooks 浏览模块与实操指南。静态审计结果用于辅助定位问题，仍需人工复核。

## 6. 发布包与校验
当前发布版本为 **1.0.3**。发布文件包括 `dsh-zeroscript-free-1.0.3.zip`、SHA-256 校验文件和构建元数据；可在仓库的 `releases/` 目录及本版本 GitHub Release 附件中获取。下载后请核对校验值。

## 7. 兼容性与边界
此插件仅提供静态审计与资料，不连接 Roblox Studio，不执行游戏运行态验证；上游 ZeroScript 自身变更另行查看 vendor 内日志。本版本只做发布维护，静态审计与 vendor 逻辑不变。
