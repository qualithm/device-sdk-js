import { mkdtemp, rm } from "node:fs/promises"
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
})
