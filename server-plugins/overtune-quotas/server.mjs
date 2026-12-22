import { Plugin } from "@opencode/plugin"
import { execFile } from "node:child_process"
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
  return data.groups.map(({name, buckets}) => ({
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

function quotaTracker(ctx) {
  let latest = null
  async function capture(source) {
    const windows = codexWindows(source)
    if (!windows.length) return
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth") return
      latest = { windows, at: Date.now(), account: account.id }
      await ctx.storage.set("codex-quota-v2", latest)
    } catch {
      console.warn("Не удалось сохранить лимиты Codex")
    }
  }

  async function readCodex() {
    try {
      const account = await ctx.integration.connection.active("openai")
      if (account?.method !== "oauth") return { status: "Не подключено" }
      const snapshot = latest ?? await ctx.storage.get("codex-quota-v2")
      if (!snapshot || snapshot.account !== account.id) return { status: "Ожидаем данные о лимите" }
      const windows = snapshot.windows.filter((w) => w.reset > Date.now())
      return windows.length ? { groups: [{ windows }], at: snapshot.at } : { status: "Ожидаем обновления" }
    } catch {
      return { status: "Данные недоступны" }
    }
  }
  return {
    http({model, response}) {
      if (model.providerID === "openai") return capture(response.headers)
    },
    socket({model, frame}) {
      if (model.providerID !== "openai" || !frame.includes("codex.rate_limits")) return
      let event
      try {
        event = JSON.parse(frame)
      } catch {
        return
      }
      if (event.type === "codex.rate_limits") return capture(event.rate_limits ?? event.rate_limit)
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
    const http = await ctx.session.hook("http.response", quotas.http)
    const socket = await ctx.session.hook("experimental.ws.receive", quotas.socket)
    const registration = await ctx.rpc.register(quotaRpc, {
      quotas: async ({ source }) => (await quotas.read(source))[source],
    })

    return async () => {
      await Promise.all([registration.dispose(), http.dispose(), socket.dispose()])
    }
  },
})
