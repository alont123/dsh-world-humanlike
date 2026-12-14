/** 人味 · DSH。每个主会话单独挂载，聊天提示只处理对应会话的可见回复。 */
import { chatStyleTip, skipChatStyle } from '../vendor/humanlike-core/hygiene.ts'
import { readFileSync } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function resolveDefaultDshHome(): string {
  const env = process.env.DSH_HOME?.trim()
  return env ? resolve(env) : join(homedir(), '.dsh')
}

import { effects, MODULE_GUIDE, MODULE_NAMES } from '../vendor/humanlike-core/scenes.ts'
import { HumanlikeWorld } from '../vendor/humanlike-core/world.ts'
import {
  createDshWorldHost,
  DshWakeQueue,
  envelope,
  visible,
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
        'footprint',
        'addInterest',
        'pauseInterest',
        'resumeInterest',
        'dropInterest',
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
      description:
        '对应操作的参数对象（如 { topic } / { groupId, member, label } / { rpBoostMode, customPrompt }）。',
    },
  },
  required: ['method'],
}

type IncomingMessage = { role?: string; source?: { kind?: string }; content?: unknown }

/** 只看这批真实输入。工具续步、带图或混有任务的批次都跳过聊天提醒。 */
function isChatTurn(messages?: readonly IncomingMessage[]): boolean {
  const current = messages?.filter(m => m?.role === 'user' && m.source?.kind === 'user')
  if (!current?.length) return false
  return current.every(({ content }) =>
    Array.isArray(content) &&
    content.every(b => b?.type === 'text' && typeof b.text === 'string') &&
    !skipChatStyle(content.map(b => b.text).join('\n')),
  )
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
  let allowStyle = false
  let refreshing: Promise<void> | undefined
  let dirty = false
  const marker = template.indexOf('{{')
  const prefix = marker < 0 ? template : template.slice(0, marker).trim()
  const dynamic = marker < 0 ? '' : template.slice(marker)

  // 合并并发更新。运行时上下文在 pre-step 返回后由 DSH 再读取一次。
  const refreshPrompt = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    dirty = true
    if (!refreshing)
      refreshing = Promise.resolve()
        .then(async () => {
          while (dirty && !disposed) {
            dirty = false
            const vars = await world.envPromptVars(allowStyle)
            const rendered = dynamic.replace(/\{\{([a-z0-9._-]+)\}\}/gi, (_, key) => vars[key] ?? '')
            if (!disposed) cachedPrompt = rendered.trim()
          }
        })
        .catch(() => {
          cachedPrompt = ''
          ctx.logger?.warn?.('人味本轮未读到提示，继续原会话。')
        })
        .finally(() => {
          refreshing = undefined
        })
    return refreshing
  }

  const currentAgent = () =>
    !disposed && !ac.signal.aborted && isMounted() ? ctx.agents.get(agent.id) : undefined
  const isOwner = () => currentAgent() === agent && agent.id === binding.sessionId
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
    onRefreshPrompt: () => {
      void refreshPrompt()
    },
  })

  const outputTap = world.outputTap()

  ctx.effect(() => async () => {
    disposed = true
    ac.abort()
    await wakeQueue.stop()
    await Promise.allSettled([...inflight, refreshing])
    await world.stop()
  })

  const declarations: { name: string; description: string; parameters: Record<string, unknown> }[] = []
  // 1. 注册全部人味工具（含 10 大子模块 + agency + feedback + doctor）
  for (const tool of world.tools()) {
    const rawParams = (tool.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>
    const strippedParams = stripUnsupportedJsonSchema(rawParams)
    declarations.push({ name: tool.name, description: tool.description, parameters: strippedParams })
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
        async execute(
          args: Record<string, unknown>,
          execCtx: { agent?: { id?: string }; signal?: AbortSignal },
        ) {
          if (!isOwner() || execCtx.agent !== agent) {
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
            return res && typeof res === 'object' && 'text' in res
              ? String((res as { text?: string }).text)
              : JSON.stringify(res)
          } finally {
            inflight.delete(p)
          }
        },
      },
      { when: ({ agent: a }: { agent?: { id?: string } }) => isOwner() && a === agent },
    )
  }

  // 2. 可选注册 DSH 专用 humanlike_studio 管理工具（无 WebUI 时也能管理偏好/足迹/角色/自定义模块/备份）
  if (binding.enableStudioTool === true) {
    const strippedStudio = stripUnsupportedJsonSchema(STUDIO_TOOL_SCHEMA)
    const description =
      '人味养成台。footprint 只读查看模块开销、唤醒、联网与存储，overview 查看状态，其他管理操作见 method。'
    declarations.push({ name: 'humanlike_studio', description, parameters: strippedStudio })
    const footprint = async () => {
      const data = await world.footprint(declarations)
      const behavior = effects(data.preset, data.prefs, data.live)
      const silent = Boolean(binding.silentMode || binding.paused)
      const rows = MODULE_NAMES.filter((id) => data.live[id]).map((id) => ({
        id,
        ...MODULE_GUIDE[id],
        ...data.rows[id],
        wake: !silent && behavior.wake.includes(id),
        network: id === 'learn' ? '查词时访问外站' : id === 'real' ? '可访问配置的控制台' : '无',
      }))
      return {
        preset: data.preset,
        total: data.total,
        base: data.rows.base,
        rows,
        wake: silent ? [] : behavior.wake,
        voiceCollection: behavior.collect,
        candidateCap: behavior.collect ? data.prefs.buffer : 0,
        note: 'UTF-8 字节数除以 2.2 粗估 tokens。工具含管理工具，不含宿主的消息封装和实际调用。',
      }
    }
    ctx.tools.register(
      {
        name: 'humanlike_studio',
        description,
        parameters: strippedStudio,
        output: {
          schema: {},
          render: (_input: unknown, output: unknown) => [
            { type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output, null, 2) },
          ],
        },
        async execute(
          args: { method: string; payload?: Record<string, unknown> },
          execCtx: { agent?: { id?: string } },
        ) {
          if (!isOwner() || execCtx.agent !== agent) {
            throw new Error('人味档案身份与当前 DSH 会话不匹配')
          }
          validateToolParams(STUDIO_TOOL_SCHEMA, strippedStudio, args)
          const work =
            args.method === 'footprint'
              ? footprint()
              : Promise.resolve(world.webUi().invoke!('studio', args.method, [args.payload ?? {}]))
          inflight.add(work)
          try {
            const res = await work
            if (args.method !== 'footprint') await refreshPrompt()
            return res
          } finally {
            inflight.delete(work)
          }
        },
      },
      { when: ({ agent: a }: { agent?: { id?: string } }) => isOwner() && a === agent },
    )
  }

  ctx.systemPrompt.section({
    name: 'world:humanlike',
    order: 500,
    interpolate: false,
    text: (p) => (isOwner() && p.agent === agent ? prefix : ''),
  })
  ctx.systemPrompt.context({
    name: 'humanlike',
    order: 500,
    interpolate: false,
    text: (p) => (isOwner() && p.agent === agent ? cachedPrompt : ''),
  })
  let applied = agent.session.seq - 1
  ctx.on('session/event', (session: unknown, ev: DshSessionEventLike) => {
    if (session !== agent.session || !isOwner() || !Number.isSafeInteger(ev?.seq) || ev.seq <= applied) return
    applied = ev.seq
    if (ev.type === 'turn/end') {
      world.onTurnEnded()
      return
    }
    const row = envelope(ev, binding.sessionId)
    if (!row) return
    if (row.origin === 'external') {
      void world.onEvent(row as never).catch(() => ctx.logger?.warn?.('人味跳过一条无法读取的消息。'))
    } else {
      outputTap?.onEvent?.({ type: 'response.output_text.delta', delta: row.text } as never)
      outputTap?.onRoundEnd?.()
    }
  })
  ctx.on(
    'agent/pre-step',
    async (p: { agent: DshAgentLike; signal?: AbortSignal }, next: () => Promise<{ kind: string; messages?: IncomingMessage[] }>) => {
      const decision = await next()
      if (decision.kind === 'enter' && p.agent === agent && isOwner() && !p.signal?.aborted) {
        allowStyle = isChatTurn(decision.messages)
        await refreshPrompt()
      }
      return decision
    },
  )
  await world.start(host as never)
  await refreshPrompt()
}

/** 新装可直接试用。轻量模式仅检查同一会话内最近的可见回复，不建立常驻档案。 */
function light(ctx: DshContextLike) {
  const active = new WeakMap<DshAgentLike, { signal: AbortSignal; text: string }>()
  ctx.systemPrompt.context({
    name: 'humanlike',
    order: 500,
    interpolate: false,
    text: ({ agent, signal }) => {
      if (!agent) return ''
      const v = active.get(agent)
      return v && v.signal === signal && !signal?.aborted ? v.text : ''
    },
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    active.delete(agent)
    const decision = await next()
    if (decision.kind !== 'enter' || !signal || signal.aborted) return decision
    try {
      const s = agent.session
      if (!s || s.id !== agent.id || s.header?.origin === 'subagent' || s.header?.delegationDepth > 0)
        return decision
      if (ctx.agents.roots && !ctx.agents.roots().includes(agent)) return decision
      if (!isChatTurn(decision.messages)) return decision
      const ids = s.surface?.nodes ? new Set(s.surface.nodes.slice(-64)) : undefined
      for (let i = s.seq - 1; i >= Math.max(0, s.inheritedEventCount ?? 0, s.seq - 96); --i) {
        if (ids && !ids.has(i)) continue
        const ev = s.eventAt(i)
        if (!ev) continue
        if (Date.now() - ev.time > 1200000) break
        if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') break
        if (ev.type !== 'assistant/message') continue
        const row = visible(ev)
        if (row && !row.input && row.text.length <= 1400) {
          const text = chatStyleTip(row.text)
          if (text) active.set(agent, { signal, text })
        }
        break
      }
    } catch {
      /* 读不到可见消息时不打断主循环。 */
    }
    return decision
  })
  ctx.on('agent/disposed', ({ agent }) => {
    active.delete(agent)
  })
}

export async function apply(ctx: DshContextLike, config: DshHumanlikePluginConfig): Promise<void> {
  const bindings = config.bindings ?? []
  validateBindings(bindings)
  if (!bindings.length) {
    if (config.styleWhenUnbound !== false) light(ctx)
    return
  }
  const rootDir = resolve(config.dataDir || join(resolveDefaultDshHome(), 'worlds', 'humanlike'))
  const mounted = new Map<
    string,
    { scopeUid: number; active: boolean; fiber?: { dispose: () => Promise<void> } }
  >()
  const locks = new Map<string, Promise<void>>()
  let pluginDisposed = false

  const serialize = (id: string, fn: () => Promise<void>): Promise<void> => {
    const next = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
    locks.set(id, next)
    void next
      .finally(() => {
        if (locks.get(id) === next) locks.delete(id)
      })
      .catch(() => {})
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
      if (
        (ctx.agents.roots && !ctx.agents.roots().includes(agent)) ||
        agent.session.header?.origin === 'subagent' ||
        (agent.session.header?.delegationDepth ?? 0) > 0
      ) {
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
    return tryMount(agent).catch((err) => ctx.logger?.error?.(`[dsh-humanlike] 挂载失败：${String(err)}`))
  })

  ctx.on('agent/disposed', ({ agent }: { agent: DshAgentLike }) => {
    const entry = mounted.get(agent.id)
    if (!entry || entry.scopeUid !== agent.ctx.fiber.uid) return
    entry.active = false
    return serialize(agent.id, async () => {
      await entry.fiber?.dispose()
      if (mounted.get(agent.id) === entry) mounted.delete(agent.id)
    }).catch((err) => ctx.logger?.warn?.(`[dsh-humanlike] 卸载失败：${String(err)}`))
  })

  for (const agent of ctx.agents.list()) {
    await tryMount(agent)
  }
}
