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
  const contexts = []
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
        context(def) {
          contexts.push(def)
          return () => contexts.splice(contexts.indexOf(def), 1)
        },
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
        seq: (opts.events ?? []).length,
        events: opts.events ?? [],
        eventAt(i) {
          return this.events[i]
        },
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

  const emitEvent = async (event, ...args) =>
    Promise.all([...(listeners.get(event) ?? [])].map((f) => f(...args)))

  const disposeAll = async () => {
    for (const d of [...effects].reverse()) await d?.()
  }

  return { rootCtx, addAgent, emitEvent, tools, sections, contexts, disposeAll }
}

test('DSH 插件导出符合 Cordis 契约且 Config Schema 校验通过', () => {
  assert.equal(plugin.name, 'humanlike')
  assert.deepEqual([...plugin.inject], ['agents', 'tools', 'systemPrompt', 'sessions'])
  assert.equal(typeof plugin.apply, 'function')
  const parsed = plugin.Config({ bindings: [{ id: 'demo', sessionId: 'sess-1' }] })
  assert.equal(parsed.wakeDebounceMs, 1500)
  assert.equal(parsed.bindings[0].id, 'demo')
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
          id: 'demo',
          sessionId: 'sess-main',
          enableStudioTool: true,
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
    const promptText = sec.text({ agent }) + host.contexts[0].text({ agent })
    assert.ok(promptText.length > 100)
    assert.equal(sec.text({ agent: subagent }), '')

    // 执行 humanlike_doctor 验证前缀统计无重复累加
    const doctor = host.tools.find((t) => t.def.name === 'humanlike_doctor')
    const docRaw = await doctor.def.execute({}, { agent })
    const doc = JSON.parse(docRaw)
    assert.equal(doc.modules.affinity, true)
    assert.equal(doc.modules.feeling, true)
    assert.ok(doc.prefix.bytes > 0)

    // 执行 humanlike_studio 写入群角色 & 验证真实 session/event 的嵌套消息
    const studio = host.tools.find((t) => t.def.name === 'humanlike_studio')
    await studio.def.execute(
      { method: 'upsertGroupRole', payload: { groupId: '10001', member: '小王', label: '接梗王' } },
      { agent },
    )
    const reply = {
      role: 'assistant',
      source: { kind: 'model' },
      content: [
        { type: 'reasoning', text: '我会稳稳地接住你的情绪' },
        { type: 'text', text: '希望对你有帮助，有任何问题随时告诉我。' },
      ],
    }
    const event = {
      seq: 1,
      type: 'assistant/message',
      time: Date.now(),
      data: { turn: 1, step: 1, message: reply },
    }
    await host.emitEvent('session/event', subagent.session, event)
    await host.emitEvent('session/event', agent.session, {
      ...event,
      seq: 0,
      data: { message: reply, interrupted: true },
    })
    await host.emitEvent('session/event', agent.session, event)
    await host.emitEvent('session/event', agent.session, event)
    const decision = { kind: 'enter', messages: [msg('接着聊聊')] }
    const [result] = await host.emitEvent(
      'agent/pre-step',
      { agent, signal: new AbortController().signal },
      async () => decision,
    )
    assert.equal(result, decision)
    assert.match(host.contexts[0].text({ agent }), /有具体想法就从那里开口/)
    assert.equal(host.contexts[0].text({ agent: subagent }), '')
    for (const messages of [
      [msg('把这段代码改写一下')],
      [msg('请把上面这句话翻译成英文')],
      [msg('只给我 git 命令')],
      [msg('翻译一下'), msg('谢谢啦')],
      [msg('嗯'), msg('请帮我写个程序')],
      [msg('普通文本', 'runtime-context')],
      [],
    ]) {
      await host.emitEvent('agent/pre-step', { agent }, async () => ({ kind: 'enter', messages }))
      const context = host.contexts[0].text({ agent })
      assert.doesNotMatch(context, /有具体想法就从那里开口/)
      assert.match(context, /聊天语感参考/)
    }
    await studio.def.execute(
      { method: 'addInterest', payload: { topic: '试试蓝色丝带', why: '喜欢这个颜色' } },
      { agent },
    )
    const overview = await studio.def.execute({ method: 'overview' }, { agent })
    assert.equal(overview.affinity.groups.find((g) => g.id === '10001')?.roles['小王'], '接梗王')
    assert.equal(overview.aiClicheHits, 1)
    assert.ok(!JSON.stringify(overview.recentClicheHits).includes('稳稳地接住'))
    const current = overview.agency.interests[0]
    assert.equal(current.topic, '试试蓝色丝带')
    await studio.def.execute({ method: 'pauseInterest', payload: { id: current.id } }, { agent })
    await studio.def.execute({ method: 'resumeInterest', payload: { id: current.id } }, { agent })
    await assert.rejects(
      () => studio.def.execute({ method: 'overview' }, { agent: { id: agent.id } }),
      /身份/,
    )
    const reject = { kind: 'reject' }
    assert.equal((await host.emitEvent('agent/pre-step', { agent }, async () => reject))[0], reject)
    assert.ok(overview.recentClicheHits.some((h) => h.kind === '对称套路/客服词'))
  } finally {
    await host.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

function msg(text, kind = 'user') {
  return { role: 'user', source: { kind }, content: [{ type: 'text', text }] }
}
function bot(text) {
  return {
    seq: 0,
    type: 'assistant/message',
    time: Date.now(),
    data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] } },
  }
}
test('未绑定时不建档，不注册工具，近期可见的套话仅提醒下一轮', async () => {
  const h = createMockDshHost()
  try {
    const a = h.addAgent('a', { events: [bot('我会稳稳地接住你。')] })
    const other = h.addAgent('b')
    const sub = h.addAgent('c', { origin: 'subagent', events: [bot('我会稳稳地接住你。')] })
    await plugin.apply(h.rootCtx, plugin.Config({}))
    assert.equal(h.tools.length, 0)
    assert.equal(h.sections.length, 0)
    const signal = new AbortController().signal,
      hint = (agent) => h.contexts[0].text({ agent, signal })
    const step = async (agent, m) => {
      const d = { kind: 'enter', messages: [m] }
      let n = 0
      const got = await h.emitEvent('agent/pre-step', { agent, signal }, async () => {
        n++
        return d
      })
      assert.equal(got[0], d)
      assert.equal(n, 1)
    }
    await step(a, msg('早安'))
    assert.match(hint(a), /有具体想法/)
    assert.equal(hint(other), '')
    await step(sub, msg('早安'))
    assert.equal(hint(sub), '')
    await step(a, msg('不要紧', 'runtime-context'))
    assert.equal(hint(a), '')
    a.session.events[0].data.interrupted = true
    await step(a, msg('在吗'))
    assert.equal(hint(a), '')
    a.session.events[0] = bot('好呀')
    await step(a, msg('在吗'))
    assert.equal(hint(a), '')
  } finally {
    await h.disposeAll()
  }
})
test('空绑定只提醒明确套话，保留动作、引用、口语和本轮任务', async () => {
  const h = createMockDshHost()
  try {
    const a = h.addAgent('a', { events: [bot('好。')] })
    await plugin.apply(h.rootCtx, plugin.Config({}))
    const nextHint = async (last, current = msg('你猜后来怎么了')) => {
      a.session.events[0] = bot(last)
      const signal = new AbortController().signal
      const decision = { kind: 'enter', messages: Array.isArray(current) ? current : [current] }
      await h.emitEvent('agent/pre-step', { agent: a, signal }, async () => decision)
      return h.contexts[0].text({ agent: a, signal })
    }
    const stock = '我会稳稳地接住你的情绪。'
    assert.match(await nextHint(stock), /有具体想法/)
    assert.match(await nextHint('还有什么我可以帮您的吗？'), /接/)
    for (const last of [
      '我愣了。你这也太突然了。',
      '我在球门前稳稳接住了球。',
      '这波我认，我把盐当成糖了。',
      'actually 这词有三种意思。',
      '第一，别吃葱。',
      '你让删的那句是「我会稳稳地接住你的情绪」。',
      '她说：“我理解你的感受。”',
      '改掉这句：\n> 我理解你的感受。',
      '```text\n希望对你有帮助\n```',
      '```\n我理解你的感受。',
      '`我理解你的感受`',
    ]) assert.equal(await nextHint(last), '', last)
    for (const request of [
      '帮我把这段代码修一下',
      '怎么修这个报错？',
      '列三个步骤，写成清单。',
      '只给我两条 git 命令。',
      '只给 JSON。',
      '帮我润色这段文案',
      '看这里\n```python\nprint(42)\n```',
    ]) assert.equal(await nextHint(stock, msg(request)), '', request)
    const attachment = msg('看看这个')
    attachment.content.push({ type: 'image', data: 'fixture' })
    assert.equal(await nextHint(stock, attachment), '')
    assert.equal(await nextHint(stock, [attachment, msg('谢啦')]), '')
    assert.equal(await nextHint(stock, [msg('分三步说明'), msg('谢啦')]), '')
    assert.match(await nextHint(stock, [msg('早'), msg('吃了没')]), /具体想法/)
  } finally {
    await h.disposeAll()
  }
})
test('重复绑定、越界目录与空编号会被拒绝', async () => {
  for (const bindings of [
    [{ id: '.', sessionId: 'a' }],
    [{ id: '../bad', sessionId: 'a' }],
    [{ id: 'foo', sessionId: ' ' }],
    [
      { id: 'a', sessionId: 'b' },
      { id: 'c', sessionId: 'b' },
    ],
    [
      { id: 'a', sessionId: 'b' },
      { id: 'a', sessionId: 'c' },
    ],
  ]) {
    const h = createMockDshHost()
    await assert.rejects(plugin.apply(h.rootCtx, { bindings }))
    await h.disposeAll()
  }
})
test('显式关闭与空绑定不创建档案', async () => {
  const h = createMockDshHost()
  await plugin.apply(h.rootCtx, plugin.Config({ styleWhenUnbound: false }))
  assert.equal(h.contexts.length, 0)
  assert.equal(h.tools.length, 0)
  await h.disposeAll()
})
test('未选管理工具时无法通过模型读写养成台', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-light-'))
  const h = createMockDshHost()
  try {
    h.addAgent('a')
    await plugin.apply(
      h.rootCtx,
      plugin.Config({ dataDir: dir, bindings: [{ id: 'x', sessionId: 'a', silentMode: true }] }),
    )
    assert.ok(h.tools.length > 0)
    assert.ok(!h.tools.find((t) => t.def.name === 'humanlike_studio'))
  } finally {
    await h.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('新场景沿用原配置入口，旧绑定和无绑定行为不变', () => {
  const one = (opts) => plugin.Config({ bindings: [{ id: 'demo', sessionId: 'sid', ...opts }] }).bindings[0]
  assert.equal(one({}).preset, undefined)
  assert.equal(one({ humanlike: { preset: 'group' } }).preset, undefined)
  for (const preset of [
    'light_chat',
    'roleplay',
    'daily',
    'autonomous',
    'custom',
    'companion',
    'group',
    'strong_model',
  ])
    assert.equal(one({ preset }).preset, preset)
  assert.throws(() => one({ preset: 'missing' }))
})
test('新场景和 DSH 管理工具按当前会话给出实际注册开销，不回传提示原文', async () => {
  for (const preset of ['light_chat', 'roleplay', 'daily', 'autonomous']) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-humanlike-scene-'))
    const host = createMockDshHost()
    try {
      const agent = host.addAgent('sess-1')
      const binding = {
        id: 'scene',
        sessionId: 'sess-1',
        preset,
        enableStudioTool: true,
        silentMode: true,
        humanlike: {
          customPrompt: '海边的小橘子',
          modules: { learn: true, real: true },
          voice: { learn: { enabled: true } },
        },
      }
      await plugin.apply(host.rootCtx, plugin.Config({ dataDir: dir, bindings: [binding] }))
      assert.ok(!host.tools.some((t) => /learn|real/.test(t.def.name)))
      const admin = host.tools.find((t) => t.def.name === 'humanlike_studio')
      const bill = await admin.def.execute({ method: 'footprint' }, { agent })
      assert.equal(bill.preset, preset)
      const visiblePrompt = async (text, seq, request = '接着说') => {
        await host.emitEvent('session/event', agent.session, { ...bot(text), seq })
        await host.emitEvent('agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [msg(request)] }))
        return host.contexts[0].text({ agent })
      }
      assert.doesNotMatch(await visiblePrompt('第一，起床。第二，睡觉。', 1), /## 聊天语感\n/)
      assert.match(await visiblePrompt('我会稳稳地接住你的情绪。', 2), /有具体想法就从那里开口/)
      assert.doesNotMatch(await visiblePrompt('我会稳稳地接住你的情绪。', 3, '翻译一下'), /有具体想法就从那里开口/)
      assert.equal(bill.voiceCollection, false)
      assert.deepEqual(bill.wake, [])
      assert.equal(bill.total.tools.count, host.tools.length)
      const actual = host.tools.reduce(
        (n, { def: { name, description, parameters } }) =>
          n + Buffer.byteLength(JSON.stringify({ name, description, parameters })),
        0,
      )
      assert.equal(bill.total.tools.bytes, actual)
      assert.doesNotMatch(JSON.stringify(bill), /海边的小橘子|sess-1/)
      if (preset === 'light_chat') {
        assert.equal(host.tools.length, 1)
        assert.deepEqual(bill.rows, [])
      }
      if (preset === 'roleplay')
        assert.deepEqual(
          bill.rows.map((r) => r.id),
          ['voice', 'feeling'],
        )
      await assert.rejects(
        () => admin.def.execute({ method: 'footprint' }, { agent: { id: 'sess-1' } }),
        /身份/,
      )
    } finally {
      await host.disposeAll()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
test('轻量绑定不会顺手启用管理工具，也没有自动唤醒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-humanlike-lite-'))
  const h = createMockDshHost()
  try {
    const agent = h.addAgent('demo')
    await plugin.apply(
      h.rootCtx,
      plugin.Config({ dataDir: dir, bindings: [{ id: 'scene', sessionId: 'demo', preset: 'light_chat' }] }),
    )
    assert.equal(h.tools.length, 0)
    assert.match(h.contexts[0].text({ agent }), /挑一句/)
    assert.deepEqual(agent._steered, [])
    assert.deepEqual(agent._injected, [])
  } finally {
    await h.disposeAll()
    rmSync(dir, { recursive: true, force: true })
  }
})
