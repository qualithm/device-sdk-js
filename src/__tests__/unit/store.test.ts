import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createFileCredentialStore, createMemoryCredentialStore } from "../../store.js"
import type { DeviceCredential } from "../../types.js"

const sample: DeviceCredential = {
  deviceId: "dev_01JAYQ4T7Z9K3M5N8P2R6S0V1W",
  teamId: "t",
  scopeId: "s",
  kind: "token",
  token: "qm_dsk_secret",
  issuedAt: new Date().toISOString()
}

describe("memory store", () => {
  it("roundtrips and clears", async () => {
    const store = createMemoryCredentialStore()
    expect(await store.load()).toBeNull()
    await store.save(sample)
    expect((await store.load())?.token).toBe("qm_dsk_secret")
    await store.clear()
    expect(await store.load()).toBeNull()
  })
})

describe("file store", () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "qmt-"))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("returns null when no credential exists", async () => {
    const store = createFileCredentialStore(join(dir, "nested", "credential.json"))
    expect(await store.load()).toBeNull()
  })

  it("persists atomically (creating parent dirs) and reloads", async () => {
    const store = createFileCredentialStore(join(dir, "nested", "credential.json"))
    await store.save(sample)
    const loaded = await store.load()
    expect(loaded?.deviceId).toBe(sample.deviceId)
    await store.clear()
    expect(await store.load()).toBeNull()
  })

  describe.skipIf(process.platform === "win32")("file modes", () => {
    const modeOf = async (path: string): Promise<number> => (await stat(path)).mode & 0o777
    let umask: number

    beforeEach(() => {
      umask = process.umask(0o022)
    })

    afterEach(() => {
      process.umask(umask)
    })

    it("creates the file and its folder for the owner only", async () => {
      const path = join(dir, "nested", "credential.json")
      await createFileCredentialStore(path).save(sample)
      expect(await modeOf(path)).toBe(0o600)
      expect(await modeOf(join(dir, "nested"))).toBe(0o700)
    })

    it("limits an existing file to the owner when it loads it", async () => {
      const path = join(dir, "credential.json")
      const store = createFileCredentialStore(path)
      await store.save(sample)
      await chmod(path, 0o644)
      expect((await store.load())?.deviceId).toBe(sample.deviceId)
      expect(await modeOf(path)).toBe(0o600)
    })

    it("leaves the mode of an existing folder alone", async () => {
      const folder = join(dir, "shared")
      await mkdir(folder)
      await chmod(folder, 0o755)
      await createFileCredentialStore(join(folder, "credential.json")).save(sample)
      expect(await modeOf(folder)).toBe(0o755)
    })
  })
})
