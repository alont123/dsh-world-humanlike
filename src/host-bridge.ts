import { randomUUID } from 'node:crypto'
/**
 * DSH 宿主桥接层：把 Cortico WorldHost（emit / log / store.range）无缝映射到 DSH Cordis 运行时。
 */

function makeDshUserMessage(identity: string, text: string): Record<string, unknown> {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'humanlike', identity },
    content: [{ type: 'text', text }],
  }
}

export interface DshLogger {
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
}

interface MessageLike {
  id?: string
  role?: string
  content?: readonly { type?: string; text?: string }[]
  source?: { kind?: string }
}
export interface DshSessionEventLike {
  seq: number
  time: number
  type: string
  data: MessageLike & { message?: MessageLike; interrupted?: boolean; reason?: { kind?: string } }
}

export interface DshAgentLike {
  id: string
  session: {
    id?: string
    header?: { origin?: string; delegationDepth?: number }
    seq: number
    inheritedEventCount?: number
    eventAt: (n: number) => DshSessionEventLike | undefined
    surface?: { nodes: readonly number[] }
  }
  ctx: {
    fiber: { uid: number }
    plugin: (plugin: unknown) => { dispose: () => Promise<void> } & PromiseLike<unknown>
  }
  steer: (message: unknown) => void
  inject: (message: unknown) => void
}

export interface DshContextLike {
  logger?: DshLogger
  agents: {
    get: (id: string) => DshAgentLike | undefined
    list: () => DshAgentLike[]
    roots?: () => DshAgentLike[]
    turnBoundaryOf?: (session: unknown) => {
      openTurnStartSeq: number | null
      lastStepStartSeq: number | null
    }
  }
  sessions: {
    flush: (session: unknown) => Promise<boolean>
  }
  tools: {
    register: (def: unknown, opts?: unknown) => unknown
  }
  systemPrompt: {
    context: (def: {
      name: string
      order: number
      interpolate?: boolean
      text: (ctx: { agent?: DshAgentLike; signal?: AbortSignal }) => string
    }) => unknown
    section: (def: {
      name: string
      order: number
      interpolate?: boolean
      text: string | ((ctx: { agent?: DshAgentLike }) => string)
    }) => unknown
  }
  on: (event: string, listener: (...args: any[]) => void) => () => void
  effect: (fn: () => () => void | Promise<void>) => void
}

export interface EmittedWorldEvent {
  source?: string
  type: string
  text: string
  ts?: string
  origin?: 'internal' | 'external'
  delivery?: 'flush' | 'piggyback' | 'debounce'
  senderKey?: string
  meta?: Record<string, unknown>
}

/** 负责把人味子模块发出的主动事件（搭话/到点提醒/空闲/每日回顾）安全投递到 DSH 会话。 */
export class DshWakeQueue {
  private pending: Array<{ event: EmittedWorldEvent; resolve: () => void; reject: (err: unknown) => void }> =
    []
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private readonly ctx: DshContextLike,
    private readonly currentAgent: () => DshAgentLike | undefined,
    private readonly identity: string,
    private readonly debounceMs: number,
    private readonly isQuiet: () => boolean,
  ) {}

  push(event: EmittedWorldEvent, mode: 'flush' | 'piggyback' | 'debounce' = 'flush'): Promise<void> {
    if (this.stopped || !event.text?.trim()) return Promise.resolve()
    if (mode !== 'debounce' || this.isQuiet()) {
      return this.deliver([event], mode !== 'piggyback')
    }
    return new Promise<void>((resolve, reject) => {
      this.pending.push({ event, resolve, reject })
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          const batch = this.pending.splice(0)
          this.deliver(
            batch.map((b) => b.event),
            true,
          )
            .then(() => batch.forEach((b) => b.resolve()))
            .catch((err) => batch.forEach((b) => b.reject(err)))
        }, this.debounceMs)
        this.timer.unref?.()
      }
    })
  }

  private deliver(events: EmittedWorldEvent[], wake: boolean): Promise<void> {
    const next = this.chain.then(async () => {
      if (this.stopped || !events.length) return
      const agent = this.currentAgent()
      if (!agent) return
      const body = events
        .map((e) => {
          const tag = e.origin === 'external' ? '外部线索' : '内在触发'
          return `[人味 · ${tag} · ${e.type}]\n${e.text}`
        })
        .join('\n\n')
      const msg = makeDshUserMessage(this.identity, body)
      if (wake && !this.isQuiet()) agent.steer(msg)
      else agent.inject(msg)
      try {
        await this.ctx.sessions.flush(agent.session)
      } catch (err) {
        this.ctx.logger?.warn?.(`[dsh-humanlike:${this.identity}] 会话刷盘失败：${String(err)}`)
      }
    })
    this.chain = next.catch(() => {})
    return next
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    for (const item of this.pending.splice(0)) item.resolve()
    await this.chain
  }
}

/** DSH 提交的可见文字。排除运行时上下文、插件、工具与中断的半句。 */
export function visible(ev: DshSessionEventLike) {
  const input = ev.type === 'user/message'
  if (!input && ev.type !== 'assistant/message') return
  const msg = input ? ev.data : ev.data?.message
  if (!msg || (!input && ev.data.interrupted)) return
  if (msg.role !== (input ? 'user' : 'assistant') || msg.source?.kind !== (input ? 'user' : 'model')) return
  if (!Array.isArray(msg.content)) return
  const text = msg.content
    .filter((x) => x?.type === 'text' && typeof x.text === 'string')
    .map((x) => x.text)
    .join('\n')
    .trim()
  if (!text) return
  return { input, text, id: msg.id }
}
export function envelope(ev: DshSessionEventLike, sessionId: string) {
  const row = visible(ev)
  if (!row || !Number.isSafeInteger(ev.seq) || ev.seq < 0 || !Number.isFinite(ev.time)) return
  const ts = new Date(ev.time)
  if (!Number.isFinite(ts.getTime())) return
  return {
    id: row.id ?? String(ev.seq),
    cursor: ev.seq + 1,
    ts: ts.toISOString(),
    origin: row.input ? 'external' : 'internal',
    source: 'dsh',
    type: row.input ? 'message' : 'dsh.reply',
    senderKey: 'dsh:c2c:' + sessionId,
    text: row.text,
    meta: {
      sessionId,
      target: { kind: 'c2c' },
      senderId: row.input ? sessionId : 'assistant',
      direction: row.input ? 'inbound' : 'outbound',
    },
  }
}
type Query = {
  origin?: string
  fromTs?: string
  toTs?: string
  fromCursor?: number
  toCursor?: number
  limit?: number
  senderKey?: string
  source?: string
  type?: string
}
export function range(session: DshAgentLike['session'], id: string, query: Query = {}) {
  if ((query.source && query.source !== 'dsh') || (query.senderKey && query.senderKey !== 'dsh:c2c:' + id))
    return []
  const a = query.fromTs ? Date.parse(query.fromTs) : -Infinity,
    b = query.toTs ? Date.parse(query.toTs) : Infinity
  const lo = Math.max(0, session.inheritedEventCount ?? 0, (query.fromCursor ?? 1) - 1)
  const hi = Math.min(session.seq, query.toCursor ?? session.seq)
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi <= lo) return []
  const out = []
  // DSH 的 seq 从 0 开始，Cortico 的 cursor 从 1 开始，区间两端均包含。
  const present = session.surface?.nodes
  const ids = present ? new Set(present) : undefined
  for (let i = hi - 1; i >= lo; i--) {
    if (ids && !ids.has(i)) continue
    const ev = session.eventAt(i)
    if (!ev || ev.time < a || ev.time > b) continue
    const row = envelope(ev, id)
    if (!row || (query.origin && query.origin !== row.origin) || (query.type && query.type !== row.type))
      continue
    out.push(row)
    if (query.limit && query.limit > 0 && out.length >= query.limit) break
  }
  return out.reverse()
}

/** 构造与 Cortico WorldHost 兼容的 DSH 宿主适配对象。 */
export function createDshWorldHost(opts: {
  ctx: DshContextLike
  currentAgent: () => DshAgentLike | undefined
  wakeQueue: DshWakeQueue
  identity: string
  sessionId: string
  onRefreshPrompt: () => void
}): Record<string, unknown> {
  const { ctx, currentAgent, wakeQueue, identity, sessionId, onRefreshPrompt } = opts
  const makeLogger = (prefix: string) => {
    const l: Record<string, unknown> = {
      info: (msg: string) => ctx.logger?.info?.(`${prefix} ${msg}`),
      warn: (msg: string) => ctx.logger?.warn?.(`${prefix} ${msg}`),
      error: (msg: string) => ctx.logger?.error?.(`${prefix} ${msg}`),
      debug: (msg: string) => ctx.logger?.debug?.(`${prefix} ${msg}`),
      child: (scope: string) => makeLogger(`${prefix}:${scope}`),
    }
    return l
  }
  const logger = makeLogger(`[humanlike:${identity}]`) as {
    info: (msg: string) => void
    warn: (msg: string) => void
    error: (msg: string) => void
    debug: (msg: string) => void
    child: (scope: string) => unknown
  }

  return {
    log: logger,
    emit: (event: EmittedWorldEvent) => {
      const delivery =
        event.delivery ??
        (event.origin === 'internal' && event.type.endsWith('.started') ? 'piggyback' : 'flush')
      void wakeQueue.push(event, delivery).catch((err) => {
        logger.warn(`投递事件 ${event.type} 失败：${String(err)}`)
      })
      onRefreshPrompt()
    },
    store: {
      latestCursor: () => currentAgent()?.session.seq ?? 0,
      range: (query?: Query) => {
        const agent = currentAgent()
        return agent ? range(agent.session, sessionId, query) : []
      },
    },
    pushEvent: async (event: EmittedWorldEvent, options?: { trigger?: string }) => {
      const trigger = options?.trigger
      const mode = trigger === 'piggyback' || trigger === 'debounce' ? trigger : 'flush'
      await wakeQueue.push(event, mode)
      onRefreshPrompt()
      return event
    },
    pushDeferred: async (event: EmittedWorldEvent) => {
      await wakeQueue.push(event, 'piggyback')
      onRefreshPrompt()
      return event
    },
  }
}
