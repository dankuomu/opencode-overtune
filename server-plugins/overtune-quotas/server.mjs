import { Plugin } from "@opencode/plugin"
import { execFile, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execute = promisify(execFile)

function windowData(minutes, left, reset) {
  if (!Number.isFinite(left) || left < 0 || left > 100 || !Number.isFinite(reset) || reset <= Date.now()) return []
  return [{ minutes, left: Math.round(left * 10) / 10, reset }]
}

function codexWindows(source) {
  return ["primary", "secondary"].flatMap((key) => {
    const field = (name) => source?.get
      ? source.get(`x-codex-${key}-${name.replaceAll("_", "-")}`)
      : source?.[key]?.[name]
    const used = field("used_percent")
    if (!["number", "string"].includes(typeof used) || !String(used).trim()) return []
    const minutes = Number(field("window_minutes") ?? field("limit_window_seconds") / 60)
    if (!Number.isFinite(minutes) || minutes <= 0) return []
    const reset = Number(field("reset_at")) * 1000 || Date.now() + Number(field("reset_after_seconds")) * 1000
    return windowData(minutes, 100 - Number(used), reset)
  })
}

function claudeWindows(limits) {
  return [["five_hour", 300], ["seven_day", 10080]].flatMap(([key, minutes]) => {
    const entry = limits?.[key]
    return typeof entry?.used_percentage === "number"
      ? windowData(minutes, 100 - entry.used_percentage, entry.resets_at * 1000) : []
  })
}

function kimiWindows(data) {
  const windows = []
  const short = Array.isArray(data?.limits) && data.limits.find(item =>
    item?.window?.timeUnit === "TIME_UNIT_MINUTE" && Number(item.window.duration) === 300)
  const detail = short?.detail
  const count = value => typeof value === "string" && value.trim() ? Number(value) : typeof value === "number" ? value : NaN
  const limit = count(detail?.limit)
  if (Number.isFinite(limit) && limit > 0) {
    windows.push(...windowData(300, 100 * count(detail.remaining) / limit, Date.parse(detail.resetTime)))
  }
  // Kimi's overall monthly pool is separate from limit_month_code and the legacy weekly usage.
  const month = data?.usages?.limit_month_total
  if (typeof month?.used_ratio === "number") {
    windows.push(...windowData(30 * 1440, (1 - month.used_ratio) * 100, Date.parse(month.reset_time)))
  }
  return windows
}

function agyGroups(data) {
  const usage = data.command?.data ?? data
  return usage.groups.map(({name, buckets}) => ({
    name: String(name),
    windows: buckets.flatMap((b) => {
      const minutes = b.window === "5h" ? 300 : b.window === "weekly" ? 10080 : 0
      return minutes && typeof b.remaining_fraction === "number"
        ? windowData(minutes, b.remaining_fraction * 100, Date.parse(b.reset_time)) : []
    }).sort((a, b) => a.minutes - b.minutes),
  })).filter((g) => g.windows.length)
}

async function externalQuota(load) {
  try {
    const groups = await load()
    return groups.length ? { groups } : { status: "Нет актуальных данных" }
  } catch (error) {
    return { status: error.code === "ENOENT" ? "Не подключено" : "Данные недоступны" }
  }
}

// Token Sharing credentials are scoped to api.openai.com, not ChatGPT's usage API.
// Compare identities locally. A matching email is not proof of the same workspace.
async function cliWindows(email) {
  if (typeof email !== "string" || !email.includes("@") || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) return []
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), stdio: ["pipe", "pipe", "ignore"], timeout: 9000, windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout })
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())
  const send = (id, method, params = {}) => child.stdin.write(JSON.stringify({ id, method, params }) + "\n")
  try {
    send(1, "initialize", { clientInfo: { name: "overtune", version: "1.0.0" } })
    let limits
    for await (const line of lines) {
      const { id, result, error } = JSON.parse(line)
      if (error) return []
      if (id === 1 && result) {
        send(undefined, "initialized")
        send(2, "account/read", { refreshToken: false })
      } else if (id === 2 || id === 4) {
        const account = result?.account
        if (account?.type !== "chatgpt" || account.email?.trim().toLowerCase() !== email.trim().toLowerCase()) return []
        if (id === 2) send(3, "account/rateLimits/read")
        else return [limits?.primary, limits?.secondary].flatMap(w =>
          Number.isFinite(w?.windowDurationMins) && w.windowDurationMins > 0 && Number.isFinite(w.usedPercent)
            ? windowData(w.windowDurationMins, 100 - w.usedPercent, w.resetsAt * 1000) : [])
      } else if (id === 3) {
        limits = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits
        send(4, "account/read", { refreshToken: false })
      }
    }
    return []
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
  }
}

function quotaTracker(ctx) {
  let latest = null
  // The active connection can change between sending and receiving a model request.
  const owners = new Map()
  const key = ({ sessionID, kind }) => JSON.stringify([sessionID, kind])
  async function begin(event) {
    if (event.model.providerID !== "openai") return
    const id = key(event)
    owners.delete(id)
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth" || !account.id || account.status) return
      if (owners.size >= 128) owners.delete(owners.keys().next().value)
      owners.set(id, account.id)
    } catch {
      // Quota tracking must not block the model call on a connection lookup error.
    }
  }

  async function capture(event, source) {
    const owner = owners.get(key(event))
    if (!owner) return
    const windows = codexWindows(source)
    if (!windows.length) return
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth" || account.status || account.id !== owner) return
      latest = { windows, at: Date.now(), account: account.id }
      await ctx.storage.set("codex-quota-v2", latest)
    } catch {
      console.warn("Не удалось сохранить лимиты Codex")
    }
  }

  // Some transports do not forward the Codex headers or rate-limit frames.
  async function usage(credential) {
    if (!["chatgpt-browser", "chatgpt-headless"].includes(credential.methodID) || !credential.access) return []
    const headers = { Authorization: `Bearer ${credential.access}`, Accept: "application/json" }
    const workspace = credential.metadata?.accountID
    if (typeof workspace === "string" && workspace) headers["ChatGPT-Account-Id"] = workspace
    const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers, redirect: "error", signal: AbortSignal.timeout(6000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return []
    }
    const limits = (await response.json())?.rate_limit
    return codexWindows({ primary: limits?.primary_window, secondary: limits?.secondary_window })
  }

  async function readKimi() {
    const connection = ctx.integration.connection
    const provider = "kimi-code-plan-global"
    try {
      const active = await connection.active(provider)
      if (active?.method !== "key" || !active.id || active.status) return { state: "waiting" }
      const credential = await connection.resolve(active)
      if (credential?.type !== "key" || !credential.key) return { state: "waiting" }
      const response = await fetch("https://api.kimi.ai/coding/v1/usages", {
        headers: { Authorization: `Bearer ${credential.key}`, Accept: "application/json" },
        redirect: "error", signal: AbortSignal.timeout(6000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return { state: "unavailable" }
      }
      const windows = kimiWindows(await response.json())
      const current = await connection.active(provider)
      if (current?.id !== active.id || current.method !== "key" || current.status) return { state: "waiting" }
      if (!windows.length) return { state: "unavailable" }
      return { groups: [{ windows }], account: active.id, at: Date.now(), state: "ready" }
    } catch {
      return { state: "unavailable" }
    }
  }

  // Coalesce requests from the panel and header, including failed attempts.
  let refresh
  async function refreshQuota(account, at) {
    const credential = await ctx.integration.connection.resolve(account)
    if (credential?.type !== "oauth") return
    const cli = credential.methodID === "chatgpt-token-sharing"
    const windows = cli ? await cliWindows(credential.metadata?.email) : await usage(credential)
    if (!windows.length) return
    if (cli) {
      const current = await ctx.integration.connection.resolve(account)
      if (current?.methodID !== credential.methodID || current.metadata?.email !== credential.metadata.email) return
    }
    return { at, windows, account: account.id, origin: cli ? "codex-cli" : "openai" }
  }

  async function readCodex() {
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth" || !account.id || account.status) return { state: "disconnected" }
      let snapshot = latest ?? await ctx.storage.get("codex-quota-v2")
      if (snapshot?.account !== account.id) snapshot = null
      const now = Date.now()
      const fresh = snapshot && now - snapshot.at < 300000 &&
        snapshot.windows.some(w => w.minutes === 10080 && w.reset > now)
      let updated
      if (!fresh) {
        if (refresh?.account !== account.id || now - refresh.at >= 60000) {
          refresh = { account: account.id, at: now, result: refreshQuota(account, now).catch(() => null) }
        }
        updated = await refresh.result
      }
      const active = await ctx.integration.connection.active("openai")
      if (active?.method !== "oauth" || active.status || active.id !== account.id) return { state: "changed" }
      if (latest?.account === account.id && (!snapshot || latest.at > snapshot.at)) snapshot = latest
      if (updated && (!snapshot || updated.at > snapshot.at)) {
        latest = snapshot = updated
        // CLI identity must be checked again after a restart, not restored from disk.
        if (snapshot.origin !== "codex-cli") {
          try { await ctx.storage.set("codex-quota-v2", snapshot) } catch { console.warn("Could not cache Codex quota") }
        }
      }
      // A failed CLI identity check must not keep showing an earlier CLI account.
      if (!fresh && !updated && snapshot?.origin === "codex-cli" && snapshot.at <= now) return { state: "waiting" }
      const windows = snapshot?.windows.filter(w => w.reset > Date.now()) ?? []
      if (!windows.length) return { state: "unavailable" }
      return { groups: [{ windows, origin: snapshot.origin ?? "openai" }], account: active.id, at: snapshot.at,
        state: Date.now() - snapshot.at >= 300000 ? "stale" : "ready" }
    } catch {
      return { state: "unavailable" }
    }
  }
  return {
    begin,
    http(event) {
      if (event.model.providerID === "openai") return capture(event, event.response.headers)
    },
    socket(input) {
      const { model, frame } = input
      if (model.providerID !== "openai" || !frame.includes("codex.rate_limits")) return
      let event
      try {
        event = JSON.parse(frame)
      } catch {
        return
      }
      if (event.type === "codex.rate_limits") return capture(input, event.rate_limits ?? event.rate_limit)
    },
    async read(source) {
      const [codex, kimi, claude, antigravity] = await Promise.all([
        !source || source === "codex" ? readCodex() : undefined,
        !source || source === "kimi" ? readKimi() : undefined,
        source && source !== "claude" ? undefined : externalQuota(async () => {
          const text = await readFile(join(homedir(), ".claude", "daily-limits.json"), "utf8")
          const windows = claudeWindows(JSON.parse(text))
          return windows.length ? [{ windows }] : []
        }),
        source && source !== "antigravity" ? undefined : externalQuota(async () => {
          const { stdout } = await execute("agy", ["usage", "--json"], { cwd: homedir(), timeout: 5000, maxBuffer: 128000 })
          return agyGroups(JSON.parse(stdout))
        }),
      ])
      return { codex, kimi, claude, antigravity }
    },
  }
}

const quotaRpc = {
  id: "overtune-quotas",
  events: {},
  methods: {
    quotas: {
      input: {
        type: "object",
        properties: { source: { type: "string", enum: ["codex", "claude", "antigravity", "kimi"] } },
        required: ["source"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: true },
    },
  },
}

export default Plugin.define({
  id: "overtune-quotas",
  async setup(ctx) {
    const quotas = quotaTracker(ctx)
    const request = await ctx.session.hook("http.request", quotas.begin)
    const handshake = await ctx.session.hook("experimental.ws.handshake", quotas.begin)
    const http = await ctx.session.hook("http.response", quotas.http)
    const socket = await ctx.session.hook("experimental.ws.receive", quotas.socket)
    const registration = await ctx.rpc.register(quotaRpc, {
      quotas: async ({ source }) => (await quotas.read(source))[source],
    })

    return async () => {
      await Promise.all([registration, request, handshake, http, socket].map(hook => hook.dispose()))
    }
  },
})
