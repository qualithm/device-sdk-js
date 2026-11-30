import { EventEmitter } from "node:events"

import { connect, type MqttClient } from "mqtt"
import { afterEach, describe, expect, it, vi } from "vitest"

import { claimCommand, connectCommand, provisionCommand } from "../../../cli/commands.js"
import { Device } from "../../../device.js"
import { CredentialError } from "../../../errors.js"
import { createMemoryCredentialStore } from "../../../store.js"
import type { CredentialStore, DeviceCredential } from "../../../types.js"

vi.mock("mqtt", () => ({ connect: vi.fn() }))

class FakeMqttClient extends EventEmitter {
  options: { reconnectPeriod?: number } = {}
  publishCalls: { topic: string; message: unknown }[] = []
  subscribeCalls: { topic: string | string[] }[] = []
  ended = false
  publish(topic: string, message: unknown, _opts: unknown, cb: (error?: Error) => void): void {
    // The connect-time capability manifest isn't one of the command's messages.
    if (topic !== "capabilities") {
      this.publishCalls.push({ topic, message })
    }
    cb()
  }
  subscribe(topic: string | string[], _opts: unknown, cb: (error: Error | null) => void): void {
    this.subscribeCalls.push({ topic })
    cb(null)
  }
  end(_force: boolean, _opts: unknown, cb: () => void): void {
    this.ended = true
    cb()
  }
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  })

const tokenCredential: DeviceCredential = {
  deviceId: "dev_01JAYQ4T7Z9K3M5N8P2R6S0V1W",
  teamId: "t",
  scopeId: "s",
  kind: "token",
  token: "qm_dsk_secret",
  issuedAt: "2026-01-01T00:00:00.000Z"
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("claimCommand", () => {
  it("claims and persists a credential", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        data: { deviceId: "d", scopeId: "s", teamId: "t", secret: "qm_dsk_x" }
      })
    )
    const store = createMemoryCredentialStore()

    const credential = await claimCommand({
      code: "qm_clm_x.y",
      provisioningUrl: "https://api.example.com",
      store
    })

    expect(credential.deviceId).toBe("d")
    expect(await store.load()).toEqual(credential)
  })
})

describe("provisionCommand", () => {
  it("throws CredentialError when nothing is stored yet", async () => {
    await expect(
      provisionCommand({
        provisioningUrl: "https://api.example.com",
        store: createMemoryCredentialStore()
      })
    ).rejects.toBeInstanceOf(CredentialError)
  })

  it("enrolls a cert credential from the stored token credential", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" }
      })
    )
    const store: CredentialStore = createMemoryCredentialStore()
    await store.save(tokenCredential)

    const credential = await provisionCommand({
      provisioningUrl: "https://api.example.com",
      store,
      label: "primary"
    })

    expect(credential.kind).toBe("cert")
    expect(await store.load()).toEqual(credential)
  })

  it("enrolls at the API URL the stored credential names", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
      )
    const store = createMemoryCredentialStore()
    await store.save({ ...tokenCredential, apiUrl: "https://api.sg-sin-a.qualithm.com" })

    const credential = await provisionCommand({
      provisioningUrl: "https://api.qualithm.com",
      store
    })

    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://api.sg-sin-a.qualithm.com/v1/provision/credentials/cert"
    )
    expect(credential.apiUrl).toBe("https://api.sg-sin-a.qualithm.com")
  })

  it("enrolls at provisioningUrl when the stored API URL gives no response", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(
        jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
      )
    const store = createMemoryCredentialStore()
    await store.save({ ...tokenCredential, apiUrl: "https://api.sg-sin-a.qualithm.com" })

    const credential = await provisionCommand({
      provisioningUrl: "https://api.qualithm.com",
      store
    })

    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
      "https://api.sg-sin-a.qualithm.com/v1/provision/credentials/cert",
      "https://api.qualithm.com/v1/provision/credentials/cert"
    ])
    expect(await store.load()).toEqual(credential)
  })

  it("tells onFallback of the miss once the enrolled credential is saved", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 502 }))
      .mockResolvedValueOnce(
        jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
      )
    const memory = createMemoryCredentialStore()
    await memory.save({ ...tokenCredential, apiUrl: "https://api.sg-sin-a.qualithm.com" })
    const events: string[] = []
    const store: CredentialStore = {
      load: async () => memory.load(),
      save: async (saved) => {
        events.push(`saved ${saved.kind}`)
        await memory.save(saved)
      },
      clear: async () => memory.clear()
    }

    await provisionCommand({
      provisioningUrl: "https://api.qualithm.com",
      store,
      onFallback: (miss) => {
        events.push(`miss ${miss.message}`)
      }
    })

    expect(events).toEqual([
      "saved cert",
      "miss https://api.sg-sin-a.qualithm.com answered 502: provisioningUrl answered instead"
    ])
  })

  it("enrolls at provisioningUrl when the stored credential names no API URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
      )
    const store = createMemoryCredentialStore()
    await store.save(tokenCredential)

    await provisionCommand({ provisioningUrl: "https://api.qualithm.com", store })

    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://api.qualithm.com/v1/provision/credentials/cert"
    )
  })

  it("sends the certificate label and lifetime it is given", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
      )
    const store = createMemoryCredentialStore()
    await store.save({ ...tokenCredential, apiUrl: "https://api.sg-sin-a.qualithm.com" })

    await provisionCommand({
      provisioningUrl: "https://api.qualithm.com",
      store,
      label: "primary",
      expiresInDays: 30
    })

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toMatchObject({ label: "primary", expiresInDays: 30 })
  })
})

describe("connectCommand", () => {
  it("connects, publishes, and reports the result", async () => {
    const store = createMemoryCredentialStore()
    await store.save(tokenCredential)
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      store
    })

    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = connectCommand({
      device,
      publish: { topic: "telemetry", payload: '{"ts":1,"metrics":{"temperature":21.4}}' }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("connect")
    const result = await pending

    expect(result.identity.deviceId).toBe(tokenCredential.deviceId)
    expect(result.published).toEqual({
      topic: "telemetry",
      payload: '{"ts":1,"metrics":{"temperature":21.4}}'
    })
    expect(client.publishCalls).toEqual([
      { topic: "telemetry", message: '{"ts":1,"metrics":{"temperature":21.4}}' }
    ])
  })

  it("subscribes and forwards inbound messages", async () => {
    const store = createMemoryCredentialStore()
    await store.save(tokenCredential)
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      store
    })

    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const received: { topic: string; payload: Uint8Array }[] = []
    const pending = connectCommand({
      device,
      subscribeTopics: ["commands/#"],
      onMessage: (topic, payload) => {
        received.push({ topic, payload })
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("connect")
    const result = await pending

    expect(result.subscribed).toEqual(["commands/#"])
    expect(client.subscribeCalls).toEqual([{ topic: ["commands/#"] }])

    client.emit("message", "commands/reboot", Buffer.from("now"))
    expect(received).toEqual([{ topic: "commands/reboot", payload: Buffer.from("now") }])
  })

  it("throws CredentialError if the device has no identity after connecting", async () => {
    const fakeDevice = {
      connect: async () => Promise.resolve(),
      identity: null
    } as unknown as Device

    await expect(connectCommand({ device: fakeDevice })).rejects.toBeInstanceOf(CredentialError)
  })
})
