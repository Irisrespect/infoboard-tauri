/**
 * OpenCode Go 用量环（信息区）
 *
 * 卡片里每个 Key 一组环：**5 小时滚动窗口**是主角。点卡片整块展开，
 * 每块小窗里落下周/月与重置时刻（`grid-template-rows: 0fr → 1fr` 过渡，卡片平滑长高）。
 * 一个供应商可以有多个 Key，每个 Key 各占一块"小窗"，哪一把用尽只染红它自己。
 *
 * 卡片上**没有**设置按钮，也没有更新时间和展开箭头：配置统一在工具区的齿轮里
 * （总设置窗口，左列「AI 用量」），这个文件只负责用 `OpenCodeUsageSettings`
 * 画出那张白纸上的内容。信息卡该只有信息。
 *
 * 数据从哪来 —— 这是这个插件唯一"绕"的地方
 * ─────────────────────────────────────────
 * 插件跑在 WebView 里，`tauri.conf.json` 的 CSP `connect-src` 没放行 opencode.ai，
 * 所以**插件本身发不出这个请求**（内置的天气/翻译插件也是同一套约束，它们走 Rust 命令，
 * 而外部插件加不了 Rust 命令 —— 加了就得 rebuild 应用）。CSP 里唯一放行的本机端口是
 * `http://127.0.0.1:17831`（内置 MusicPlayer 桥用的同一个），于是：
 *
 *   插件 ──POST 127.0.0.1:17831/opencode/usage──▶ 伴随程序 app/main.py ──https──▶ opencode.ai
 *
 * 伴随程序由宿主 `companion_launch` 用 pythonw 拉起（随插件包一起发，见 manifest.json 的
 * `companion` 段），它负责读 Key、并发查多个 Key、按 Key 缓存 60 秒、空闲 30 分钟自杀。
 *
 * Key 从哪来：设置页里填的（只存本机 localStorage）→ 环境变量 → opencode CLI 自己的
 * auth.json（`opencode auth login` 写的那个）。最后一档是"自动检测"，多数人不用填任何东西。
 */

import type { InfoBoardPlugin, PluginComponentProps, PluginSettingsProps } from '@/core/types'
import type { CSSProperties } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

/** 插件 id 同时是伴随程序的 id（宿主按「插件目录名 = id」找 manifest 里的 companion 段） */
const PLUGIN_ID = 'opencode-usage'
/** 本地桥的基础路径。端口固定 17831：换端口就会被 CSP 拦掉 */
const HELPER = 'http://127.0.0.1:17831/opencode'

const LS_ACCOUNTS = 'opencode-usage:accounts'
const LS_PREFS = 'opencode-usage:prefs'
/** 1.0 版存单把 Key 的键，升级时迁移成第一条账户，别让用户白填 */
const LS_LEGACY_KEY = 'opencode-usage:api-key'

/** 目前只有这一家；账户带 provider 是为了以后加别人时不用改存储结构 */
const PROVIDER_ID = 'opencode-go'
const PROVIDER_NAME = 'OpenCode Go'

/** 三项限额：5 小时（rolling）/ 每周 / 每月，与用量端点的字段一一对应 */
const METERS = [
  { id: 'rolling', label: '5 小时', desc: '5 小时滚动窗口' },
  { id: 'weekly', label: '本周', desc: '每周限额 · 周一 00:00 UTC' },
  { id: 'monthly', label: '本月', desc: '月度额度 · 随计费周期' },
] as const

type MeterId = (typeof METERS)[number]['id']

interface MeterUsage {
  status: string
  percent: number | null
  resetsAt: string | null
}

interface Account {
  id: string
  provider: string
  name: string
  /** 空 = 这条走"自动检测"（环境变量 / opencode CLI 的 auth.json） */
  key: string
  enabled: boolean
}

interface Prefs {
  /** 轮询间隔（毫秒）。本地桥自己缓存 60 秒，比这更密也没意义 */
  intervalMs: number
  /** 额外挂一条"自动检测"（auth.json / 环境变量）的环 */
  autoKey: boolean
  /** 紧凑模式：折叠态只画 5 小时那一个环，不写周/月概览 */
  compact: boolean
}

interface AccountResult {
  id: string
  name?: string
  ok: boolean
  usage?: Partial<Record<MeterId, MeterUsage | null>>
  error?: string
  code?: string
  hint?: string
  keySource?: string
  source?: string
  fetchedAt?: string
  age?: number
}

interface BatchResponse {
  ok: boolean
  accounts?: AccountResult[]
  error?: string
  version?: string
  upstream?: string
}

/** 一次查询的目标（账户 / 自动检测） */
interface Target {
  id: string
  name: string
  key: string
  auto?: boolean
}

const INTERVAL_OPTIONS = [
  { value: 60000, label: '每 1 分钟' },
  { value: 300000, label: '每 5 分钟' },
  { value: 900000, label: '每 15 分钟' },
]

const DEFAULT_PREFS: Prefs = { intervalMs: 60000, autoKey: true, compact: false }

/** 设置窗口是白纸，不跟主窗主题；这里写死不透明色 */
const UI = {
  text: '#1f2328',
  muted: '#6b7280',
  border: '#e5e7eb',
  inputBg: '#ffffff',
  cardBg: '#fafafa',
  accent: '#da7756',
  danger: '#dc2626',
  dangerBg: '#fef2f2',
}

function errorText(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === 'string') return e
  if (e && typeof e === 'object') {
    const o = e as Record<string, unknown>
    if (typeof o.message === 'string') return o.message
  }
  return String(e ?? '未知错误')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    /* 老 WebView 没有 randomUUID */
  }
  return `acc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

// ─── 本地存储（插件的唯一持久化手段：WebView 里没有文件 API） ───

function readAccounts(): Account[] {
  try {
    const raw = localStorage.getItem(LS_ACCOUNTS)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed
          .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
          .map((item, index) => ({
            id: typeof item.id === 'string' && item.id ? item.id : `acc-${index}`,
            provider: typeof item.provider === 'string' && item.provider ? item.provider : PROVIDER_ID,
            name: typeof item.name === 'string' ? item.name : '',
            key: typeof item.key === 'string' ? item.key : '',
            enabled: item.enabled !== false,
          }))
      }
    }
    // 1.0 → 1.1 迁移：把老的单个 Key 变成一条账户
    const legacy = localStorage.getItem(LS_LEGACY_KEY)
    if (legacy) {
      localStorage.removeItem(LS_LEGACY_KEY)
      const migrated: Account[] = [
        { id: newId(), provider: PROVIDER_ID, name: `${PROVIDER_NAME} 1`, key: legacy, enabled: true },
      ]
      localStorage.setItem(LS_ACCOUNTS, JSON.stringify(migrated))
      return migrated
    }
  } catch {
    /* 解析失败就当没配过 */
  }
  return []
}

function writeAccounts(accounts: Account[]): void {
  try {
    localStorage.setItem(LS_ACCOUNTS, JSON.stringify(accounts))
  } catch {
    /* 隐私模式下写不进去，忽略 */
  }
}

function readPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(LS_PREFS)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Prefs>
      const interval =
        typeof parsed.intervalMs === 'number' ? parsed.intervalMs : DEFAULT_PREFS.intervalMs
      return {
        intervalMs: Math.min(900000, Math.max(60000, interval)),
        autoKey: parsed.autoKey !== false,
        compact: parsed.compact === true,
      }
    }
  } catch {
    /* 同上 */
  }
  return { ...DEFAULT_PREFS }
}

function writePrefs(prefs: Prefs): void {
  try {
    localStorage.setItem(LS_PREFS, JSON.stringify(prefs))
  } catch {
    /* 同上 */
  }
}

// ─── 与本地桥通信 ───

async function getJson(url: string, timeoutMs: number): Promise<BatchResponse> {
  // Tauri invoke 没有超时，fetch 有 —— 服务没起来时 connect 会立刻失败，
  // 起得来但卡住时靠这个 AbortController 兜底，别让卡片一直转圈
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' })
    const text = await res.text()
    if (!text.trim()) throw new Error(`空响应（HTTP ${res.status}）`)
    try {
      return JSON.parse(text) as BatchResponse
    } catch {
      throw new Error(`响应不是 JSON：${text.slice(0, 100)}`)
    }
  } finally {
    clearTimeout(timer)
  }
}

async function postJson(url: string, body: unknown, timeoutMs: number): Promise<BatchResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
    })
    const text = await res.text()
    if (!text.trim()) throw new Error(`空响应（HTTP ${res.status}）`)
    try {
      return JSON.parse(text) as BatchResponse
    } catch {
      throw new Error(`响应不是 JSON：${text.slice(0, 100)}`)
    }
  } finally {
    clearTimeout(timer)
  }
}

async function pingHelper(): Promise<string | null> {
  try {
    const payload = (await getJson(`${HELPER}/health`, 1500)) as unknown as {
      ok?: boolean
      version?: string
    }
    return payload?.ok === true ? (payload.version ?? '') : null
  } catch {
    return null
  }
}

/** 宿主 `companion_status` 的返回（只有本插件自己那份 companion 声明） */
interface CompanionStatus {
  available: boolean
  script?: string | null
  python?: string | null
  message: string
}

/**
 * 拉起来本地桥（宿主命令，只认"插件自带的那份程序"，不接受任意路径）。
 * 返回 null 表示起来了，否则是给用户看的原因。
 */
async function bootHelper(): Promise<string | null> {
  try {
    // 先问状态：缺 Python / 程序没装上时，宿主给的这句话比"启动失败"具体得多
    const status = await invoke<CompanionStatus>('companion_status', { id: PLUGIN_ID })
    if (!status.available) return status.message
    await invoke<string>('companion_launch', { id: PLUGIN_ID })
  } catch (e) {
    return errorText(e)
  }
  // pythonw 冷启动 + 绑定端口通常 300~800ms，给到 ~5 秒
  for (let i = 0; i < 14; i += 1) {
    await sleep(350)
    if ((await pingHelper()) !== null) return null
  }
  return '本地服务没能起来：端口 17831 可能被别的程序（如 MusicPlayer）占用，或本机没有 Python 3.9+'
}

/** 查一轮指定账户（设置页用来做"这一把 Key 通不通"的静默检查） */
async function queryAccounts(
  wanted: Array<{ id: string; name: string; key: string }>,
  force: boolean
): Promise<Record<string, AccountResult>> {
  const payload = await postJson(`${HELPER}/usage`, { accounts: wanted, refresh: force }, 25000)
  const out: Record<string, AccountResult> = {}
  for (const item of payload.accounts ?? []) {
    if (item && typeof item.id === 'string') out[item.id] = item
  }
  return out
}

// ─── 展示用的小工具 ───

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

function two(n: number): string {
  return String(n).padStart(2, '0')
}

interface ResetInfo {
  /** 重置时刻（本地时区），如 `20:55` / `周一 08:00` / `12-26 19:01` */
  clock: string
  /** 相对时间，如 `1 小时 59 分后` / `18 天后` */
  rel: string
  past: boolean
}

/**
 * 把 ISO 时间变成"几点重置 + 还有多久"。
 * 上游给的是 UTC（`…Z`），这里一律换算成**本地时区**显示：
 * 周限额是周一 00:00 UTC，在国内就应该是"周一 08:00"。
 */
function resetInfo(iso: string | null | undefined, now: number, weekly = false): ResetInfo | null {
  if (!iso) return null
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return null

  const date = new Date(at)
  const diff = at - now
  const sameDay = Math.abs(diff) < 24 * 3600 * 1000
  const clock = weekly
    ? `${WEEKDAYS[date.getDay()]} ${two(date.getHours())}:${two(date.getMinutes())}`
    : sameDay
      ? `${two(date.getHours())}:${two(date.getMinutes())}`
      : `${date.getMonth() + 1}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`

  if (diff <= 0) return { clock, rel: '已到重置点', past: true }
  const minutes = Math.floor(diff / 60000)
  const rel =
    minutes < 1
      ? '不到 1 分钟后'
      : minutes < 60
        ? `${minutes} 分钟后`
        : minutes < 60 * 24
          ? `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分后`
          : `${Math.floor(minutes / (60 * 24))} 天后`
  return { clock, rel, past: false }
}

/** 圆环颜色：正常跟主题色，接近上限转警示色，被限流直接红 */
function ringColor(percent: number | null, status: string): string {
  if (status !== 'ok') return 'var(--danger)'
  if (percent === null) return 'var(--border-strong)'
  if (percent >= 90) return 'var(--danger)'
  if (percent >= 70) return '#e0a24a'
  return 'var(--accent)'
}

function meterOf(result: AccountResult | undefined, id: MeterId): MeterUsage | null {
  const usage = result?.usage
  if (!usage) return null
  const meter = usage[id]
  return meter && typeof meter === 'object' ? meter : null
}

/** 账户显示名：没起名字时用 Key 尾巴认人（Key 本身不展示） */
function displayName(account: { id: string; name: string; key: string }): string {
  const name = account.name.trim()
  if (name) return name
  if (!account.key) return '自动检测'
  return `…${account.key.slice(-4)}`
}

function isLimited(result: AccountResult | undefined): boolean {
  if (!result) return false
  return METERS.some((meter) => {
    const data = meterOf(result, meter.id)
    return !!data && data.status !== 'ok'
  })
}

// ─── 圆环 ───

interface RingProps {
  percent: number | null
  status: string
  size: number
  stroke: number
  /** 环里显示什么，默认就是百分比 */
  caption?: string
}

function Ring({ percent, status, size, stroke, caption }: RingProps) {
  const value = percent === null ? 0 : Math.max(0, Math.min(100, percent))
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius

  return (
    <div
      style={{ position: 'relative', width: size, height: size, flex: `0 0 ${size}px` }}
      aria-label={percent === null ? '用量未知' : `已用 ${value}%`}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        style={{ display: 'block', transform: 'rotate(-90deg)' }}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--border-subtle)"
          strokeWidth={stroke}
          opacity={0.65}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={ringColor(percent, status)}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - value / 100)}
          style={{ transition: 'stroke-dashoffset 700ms ease, stroke 300ms ease' }}
        />
      </svg>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: size >= 50 ? 13 : 10.5,
          fontWeight: 600,
          lineHeight: 1,
          color: 'var(--text-primary)',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {caption ?? (percent === null ? '—' : `${value}%`)}
      </div>
    </div>
  )
}

// ─── 信息区的卡片 ───


const mutedStyle: CSSProperties = {
  fontSize: 10.5,
  color: 'var(--text-muted)',
  lineHeight: 1.6,
}

/**
 * 每个 Key 小窗的类名 + 一点点 hover / 展开态样式。
 *
 * 插件没有样式表，`style` 属性又写不了伪类，所以在卡片里内联一个 `<style>`：
 * 应用 CSP 是 `style-src 'self' 'unsafe-inline'`，允许这么做。
 * 类名带插件前缀，避免和宿主/别的插件撞。
 */
const BLOCK_CLASS = 'ib-oc-usage-block'
const BLOCK_CSS = `
.${BLOCK_CLASS}:hover { border-color: var(--border-strong); }
.${BLOCK_CLASS}[aria-expanded="true"] { border-color: var(--border-strong); }
.${BLOCK_CLASS}:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; }
`

interface AccountBlockProps {
  account: { id: string; name: string; key: string }
  result?: AccountResult
  compact: boolean
  now: number
  ringSize: number
}

/**
 * 一个 Key 的小窗。
 *
 * 展开状态**按块各自持有**：点哪一块就展开哪一块（可以几块同时开着，互不影响）。
 * 因此这里必须 `stopPropagation` —— 信息卡外层整块绑了"点击折叠"，不拦住的话
 * 点一块会连带把卡片状态翻一遍。
 */
function AccountBlock({ account, result, compact, now, ringSize }: AccountBlockProps) {
  const [open, setOpen] = useState(false)
  const rolling = meterOf(result, 'rolling')
  const weekly = meterOf(result, 'weekly')
  const monthly = meterOf(result, 'monthly')
  const rollingReset = resetInfo(rolling?.resetsAt, now)
  const loading = !result
  const failed = !!result && !result.ok
  const limited = isLimited(result)

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={open}
      aria-label={`${displayName(account)} 用量明细`}
      onClick={(event) => {
        // 拦住外层信息卡的"点击折叠"：这一块自己开关自己
        event.stopPropagation()
        setOpen((value) => !value)
      }}
      onKeyDown={(event) => {
        // 焦点在内部控件上时（目前没有）交给控件处理，别抢 Enter/Space
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          setOpen((value) => !value)
        }
      }}
      className={BLOCK_CLASS}
      style={{
        border: '1px solid var(--border-subtle)',
        borderRadius: 8,
        padding: '8px 9px',
        marginBottom: 8,
        background: 'var(--bg-surface-hover)',
        cursor: 'pointer',
        transition: 'border-color 160ms ease',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <Ring
          percent={rolling?.percent ?? null}
          status={rolling?.status ?? 'ok'}
          size={ringSize}
          stroke={ringSize >= 48 ? 6 : 5}
        />

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginBottom: 2 }}>
            <span
              style={{
                fontSize: 12,
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {displayName(account)}
            </span>
            {rolling && (
              <span style={{ ...mutedStyle, fontSize: 9.5 }}>
                {rolling.percent === null ? '—' : `${rolling.percent}%`}
              </span>
            )}
            {limited && (
              <span
                style={{
                  fontSize: 9,
                  fontWeight: 600,
                  padding: '1px 4px',
                  borderRadius: 4,
                  color: 'var(--danger)',
                  background: 'var(--danger-bg)',
                  whiteSpace: 'nowrap',
                }}
              >
                已用尽
              </span>
            )}
          </div>

          {failed ? (
            <div
              style={{ fontSize: 10, lineHeight: 1.5, color: 'var(--danger)', wordBreak: 'break-word' }}
              title={result?.hint || result?.error}
            >
              {result?.error}
            </div>
          ) : loading ? (
            <div style={{ ...mutedStyle, fontSize: 10 }}>读取中…</div>
          ) : (
            <>
              <div style={{ ...mutedStyle, fontVariantNumeric: 'tabular-nums' }}>
                {rollingReset ? `${rollingReset.clock} 重置 · ${rollingReset.rel}` : '暂无重置时间'}
              </div>
              {!compact && (
                <div style={{ ...mutedStyle, fontSize: 10, marginTop: 1 }}>
                  {`本周 ${weekly?.percent ?? '—'}% · 本月 ${monthly?.percent ?? '—'}%`}
                  {result?.source === 'cache' ? ' · 缓存' : ''}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/*
        展开：三条限额各自的重置时刻（本地时区 + 几天后）

        用 `grid-template-rows: 0fr → 1fr` 做高度过渡，而不是条件渲染：
        条件渲染会让高度"跳"出来（卡片容器也没有可动画的属性），这里 0fr/1fr
        能让整张卡的身高跟着平滑长出来。内层必须 `overflow: hidden; min-height: 0`，
        否则 0fr 那行仍会被内容顶开（这是这条技巧的固定搭配）。
      */}
      <div
        aria-hidden={!open}
        style={{
          display: 'grid',
          gridTemplateRows: open ? '1fr' : '0fr',
          transition:
            'grid-template-rows 300ms cubic-bezier(0.4, 0, 0.2, 1), opacity 240ms ease 40ms',
          opacity: open ? 1 : 0,
        }}
      >
        <div style={{ overflow: 'hidden', minHeight: 0 }}>
          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border-subtle)' }}>
            {METERS.map((meter) => {
              const data = meterOf(result, meter.id)
              const reset = resetInfo(data?.resetsAt, now, meter.id === 'weekly')
              return (
                <div
                  key={meter.id}
                  style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '4px 0' }}
                >
                  <Ring
                    percent={data?.percent ?? null}
                    status={data?.status ?? 'ok'}
                    size={34}
                    stroke={4}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 11, fontWeight: 500 }}>
                      {meter.desc}
                      <span style={{ ...mutedStyle, marginLeft: 5, fontWeight: 400 }}>
                        {data ? `${data.percent ?? '—'}%` : '—'}
                      </span>
                    </div>
                    <div style={{ ...mutedStyle, fontSize: 9.5, fontVariantNumeric: 'tabular-nums' }}>
                      {reset ? `${reset.clock} 重置（${reset.rel}）` : '暂无重置时间'}
                    </div>
                  </div>
                  {data && data.status !== 'ok' && (
                    <span style={{ fontSize: 9, fontWeight: 600, color: 'var(--danger)' }}>已用尽</span>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

type CardProps = PluginComponentProps & { onToggle?: () => void }

function OpenCodeUsageCard(_props: CardProps) {
  const [accounts, setAccounts] = useState<Account[]>(() => readAccounts())
  const [prefs, setPrefs] = useState<Prefs>(() => readPrefs())
  const [results, setResults] = useState<Record<string, AccountResult>>({})
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [now, setNow] = useState<number>(() => Date.now())

  const mounted = useRef(true)
  const inFlight = useRef(false)
  const booted = useRef(false)

  /** 要查哪几条：启用的账户 +（可选）自动检测那一条 */
  const targets = useMemo<Target[]>(() => {
    const list: Target[] = accounts
      .filter((item) => item.enabled)
      .map((item) => ({ id: item.id, name: displayName(item), key: item.key }))
    if (prefs.autoKey) list.push({ id: 'auto', name: '自动检测', key: '', auto: true })
    return list
  }, [accounts, prefs.autoKey])

  const targetsRef = useRef<Target[]>(targets)
  useEffect(() => {
    targetsRef.current = targets
  }, [targets])

  const load = useCallback(async (options?: { force?: boolean }) => {
    const wanted = targetsRef.current
    if (wanted.length === 0) {
      setResults({})
      setError(null)
      setNotice('还没有 Key：在「设置 → AI 用量」里加一把，或勾上自动检测')
      return
    }
    if (inFlight.current) return
    inFlight.current = true
    try {
      let version = await pingHelper()
      if (version === null) {
        // 只有第一次自动拉起时给提示，避免每分钟闪一次"正在启动"
        if (!booted.current) setNotice('正在启动本地读取服务…')
        booted.current = true
        const bootError = await bootHelper()
        version = await pingHelper()
        if (bootError !== null || version === null) {
          if (mounted.current) {
            setError(bootError ?? '本地服务没有响应')
            setNotice(null)
          }
          return
        }
        if (mounted.current) setNotice(null)
      }

      const next = await queryAccounts(
        wanted.map((item) => ({ id: item.id, name: item.name, key: item.key })),
        options?.force === true
      )
      if (!mounted.current) return

      setResults(next)

      const failed = Object.values(next).filter((item) => !item.ok)
      setError(
        failed.length === 0
          ? null
          : failed.length === 1
            ? (failed[0].error ?? '查询失败')
            : `${failed.length} 个 Key 查询失败`
      )
    } catch (e) {
      if (mounted.current) setError(`读不到本地服务：${errorText(e)}`)
    } finally {
      inFlight.current = false
      if (mounted.current) {
          setNow(Date.now())
      }
    }
  }, [])

  // 挂载：先看本地桥在不在，不在就拉起来
  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
    }
  }, [load])

  // 定时刷新（窗口在托盘里藏着的时候不打扰）
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void load()
    }, prefs.intervalMs)
    return () => clearInterval(timer)
  }, [load, prefs.intervalMs])

  // 从托盘回来、或用户切回窗口时立刻对齐一次
  useEffect(() => {
    const onFocus = () => void load()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  // 倒计时文案的时钟（重置时间要自己走，不能只靠轮询）
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000)
    return () => clearInterval(timer)
  }, [])

  // 设置窗口改了 Key / 开关 → 那边写 localStorage，这边收到 storage 事件后跟上。
  // （两个窗口同源，这是浏览器原生能力，不需要额外的宿主事件）
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LS_ACCOUNTS) setAccounts(readAccounts())
      if (event.key === LS_PREFS) setPrefs(readPrefs())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // 账户/自动检测那条变了就重查（改 Key、加删账户、开关）
  const accountsSignature = useMemo(
    () => targets.map((t) => `${t.id}:${t.key.length}:${t.name}`).join('|'),
    [targets]
  )
  const firstSignature = useRef<string>(accountsSignature)
  useEffect(() => {
    if (firstSignature.current === accountsSignature) return
    firstSignature.current = accountsSignature
    void load({ force: true })
  }, [accountsSignature, load])

  // 每块小窗的环大小：一个 Key 时给大环，多个时收一点，别让卡片长成一列
  const ringSize = targets.length > 1 ? 42 : 52

  return (
    <div style={{ color: 'var(--text-primary)' }}>
      {/* 小窗的 hover / 展开态样式（见 BLOCK_CSS 的说明） */}
      <style>{BLOCK_CSS}</style>

      {targets.length === 0 ? (
        <div style={{ ...mutedStyle, fontSize: 11, padding: '2px 0' }}>
          还没有 Key —— 在「设置 → AI 用量」里加一把，或勾上自动检测。
        </div>
      ) : (
        targets.map((target) => (
          <AccountBlock
            key={target.id}
            account={target}
            result={results[target.id]}
            compact={prefs.compact}
            now={now}
            ringSize={ringSize}
          />
        ))
      )}

      {/*
        卡片底部不再有"设置按钮 / 更新时间 / 展开箭头"那一行：
        配置入口统一在工具区齿轮的总设置窗口（左列「AI 用量」），
        展开靠点卡片本身 —— 明细有过渡动画，不需要箭头提示。
      */}
      {(error || notice) && (
        <div
          style={{
            marginTop: 7,
            fontSize: 10,
            lineHeight: 1.55,
            color: error ? 'var(--danger)' : 'var(--text-muted)',
            wordBreak: 'break-word',
          }}
        >
          {error ? `⚠️ ${error}` : notice}
        </div>
      )}
    </div>
  )
}

// ─── 设置窗口里的那一页（白底、无说明文字） ───

const fieldStyle: CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '6px 9px',
  fontSize: 12,
  borderRadius: 6,
  border: `1px solid ${UI.border}`,
  background: UI.inputBg,
  color: UI.text,
  outline: 'none',
}

const smallButton = (danger = false): CSSProperties => ({
  padding: '5px 10px',
  fontSize: 11.5,
  borderRadius: 6,
  border: `1px solid ${UI.border}`,
  background: danger ? UI.dangerBg : UI.inputBg,
  color: danger ? UI.danger : UI.text,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
})

const rowLabel: CSSProperties = { fontSize: 12, color: UI.text, flex: '0 0 132px' }

function OpenCodeUsageSettings(_props: PluginSettingsProps) {
  const [accounts, setAccounts] = useState<Account[]>(() => readAccounts())
  const [prefs, setPrefs] = useState<Prefs>(() => readPrefs())
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [revealId, setRevealId] = useState<string | null>(null)
  /** 每把 Key 的失败原因（只在出错时显示一行红字） */
  const [failures, setFailures] = useState<Record<string, string>>({})
  const booted = useRef(false)

  const saveAccounts = useCallback((next: Account[]) => {
    setAccounts(next)
    writeAccounts(next)
  }, [])

  const savePrefs = useCallback((next: Prefs) => {
    setPrefs(next)
    writePrefs(next)
  }, [])

  const patch = useCallback(
    (id: string, changes: Partial<Account>) => {
      saveAccounts(accounts.map((item) => (item.id === id ? { ...item, ...changes } : item)))
    },
    [accounts, saveAccounts]
  )

  const remove = useCallback(
    (id: string) => {
      if (confirmId !== id) {
        setConfirmId(id)
        return
      }
      setConfirmId(null)
      saveAccounts(accounts.filter((item) => item.id !== id))
    },
    [accounts, confirmId, saveAccounts]
  )

  const add = useCallback(() => {
    const sameProvider = accounts.filter((item) => item.provider === PROVIDER_ID)
    saveAccounts([
      ...accounts,
      {
        id: newId(),
        provider: PROVIDER_ID,
        name: `${PROVIDER_NAME} ${sameProvider.length + 1}`,
        key: '',
        enabled: true,
      },
    ])
  }, [accounts, saveAccounts])

  useEffect(() => {
    if (!confirmId) return
    const timer = setTimeout(() => setConfirmId(null), 3000)
    return () => clearTimeout(timer)
  }, [confirmId])

  // 改了账户就静默验一次（只为了报错，不出任何成功提示）
  const signature = useMemo(
    () =>
      accounts
        .filter((item) => item.enabled)
        .map((item) => `${item.id}:${item.key.length}:${item.key.slice(-4)}`)
        .join('|'),
    [accounts]
  )

  useEffect(() => {
    if (!signature) return
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if ((await pingHelper()) === null) {
            if (booted.current) return
            booted.current = true
            if ((await bootHelper()) !== null) return
          } else {
            booted.current = true
          }
          if (cancelled) return
          const wanted = accounts
            .filter((item) => item.enabled)
            .map((item) => ({ id: item.id, name: displayName(item), key: item.key }))
          const results = await queryAccounts(wanted, true)
          if (cancelled) return
          const next: Record<string, string> = {}
          for (const [id, item] of Object.entries(results)) {
            if (!item.ok) next[id] = item.error ?? '查询失败'
          }
          setFailures(next)
        } catch {
          /* 静默：验不过也只是不显示红字 */
        }
      })()
    }, 700)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [signature, accounts])

  const rules: Array<{ label: string; control: React.ReactNode }> = [
    {
      label: '自动刷新',
      control: (
        <select
          value={prefs.intervalMs}
          onChange={(e) => savePrefs({ ...prefs, intervalMs: Number(e.target.value) })}
          style={{ ...fieldStyle, flex: '0 0 130px' }}
        >
          {INTERVAL_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ),
    },
    {
      label: '自动检测本机凭据',
      control: (
        <input
          type="checkbox"
          checked={prefs.autoKey}
          onChange={(e) => savePrefs({ ...prefs, autoKey: e.target.checked })}
          style={{ accentColor: UI.accent, width: 15, height: 15 }}
        />
      ),
    },
    {
      label: '紧凑模式',
      control: (
        <input
          type="checkbox"
          checked={prefs.compact}
          onChange={(e) => savePrefs({ ...prefs, compact: e.target.checked })}
          style={{ accentColor: UI.accent, width: 15, height: 15 }}
        />
      ),
    },
  ]

  return (
    <div style={{ color: UI.text, fontSize: 12.5, maxWidth: 720 }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 14 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, flex: 1 }}>{PROVIDER_NAME}</div>
        <button type="button" style={smallButton()} onClick={add}>
          ＋ 添加 Key
        </button>
      </div>

      {accounts.map((account) => {
        const failure = failures[account.id]
        return (
          <div
            key={account.id}
            style={{
              border: `1px solid ${UI.border}`,
              borderRadius: 8,
              background: UI.cardBg,
              padding: '10px 11px',
              marginBottom: 10,
              opacity: account.enabled ? 1 : 0.55,
            }}
          >
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
              <input
                value={account.name}
                placeholder="名称"
                onChange={(e) => patch(account.id, { name: e.target.value })}
                style={fieldStyle}
                spellCheck={false}
              />
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 11.5,
                  color: UI.muted,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <input
                  type="checkbox"
                  checked={account.enabled}
                  onChange={(e) => patch(account.id, { enabled: e.target.checked })}
                  style={{ accentColor: UI.accent }}
                />
                显示
              </label>
              <button
                type="button"
                style={smallButton(confirmId === account.id)}
                onClick={() => remove(account.id)}
              >
                {confirmId === account.id ? '确认删除？' : '删除'}
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input
                type={revealId === account.id ? 'text' : 'password'}
                value={account.key}
                placeholder="API Key（留空则用本机凭据）"
                onChange={(e) => patch(account.id, { key: e.target.value.trim() })}
                style={{ ...fieldStyle, fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11.5 }}
                spellCheck={false}
                autoComplete="off"
              />
              <button
                type="button"
                style={smallButton()}
                onClick={() => setRevealId(revealId === account.id ? null : account.id)}
              >
                {revealId === account.id ? '隐藏' : '显示'}
              </button>
            </div>

            {failure && (
              <div style={{ marginTop: 6, fontSize: 11, color: UI.danger, wordBreak: 'break-word' }}>
                {failure}
              </div>
            )}
          </div>
        )
      })}

      <div
        style={{
          borderTop: `1px solid ${UI.border}`,
          marginTop: 14,
          paddingTop: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
      >
        {rules.map((rule) => (
          <div key={rule.label} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={rowLabel}>{rule.label}</div>
            {rule.control}
          </div>
        ))}
      </div>
    </div>
  )
}

const OpenCodeUsagePlugin: InfoBoardPlugin = {
  manifest: {
    id: 'opencode-usage',
    name: 'AI 用量',
    version: '1.2.0',
    author: 'InfoBoard',
    description: 'OpenCode Go 用量环：每个 Key 一组 5 小时/周/月圆环，配置在独立设置窗口',
    section: 'info',
    // 与工具区同源的具名线性图标（宿主 SVG_ICONS 注册表里的 activity）
    icon: 'activity',
    color: 'var(--accent)',
  },
  Component: OpenCodeUsageCard,
  // 设置窗口（宿主建的独立白窗：左列插件名 / 右侧这一页）里渲染的页面
  Settings: OpenCodeUsageSettings,
  onInit: () => console.log('[AI 用量] 插件已加载'),
  onDestroy: () => console.log('[AI 用量] 插件已卸载'),
}

export default OpenCodeUsagePlugin
