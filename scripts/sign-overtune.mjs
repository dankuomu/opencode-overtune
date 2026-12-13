import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto"
import { createReadStream } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const { OVERTUNE_CHANNEL: channel, OVERTUNE_SEQUENCE: build, OPENCODE_RUNE_VERSION: version } = process.env
const sequence = Number(build)
if (!["stable", "nightly"].includes(channel) || !Number.isSafeInteger(sequence) || sequence < 1) {
  throw new Error("Неверный канал или номер сборки")
}
if (!/^\d+\.\d+\.\d+$/.test(version) || (channel === "nightly" && version !== `0.0.${sequence}`)) {
  throw new Error("Неверная версия Overtune")
}

const folder = process.argv[2]
const keys = JSON.parse(await readFile(new URL("../features/updater/overtune-keys.json", import.meta.url), "utf8"))
const key = createPrivateKey({ key: Buffer.from(process.env.OVERTUNE_SIGNING_KEY, "base64"), type: "pkcs8", format: "der" })
const publicKey = createPublicKey(key)
if (key.asymmetricKeyType !== "ed25519" || !Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").equals(Buffer.from(keys[channel]))) {
  throw new Error("Ключ не соответствует каналу Overtune")
}

const tag = channel === "stable" ? `v${version}` : "nightly"
const targets = {}
for (const target of ["macos-arm64", "macos-x64", "windows-x64"]) {
  const name = `Overtune-${channel}-${version}-${target}.${target.startsWith("macos") ? "dmg" : "exe"}`
  const hash = createHash("sha256")
  let size = 0
  for await (const chunk of createReadStream(join(folder, name))) {
    size += chunk.length
    hash.update(chunk)
  }
  if (!size) throw new Error(`Пустой установщик: ${name}`)
  targets[target] = {
    url: `https://github.com/dankuomu/opencode-overtune/releases/download/${tag}/${name}`,
    sha256: hash.digest("hex"),
    size,
  }
}

const payload = JSON.stringify({
  schema: 1, app: "overtune", artifact: "desktop-rune", channel, sequence,
  release: { version, rollout_percent: 100, targets },
})
const signature = sign(null, Buffer.from(payload), key)
if (!verify(null, Buffer.from(payload), publicKey, signature)) throw new Error("Ошибка проверки подписи")
await writeFile(join(folder, "manifest.json"), JSON.stringify({ payload, signature: [...signature] }), { flag: "wx" })
