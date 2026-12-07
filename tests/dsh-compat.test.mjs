import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import * as plugin from '../dist/index.js'

function createMockDshHost() {
  const listeners = new Map()
  const tools = []
  const sections = []
  const effects = []
  const agents = new Map()

  const makeCtx = (uid = 1) => {
    const childEffects = []
    const ctx = {
      fiber: { uid },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      agents: {
        get: (id) => agents.get(id),
        list: () => [...agents.values()],
      },
      sessions: {
        flush: async () => true,
      },
      tools: {
        register: (def, opts) => {
          const rec = { def, opts }
          tools.push(rec)
          return () => {
            const i = tools.indexOf(rec)
            if (i >= 0) tools.splice(i, 1)
          }
        },
      },
      systemPrompt: {
        section: (def) => {
          sections.push(def)
          return () => {
            const i = sections.indexOf(def)
            if (i >= 0) sections.splice(i, 1)
          }
        },
      },
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event).add(fn)
        return () => listeners.get(event)?.delete(fn)
      },
      effect: (fn) => {
        const disposer = fn()
        childEffects.push(disposer)
        effects.push(disposer)
      },
      plugin: (sub) => {
        const subCtx = makeCtx(uid + 100)
        const p = Promise.resolve(sub.apply(subCtx))
        return Object.assign(p, {
          dispose: async () => {
            for (const d of subCtx._effects) await d?.()
          },
        })
      },
      _effects: childEffects,
    }
    return ctx
  }

  const rootCtx = makeCtx(1)

  const addAgent = (id, opts = {}) => {
    const steered = []
    const injected = []
    const agent = {
      id,
      session: {
        id,
        header: { origin: opts.origin ?? 'user', delegationDepth: opts.delegationDepth ?? 0 },
        events: opts.events ?? [],
      },
      ctx: makeCtx(10 + agents.size),
      steer: (m) => steered.push(m),
      inject: (m) => injected.push(m),
      _steered: steered,
      _injected: injected,
    }
    agents.set(id, agent)
    return agent
  }

  const emitEvent = (event, payload) => {
    for (const fn of listeners.get(event) ?? []) fn(payload)
  }

  const disposeAll = async () => {
    for (const d of [...effects].reverse()) await d?.()
  }

  return { rootCtx, addAgent, emitEvent, tools, sections, disposeAll }
}

test('DSH 插件导出符合 Cordis 契约且 Config Schema 校验通过', () => {
  assert.equal(plugin.name, 'humanlike')
  assert.deepEqual([...plugin.inject], ['agents', 'tools', 'systemPrompt', 'sessions'])
  assert.equal(typeof plugin.apply, 'function')
  const parsed = plugin.Config({ bindings: [{ id: 'xiaoshen', sessionId: 'sess-1' }] })
  assert.equal(parsed.wakeDebounceMs, 1500)
  assert.equal(parsed.bindings[0].id, 'xiaoshen')
  assert.equal(parsed.bindings[0].timezone, 'Asia/Shanghai')
})

test('DSH 全功能挂载：10 大子模块工具、JSON Schema 兼容、动态前缀、Studio 管理与哨兵全链路通过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-humanlike-test-'))
  const host = createMockDshHost()
  try {
    const agent = host.addAgent('sess-main')
    const subagent = host.addAgent('sess-sub', { origin: 'subagent', delegationDepth: 1 })

    await plugin.apply(host.rootCtx, {
      dataDir: dir,
      wakeDebounceMs: 50,
      bindings: [
        {
          id: 'xiaoshen',
          sessionId: 'sess-main',
          enabled: true,
          timezone: 'Asia/Shanghai',
          humanlike: {
            compactTools: true,
            rpBoost: true,
            modules: {
              affinity: true,
              life: true,
              together: true,
              mind: true,
              pulse: true,
              learn: true,
              clock: true,
              real: true,
              voice: true,
              feeling: true,
            },
          },
        },
        {
          id: 'should-skip-subagent',
          sessionId: 'sess-sub',
          enabled: true,
        },
      ],
    })

    const toolNames = host.tools.map((t) => t.def.name)
    for (const expected of [
      'humanlike_affinity',
      'humanlike_life',
      'humanlike_together',
      'humanlike_mind',
      'humanlike_learn',
      'humanlike_feeling',
      'humanlike_agency',
      'humanlike_feedback',
      'humanlike_doctor',
      'humanlike_studio',
    ]) {
      assert.ok(toolNames.includes(expected), `missing tool ${expected}`)
    }

    // 所有工具的 JSON Schema 已剥离 DSH/模型不兼容关键字
    for (const t of host.tools) {
      const json = JSON.stringify(t.def.parameters)
      assert.doesNotMatch(json, /"minimum"|"maximum"|"minLength"|"maxLength"/)
      assert.equal(t.opts.when({ agent }), true)
      assert.equal(t.opts.when({ agent: subagent }), false)
    }

    // 动态前缀段已渲染且仅对绑定会话生效
    const sec = host.sections.find((s) => s.name === 'world:humanlike')
    assert.ok(sec)
    const promptText = sec.text({ agent })
    assert.ok(promptText.length > 100)
    assert.equal(sec.text({ agent: subagent }), '')

    // 执行 humanlike_doctor 验证前缀统计无重复累加
    const doctor = host.tools.find((t) => t.def.name === 'humanlike_doctor')
    const docRaw = await doctor.def.execute({}, { agent })
    const doc = JSON.parse(docRaw)
    assert.equal(doc.modules.affinity, true)
    assert.equal(doc.modules.feeling, true)
    assert.ok(doc.prefix.bytes > 0)

    // 执行 humanlike_studio 写入群角色 & 验证 AI 腔哨兵通过 agent/session 捕获
    const studio = host.tools.find((t) => t.def.name === 'humanlike_studio')
    await studio.def.execute(
      { method: 'upsertGroupRole', payload: { groupId: '10001', member: '小王', label: '接梗王' } },
      { agent },
    )
    host.emitEvent('agent/session', {
      agent,
      event: { role: 'assistant', text: '希望对你有帮助，有任何问题随时告诉我。' },
    })
    const overview = await studio.def.execute({ method: 'overview' }, { agent })
    assert.equal(overview.affinity.groups.find((g) => g.id === '10001')?.roles['小王'], '接梗王')
    assert.ok(overview.aiClicheHits >= 1)
    assert.ok(overview.recentClicheHits.some((h) => h.kind === '对称套路/客服词'))
  } finally {
    await host.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
