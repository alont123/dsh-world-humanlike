/**
 * dsh-world-humanlike — DeepSeek Harness（DSH）全功能人味养娃扩展。
 *
 * 完整复用 cortico-world-humanlike-alont1@0.9.2 的全部 10 大子模块、自主念头引擎、
 * 统一节律闸门、AI 腔哨兵（含长文弱信号轻自检）、自定义模块 scope 真裁剪与 600 字前缀体检，
 * 通过 Cordis 插件契约按 sessionId 隔离挂载，支持一机养多娃、互不串味。
 */
import { readFileSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function resolveDefaultDshHome(): string {
  const env = process.env.DSH_HOME?.trim()
  return env ? resolve(env) : join(homedir(), '.dsh')
}

import { HumanlikeWorld } from '../vendor/humanlike-core/world.ts'
import {
  createDshWorldHost,
  DshWakeQueue,
  extractTextFromSessionEvent,
  type DshAgentLike,
  type DshContextLike,
  type DshSessionEventLike,
} from './host-bridge.ts'
import {
  Config,
  resolveBindingHumanlikeConfig,
  stripUnsupportedJsonSchema,
  validateBindings,
  validateToolParams,
  type DshHumanlikePluginConfig,
  type HumanlikeBinding,
} from './schema.ts'

export const name = 'humanlike'
export const inject = ['agents', 'tools', 'systemPrompt', 'sessions'] as const
export { Config }

const ENV_PROMPT_PATH = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url))

const STUDIO_TOOL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    method: {
      type: 'string',
      enum: [
        'overview',
        'previewPrompt',
        'saveCustomPrompt',
        'upsertCustomModule',
        'toggleCustomModule',
        'deleteCustomModule',
        'updatePersonProfile',
        'setPersonScore',
        'upsertGroupRole',
        'removeGroupRole',
        'removePreference',
        'clearFootprints',
        'clearRecentClicheHits',
        'exportBackup',
        'importBackup',
      ],
      description: '要执行的人味养成台操作。',
    },
    payload: {
      type: 'object',
      description: '对应操作的参数对象（如 { topic } / { groupId, member, label } / { rpBoostMode, customPrompt }）。',
    },
  },
  required: ['method'],
}

async function mountResident(
  ctx: DshContextLike,
  opts: {
    agent: DshAgentLike
    binding: HumanlikeBinding
    directory: string
    wakeDebounceMs: number
    isMounted: () => boolean
  },
): Promise<void> {
  const { agent, binding, directory, wakeDebounceMs, isMounted } = opts
  const ac = new AbortController()
  const inflight = new Set<Promise<unknown>>()
  let disposed = false

  await mkdir(directory, { recursive: true, mode: 0o700 })
  if ((await lstat(directory)).isSymbolicLink()) {
    throw new Error(`人味数据目录不能是符号链接：${directory}`)
  }

  const cfg = resolveBindingHumanlikeConfig(binding)
  const timezone = binding.timezone || 'Asia/Shanghai'
  const world = new HumanlikeWorld({ cfg, dataDir: directory, timezone })
  const template = readFileSync(ENV_PROMPT_PATH, 'utf8')
  let cachedPrompt = ''
  let refreshing = false

  const refreshPrompt = async (): Promise<void> => {
    if (disposed || refreshing) return
    refreshing = true
    try {
      const vars = await world.envPromptVars()
      let rendered = template
      for (const [k, v] of Object.entries(vars)) {
        rendered = rendered.replaceAll(`{{${k}}}`, v ?? '')
      }
      cachedPrompt = rendered.trim()
    } catch (err) {
      ctx.logger?.warn?.(`[dsh-humanlike:${binding.id}] 刷新前缀失败：${String(err)}`)
    } finally {
      refreshing = false
    }
  }

  const currentAgent = () => (!disposed && !ac.signal.aborted && isMounted() ? ctx.agents.get(agent.id) : undefined)
  const isOwner = () => currentAgent()?.id === binding.sessionId
  const wakeQueue = new DshWakeQueue(
    ctx,
    currentAgent,
    binding.id,
    wakeDebounceMs,
    () => !isOwner() || Boolean(binding.silentMode) || Boolean(binding.paused),
  )

  const host = createDshWorldHost({
    ctx,
    currentAgent,
    wakeQueue,
    identity: binding.id,
    sessionId: binding.sessionId,
    onRefreshPrompt: () => { void refreshPrompt() },
  })

  const outputTap = world.outputTap()

  ctx.effect(() => async () => {
    disposed = true
    ac.abort()
    await wakeQueue.stop()
    await world.stop()
    await Promise.allSettled([...inflight])
  })

  // 1. 注册全部人味工具（含 10 大子模块 + agency + feedback + doctor）
  for (const tool of world.tools()) {
    const rawParams = (tool.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>
    const strippedParams = stripUnsupportedJsonSchema(rawParams)
    ctx.tools.register(
      {
        name: tool.name,
        description: tool.description,
        parameters: strippedParams,
        output: {
          schema: {},
          render: (_input: unknown, output: unknown) => [
            { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) },
          ],
        },
        async execute(args: Record<string, unknown>, execCtx: { agent?: { id?: string }; signal?: AbortSignal }) {
          if (!isOwner() || execCtx.agent?.id !== binding.sessionId) {
            throw new Error('人味档案身份与当前 DSH 会话不匹配')
          }
          validateToolParams(rawParams, strippedParams, args)
          const signal = execCtx.signal ? AbortSignal.any([ac.signal, execCtx.signal]) : ac.signal
          signal.throwIfAborted()
          // 同步通知 OutputTap 记录工具调用（用于跨渠道足迹与工具回执防说明书检测）
          outputTap?.onEvent?.({
            type: 'response.output_item.done',
            item: { type: 'function_call', name: tool.name, arguments: JSON.stringify(args ?? {}) },
          } as never)
          const p = Promise.resolve(tool.handler(args, { signal, role: agent.id, log: host.log } as never))
          inflight.add(p)
          try {
            const res = await p
            void refreshPrompt()
            if (typeof res === 'string') return res
            if (res && typeof res === 'object' && 'failed' in res && (res as { failed?: boolean }).failed) {
              throw new Error(String((res as { text?: string }).text ?? '人味工具执行失败'))
            }
            return res && typeof res === 'object' && 'text' in res ? String((res as { text?: string }).text) : JSON.stringify(res)
          } finally {
            inflight.delete(p)
          }
        },
      },
      { when: ({ agent: a }: { agent?: { id?: string } }) => isOwner() && a?.id === binding.sessionId },
    )
  }

  // 2. 可选注册 DSH 专用 humanlike_studio 管理工具（无 WebUI 时也能管理偏好/足迹/角色/自定义模块/备份）
  if (binding.enableStudioTool !== false) {
    const strippedStudio = stripUnsupportedJsonSchema(STUDIO_TOOL_SCHEMA)
    ctx.tools.register(
      {
        name: 'humanlike_studio',
        description: '管理人味养成台状态（overview/previewPrompt/saveCustomPrompt/upsertCustomModule/upsertGroupRole/removePreference/clearFootprints/clearRecentClicheHits/exportBackup/importBackup）。',
        parameters: strippedStudio,
        output: {
          schema: {},
          render: (_input: unknown, output: unknown) => [
            { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output, null, 2) },
          ],
        },
        async execute(args: { method: string; payload?: Record<string, unknown> }, execCtx: { agent?: { id?: string } }) {
          if (!isOwner() || execCtx.agent?.id !== binding.sessionId) {
            throw new Error('人味档案身份与当前 DSH 会话不匹配')
          }
          validateToolParams(STUDIO_TOOL_SCHEMA, strippedStudio, args)
          const invoke = (world as unknown as { invokeStudio(m: string, a: unknown[]): Promise<unknown> }).invokeStudio.bind(world)
          const res = await invoke(args.method, [args.payload ?? {}])
          void refreshPrompt()
          return res
        },
      },
      { when: ({ agent: a }: { agent?: { id?: string } }) => isOwner() && a?.id === binding.sessionId },
    )
  }

  // 3. 挂载动态系统提示词段
  ctx.systemPrompt.section({
    name: 'world:humanlike',
    order: 500,
    interpolate: false,
    text: (pCtx) => (isOwner() && pCtx.agent?.id === binding.sessionId ? cachedPrompt : ''),
  })

  // 4. 桥接 DSH 会话入站/出站事件 → HumanlikeWorld.onEvent + OutputTap
  const onSessionEvent = (payload: { agent?: DshAgentLike; event?: DshSessionEventLike }) => {
    const targetAgent = payload?.agent
    if (!targetAgent || targetAgent.id !== binding.sessionId || !isOwner()) return
    const ev = payload.event
    if (!ev) return
    const text = extractTextFromSessionEvent(ev)
    if (!text) return
    const role = ev.message?.role ?? ev.role
    if (role === 'user' && ev.message?.source?.kind !== 'humanlike') {
      void world.onEvent({
        origin: 'external',
        source: 'dsh',
        type: 'message',
        senderKey: `dsh:c2c:${binding.sessionId}`,
        text,
        ts: new Date().toISOString(),
        meta: { sessionId: binding.sessionId, target: { kind: 'c2c' } },
      } as never).then(() => refreshPrompt())
    } else if (role === 'assistant') {
      outputTap?.onEvent?.({ type: 'response.output_text.delta', delta: text } as never)
      outputTap?.onRoundEnd?.()
      void refreshPrompt()
    }
  }

  ctx.on('agent/session', onSessionEvent)
  ctx.on('agent/inbox', (payload: { agent?: DshAgentLike }) => {
    if (payload?.agent?.id === binding.sessionId && isOwner()) void refreshPrompt()
  })
  ctx.on('agent/pre-step', (payload: { agent?: DshAgentLike }) => {
    if (payload?.agent?.id === binding.sessionId && isOwner()) void refreshPrompt()
  })

  await world.start(host as never)
  await refreshPrompt()
}

export async function apply(ctx: DshContextLike, config: DshHumanlikePluginConfig): Promise<void> {
  const bindings = config.bindings ?? []
  validateBindings(bindings)
  const rootDir = resolve(config.dataDir || join(resolveDefaultDshHome(), 'worlds', 'humanlike'))
  const mounted = new Map<string, { scopeUid: number; active: boolean; fiber?: { dispose: () => Promise<void> } }>()
  const locks = new Map<string, Promise<void>>()
  let pluginDisposed = false

  const serialize = (id: string, fn: () => Promise<void>): Promise<void> => {
    const next = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
    locks.set(id, next)
    void next.finally(() => { if (locks.get(id) === next) locks.delete(id) }).catch(() => {})
    return next
  }

  ctx.effect(() => async () => {
    pluginDisposed = true
    for (const entry of mounted.values()) entry.active = false
    await Promise.allSettled([...locks.values()])
    await Promise.allSettled([...mounted.values()].map((e) => e.fiber?.dispose()))
    mounted.clear()
  })

  const tryMount = (agent: DshAgentLike) =>
    serialize(agent.id, async () => {
      if (pluginDisposed) return
      const binding = bindings.find((b) => b.enabled !== false && b.sessionId === agent.id)
      if (!binding) return
      if (agent.session.header?.origin === 'subagent' || (agent.session.header?.delegationDepth ?? 0) > 0) {
        ctx.logger?.warn?.(`[dsh-humanlike:${binding.id}] 忽略子会话 ${agent.id}（人味档案仅绑定主会话）`)
        return
      }
      const prev = mounted.get(agent.id)
      if (prev?.active && prev.scopeUid === agent.ctx.fiber.uid) return
      if (prev) {
        prev.active = false
        await prev.fiber?.dispose()
      }
      if (pluginDisposed) return

      const entry: { scopeUid: number; active: boolean; fiber?: { dispose: () => Promise<void> } } = {
        scopeUid: agent.ctx.fiber.uid,
        active: true,
      }
      mounted.set(agent.id, entry)
      const isMounted = () => entry.active && mounted.get(agent.id) === entry && !pluginDisposed
      const fiber = agent.ctx.plugin({
        name: `humanlike-resident:${binding.id}`,
        inject,
        apply: (childCtx: DshContextLike) =>
          mountResident(childCtx, {
            agent,
            binding,
            directory: join(rootDir, binding.id),
            wakeDebounceMs: config.wakeDebounceMs ?? 1500,
            isMounted,
          }),
      })
      entry.fiber = fiber
      try {
        await fiber
      } catch (err) {
        entry.active = false
        if (mounted.get(agent.id) === entry) mounted.delete(agent.id)
        await fiber.dispose().catch(() => {})
        throw err
      }
    })

  ctx.on('agent/created', ({ agent }: { agent: DshAgentLike }) => {
    void tryMount(agent).catch((err) => ctx.logger?.error?.(`[dsh-humanlike] 挂载失败：${String(err)}`))
  })

  ctx.on('agent/disposed', ({ agent }: { agent: DshAgentLike }) => {
    const entry = mounted.get(agent.id)
    if (!entry || entry.scopeUid !== agent.ctx.fiber.uid) return
    entry.active = false
    void serialize(agent.id, async () => {
      await entry.fiber?.dispose()
      if (mounted.get(agent.id) === entry) mounted.delete(agent.id)
    }).catch((err) => ctx.logger?.warn?.(`[dsh-humanlike] 卸载失败：${String(err)}`))
  })

  for (const agent of ctx.agents.list()) {
    await tryMount(agent)
  }
}
