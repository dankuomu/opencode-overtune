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
    if (used == null || used === "") return []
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

async function cliWindows(accountID) {
  if (!accountID || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) return []
  const auth = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json")
  const matches = async () => JSON.parse(await readFile(auth, "utf8")).tokens?.account_id === accountID
  if (!await matches()) return []
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], {
    cwd: homedir(), stdio: ["pipe", "pipe", "ignore"], timeout: 10000, windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout })
  child.on("error", () => lines.close())
  child.stdin.on("error", () => lines.close())
  const send = packet => child.stdin.write(JSON.stringify(packet) + "\n")
  try {
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "overtune", version: "1.0.0" } } })
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (message.id === 1 && message.result) {
        send({ method: "initialized", params: {} })
        send({ id: 2, method: "account/rateLimits/read", params: {} })
      } else if (message.id === 2) {
        const limits = message.result?.rateLimits
        if (!limits || !await matches()) return []
        return [limits.primary, limits.secondary].flatMap(w =>
          Number.isFinite(w?.windowDurationMins) && w.windowDurationMins > 0 && Number.isFinite(w.usedPercent)
            ? windowData(w.windowDurationMins, 100 - w.usedPercent, w.resetsAt * 1000) : [])
      } else if (message.id === 1) break
    }
    return []
  } finally {
    lines.close()
    child.kill()
  }
}

function quotaTracker(ctx) {
  let latest = null
  let cli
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

  async function readCodex() {
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth" || !account.id || account.status) return { state: "disconnected", status: "Не подключено" }
      const snapshot = latest ?? await ctx.storage.get("codex-quota-v2")
      const windows = snapshot?.account === account.id ? snapshot.windows.filter(w => w.reset > Date.now()) : []
      if (!windows.length) {
        const credential = await ctx.integration.connection.resolve(account)
        const id = credential?.metadata?.accountID
        if (typeof id === "string" && id) {
          if (cli?.id !== id || Date.now() - cli.at >= 60000) {
            cli = { id, at: Date.now(), result: cliWindows(id).catch(() => []) }
          }
          const pending = cli
          const limits = await pending.result
          const current = await ctx.integration.connection.active("openai")
          if (current?.method !== "oauth" || current.status || current.id !== account.id || pending !== cli) return { state: "changed" }
          const verified = await ctx.integration.connection.resolve(current)
          if (verified?.metadata?.accountID !== id) return { state: "changed" }
          const valid = limits.filter(w => w.reset > Date.now())
          if (valid.length) return { groups: [{ windows: valid, origin: "codex-cli" }], account: account.id, at: pending.at }
        }
      }
      const active = await ctx.integration.connection.active("openai")
      if (active?.method !== "oauth" || active.status || active.id !== account.id) return { state: "changed" }
      if (!snapshot || snapshot.account !== active.id) return { state: "waiting", status: "Ожидаем данные о лимите" }
      return windows.length ? { groups: [{ windows }], account: active.id, at: snapshot.at }
        : { state: "waiting", status: "Ожидаем обновления" }
    } catch {
      return { state: "unavailable", status: "Данные недоступны" }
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
      const [codex, claude, antigravity] = await Promise.all([
        !source || source === "codex" ? readCodex() : undefined,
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
      return { codex, claude, antigravity }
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
        properties: { source: { type: "string", enum: ["codex", "claude", "antigravity"] } },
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
