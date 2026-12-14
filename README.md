# 人味 · DeepSeek Harness 0.3.1

朋友说“又下雨了”，角色上轮还在说“我会稳稳地接住你的情绪”。人味会在下一轮给一句短提示，提醒它从眼前那件事开口。至于想抱怨湿掉的鞋，还是想去听雨，留给角色自己。

## 先聊起来

使用 DeepSeek 1214 时沿用 `deepseek-flash` 即可，其他模型也可以使用。请在已安装 DeepSeek Harness（DSH）的终端运行以下命令。下面以 `web` 配置为例，系统有多个配置时，选平时聊天用的那个。

```sh
dsh plugin --profile web add dsh-world-humanlike@0.3.1
```

如果已经从 [GitHub Releases](https://github.com/alont123/dsh-world-humanlike/releases/tag/v0.3.1) 下载了安装包，也可以在文件所在的目录用绝对路径安装。

```sh
dsh plugin --profile web add "$PWD/dsh-world-humanlike-0.3.1.tgz"
```

安装后重启对应的 DSH 服务。运行 `dsh web --dump-config` 查看生效的插件。直接用 Web 聊天就能体验，沿用 DSH 中选好的模型和 API。配置里应出现 `id: humanlike`。

- **轻量模式**随安装生效。没有绑定时，取当前主会话最近 20 分钟内上一轮可见的模型文本。遇到「我会稳稳地接住你的情绪」之类的明显套话时，给当前请求一句短提示。偶尔说「我愣了」、夹句英文或列个清单都不会单独触发。遇到附图、代码或明确要求列步骤、改稿的请求，轻量模式会让开。
- 「轻量闲聊」「角色扮演」「日常陪伴」「自主生活」四种绑定场景也只针对明显话术提醒。一次送来好几条消息，只要里面识别到任务或附件，这批就跳过聊天提醒。
- 轻量模式不建人味档案，不提供工具，也不额外请求模型。DSH 原有的历史记录与模型服务设置保持不变。要停用它，可配置 `styleWhenUnbound: false`。
- **长期档案**适合想让角色记住兴趣、关系和日常的用户。按主会话绑定，允许角色使用人味工具。配置了任何绑定后，未绑定会话不再加载轻量模式。

## 给一个会话开长期档案

想改配置时，先备份 `$DSH_HOME/profiles/web/cordis.patch.yml`（默认在 `$HOME/.dsh/profiles/web/`）。空文件里的 `[]` 可以替换成下面这段。已有配置时把条目合进原来的顶层数组，已有同名 `id` 时只改对应条目。用 `dsh web --dump-config` 检查，再重启服务。

```yaml
- id: humanlike
  config:
    bindings:
      - id: friend
        sessionId: "换成目标 DSH 主会话的 ID"
        silentMode: true
        enableStudioTool: false
```

`id` 是本地档案名，长期使用请保持不变。`sessionId` 是 DSH 的会话标识。角色名、QQ 号和群号都不能代替它。每份档案只绑定一个主会话，子代理不继承。档案默认在 `$DSH_HOME/worlds/humanlike/<id>/humanlike/`，也可以用 `config.dataDir` 改档案根目录。迁移时先停服，备份整个根目录与配置。

| 想做的事 | 对应设置 |
| --- | --- |
| 聊天时顺便看提醒 | 在绑定中设 `silentMode: true`。省略时默认允许主动唤醒，可能消耗模型额度 |
| 临时暂停主动搭话 | `paused: true`。彻底停用这份绑定可设 `enabled: false` |
| 管理兴趣手记 | 只在可信会话中显式启用 `enableStudioTool: true`，可让角色通过 `humanlike_studio` 新增、暂停、恢复或移除兴趣 |
| 自选模块 | 在绑定中设 `humanlike.preset: custom`，按需设置 `humanlike.modules`。可选 `companion`、`group`、`strong_model` 等预设 |
| 体验口风参照 | 在 `custom` 下开启 `humanlike.modules.voice`。自动学习需另开 `humanlike.voice.learn.enabled`，学习可能在本地暂存原句，可用 `humanlike.voice.learn.bufferCap: 0` 关闭原句缓冲 |

长期档案会写入本地数据，启用的模块可将相关摘要带给你选择的模型。管理工具还可读写自定义提示、关系、足迹并导入导出备份，因此默认关闭。**从 0.1.x 升级**时请特别检查此开关，以及之前未绑定的会话是否要保留轻量模式。DSH 版使用原生配置和工具，不带 Cortico 的网页养成台。

## 选场景和看开销

已有绑定可以在 `sessionId` 同级选 `preset`。留空会沿用 `humanlike.preset` 和原来的开关。没有绑定时，默认的临时语感提醒照常工作。

| 绑定场景 | 挂载内容 |
| --- | --- |
| `light_chat` | 精简语感与手动规则，无子模块和普通人味工具。显式开启的管理工具仍保留 |
| `roleplay` | 角色视角、已收录口风与内在情绪 |
| `daily` | 交情、共同经历、作息、精力心境与内在情绪 |
| `autonomous` | 日常陪伴加时间感和惦记。允许唤醒时可能消耗额外额度 |
| `custom` | 按 `humanlike.modules` 单独调整，原有三个旧预设也可以继续用 |

四个新预设都不自动学话、不挂载联网查词与本机观察。前三个也不会开启后台唤醒。原有 `group` 场景含可访问外站的查词工具。切回自定义会恢复已有配置。绑定仍是长期档案，想要无档案模式请保留空绑定。

已经显式开启管理工具时，可请求 `humanlike_studio` 的 `footprint` 方法查看本会话当前模块和开销。返回值包含环境前缀、适配后的工具声明、可能的唤醒、联网和留存说明，不含对话或提示原文。token 按 UTF-8 字节数除以 2.2 粗估，未计宿主封装、调用回执与缓存。不要为查看账单给不受信任的角色额外开放管理权限。

## 搭配会意

人味关心说话的口气，[会意](https://github.com/alont123/dsh-world-huiyi-alont1)关心这句话放在上下文里是什么意思。两个插件可以独立使用。想同时安装可以运行 `dsh plugin --profile web add dsh-world-humanlike dsh-world-huiyi-alont1`。

卸载时先移走自己的 `id: humanlike` 配置条目，再运行 `dsh plugin --profile web remove dsh-world-humanlike` 并重启。卸载不会主动清理长期档案。

## 开发与验证

使用 Node.js 24 运行 `npm ci`、`npm test`、`npm pack --dry-run`。插件构建目标为 Node 22，运行完整 DSH 时遵循宿主的 Node 版本要求。

在 DSH 0.2.2-rc.5 和 0.3.0-rc.2 的真实会话、工具、系统提示与 agent loop 上做过联测。测试使用固定回复的离线模型，覆盖四种场景同装、五会话隔离、卸载后继续对话。这里验证的是接入行为，具体聊天效果也取决于模型、角色设定和历史。

核心以 Cortico 人味 0.9.9 为基础，已同步 0.9.12 的语感提示与套话识别调整。本仓库保留单会话的 DSH 适配。第三方组件的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

[人味 GitHub](https://github.com/alont123/dsh-world-humanlike) · [人味 npm](https://www.npmjs.com/package/dsh-world-humanlike) · [会意 GitHub](https://github.com/alont123/dsh-world-huiyi-alont1) · [会意 npm](https://www.npmjs.com/package/dsh-world-huiyi-alont1)
