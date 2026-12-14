// WorkBuddy credits for dsh-go: remaining credits across the local WorkBuddy
// account pool, plus what the current conversation has spent.
//
// Data comes from the WorkBuddy panel API on this phone (the same origin the
// model provider already talks to). The bearer key is the provider key from
// $DSH_HOME/.credentials.yaml, so this plugin stores no secret of its own.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'local-workbuddy-credits'

const KEY_REF = 'CUSTOM_BAI_PIAO_API_KEY'
const DEFAULT_BASE = 'http://127.0.0.1:7863'
const POLL_MS = 30_000
const MIN_GAP_MS = 4_000
const LOG_LIMIT = 1000
const MAX_SCAN = 4000

function dshHome() {
  const explicit = process.env.DSH_HOME
  return explicit && String(explicit).trim() !== '' ? String(explicit) : join(homedir(), '.dsh')
}

let configCache = { at: 0, base: DEFAULT_BASE, key: '' }

// base: the provider baseURL from the active profile (so a port change is
// picked up on its own); key: the provider key used by the same service.
function config() {
  const now = Date.now()
  if (configCache.at && now - configCache.at < 60_000) return configCache
  const home = dshHome()
  let base = DEFAULT_BASE
  try {
    const text = readFileSync(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
    for (const match of text.matchAll(/baseURL:\s*['"]?([^'"\s]+)/g)) {
      const origin = /^(https?:\/\/(?:127\.0\.0\.1|localhost):\d+)/.exec(match[1])
      if (origin && !origin[1].endsWith(':3080')) {
        base = origin[1]
        break
      }
    }
  } catch {
    // No profile file: keep the default origin.
  }
  let key = String(process.env[KEY_REF] ?? '').trim()
  if (key === '') {
    try {
      const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
      const found = new RegExp('(?:^|\\n)\\s*' + KEY_REF + ':\\s*([^\\s#]+)').exec(text)
      if (found) key = found[1].replace(/^['"]|['"]$/g, '')
    } catch {
      // Missing credentials: reported as "no key" when polling.
    }
  }
  configCache = { at: now, base, key }
  return configCache
}

async function api(path, cfg) {
  if (cfg.key === '') throw new Error('no-key')
  const res = await fetch(`${cfg.base}/panel/api/${path}`, {
    headers: { Authorization: `Bearer ${cfg.key}` },
    signal: AbortSignal.timeout(8000),
  })
  if (res.status === 401) throw new Error('unauthorized')
  if (!res.ok) throw new Error(`http-${res.status}`)
  return res.json()
}

function fmtNum(value, digits = 2) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  const rounded = Math.round(n * 100) / 100
  if (Math.abs(rounded) >= 1000) return rounded.toLocaleString('en-US', { maximumFractionDigits: digits })
  return String(rounded)
}

// Turn notes are capped at 16 characters: keep big numbers short there.
function shortCredits(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  if (n >= 100) return String(Math.round(n))
  if (n >= 10) return n.toFixed(1)
  return fmtNum(n)
}

function clockText(ms) {
  if (!Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function shortModel(model) {
  const text = String(model ?? '')
  const cut = text.includes(':') ? text.slice(text.indexOf(':') + 1) : text
  return cut.replace(/^deepseek-/, '') || '—'
}

function errorText(zh, code) {
  if (code === 'no-key') {
    return zh ? '没找到面板密钥，请先在引擎里保存 provider 密钥。' : 'No panel key saved for the provider.'
  }
  if (code === 'unauthorized') {
    return zh ? '面板密钥无效，请更新 WorkBuddy 面板密钥。' : 'The panel rejected the key.'
  }
  if (code === 'offline') {
    return zh ? '连不上 WorkBuddy 面板，确认它的 App 在运行。' : 'WorkBuddy panel is not reachable.'
  }
  return zh ? '读取积分失败，稍后再试。' : 'Could not read credits.'
}

// --- 控制器联动 -----------------------------------------------------------
// 模型请求和积分都要经过手机上的 WorkBuddy 控制器（面板在 127.0.0.1:7863）。
// 引擎启动或面板掉线时，通过 dsh-go 的手机桥接把它的 App 拉起来；
// 桥接不可用（没开手机操控、换了远程主机）就安静跳过，不影响对话。
const BRIDGE_JSON = '/var/lib/dsh-app/phone/bridge.json'
// 应用名在不同 ROM / 语言下会不一样（WorkBuddy / Work Buddy / 包名），
// 挨个试，命中一个就记住，后面直接用它。
const APP_ALIASES = ['WorkBuddy', 'Work Buddy', 'WorkBuddy 控制器', 'workbuddy']
const APP_MISS = /(找不到|没有该|没有此|不存在|未知应用|not\s?found|no\s?such|unknown\s?app|invalid\s?app)/i
const WAKE_GAP_MS = 60_000
const WAKE_WAIT_MS = 20_000
const LOG_MAX = 16 * 1024
const PLUGIN_VERSION = '0.5.0'
const PHONE_SESSION_ID = 'dsh-go-workbuddy'
const CONFIG_URL = new URL('../config.json', import.meta.url)

let controller = 'unknown' // unknown | waking | ready | down
let lastWakeAt = 0
let waking = null
let lastWakeNote = ''
let booting = null
let noticeUntil = 0
let activeApp = '' // 上次成功打开的 app 名（应用名探测结果）
let bgState = 'unknown' // unknown | ok | failed（只做诊断，不改变行为）
let toolMap = null // tools/list 的缓存；null = 还没探测

function logLine(text) {
  try {
    const dir = join(dshHome(), 'dsh-app')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'workbuddy-autostart.log')
    let prev = ''
    try {
      prev = readFileSync(file, 'utf8')
    } catch {
      // First run.
    }
    if (prev.length > LOG_MAX) prev = prev.slice(-LOG_MAX)
    writeFileSync(file, prev + new Date().toISOString() + ' ' + text + '\n')
  } catch {
    // Logging must never break the credits plugin.
  }
}

// dsh-go 大版本升级时，dshGo 服务的方法可能改名/改签名。把它的方法清单
// 和缺了哪个槽位写到诊断文件里：插件因此失效时，AI 照这份清单改一行就行。
function surfaceKeys(service) {
  const keys = new Set()
  try {
    for (let proto = service; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
      for (const key of Object.getOwnPropertyNames(proto)) if (key !== 'constructor') keys.add(key)
    }
  } catch {
    // Diagnostics only.
  }
  return [...keys].sort()
}

function writeDiag(lines) {
  try {
    const dir = join(dshHome(), 'dsh-app')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'workbuddy-autostart.diag.txt'), lines.join('\n') + '\n')
  } catch {
    // Diagnostics must never break the plugin.
  }
}

function phoneBridgeMissing() {
  try {
    const bridge = JSON.parse(readFileSync(BRIDGE_JSON, 'utf8'))
    return typeof bridge?.abstract !== 'string' || bridge.abstract === ''
  } catch {
    return true
  }
}

// config.json 的缓存：既是运行时开关，也能覆盖兼容性参数（appName / appPackage）。
let compatCache = { at: 0, data: {} }

function compat() {
  const now = Date.now()
  if (compatCache.at && now - compatCache.at < 30_000) return compatCache.data
  let data = {}
  try {
    data = JSON.parse(readFileSync(CONFIG_URL, 'utf8')) ?? {}
  } catch {
    // 没有 config.json：全用默认值。
  }
  compatCache = { at: now, data }
  return data
}

// 是否优先在「不打扰后台屏」里打开，这样 dsh-go 不会失去前台。默认尝试。
function backgroundEnabled() {
  return compat().backgroundOpen !== false
}

// 打开 WorkBuddy 后是否把前台还给 dsh-go，默认开。
function returnEnabled() {
  return compat().returnAfterOpen !== false
}

// 默认每次引擎启动都把控制器带到前台；不想要可以设 false 改成只按需拉起。
function bootOpenEnabled() {
  return compat().openOnBoot !== false
}

function writeConfig(patch) {
  const config = { ...compat() }
  try {
    writeFileSync(CONFIG_URL, JSON.stringify({ ...config, ...patch }, null, 2) + '\n')
    compatCache = { at: 0, data: {} }
    return true
  } catch {
    return false
  }
}

function setBootOpen(enabled) {
  return writeConfig({ openOnBoot: Boolean(enabled) })
}

function panelPort(base) {
  const match = /:(\d+)\s*$/.exec(String(base ?? ''))
  return match ? Number(match[1]) : 7863
}

function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      try {
        sock.destroy()
      } catch {
        // Already closed.
      }
      resolve(ok)
    }
    sock.setTimeout(timeoutMs, () => finish(false))
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

// App 的工具名可能带前缀（phone.open / app.open / app_open），先问一次 tools/list
// 再照着映射；问不到就用原名，行为跟以前一样。
async function resolveTool(call, toolName) {
  try {
    if (!toolMap) {
      const listed = await call('tools/list', {})
      const tools = Array.isArray(listed?.result?.tools) ? listed.result.tools : []
      toolMap = new Map(tools.map((tool) => [String(tool?.name ?? ''), true]))
    }
    if (!toolMap || toolMap.size === 0) return toolName
    if (toolMap.has(toolName)) return toolName
    for (const name of toolMap.keys()) {
      if (name.endsWith('.' + toolName) || name.endsWith('/' + toolName) || name.endsWith('_' + toolName)) return name
    }
    return toolName
  } catch {
    return toolName
  }
}

// 用一个最小 MCP 客户端，经手机桥接调用 App 的 open 工具。
// 经桥接执行一次手机工具调用，并在结束时发送 run-end，避免留下中断状态。
function phoneTool(toolName, toolArgs, { note = true, acceptError = false } = {}) {
  return new Promise((resolve) => {
    let bridge = null
    try {
      bridge = JSON.parse(readFileSync(BRIDGE_JSON, 'utf8'))
    } catch {
      resolve(false)
      return
    }
    if (typeof bridge?.abstract !== 'string' || bridge.abstract === '') {
      resolve(false)
      return
    }
    const sock = net.connect({ path: '\0' + bridge.abstract })
    const pending = new Map()
    let buffer = ''
    let seq = 0
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        sock.destroy()
      } catch {
        // Already closed.
      }
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), WAKE_WAIT_MS)
    const call = (method, params) =>
      new Promise((done) => {
        const id = ++seq
        pending.set(id, done)
        try {
          sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        } catch {
          done({ error: 'write' })
        }
      })
    sock.once('connect', () => {
      void (async () => {
        try {
          sock.write(JSON.stringify({ dshPhone: 1, token: String(bridge.token ?? '') }) + '\n')
          await new Promise((done) => setTimeout(done, 250))
          const init = await call('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'dsh-go-workbuddy', version: '1' },
          })
          if (init?.error) {
            finish(false)
            return
          }
          const tool = await resolveTool(call, toolName)
          // App 按「会话 + 本次运行」追踪手机任务；不带这份元数据的调用
          // 会被当成上一轮没结束的任务，之后再调就一律被拒。
          const runId = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          const opened = await call('tools/call', {
            name: tool,
            arguments: toolArgs,
            _meta: {
              'dsh-go/phone-caller': {
                v: 1,
                sessionId: PHONE_SESSION_ID,
                runId,
                callId: runId + ':1',
                runLifecycle: 1,
              },
            },
          })
          const text = String(opened?.result?.content?.[0]?.text ?? '')
          if (note) lastWakeNote = text.replace(/\s+/g, ' ').slice(0, 120)
          const ok = opened?.error === undefined && (acceptError || opened?.result?.isError !== true)
          await Promise.race([
            call('dsh-go/phone-run-end', {
              v: 1,
              sessionId: PHONE_SESSION_ID,
              runId,
              completion: ok ? 'completed' : 'other',
            }),
            new Promise((done) => setTimeout(done, 3000)),
          ])
          finish(ok)
        } catch {
          finish(false)
        }
      })()
    })
    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        const done = pending.get(message.id)
        if (!done) continue
        pending.delete(message.id)
        done(message)
      }
    })
    sock.once('error', () => finish(false))
    sock.once('close', () => finish(false))
  })
}

// 应用名的候选列表：记住的名字 → config 指定 → 内置别名。
function appCandidates() {
  const cfg = compat()
  const list = []
  const push = (name) => {
    const text = String(name ?? '').trim()
    if (text !== '' && !list.includes(text)) list.push(text)
  }
  push(activeApp)
  push(cfg.appName)
  push(cfg.appPackage)
  for (const name of APP_ALIASES) push(name)
  return list
}

// 打开结果里出现应用名 / 包名，才认为起来的是我们的 App，
// 免得给别的窗口误按返回键。
function openedOurs(note) {
  const text = String(note ?? '')
  if (text === '') return false
  if (/work\s?buddy/i.test(text)) return true
  if (activeApp !== '' && text.includes(activeApp)) return true
  const pkg = String(compat().appPackage ?? '')
  return pkg !== '' && text.includes(pkg)
}

function wakeWorkBuddy(options = {}, target = '') {
  return (async () => {
    const list = target ? [target] : appCandidates()
    for (const name of list) {
      lastWakeNote = ''
      const ok = await phoneTool('open', options.background ? { app: name, background: true } : { app: name }, options)
      if (ok) {
        if (name !== activeApp) logLine(`app: using "${name}"`)
        activeApp = name
        return true
      }
      // 只有「这个应用名不存在」才换下一个名字；手机操控被占用之类的错误，
      // 换名字也一样失败，直接收手，免得把排队中的任务越堆越多。
      if (!APP_MISS.test(lastWakeNote)) break
    }
    return false
  })()
}

// 自检：把「到底缺哪一步」一次说清楚。结果同时写日志，手机上也能看。
async function diagnose() {
  const port = panelPort(config().base)
  const bridgeOk = !phoneBridgeMissing()
  const panelUp = await portOpen(port, 500)
  const cfg = compat()
  return [
    `bridge=${bridgeOk ? 'ok' : 'missing(手机操控没开?)'}`,
    `panel=${panelUp ? 'up' : 'down'}:${port}`,
    `bg=${bgState}`,
    `app=${activeApp || cfg.appName || APP_ALIASES[0]}`,
    `tools=${toolMap ? [...toolMap.keys()].join(',') : '未探测'}`,
    `dsh=v${PLUGIN_VERSION}`,
  ]
}

// 唤起后把界面还给 dsh-go；App 不允许 open 它自己，所以按一次返回键。
// 退回去之后再确认面板还活着，个别启动方式会连带把面板带走。
async function backToApp() {
  await new Promise((done) => setTimeout(done, 700))
  const backAt = Date.now()
  const back = await phoneTool('key', { key: 'back' }, { note: false, acceptError: true })
  logLine(`back: ${back ? 'sent' : 'failed'} in ${Date.now() - backAt}ms`)
  await new Promise((done) => setTimeout(done, 1000))
  const port = panelPort(config().base)
  if (await portOpen(port)) return true
  logLine('back: panel gone after returning, reopening WorkBuddy')
  const again = await wakeWorkBuddy()
  logLine(`back: reopen ${again ? 'sent' : 'failed'}`)
  return again
}

async function ensureController() {
  const cfg = config()
  const port = panelPort(cfg.base)
  if (await portOpen(port)) {
    controller = 'ready'
    return true
  }
  // 启动联动正在进行时不要重复唤起，否则会连续打开两次。
  if (booting) return booting
  if (waking) return waking
  if (Date.now() - lastWakeAt < WAKE_GAP_MS) return false
  lastWakeAt = Date.now()
  controller = 'waking'
  waking = (async () => {
    try {
      let sent = false
      let usedBackground = false
      if (backgroundEnabled()) {
        lastWakeNote = ''
        const bgAt = Date.now()
        sent = await wakeWorkBuddy({ background: true })
        bgState = sent ? 'ok' : 'failed'
        logLine(`wake: bg-open ${sent ? 'sent' : 'refused'} in ${Date.now() - bgAt}ms${lastWakeNote ? ' · ' + lastWakeNote.slice(0, 60) : ''}`)
        usedBackground = sent
      }
      if (!sent) {
        lastWakeNote = ''
        const at = Date.now()
        sent = await wakeWorkBuddy()
        logLine(`wake: ${sent ? 'sent' : 'refused'} in ${Date.now() - at}ms${lastWakeNote ? ' · ' + lastWakeNote.slice(0, 60) : ''}`)
      }
      if (sent && !usedBackground && returnEnabled() && openedOurs(lastWakeNote)) await backToApp()
      const deadline = Date.now() + WAKE_WAIT_MS
      do {
        if (await portOpen(port)) {
          controller = 'ready'
          return true
        }
        await new Promise((done) => setTimeout(done, 1000))
      } while (Date.now() < deadline)
      controller = 'down'
      return false
    } finally {
      waking = null
    }
  })()
  return waking
}

// 引擎启动时的联动：默认不管面板是否已经在跑，都把 WorkBuddy 打开一次，
// 这样你在屏幕上能看到它被关联起来；手机操控被别的对话占用时重试几次。
async function bootLink() {
  if (process.env.DSH_WORKBUDDY_NOBOOT === '1') return false
  const bootAt = Date.now()
  await new Promise((done) => setTimeout(done, 200))
  const port = panelPort(config().base)
  const alreadyUp = await portOpen(port)
  const enabled = bootOpenEnabled()
  logLine(`boot: v${PLUGIN_VERSION} · panel ${alreadyUp ? 'up' : 'down'} · openOnBoot ${enabled ? 'on' : 'off'} · bridge ${phoneBridgeMissing() ? 'missing' : 'ok'}`)
  if (alreadyUp) {
    // 面板已经在跑，没必要再唤起一次：省 2 秒，也不会在后台屏里叠一份。
    controller = 'ready'
    logLine('boot: panel already served, skip opening')
    return true
  }
  if (!enabled) {
    // 用户关了「启动时自动打开」：启动阶段不碰 WorkBuddy，面板真掉线时仍会按需补救。
    controller = alreadyUp ? 'ready' : 'down'
    logLine(`boot: auto-open off · panel ${alreadyUp ? 'up' : 'down'}, not launching`)
    return alreadyUp
  }
  if (phoneBridgeMissing()) {
    controller = 'down'
    logLine('boot: phone bridge unavailable (手机操控没开或没有 bridge.json), skip')
    return false
  }
  controller = 'waking'
  let sent = false
  let usedBackground = false
  if (backgroundEnabled()) {
    lastWakeNote = ''
    const bgAt = Date.now()
    const bgOk = await wakeWorkBuddy({ background: true })
    bgState = bgOk ? 'ok' : 'failed'
    logLine(`boot: bg-open ${bgOk ? 'sent' : 'refused'} in ${Date.now() - bgAt}ms${lastWakeNote ? ' · ' + lastWakeNote.slice(0, 60) : ''}`)
    if (bgOk) {
      sent = true
      usedBackground = true
    }
  }
  for (let attempt = 1; attempt <= 2 && !sent; attempt += 1) {
    lastWakeNote = ''
    const at = Date.now()
    sent = await wakeWorkBuddy()
    logLine(`boot: open ${attempt} ${sent ? 'sent' : 'refused'} in ${Date.now() - at}ms${lastWakeNote ? ' · ' + lastWakeNote.slice(0, 60) : ''}`)
    if (sent) break
    if (attempt < 2) await new Promise((done) => setTimeout(done, 8000))
  }
  // WorkBuddy 起来了会占住前台：等它就位后按一次返回，界面回到 dsh-go，
  // 它自己退到后台继续跑面板服务。App 拒绝打开 dsh-go 自身，所以用返回键。
  if (sent && !usedBackground && returnEnabled() && openedOurs(lastWakeNote)) await backToApp()
  // 打开成功后就耐心等面板自己起来（WorkBuddy 冷启动比较慢），不再反复打扰它。
  const deadline = Date.now() + (sent ? 60_000 : 12_000)
  const settleAt = Date.now()
  let foregroundRetry = false
  while (Date.now() < deadline) {
    if (await portOpen(port)) {
      controller = 'ready'
      logLine(`boot: controller ready in ${Date.now() - bootAt}ms`)
      return true
    }
    // 后台屏里跑起来了、面板却迟迟不起服务：退回前台打开一次。
    if (usedBackground && !foregroundRetry && Date.now() - settleAt > 15_000) {
      foregroundRetry = true
      logLine('boot: background screen did not serve the panel, trying foreground')
      lastWakeNote = ''
      const ok = await wakeWorkBuddy()
      logLine(`boot: fallback open ${ok ? 'sent' : 'refused'} in ${Date.now() - settleAt}ms`)
      if (ok && returnEnabled() && openedOurs(lastWakeNote)) await backToApp()
    }
    await new Promise((done) => setTimeout(done, 800))
  }
  controller = 'down'
  logLine(`boot: controller down after ${Date.now() - bootAt}ms`)
  return false
}

export function apply(ctx) {
  const sessions = new Map()
  const snap = {
    at: 0,
    error: null,
    remain: null,
    accounts: [],
    entries: [],
    truncated: false,
  }
  let inflight = null
  let stripPush = null
  let stripSessionId = ''
  let refreshSoon = null

  function stateOf(id) {
    let state = sessions.get(id)
    if (!state) {
      state = { start: 0, turns: [], pending: 0, scanned: false }
      sessions.set(id, state)
      if (sessions.size > 200) {
        const first = sessions.keys().next().value
        if (first !== undefined && first !== id) sessions.delete(first)
      }
    }
    return state
  }

  function openTurn(state, turn, start) {
    if (state.turns.some((t) => t.turn === turn)) return
    const last = state.turns[state.turns.length - 1]
    if (last) last.end = start
    state.turns.push({ turn, start, end: Infinity })
    if (state.turns.length > 200) state.turns.shift()
  }

  function observe(session, event) {
    const id = String(session?.id ?? '')
    if (id === '' || !event) return
    const state = stateOf(id)
    if (event.type === 'user/message') {
      if (event.data?.source?.kind === 'user') {
        const time = Number(event.time) || Date.now()
        if (!state.start) state.start = time
        state.pending = time
      }
      return
    }
    if (event.type === 'assistant/message') {
      const turn = Number(event.data?.turn)
      if (!Number.isFinite(turn) || turn <= 0) return
      if (state.turns.some((t) => t.turn === turn)) return
      const time = Number(event.time) || Date.now()
      if (!state.start) state.start = time
      openTurn(state, turn, state.pending || time)
      state.pending = 0
    }
  }

  // A conversation opened before the plugin loaded: rebuild its turn windows
  // from the session's own history once, instead of starting from zero.
  function scanHistory(session) {
    const id = String(session?.id ?? '')
    if (id === '') return
    const state = stateOf(id)
    if (state.scanned) return
    state.scanned = true
    if (typeof session?.eventAt !== 'function') return
    const seq = Math.min(Number(session.seq ?? 0) || 0, MAX_SCAN)
    for (let i = 0; i < seq; i += 1) {
      let event
      try {
        event = session.eventAt(i)
      } catch {
        break
      }
      if (event) observe(session, event)
    }
  }

  function earliestStart() {
    let min = 0
    for (const state of sessions.values()) {
      if (state.start && (min === 0 || state.start < min)) min = state.start
    }
    return min
  }

  async function poll(force = false) {
    const now = Date.now()
    if (!force && snap.at !== 0 && now - snap.at < MIN_GAP_MS) return
    if (inflight) return inflight
    const cfg = config()
    const since = earliestStart()
    const query = `request_logs?limit=${LOG_LIMIT}${since ? `&from=${Math.floor(since / 1000)}` : ''}`
    inflight = (async () => {
      try {
        const [overview, logs] = await Promise.all([api('overview', cfg), api(query, cfg)])
        const accounts = Array.isArray(overview?.accounts) ? overview.accounts : []
        snap.accounts = accounts.map((account) => ({
          nickname: String(account?.nickname ?? '账号'),
          credits: Number(account?.credits) || 0,
          total: Number(account?.credits_total) || 0,
          cooling: Boolean(account?.cooling),
          disabled: Boolean(account?.disabled),
        }))
        snap.remain = snap.accounts.reduce((sum, account) => sum + account.credits, 0)
        const entries = Array.isArray(logs?.entries) ? logs.entries : []
        snap.entries = entries
          .map((entry) => ({
            t: Date.parse(String(entry?.time ?? '')),
            c: Number(entry?.credit) || 0,
            model: String(entry?.model ?? ''),
          }))
          .filter((entry) => Number.isFinite(entry.t))
          .sort((a, b) => a.t - b.t)
        snap.truncated = entries.length >= LOG_LIMIT
        snap.error = null
      } catch (error) {
        const message = String(error?.message ?? error)
        snap.error = message === 'no-key' || message === 'unauthorized' || message.startsWith('http-')
          ? message
          : 'offline'
        if (snap.error === 'offline') {
          void ensureController().then(() => {
            if (controller === 'ready') poll(true).then(pushStrip).catch(() => {})
          })
        }
      } finally {
        snap.at = Date.now()
      }
    })().finally(() => {
      inflight = null
    })
    return inflight
  }

  function creditsIn(window) {
    let total = 0
    for (const entry of snap.entries) {
      if (entry.t >= window.start && (window.end === Infinity || entry.t < window.end)) total += entry.c
    }
    return total
  }

  function sessionCredits(sid) {
    const state = sessions.get(sid)
    if (!state || state.turns.length === 0 || snap.entries.length === 0) return null
    let total = 0
    for (const window of state.turns) total += creditsIn(window)
    return total
  }

  function turnCredits(sid, turn) {
    const state = sessions.get(sid)
    const window = state?.turns.find((t) => t.turn === turn)
    if (!window) return null
    return creditsIn(window)
  }

  function stripText(zh, sid) {
    if (Date.now() < noticeUntil && snap.error === null) {
      return zh ? '已关联 WorkBuddy · 可对话' : 'WorkBuddy ready'
    }
    if (snap.error !== null) {
      if (controller === 'waking') return zh ? '正在启动 WorkBuddy…' : 'starting WorkBuddy…'
      if (controller === 'down' && /中断/.test(lastWakeNote)) {
        return zh ? '手机操控待处理' : 'phone control blocked'
      }
      if (controller === 'down') return zh ? 'WorkBuddy 未启动' : 'WorkBuddy is off'
      return zh ? '积分 -- · 点开看' : 'credits --'
    }
    if (snap.remain === null) return zh ? '正在读取积分' : 'loading credits'
    const left = fmtNum(snap.remain)
    const spend = sessionCredits(sid)
    if (spend === null) return zh ? `余 ${left}` : `${left} left`
    return zh ? `余 ${left} · 本次 ${fmtNum(spend)}` : `${left} left · ${fmtNum(spend)} used`
  }

  function pushStrip() {
    if (!stripPush) return
    try {
      stripPush()
    } catch {
      // A closed surface: the app stops listening.
    }
  }

  // After a reply lands, the request is in the panel's log within a second or
  // two; refresh then so the strip is not a turn behind.
  function scheduleRefresh() {
    if (refreshSoon) return
    refreshSoon = setTimeout(() => {
      refreshSoon = null
      poll(true).then(pushStrip).catch(() => {})
    }, 1200)
  }

  ctx.on('session/event', (session, event) => {
    try {
      const id = String(session?.id ?? '')
      if (id === '') return
      scanHistory(session)
      const current = event ?? (typeof session.eventAt === 'function' ? session.eventAt(Number(session.seq ?? 0) - 1) : undefined)
      observe(session, current)
      if (current?.type === 'assistant/message' && stripSessionId === id) scheduleRefresh()
    } catch {
      // Never let bookkeeping break the conversation.
    }
  })

  // 引擎一起来就把控制器关联起来：默认直接打开 WorkBuddy，第一句话就能用上积分。
  booting = bootLink().finally(() => {
    booting = null
  })
  void booting
    .then((ok) => {
      poll(true).then(pushStrip)
      if (ok) {
        // 在输入框上方的小字里停留 8 秒，然后自动回到积分显示。
        noticeUntil = Date.now() + 8000
        pushStrip()
        setTimeout(pushStrip, 8600)
      }
    })
    .catch(() => {})

  // dsh-go 0.2.x 的 dshGo 服务提供 on / strip / turnNote / panel 四个方法。
  // 升级后如果哪个改名或缺失，只跳过那一块并留诊断，不让整块面板连带失效。
  ctx.inject(['dshGo'], (ctx) => {
    poll()
    const missing = []
    const dshGo = ctx.dshGo
    const slot = (name) => (...args) => {
      const fn = dshGo?.[name]
      if (typeof fn !== 'function') {
        if (!missing.includes(name)) missing.push(name)
        return undefined
      }
      try {
        return fn.apply(dshGo, args)
      } catch (error) {
        logLine(`surface: ${name} threw · ${String(error?.message ?? error).slice(0, 140)}`)
        return undefined
      }
    }
    const on = slot('on')
    const strip = slot('strip')
    const turnNote = slot('turnNote')
    const panel = slot('panel')
    const surfaceLine = `dshGo methods: ${surfaceKeys(dshGo).join(', ') || '(none)'}`
    logLine(surfaceLine)

    on('refresh', () => {
      poll(true).then(pushStrip).catch(() => {})
      return { toast: '正在刷新积分' }
    })

    strip('credits', (scope, emit, caps) => {
      const zh = !String(caps?.locale ?? '').startsWith('en')
      const sid = String(scope?.sessionId ?? '')
      stripSessionId = sid
      let alive = true
      const push = () => {
        if (!alive) return
        emit({
          text: stripText(zh, sid),
          tone: snap.error !== null ? 'warn' : snap.remain === null ? 'info' : 'good',
        })
      }
      stripPush = push
      const kick = () => {
        poll().then(push).catch(() => push())
      }
      push()
      kick()
      const timer = setInterval(kick, POLL_MS)
      return () => {
        alive = false
        clearInterval(timer)
        if (stripPush === push) stripPush = null
      }
    })

    turnNote('note', (scope, emit, caps) => {
      const zh = !String(caps?.locale ?? '').startsWith('en')
      const sid = String(scope?.sessionId ?? '')
      const turnValue = scope?.turnId
      if (turnValue === undefined || turnValue === null || String(turnValue) === '') return undefined
      const turn = Number(turnValue)
      const fire = () => {
        const spent = Number.isFinite(turn) ? turnCredits(sid, turn) : null
        if (spent === null) return false
        const all = sessionCredits(sid)
        const text = zh
          ? `本轮${shortCredits(spent)}·共${shortCredits(all)}`
          : `${shortCredits(spent)} this·${shortCredits(all)} all`
        try {
          emit({ [String(turnValue)]: { text: text.slice(0, 16), tone: 'info' } })
        } catch {
          return false
        }
        return true
      }
      fire()
      const timer = setTimeout(() => {
        poll(true).then(fire).catch(() => {})
      }, 1500)
      return () => clearTimeout(timer)
    })

    panel('buddy', {
      view: (scope, caps) => {
        const zh = !String(caps?.locale ?? '').startsWith('en')
        return {
          v: 2,
          type: 'stack',
          title: zh ? 'WorkBuddy 积分' : 'WorkBuddy credits',
          children: [
            {
              type: 'row',
              children: [
                { type: 'metric', label: zh ? '剩余积分' : 'Left', value: { $: 'data.remain' }, tone: 'good', caption: zh ? '全部账号' : 'all accounts' },
                { type: 'metric', label: zh ? '本次对话' : 'This chat', value: { $: 'data.session' }, caption: zh ? '累计消耗' : 'used so far' },
                { type: 'metric', label: zh ? '本轮' : 'This turn', value: { $: 'data.turn' }, caption: zh ? '最近一轮' : 'latest' },
              ],
            },
            { type: 'list', items: { $: 'data.accounts' } },
            {
              type: 'table',
              columns: [
                zh ? '时间' : 'Time',
                zh ? '模型' : 'Model',
                zh ? '积分' : 'Credits',
              ],
              rows: { $: 'data.recent' },
            },
            {
              type: 'keyValue',
              items: [
                { label: zh ? '账号' : 'Accounts', value: { $: 'data.count' } },
                { label: zh ? '同步' : 'Synced', value: { $: 'data.synced' } },
                { label: zh ? '控制器' : 'Controller', value: { $: 'data.controller' }, tone: { $: 'data.controllerTone' } },
              ],
            },
            ...(lastWakeNote === '' ? [] : [{ type: 'callout', text: lastWakeNote.slice(0, 90), tone: 'warn' }]),
            {
              type: 'actions',
              items: [
                { label: zh ? '刷新' : 'Refresh', action: 'refresh', style: 'primary' },
                { label: zh ? '启动控制器' : 'Start app', action: 'wake' },
                { label: zh ? '自检' : 'Diagnose', action: 'diagnose' },
                {
                  label: bootOpenEnabled()
                    ? (zh ? '关闭自动打开' : 'Stop auto-open')
                    : (zh ? '开启自动打开' : 'Auto-open on boot'),
                  action: 'bootToggle',
                },
              ],
            },
            { type: 'text', text: { $: 'data.note' }, tone: 'muted' },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const zh = !String(caps?.locale ?? '').startsWith('en')
        const sid = String(scope?.sessionId ?? '')
        let alive = true
        const push = () => {
          if (!alive) return
          const state = sessions.get(sid)
          const lastWindow = state && state.turns.length ? state.turns[state.turns.length - 1] : null
          const all = sessionCredits(sid)
          const spent = lastWindow ? creditsIn(lastWindow) : null
          const recent = snap.entries
            .slice(-6)
            .reverse()
            .map((entry) => [clockText(entry.t), shortModel(entry.model), fmtNum(entry.c)])
          emit({
            remain: snap.remain === null ? '—' : fmtNum(snap.remain),
            count: String(snap.accounts.length),
            session: all === null ? '—' : fmtNum(all),
            turn: spent === null ? '—' : fmtNum(spent),
            synced: snap.at ? clockText(snap.at) : '—',
            controller: controller === 'ready'
              ? (zh ? '运行中' : 'running')
              : controller === 'waking'
                ? (zh ? '启动中' : 'starting')
                : controller === 'down'
                  ? (zh ? '未启动' : 'off')
                  : (zh ? '未知' : 'unknown'),
            controllerTone: controller === 'ready' ? 'good' : controller === 'down' ? 'warn' : 'info',
            accounts: snap.accounts.map((account) => ({
              title: account.nickname,
              subtitle: account.disabled ? (zh ? '停用' : 'disabled') : account.cooling ? (zh ? '冷却中' : 'cooling') : (zh ? '可用' : 'ready'),
              trailing: account.total > 0
                ? `${fmtNum(account.credits, 0)} / ${fmtNum(account.total, 0)}`
                : fmtNum(account.credits, 0),
              tone: account.disabled || account.cooling ? 'warn' : 'good',
            })),
            recent,
            note: snap.error !== null
              ? errorText(zh, snap.error)
              : (zh
                ? `每 30 秒同步 · 最近请求 ${recent.length} 条${snap.truncated ? '（仅近 1000 次）' : ''}`
                : `Syncs every 30s · last ${recent.length} requests`),
            wakeNote: lastWakeNote,
          })
        }
        push()
        poll().then(push).catch(() => {})
        const timer = setInterval(() => {
          poll().then(push).catch(() => {})
        }, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      },
      actions: {
        refresh: () => {
          poll(true).then(pushStrip).catch(() => {})
          return { toast: '正在刷新积分' }
        },
        wake: () => {
          void ensureController().then((ok) => {
            if (ok) poll(true).then(pushStrip).catch(() => {})
          })
          return { toast: '正在启动 WorkBuddy' }
        },
        bootToggle: () => {
          const next = !bootOpenEnabled()
          const saved = setBootOpen(next)
          logLine(`toggle: openOnBoot ${next ? 'on' : 'off'} ${saved ? 'saved' : 'failed'}`)
          if (!saved) return { toast: '保存失败，请检查插件目录' }
          return {
            toast: next ? '以后每次启动都打开 WorkBuddy' : '以后只在需要时启动',
            refresh: true,
          }
        },
        // 卡住时点这个：把 bridge / panel / 后台屏 / 应用名 / 工具名 一次讲清楚。
        diagnose: () => {
          void diagnose().then((lines) => logLine('diag: ' + lines.join(' | '))).catch(() => {})
          return {
            toast: `自检已写入日志 · bridge ${phoneBridgeMissing() ? 'missing' : 'ok'} · bg ${bgState}`,
            refresh: true,
          }
        },
      },
    })

    const line = missing.length === 0
      ? 'surface: on/strip/turnNote/panel 都在'
      : `surface: 缺失 ${missing.join(', ')}（dsh-go 升级改了 API？见仓库 README「升级后失效」）`
    logLine(line)
    writeDiag([
      `plugin: local-workbuddy-credits v${PLUGIN_VERSION}`,
      `time: ${new Date().toISOString()}`,
      `dshGo methods: ${surfaceKeys(dshGo).join(', ') || '(none)'}`,
      `missing slots: ${missing.join(', ') || '(none)'}`,
      `bridge: ${phoneBridgeMissing() ? 'missing' : 'ok'}`,
      `panel: ${panelPort(config().base)}`,
      '',
      '—— 交给 AI 时说：按这份清单对齐 dshGo 的方法名，改 package/lib/index.js 里的 slot() 调用。',
    ])
  })
}

// 供离线自测用：直接走一次「唤起 + run-end」，不影响 App 的插件界面。
export async function __wakeOnce() {
  const at = Date.now()
  const ok = await wakeWorkBuddy()
  logLine(`selftest: wake ${ok ? 'sent' : 'refused'} in ${Date.now() - at}ms${lastWakeNote ? ' · ' + lastWakeNote.slice(0, 60) : ''}`)
  return { ok, note: lastWakeNote, ms: Date.now() - at }
}
