# Changelog

## 0.3.0-rc.1 · 2026-12-13

- 绑定支持四种新场景，兼容已有配置和无绑定的轻量提醒。新增管理工具只读方法 footprint，按 DSH 实际声明单独计量工具。

## 0.2.0 · 2026-12-12

- 同步人味 0.9.7 核心，加入兴趣手记与语感提醒。空绑定可直接使用轻量模式。
- 修复 DSH 步骤准入、首轮挂载、消息来源、序号映射与运行时提示刷新。独立主会话隔离工具和状态。
- 养成台管理工具改为显式开启。升级前请查看 README 中的轻量模式和管理工具设置。

## 0.1.1

- 同步 `cortico-world-humanlike-alont1@0.9.3` 核心升级：
  - 情绪引擎深化：写入惯性（`inertiaMix=0.6`）、有原因情绪 90 分钟保持（`causeHoldMinutes=90`）、心情词 40 分钟防抖（`labelHoldMinutes=40`）、`note` 摘要与信任轴消歧。
  - 安全护栏（`safety/`）：防路径穿越、无损落盘校验（`-0` 归一化为 `0`）、不可重试错误快速止损、破坏性操作原子滚动授权账本。
  - 提示词与 Bug 修复：修复作息语气“困了+精力充足”矛盾、`compactTools` 工具名口径统一、清零硬禁令词与空状态占位废话。

## 0.1.0

- 首次发布 DeepSeek Harness（DSH）全功能人味养娃扩展，完整适配 `cortico-world-humanlike-alont1@0.9.2`：
  - 支持全部 10 大子模块（`affinity`、`life`、`together`、`mind`、`pulse`、`learn`、`clock`、`real`、`voice`、`feeling`）及多合一紧凑工具模式（`compactTools`）。
  - 完整继承自主念头与待分享口袋（`humanlike_agency`）、统一节律闸门与婉拒退避（`humanlike_feedback`）、健康自检（`humanlike_doctor`）、AI 腔哨兵与长文弱信号轻自检（`OutputHygiene`）、长期偏好蒸馏过滤、隔夜情绪余温、自定义模块 `scope` 真裁剪与 600 字前缀体检。
  - 新增 DSH 专用 `humanlike_studio` 管理工具，无需额外 WebUI 即可管理自定义提示词/模块、偏好、足迹、群内角色网、AI 腔复盘明细与 11 份状态 JSON 备份恢复。
  - 按 DSH 主会话 `sessionId` 严格隔离数据目录与工具作用域，拒绝子会话误挂，内置 `skills/humanizer/SKILL.md`。
