# Changelog

## 0.1.0

- 首次发布 DeepSeek Harness（DSH）全功能人味养娃扩展，完整适配 `cortico-world-humanlike-alont1@0.9.2`：
  - 支持全部 10 大子模块（`affinity`、`life`、`together`、`mind`、`pulse`、`learn`、`clock`、`real`、`voice`、`feeling`）及多合一紧凑工具模式（`compactTools`）。
  - 完整继承自主念头与待分享口袋（`humanlike_agency`）、统一节律闸门与婉拒退避（`humanlike_feedback`）、健康自检（`humanlike_doctor`）、AI 腔哨兵与长文弱信号轻自检（`OutputHygiene`）、长期偏好蒸馏过滤、隔夜情绪余温、自定义模块 `scope` 真裁剪与 600 字前缀体检。
  - 新增 DSH 专用 `humanlike_studio` 管理工具，无需额外 WebUI 即可管理自定义提示词/模块、偏好、足迹、群内角色网、AI 腔复盘明细与 11 份状态 JSON 备份恢复。
  - 按 DSH 主会话 `sessionId` 严格隔离数据目录与工具作用域，拒绝子会话误挂，内置 `skills/humanizer/SKILL.md`。
