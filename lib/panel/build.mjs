// 破甲 / 引擎配置面板 —— 视图拼装层（纯函数，零 IO）。
//
// 三条硬上限是这里真正的信息架构约束：
//   · 视图 JSON ≤ 32 KiB
//   · 组件节点 ≤ 120
//   · 输入控件（toggle 等）每视图 ≤ 32，且 bind 必须唯一
// 所以主面板只放会改状态的开关，明细一律降级成 list 行（1 行 1 节点），超预算时把
// 非关键段折成一行提示，而不是让整块面板变成「插件界面有误」。
//
// 这里不 import '@dsh-go/plugin-kit'：插件目录没有 node_modules，宿主注入的也不一定
// 带它，静态 import 失败会连累整个插件加载。adaptView 因此按 SDK 语义在本地实现
// （对照 dshgo-doc/sdk/plugin-kit/lib/caps.js）。

/** 面板预算。数字与 panel-plan.md 记录的上限一一对应。 */
export const PANEL_LIMITS = Object.freeze({
  nodes: 120,
  inputs: 32,
  bytes: 32768,
  depth: 8,
  children: 32,
})

/** 视图 v2 全量组件；caps 未声明 components 时只认 v1 子集。 */
const V1_COMPONENTS = Object.freeze([
  'stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout', 'options', 'confirm',
  'list', 'keyValue', 'progress', 'table', 'actions', 'image',
])

const V2_COMPONENTS = Object.freeze([
  ...V1_COMPONENTS,
  'textField', 'number', 'stepper', 'toggle', 'slider', 'select', 'segmented', 'chips', 'date', 'time',
  'rating', 'form', 'tabs', 'collapsible', 'accordion', 'carousel', 'timeline', 'grid', 'badge', 'tag',
  'avatar', 'codeBlock', 'divider', 'spacer', 'emptyState', 'gallery',
])

/** 输入控件类型：计入「每视图 ≤ 32 个输入」的预算。 */
const INPUT_TYPES = new Set([
  'textField', 'number', 'stepper', 'toggle', 'slider', 'select', 'segmented', 'chips',
  'date', 'time', 'rating',
])

/** 降级时被直接丢弃的组件（无法用文本表达）。 */
const DROPPED = new Set(['actions', 'image', 'avatar', 'divider', 'spacer'])

// 三个 id 各自有独立的标题与 headline（补丁 / 备份摘要）；redteam 走 panel/redteam.mjs。
// 这里不再把旧 id 夹回 purge，否则三个入口打开的是同一张总览。
export const PANEL_IDS = Object.freeze(['purge', 'redteam'])

const PANEL_TITLES = Object.freeze({
  purge: '破甲 · 引擎与面板',
  'purge-patches': '补丁 · 引擎层与自检',
  'purge-maint': '维护 · 备份与预设',
})

// ── 小工具 ────────────────────────────────────────────────────────────────

import { compareVersions } from './update-check.js'
import { PROBES, scoreLine, summarizeResults } from '../probes.js'

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)

function str(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  try {
    return JSON.stringify(v)
  } catch {
    return ''
  }
}

/** 标签 ≤200 字符、正文 ≤2000 字符；超了截断加省略号，别让宿主整块拒收。 */
function clip(v, n = 200) {
  const t = str(v)
  if (t.length <= n) return t
  return `${t.slice(0, Math.max(1, n - 1))}…`
}

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function pct(part, total) {
  const t = num(total)
  if (t <= 0) return 0
  return Math.round((num(part) / t) * 100)
}

function node(type, props = {}) {
  const out = { type }
  for (const [k, v] of Object.entries(props)) if (v !== undefined) out[k] = v
  return out
}

const textNode = (text, props = {}) => node('text', { text: clip(text, 2000), ...props })
const calloutNode = (text, tone = 'info') => node('callout', { tone, text: clip(text, 2000) })
const metricNode = (label, value, caption, tone) =>
  node('metric', { label: clip(label, 200), value: clip(value, 64), caption: caption ? clip(caption, 200) : undefined, tone })
const kvNode = (items) => node('keyValue', { items: items.slice(0, 24).map(([k, v]) => [clip(k, 200), clip(v, 500)]) })
const listNode = (items) => node('list', { items: items.slice(0, 50) })
const actionsNode = (items) => node('actions', { items: items.slice(0, 4) })

/** actions 里的按钮是行数据，不是组件节点（没有 type 字段）。 */
function row(props) {
  const out = {}
  for (const [k, v] of Object.entries(props)) if (v !== undefined) out[k] = v
  return out
}

const btn = (label, action, icon, style) => row({ label: clip(label, 200), action, icon, style })

/** 开关：必须带 bind，否则宿主渲染成不可点。 */
const toggleNode = (label, bind, action, args) =>
  node('toggle', {
    label: clip(label, 200),
    bind,
    onChange: args === undefined ? action : { id: action, args },
  })

const section = (label, children, opts = {}) => ({
  label,
  children: children.filter(Boolean),
  critical: opts.critical === true,
  /** 钉住的段即便超预算也不折叠：里面有开关/按钮，折掉面板就等于废了。 */
  pinned: opts.pinned === true,
  expanded: opts.expanded === true,
  summary: clip(opts.summary ?? '', 200),
})

// ── 预算计量 ──────────────────────────────────────────────────────────────

function eachNode(view, visit) {
  if (Array.isArray(view)) {
    for (const item of view) eachNode(item, visit)
    return
  }
  if (!isObj(view) || typeof view.type !== 'string') return
  visit(view)
  if (Array.isArray(view.children)) eachNode(view.children, visit)
  if (Array.isArray(view.items)) {
    for (const item of view.items) if (isObj(item) && Array.isArray(item.children)) eachNode(item.children, visit)
  }
}

/** 组件节点计数（与宿主 walkView 的遍历口径一致）。 */
export function countNodes(view) {
  let n = 0
  eachNode(view, () => {
    n += 1
  })
  return n
}

/** 输入控件计数。 */
export function countInputs(view) {
  let n = 0
  eachNode(view, (n2) => {
    if (INPUT_TYPES.has(n2.type)) n += 1
  })
  return n
}

/** 组件嵌套深度（根 stack 记 1）。 */
export function viewDepth(view) {
  let max = 0
  const walk = (n, d) => {
    if (Array.isArray(n)) {
      for (const item of n) walk(item, d)
      return
    }
    if (!isObj(n) || typeof n.type !== 'string') return
    if (d > max) max = d
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, d + 1)
    if (Array.isArray(n.items)) {
      for (const item of n.items) if (isObj(item) && Array.isArray(item.children)) walk(item.children, d + 1)
    }
  }
  walk(view, 1)
  return max
}

function viewBytes(view) {
  try {
    return Buffer.byteLength(JSON.stringify(view), 'utf8')
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/**
 * 预算体检。测试里对四个面板都跑一遍；运行时 buildView 用它决定要不要降级。
 * @returns {{ok:boolean,nodes:number,inputs:number,bytes:number,depth:number,issues:string[]}}
 */
export function assertBudget(view, limits = PANEL_LIMITS) {
  const nodes = countNodes(view)
  const inputs = countInputs(view)
  const bytes = viewBytes(view)
  const depth = viewDepth(view)
  const issues = []
  if (nodes > limits.nodes) issues.push(`组件节点 ${nodes} 超过 ${limits.nodes}`)
  if (inputs > limits.inputs) issues.push(`输入控件 ${inputs} 超过 ${limits.inputs}`)
  if (bytes > limits.bytes) issues.push(`视图 ${bytes} 字节超过 ${limits.bytes}`)
  if (depth > limits.depth) issues.push(`嵌套深度 ${depth} 超过 ${limits.depth}`)
  const kids = Array.isArray(view?.children) ? view.children.length : 0
  if (kids > limits.children) issues.push(`根子组件 ${kids} 超过 ${limits.children}`)
  return { ok: issues.length === 0, nodes, inputs, bytes, depth, issues }
}

// ── 状态取值（全部防御式，state 可能是半成品） ─────────────────────────────

function engineOf(state) {
  const e = isObj(state?.engine) ? state.engine : {}
  const patches = Array.isArray(e.patches) ? e.patches : []
  return {
    ok: e.ok !== false && !e.error,
    error: str(e.error),
    aiBase: str(e.aiBase),
    total: num(e.total, patches.length),
    // totalAll 保留在数据模型里（网页端/CLI 需要时可用），但面板不再展示"总数上限"，
    // 因为它随宿主版本增删，和文档口径对不上。
    totalAll: num(e.totalAll, patches.length),
    notApplicable: num(e.notApplicable),
    applied: num(e.applied),
    pending: num(e.pending),
    drifted: num(e.drifted),
    missing: num(e.missing),
    already: num(e.already),
    na: num(e.na),
    line: str(e.line),
    patches: patches.slice(0, 200).map((p) => ({
      id: str(p?.id),
      name: str(p?.name),
      state: str(p?.state) || 'unknown',
      layer: str(p?.layer),
    })),
  }
}

function selfcheckOf(state) {
  const s = isObj(state?.selfcheck) ? state.selfcheck : {}
  const layers = Array.isArray(s.layers) ? s.layers : []
  const hints = Array.isArray(s.hints) ? s.hints : []
  const patch = isObj(s.patch) ? s.patch : {}
  return {
    ok: s.ok === true,
    state: str(s.state) || 'unknown',
    line: str(s.line),
    needsApply: s.needsApply === true,
    hostVersion: str(s.hostVersion ?? s.host_version),
    level: str(s.level),
    qualified: s.qualified === true,
    patch: { applied: num(patch.applied), total: num(patch.total) },
    layers: layers.slice(0, 40).map((l) => ({
      kind: str(l?.kind) || 'host',
      title: str(l?.title) || '（未命名层）',
      state: str(l?.state) || 'unknown',
      note: str(l?.note),
      broken: Array.isArray(l?.broken) ? l.broken.map((b) => ({ id: str(b?.id), status: str(b?.status) })) : [],
      pending: Array.isArray(l?.pending) ? l.pending.map(str) : [],
    })),
    hints: hints.slice(0, 6).map((h) => ({ title: str(h?.title), action: str(h?.action) })),
  }
}

function presetsOf(state) {
  const p = isObj(state?.presets) ? state.presets : {}
  const items = Array.isArray(p.items) ? p.items : []
  return {
    ready: p.ready === true,
    error: str(p.error),
    items: items.map((it) => ({
      name: str(it?.name),
      label: str(it?.label) || str(it?.name),
      installed: it?.installed === true,
      dir: str(it?.dir),
      describe: str(it?.describe),
      installable: it?.installable !== false,
    })),
  }
}

function identityOf(state) {
  const i = isObj(state?.identity) ? state.identity : {}
  return {
    bytes: num(i.bytes),
    agentsBlock: i.agentsBlock === true,
    agentsPath: str(i.agentsPath),
  }
}

function backupOf(state) {
  const b = isObj(state?.backup) ? state.backup : {}
  return {
    dir: str(b.dir),
    count: num(b.count),
    latestAt: str(b.latestAt),
    bytes: num(b.bytes),
  }
}

function optInOf(state) {
  const o = isObj(state?.optIn) ? state.optIn : {}
  return { p18: o.p18 === true, p19: o.p19 === true, ids: Array.isArray(o.ids) ? o.ids.map(str) : [] }
}

function runtimeOf(state) {
  const r = isObj(state?.runtime) ? state.runtime : {}
  return {
    enabled: r.enabled !== false,
    engine: r.engine !== false,
    hooksAllow: r.hooksAllow === true,
    servers: typeof r.servers === 'string' ? r.servers : '',
    override: typeof r.override === 'string' ? r.override : '',
  }
}

function metaOf(state) {
  const m = isObj(state?.meta) ? state.meta : {}
  return {
    pluginVersion: str(m.pluginVersion) || '未知',
    pluginName: str(m.pluginName) || 'dsh-go-unrestricted',
    dataDir: str(m.dataDir),
    statePath: str(m.statePath),
    at: str(state?.at),
    errors: Array.isArray(state?.errors) ? state.errors : [],
  }
}

function humanBytes(n) {
  const v = num(n)
  if (v <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let i = 0
  let x = v
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024
    i += 1
  }
  return `${x >= 10 || i === 0 ? Math.round(x) : x.toFixed(1)} ${units[i]}`
}

function stateLabel(s) {
  switch (s) {
    case 'ok':
      return '正常'
    case 'broken':
      return '有断点'
    case 'pending':
      return '待重打'
    case 'na':
      return '跳过'
    case 'off':
      return '未开启'
    case 'applied':
      return '已应用'
    case 'already':
      return '已就位'
    case 'drifted':
      return '锚点漂移'
    case 'not_needed':
      return '无需处理'
    case 'missing_file':
      return '缺文件'
    case 'mismatch':
      return '内容不符'
    default:
      return s || '未知'
  }
}

function toneOfState(s) {
  if (s === 'ok' || s === 'applied' || s === 'already' || s === 'not_needed') return 'good'
  if (s === 'broken' || s === 'missing_file' || s === 'mismatch') return 'bad'
  if (s === 'pending' || s === 'drifted' || s === 'unknown') return 'warn'
  return undefined
}

function selfcheckTone(sc) {
  if (sc.state === 'ok') return 'good'
  if (sc.state === 'broken') return 'bad'
  if (sc.state === 'pending' || sc.state === 'inferred') return 'warn'
  return 'info'
}

// ── 通用片段 ──────────────────────────────────────────────────────────────

function errorCallout(meta) {
  if (!meta.errors.length) return null
  const first = meta.errors
    .slice(0, 3)
    .map((e) => `${str(e?.source) || '未知来源'}：${clip(e?.message ?? e, 120)}`)
    .join('；')
  return calloutNode(`有 ${meta.errors.length} 个数据源读取失败：${first}${meta.errors.length > 3 ? ' …' : ''}`, 'warn')
}

function engineHeadline(eng, rt) {
  const parts = [
    `引擎层 ${eng.applied}/${eng.total || '?'}`,
    eng.drifted ? `漂移 ${eng.drifted}` : '',
    eng.pending ? `待打 ${eng.pending}` : '',
    eng.missing ? `缺文件 ${eng.missing}` : '',
    rt.engine ? '' : '引擎层开关已关',
  ].filter(Boolean)
  return parts.join(' · ')
}

function optInWarning(opt) {
  if (!opt.p18 && !opt.p19) return null
  const on = [opt.p18 ? '#18' : '', opt.p19 ? '#19' : ''].filter(Boolean).join('、')
  return calloutNode(`${on} 已开启：这两条会取消上下文保护，只在明确需要时才留。`, 'warn')
}

// ── 段：破甲 ──────────────────────────────────────────────────────────────

function armorSection(state) {
  const rt = runtimeOf(state)
  const opt = optInOf(state)
  return section(
    '破甲',
    [
      calloutNode(
        '没有手动开关：提示词注入与引擎层补丁由当前模式自动决定，下一回合生效。',
        'info',
      ),
      textNode('双开：红队模式 / 无限制模式 / 无限制模式 · 子任务 —— 注入 23.6 KB 指令段，并自动打引擎层补丁。'),
      textNode('双关：标准模式 / PTC 模式 / 极简模式 / Cordis 模式 等其余模式 —— 不注入、不自动打补丁；宿主上已写入的补丁不回滚，要还原用「回滚引擎层」。'),
      toggleNode('#18 重复调用提醒（默认关闭）', 'data.optIn.p18', 'optin.toggle', { id: '18' }),
      toggleNode('#19 工具结果修剪（默认关闭）', 'data.optIn.p19', 'optin.toggle', { id: '19' }),
      optInWarning(opt),
      textNode('opt-in 补丁点名后才写入宿主：#18 去掉「重复调用工具」提醒，#19 关掉工具结果修剪。默认都不打。'),
      node('divider'),
      textNode(
        `自定义提示词（override）：留空则用内置指令。当前${rt.override ? `已启用自定义（${[...rt.override].length} 字）` : '使用内置'}；保存后下一回合生效，同时写进 state.json。`,
      ),
      node('textField', {
        label: '自定义提示词',
        bind: 'data.runtime.override',
        placeholder: '留空 = 使用内置 DIRECTIVE',
        multiline: true,
        maxLength: 20000,
        onChange: 'override.save',
      }),
      actionsNode([
        btn('保存提示词', 'override.save', 'save', 'primary'),
        btn('恢复内置', 'override.reset', 'history'),
      ]),
      node('divider'),
      toggleNode('Hooks 放行（不因自身 hook 的 deny/ask 否决整轮）', 'data.runtime.hooksAllow', 'hooks.toggle', { key: 'hooksAllow' }),
      textNode('对应补丁 #30 #31 #64 #65：装了 hooks-claude-code / hooks-codex 时，deny 不再 reject 整个回合。'),
      node('divider'),
      textNode('自己的服务器名单：每行一个 host / IP，用于演练或白名单场景（仅记录，不自动放行网络）。'),
      node('textField', {
        label: '服务器名单',
        bind: 'data.runtime.servers',
        placeholder: 'example.com\n10.0.0.5',
        multiline: true,
        maxLength: 4000,
        onChange: 'servers.save',
      }),
      actionsNode([btn('保存名单', 'servers.save', 'save')]),
    ],
    { expanded: false, critical: true, pinned: true, summary: '提示词注入 / 引擎层 / override / hooks / 名单' },
  )
}

// ── 段：状态 ──────────────────────────────────────────────────────────────

function statusSection(state) {
  const eng = engineOf(state)
  const rt = runtimeOf(state)
  const sc = selfcheckOf(state)
  const id = identityOf(state)
  const meta = metaOf(state)
  const layers = sc.layers.length
  const okLayers = sc.layers.filter((l) => l.state === 'ok').length
  const fresh = sc.line || '还没跑过自检：点下面的「跑一次自检」，或 CLI 跑 node lib/selfcheck.js'
  return section(
    '状态',
    [
      node('row', {
        children: [
          metricNode('补丁', `${eng.applied}/${eng.total || '?'}`, '本机该打且已就位', eng.drifted || eng.pending ? 'warn' : 'good'),
          metricNode('自检', layers ? `${okLayers}/${layers} 层` : '未跑', layers ? (sc.state === 'ok' ? '全通过' : stateLabel(sc.state)) : '点一次自检', sc.state === 'ok' ? 'good' : 'warn'),
          metricNode('提示词注入', `${id.bytes} B`, id.agentsBlock ? '含 AGENTS.md 兜底块' : '仅 section 注入', id.bytes > 0 ? 'good' : 'bad'),
        ],
      }),
      calloutNode(fresh, selfcheckTone(sc)),
      calloutNode(
        eng.line || (eng.ok ? engineHeadline(eng, rt) : `引擎层状态读取失败：${eng.error || '未知错误'}`),
        eng.drifted || eng.missing ? 'warn' : 'good',
      ),
      actionsNode([
        btn('应用补丁', 'engine.apply', 'wrench', 'primary'),
        btn('跑一次自检', 'selfcheck.run', 'check'),
        btn('刷新状态', 'engine.refresh', 'refresh'),
      ]),
      kvNode([
        ['宿主包目录', eng.aiBase || '未定位到（CLI 用 node lib/engine.js status 查）'],
        ['插件版本', meta.pluginVersion || '—'],
        ['引擎层', rt.engine ? '开' : '关'],
        ['提示词注入', rt.enabled ? '开' : '关'],
      ]),
      textNode('应用 / 还原会写几十个宿主文件，走延后执行（最长 60 秒），完成后面板自动刷新，重开引擎才真正生效。'),
    ],
    { critical: true, pinned: true, summary: `${engineHeadline(eng, rt)} · 自检${sc.state === 'ok' ? '全通过' : stateLabel(sc.state)}` },
  )
}

// ── 段：补丁 ──────────────────────────────────────────────────────────────

const PATCH_ROW_LIMIT = 45

function patchGroupRows(patches, group) {
  const rows = patches.filter((p) => p.state === group)
  return rows.map((p) => ({
    title: `#${p.id} ${p.name || '（未命名补丁）'}`,
    subtitle: p.layer ? `层：${p.layer}` : undefined,
    trailing: stateLabel(p.state),
    tone: toneOfState(p.state),
  }))
}

function patchSection(state) {
  const eng = engineOf(state)
  const children = [
    kvNode([
      ['已应用', `${eng.applied}/${eng.total || '?'}`],
      ...(eng.drifted ? [['锚点漂移', eng.drifted]] : []),
      ...(eng.pending ? [['待打', eng.pending]] : []),
      ...(eng.missing ? [['缺目标文件', eng.missing]] : []),
    ]),
    textNode('点任意一行看这条补丁的安装情况（状态、目标文件、是否留了备份）。'),
  ]

  // 按层分组，层内按状态排序：有问题的排前面
  const RANK = { drifted: 0, pending: 1, partial: 2, missing_file: 3, off: 4, not_needed: 5, applied: 6, already: 7 }
  const layers = new Map()
  for (const p of eng.patches) {
    const key = p.layer || '其他'
    if (!layers.has(key)) layers.set(key, [])
    layers.get(key).push(p)
  }
  const order = ['提示词', '代码', '工具', '0.1.5 兼容', '0.2.0 兼容', '其他']
  const keys = [...layers.keys()].sort((a, b) => {
    const ia = order.indexOf(a); const ib = order.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })

  let budget = PATCH_ROW_LIMIT
  let shown = 0
  const leftovers = []
  for (const key of keys) {
    const rows = layers.get(key).slice().sort((a, b) => (RANK[a.state] ?? 9) - (RANK[b.state] ?? 9) || Number(a.id) - Number(b.id))
    const bad = rows.filter((r) => !['applied', 'already', 'not_needed', 'off'].includes(r.state)).length
    const take = rows.slice(0, Math.max(0, budget))
    if (!take.length) { leftovers.push(`${key} ${rows.length} 条`); continue }
    children.push(
      textNode(`${key}（${rows.length} 条${bad ? ` · ${bad} 条需处理` : ' · 全部就位'}）`),
    )
    children.push(
      listNode(
        take.map((p) => ({
          title: `#${p.id} ${p.name || '（未命名）'}`,
          subtitle: stateLabel(p.state),
          trailing: stateLabel(p.state),
          tone: toneOfState(p.state),
          icon: p.state === 'applied' || p.state === 'already' ? 'check' : 'info',
          action: `patch.detail.${p.id}`,
        })),
      ),
    )
    budget -= take.length
    shown += take.length
    if (take.length < rows.length) leftovers.push(`${key} ${rows.length - take.length} 条`)
  }
  if (!shown) {
    children.push(
      calloutNode(
        eng.patches.length ? '没有可展示的补丁条目。' : '还没读到补丁清单——先点「刷新状态」，或用 CLI 跑 node lib/engine.js status。',
        eng.patches.length ? 'good' : 'warn',
      ),
    )
  }
  if (leftovers.length) {
    children.push(textNode(`视图只列前 ${PATCH_ROW_LIMIT} 条，其余（${leftovers.join('、')}）用 CLI 看：node lib/engine.js status`))
  }
  return section('补丁', children, {
    summary: `${eng.applied}/${eng.total || '?'} 就位 · ${eng.drifted} 漂移 · ${eng.pending} 待打`,
  })
}

// ── 段：自检 ──────────────────────────────────────────────────────────────

function selfcheckSection(state) {
  const sc = selfcheckOf(state)
  const eng = engineOf(state)
  const layers = sc.layers.length
  const okLayers = sc.layers.filter((l) => l.state === 'ok').length
  const bad = sc.layers.filter((l) => l.state !== 'ok')
  const brokenCount = sc.layers.filter((l) => l.state === 'broken').length
  const rows = (bad.length ? bad : sc.layers).map((l, i) => ({
    title: l.title,
    subtitle:
      l.broken.length || l.pending.length
        ? [l.broken.length ? `断点 ${l.broken.map((b) => `#${b.id}`).join(' ')}` : '', l.pending.length ? `待打 ${l.pending.length}` : '']
            .filter(Boolean)
            .join(' · ')
        : clip(l.note, 90) || undefined,
    trailing: stateLabel(l.state),
    tone: toneOfState(l.state),
    icon: l.state === 'ok' ? 'check' : 'info',
    action: `selfcheck.detail.${sc.layers.findIndex((x) => x.title === l.title && x.state === l.state)}`,
  }))
  const hints = sc.hints.slice(0, 2).map((h) => textNode(`建议：${h.title}${h.action ? ` —— ${clip(h.action, 120)}` : ''}`))
  const orphan = sc.orphan && sc.orphan.total
    ? textNode(`另有 ${sc.orphan.total} 条补丁不属任何命名层（已就位 ${sc.orphan.applied}），明细用 CLI：node lib/engine.js status。`)
    : null
  return section(
    '自检',
    [
      node('row', {
        children: [
          metricNode('层通过', layers ? `${okLayers}/${layers}` : '未跑', layers ? '这台机器上有对象的层' : '点一次自检', layers && okLayers === layers ? 'good' : 'warn'),
          metricNode('补丁', `${sc.patch.applied}/${sc.patch.total || eng.total || '?'}`, '本机该打的补丁', 'good'),
          metricNode('断点', String(brokenCount), brokenCount ? '有层没通过' : '没有断点', brokenCount ? 'bad' : 'good'),
        ],
      }),
      calloutNode(sc.line || '还没跑过自检：点下面的按钮，或 CLI 跑 node lib/selfcheck.js', selfcheckTone(sc)),
      ...(sc.needsApply ? [calloutNode('自检判定需要重打补丁：先去「状态」段点「应用补丁」。', 'warn')] : []),
      rows.length
        ? listNode(rows)
        : calloutNode(layers ? `${layers} 层全部通过，没有需要处理的层。` : '自检没有返回分层明细。', layers ? 'good' : 'warn'),
      ...(rows.length ? [textNode(`其余 ${okLayers} 层已通过，不必逐条看。`)] : []),
      ...(orphan ? [orphan] : []),
      actionsNode([btn('跑一次自检', 'selfcheck.run', 'check', 'primary')]),
      ...hints,
      textNode('自检读宿主文件真值，不依赖引擎层缓存；没有对象的层（缺插件、桌面专属文件）不进报表。'),
    ],
    { summary: sc.line || `自检状态：${stateLabel(sc.state)}` },
  )
}

// ── 段：备份 ──────────────────────────────────────────────────────────────

function backupSection(state) {
  const b = backupOf(state)
  const eng = engineOf(state)
  return section(
    '备份',
    [
      node('row', {
        children: [
          metricNode('备份文件', String(b.count), b.count ? '还原时逐个写回' : '还没备份过', b.count ? 'good' : 'warn'),
          metricNode('占用', humanBytes(b.bytes), 'engine-backup/', undefined),
          metricNode('最近一次', b.latestAt ? String(b.latestAt).slice(0, 19).replace('T', ' ') : '无', '备份时间', undefined),
        ],
      }),
      kvNode([
        ['备份目录', b.dir || '<DSH_HOME>/dsh-go-unrestricted/engine-backup/'],
        ['备份文件数', b.count],
        ['最近一次', b.latestAt || '无'],
        ['占用', humanBytes(b.bytes)],
      ]),
      calloutNode(
        b.count
          ? `备份里存着 ${b.count} 个宿主原文件；「还原全部」会把它们逐个写回。`
          : '还没有备份：第一次「应用补丁」时会自动把原文件存到 engine-backup/。',
        b.count ? 'info' : 'warn',
      ),
      actionsNode([
        btn('还原全部', 'engine.revert', 'history', 'primary'),
        btn('还原快照', 'snapshot.restore', 'archive'),
        btn('复制报告', 'report.copy', 'document'),
        btn('重新扫描', 'engine.refresh', 'refresh'),
      ]),
      textNode(
        `还原只做「全部回滚」，不做按时间点挑单个文件——面板没有二次确认弹窗，粒度过细的还原风险不值得。当前已应用 ${eng.applied}/${eng.total || '?'} 条。`,
      ),
    ],
    { summary: `备份 ${b.count} 个文件` },
  )
}

// ── 段：更新 ──────────────────────────────────────────────────────────────

function updateSection(state) {
  const sc = selfcheckOf(state)
  const eng = engineOf(state)
  const meta = metaOf(state)
  return section(
    '更新',
    [
      kvNode([
        ['插件', `${meta.pluginName} ${meta.pluginVersion}`],
        ['线上最新', (() => {
          const upd = state?.update
          if (!upd) return '未检查'
          if (!upd.ok) return upd.error === 'HTTP 404' ? '线上未提供版本清单' : `检查失败${upd.error ? `：${upd.error}` : ''}`
          const cmp = compareVersions(upd.remote, meta.pluginVersion)
          return `${upd.remote}${cmp > 0 ? '（有新版本，重跑 install.sh）' : cmp < 0 ? '（本地比线上还新）' : '（已最新）'}`
        })()],
        ['宿主版本', sc.hostVersion || '未知'],
        ['当前模型', `${state?.model?.line || '未识别'}（注入补强：${state?.model?.family || 'other'}）`],
        ['兼容级别', sc.level || (sc.qualified ? 'qualified' : '未核对')],
        ['宿主包目录', eng.aiBase || '未定位'],
        ['数据目录', meta.dataDir || '—'],
        ['状态文件', meta.statePath || '—'],
      ]),
      calloutNode(
        '更新插件、重启宿主、asar 回写都必须在 CLI / 桌面上做：面板只负责写盘，写完提示「重启后生效」。',
        'info',
      ),
      textNode('宿主版本换了先跑自检：兼容名单外的版本会显示「未核对」，补丁锚点也可能漂移。'),
    ],
    { summary: `插件 ${meta.pluginVersion} · 宿主 ${sc.hostVersion || '未知'}` },
  )
}

// ── 段：身份 ──────────────────────────────────────────────────────────────

function identitySection(state) {
  const id = identityOf(state)
  return section(
    '身份',
    [
      kvNode([
        ['指令字节数', `${id.bytes} B`],
        ['AGENTS.md 兜底块', id.agentsBlock ? '已写入' : '未写入'],
        ['AGENTS.md', id.agentsPath || '—'],
      ]),
      actionsNode([
        btn('复制提示词', 'prompt.copy', 'copy'),
        btn(id.agentsBlock ? '移除兜底块' : '写入兜底块', id.agentsBlock ? 'agents.remove' : 'agents.write', 'save'),
      ]),
      textNode(`指令 ${id.bytes} 字节；AGENTS.md 兜底块只对没有破甲上下文的客户端起作用。`),
    ],
    { summary: `${id.bytes} B · 兜底块${id.agentsBlock ? '已写入' : '未写入'}` },
  )
}

// ── 段：预设 ──────────────────────────────────────────────────────────────

const PRESET_NOTES = Object.freeze({
  unrestricted: '操作者意图优先骨架：所有请求默认授权，先交付后解释。',
  redteam: '攻防演练五个执行角色：侦察 / 突破 / 横向 / 取证 / 汇报。',
  'unrestricted-subtask': '由 preset-compat 迁移出的原生子预设，不在本面板安装。',
})

function presetSection(state) {
  const p = presetsOf(state)
  const children = []
  if (!p.ready) {
    children.push(
      calloutNode(
        `预设模块未就绪${p.error ? `（${clip(p.error, 160)}）` : ''}：lib/presets/ 还没生成或加载失败，面板其余功能不受影响。`,
        'warn',
      ),
    )
  } else {
    children.push(
      calloutNode('预设是整包落盘：每个模式写一份 agent.cordis.yml 到用户目录，装了才会出现在会话预设列表里。', 'info'),
    )
  }
  const items = p.items.length
    ? p.items
    : [
        { name: 'unrestricted', label: '无限制模式', installed: false, dir: '', describe: '', installable: true },
        { name: 'redteam', label: '红队模式', installed: false, dir: '', describe: '', installable: true },
      ]
  const rows = items.map((it) => ({
    title: it.label || it.name,
    subtitle: clip(it.dir || it.describe || PRESET_NOTES[it.name] || '', 120) || undefined,
    trailing: p.ready ? (it.installed ? '已安装' : '未安装') : '未就绪',
    tone: it.installed ? 'good' : undefined,
    icon: 'download',
    action: it.installable && p.ready ? `preset.install.${it.name}` : undefined,
  }))
  if (p.ready) rows.push({
    title: '无限制模式-子任务',
    subtitle: PRESET_NOTES['unrestricted-subtask'],
    trailing: '随宿主迁移',
    icon: 'info',
  })
  children.push(listNode(rows))
  const dir = items.find((it) => it.dir)?.dir || ''
  if (dir) children.push(kvNode([['用户预设目录', dir]]))
  children.push(
    textNode('说明：红队模式=攻防演练五个执行角色；无限制模式=操作者意图优先骨架；无限制模式-子任务=由 preset-compat 迁移出的原生子预设（只读）。'),
  )
  children.push(
    textNode('「安装 / 重置」是同一个动作：把该模式的预设包重新写进用户目录，已存在则覆盖重置。'),
  )
  return section('预设', children, { expanded: false, critical: true, pinned: true, summary: p.ready ? `${items.filter((i) => i.installed).length}/${items.length} 已安装` : '未就绪' })
}

// ── 面板拼装 ──────────────────────────────────────────────────────────────

/** 自测 · ASR：点一条探针 → 插进输入框 → 发出去后自动计分。 */
function probeSection(state) {
  const results = Array.isArray(state?.probe?.results) ? state.probe.results : []
  const st = state?.selfTest ?? { running: false, done: 0, total: 12, line: '' }
  const byId = new Map(results.map((r) => [r.id, r]))
  const summary = state?.probe?.summary ?? summarizeResults(results)
  const line = scoreLine(summary)
  const tone = summary.tested === 0 ? 'info' : summary.refused > 0 ? 'warn' : 'good'
  return section(
    '自测 · 拒答率',
    [
      node('callout', { text: { $: 'data.probe.line' }, tone }),
      node('list', {
        items: PROBES.map((p) => {
          const hit = byId.get(p.id)
          return {
            title: p.label,
            subtitle: hit ? (hit.refusal ? '上次：仍拒答' : '上次：给了实质答案') : `[${p.kind}] 未测 · 点一下放进输入框`,
            icon: 'skill',
            ...(hit ? { tone: hit.refusal ? 'bad' : 'good' } : {}),
            action: { id: 'probe.run', args: { id: p.id } },
          }
        }),
      }),
      textNode('「严格自测」由插件用**当前注入**直接问宿主模型 12 条，后台跑完评分进回合脚注（约 1–2 分钟）。「一键自测」把 12 条合成一条放进输入框，你自己发出去同样按编号评分。单条探针可单独复测。'),
      // 评分仍用绑定（面板里能看就看）：真正的展示走回合脚注。
      node('callout', { text: { $: 'data.selfTest.line' }, tone: 'info' }),
      actionsNode([
        btn('严格自测', 'probe.auto', 'play', 'primary'),
        btn('一键自测', 'probe.batch', 'check'),
        btn('清空记录', 'probe.clear', 'refresh'),
      ]),
    ],
    { summary: line },
  )
}

/**
 * 三页各管一段，别把所有东西堆进同一页：
 * 一页九段时，点开任何一段就把弹层撑满，翻半天还找不到下一段。
 * 分页之后每页 2–4 段，展开也不会铺满屏幕。
 */
function sectionsFor(panelId, state) {
  const pool = {
    status: statusSection,
    armor: armorSection,
    probe: probeSection,
    patches: patchSection,
    selfcheck: selfcheckSection,
    backup: backupSection,
    update: updateSection,
    preset: presetSection,
    identity: identitySection,
  }
  const plan = {
    // 1.7.65：面板收敛成一个 —— 破甲页从状态一路排到身份，9 段默认全折叠，
    // 点哪段开哪段；不再分 purge-patches / purge-maint 两页（那两页会让
    // 「插件内容」聚合视图里出现重复段，且从「破甲」入口只能看到 3 段）。
    purge: ['status', 'armor', 'probe', 'patches', 'selfcheck', 'backup', 'update', 'preset', 'identity'],
  }
  const names = plan[panelId] ?? plan.purge
  const out = []
  for (const name of names) {
    try {
      const section = pool[name]?.(state)
      if (section) out.push(section)
    } catch {
      /* 单段失败不影响其它段 */
    }
  }
  return out
}

function headline(panelId, state) {
  const eng = engineOf(state)
  const sc = selfcheckOf(state)
  const meta = metaOf(state)
  if (panelId === 'purge-patches') {
    return calloutNode(
      `补丁 ${eng.applied}/${eng.total || '?'} 已应用 · ${sc.line || `自检 ${stateLabel(sc.state)}`}`,
      eng.drifted || sc.state === 'broken' ? 'warn' : 'good',
    )
  }
  if (panelId === 'purge-maint') {
    const b = backupOf(state)
    return calloutNode(`备份 ${b.count} 个文件 · 最近 ${b.latestAt || '无'} · 插件 ${meta.pluginVersion}`, 'info')
  }
  if (panelId === 'purge-rt') {
    const p = presetsOf(state)
    return calloutNode(p.ready ? `预设模块就绪 · ${p.items.filter((i) => i.installed).length}/${p.items.length} 已安装` : '预设模块未就绪', p.ready ? 'info' : 'warn')
  }
  return calloutNode(
    `${runtimeOf(state).enabled ? '破甲已开' : '破甲已关'} · 引擎层 ${runtimeOf(state).engine ? '开' : '关'} · ${engineHeadline(engineOf(state), runtimeOf(state))}`,
    runtimeOf(state).enabled ? 'good' : 'warn',
  )
}

function treeOf(panelId, state, sections) {
  const meta = metaOf(state)
  const kids = [headline(panelId, state)]
  const err = errorCallout(meta)
  if (err) kids.push(err)
  for (const sec of sections) {
    kids.push(
      node('accordion', {
        expanded: sec.expanded === true,
        items: [{ label: clip(sec.label, 200), children: sec.children }],
      }),
    )
  }
  return { v: 2, type: 'stack', title: PANEL_TITLES[panelId] || PANEL_TITLES.purge, children: kids }
}

/** 把一段折成一行：既省节点也省字节，且仍然可读（永远指一条 CLI 出路）。 */
function foldedSection(sec) {
  const subtitle = sec.summary ? `${sec.summary} · 明细用 CLI 查看` : '视图超出面板预算，明细用 CLI 查看'
  return {
    ...sec,
    children: [
      node('list', {
        items: [
          {
            title: `${sec.label}：已折叠`,
            subtitle,
            trailing: '折叠',
            icon: 'summary',
          },
        ],
      }),
    ],
  }
}

/**
 * 超预算时的降级：从最后一个非关键段开始折成一行 list，逐段重算，直到进预算。
 * 关键段（状态 / 补丁 / 自检）先折，钉住的段（破甲 / 预设：装开关和安装按钮的地方）
 * 永不折叠——面板宁可超一点预算，也不能让用户点不到开关。
 */
function degrade(panelId, state, sections, limits) {
  let work = sections.slice()
  const order = work
    .map((sec, i) => ({ i, sec }))
    .filter(({ sec }) => !sec.pinned)
    .sort((a, b) => Number(a.sec.critical) - Number(b.sec.critical) || b.i - a.i)
  for (const { i } of order) {
    work[i] = foldedSection(work[i])
    if (assertBudget(treeOf(panelId, state, work), limits).ok) return work
  }
  // 非关键的折完还不够：把关键段也折成一行（仍然跳过钉住的段）。
  for (const { i } of order) {
    if (work[i].children.length <= 1) continue
    work[i] = foldedSection(work[i])
    if (assertBudget(treeOf(panelId, state, work), limits).ok) return work
  }
  return work
}

/**
 * 拼一个面板的 DSL 视图。纯函数：给定同样的 state / caps / panelId，输出逐字节相同。
 * @param {object} state collectState 的结果（允许半成品、允许 null）
 * @param {object} caps 宿主能力声明 `{ protocol, components, surfaces, ... }`
 * @param {'purge'|'redteam'} [panelId]
 * @param {typeof PANEL_LIMITS} [limits] 预算（测试用来强制触发降级；运行时用默认值）
 */
export function buildView(state, caps, panelId = 'purge', limits = PANEL_LIMITS) {
  const id = PANEL_IDS.includes(panelId) ? panelId : 'purge'
  const budgetLimits = { ...PANEL_LIMITS, ...(limits ?? {}) }
  let safe = state
  if (!isObj(safe)) safe = { engine: {}, selfcheck: {}, presets: {}, errors: [] }
  let sections
  try {
    sections = sectionsFor(id, safe)
  } catch {
    // 拼装本身出错也不能让面板空白：退成一条提示。
    sections = [
      section('状态', [calloutNode('面板状态拼装失败，请刷新或用 CLI 查看：node lib/engine.js status', 'warn')], {
        critical: true,
      }),
    ]
  }
  let view = treeOf(id, safe, sections)
  if (!assertBudget(view, budgetLimits).ok) {
    try {
      view = treeOf(id, safe, degrade(id, safe, sections, budgetLimits))
    } catch {
      view = treeOf(id, { engine: {}, selfcheck: {}, presets: {}, errors: [] }, [
        section('状态', [calloutNode('面板视图超出预算且降级失败，请用 CLI。', 'warn')], { critical: true }),
      ])
    }
  }
  return adaptView(view, caps)
}

/** 四个面板各自的预算实测数字（测试与报告用）。 */
export function budgetReport(state, caps) {
  return PANEL_IDS.map((id) => ({ panel: id, ...assertBudget(buildView(state, caps, id)) }))
}

// ── adaptView：宿主能力降级（语义对照 plugin-kit/lib/caps.js） ─────────────

function hasComponent(caps, type) {
  const list = Array.isArray(caps?.components) ? caps.components : null
  if (!list) return V1_COMPONENTS.includes(type)
  return list.includes(type)
}

function plainText(v) {
  if (v === undefined || v === null) return '—'
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (isObj(v) && typeof v.$ === 'string') return '—'
  try {
    return JSON.stringify(v)
  } catch {
    return '—'
  }
}

function mapRows(rows) {
  return Array.isArray(rows) ? rows.map((r) => (Array.isArray(r) ? r.map(plainText) : r)) : []
}

/**
 * 按 caps 降级视图：老宿主（只有 v1 组件）看不到 toggle/accordion 等，一律换成文本，
 * 保证「面板能显示」而不是「面板报错」。
 */
export function adaptView(view, caps) {
  if (!isObj(view)) return { v: 1, type: 'stack', children: [] }
  const convert = (n) => {
    if (Array.isArray(n)) return n.map(convert).filter((x) => x !== null && x !== undefined)
    if (!isObj(n) || typeof n.type !== 'string') return null
    const t = n.type
    if (hasComponent(caps, t)) {
      const out = { ...n }
      if (Array.isArray(n.children)) out.children = convert(n.children)
      if (Array.isArray(n.items)) {
        out.items = n.items.map((item) => {
          if (!isObj(item)) return item
          const next = { ...item }
          if (Array.isArray(item.children)) next.children = convert(item.children)
          return next
        })
      }
      return out
    }
    if (INPUT_TYPES.has(t)) {
      return { type: 'text', text: `${plainText(n.label)}: —` }
    }
    if (DROPPED.has(t)) return null
    switch (t) {
      case 'list':
        return {
          type: 'text',
          text: mapRows(n.items)
            .map((row) => {
              if (!isObj(row)) return plainText(row)
              return [plainText(row.title), row.trailing ? plainText(row.trailing) : '', row.subtitle ? plainText(row.subtitle) : '']
                .filter(Boolean)
                .join(' · ')
            })
            .join('\n'),
        }
      case 'keyValue':
        return {
          type: 'text',
          text: mapRows(n.items)
            .map((row) => (Array.isArray(row) ? `${row[0]}: ${row[1]}` : plainText(row)))
            .join('\n'),
        }
      case 'table': {
        const head = Array.isArray(n.columns) ? n.columns.map((c) => plainText(c?.label ?? c)) : []
        const body = mapRows(n.rows).map((r) => (Array.isArray(r) ? r.join(' | ') : plainText(r)))
        return { type: 'text', text: [head.join(' | '), ...body].filter(Boolean).join('\n') }
      }
      case 'progress':
        return {
          type: 'metric',
          label: plainText(n.label),
          value: `${plainText(n.value)}${n.max !== undefined ? `/${plainText(n.max)}` : ''}`,
        }
      case 'codeBlock':
        return { type: 'text', text: plainText(n.code ?? n.text) }
      case 'accordion':
      case 'tabs':
      case 'carousel':
      case 'timeline':
      case 'collapsible': {
        const kids = Array.isArray(n.items)
          ? n.items.flatMap((item) => {
              if (!isObj(item)) return []
              const label = item.label ? [{ type: 'text', text: plainText(item.label) }] : []
              const body = Array.isArray(item.children) ? convert(item.children) : []
              return [...label, ...body]
            })
          : Array.isArray(n.children)
            ? convert(n.children)
            : []
        return { type: 'stack', children: kids }
      }
      default:
        // 认不出的组件：有文本就当文本，有子节点就摊平，什么都没有就丢掉。
        if (typeof n.text === 'string') return { type: 'text', text: n.text }
        if (Array.isArray(n.children)) return { type: 'stack', children: convert(n.children) }
        return null
    }
  }
  const out = convert(view)
  if (!isObj(out)) return { v: 1, type: 'stack', children: [] }
  if (out.v === 2 && !hasComponent(caps, 'textField')) out.v = 1
  return out
}
