import { EventEmitter } from "node:events"

import { connect, type MqttClient } from "mqtt"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { generateDeviceCsr } from "../../csr.js"
import { Device } from "../../device.js"
import { ConnectionError, CredentialError, ReturnError } from "../../errors.js"
import { askToReturn } from "../../return.js"
import { createMemoryCredentialStore } from "../../store.js"
import type { CredentialStore, DeviceCredential } from "../../types.js"

vi.mock("mqtt", () => ({ connect: vi.fn() }))

const DAY_MS = 86_400_000
const ISSUED = Date.parse("2026-01-01T00:00:00Z")
const NOT_AUTHORIZED = 0x87

const credential: DeviceCredential = {
  deviceId: "dev_1",
  teamId: "t",
  scopeId: "s",
  kind: "token",
  token: "qm_dsk_old",
  issuedAt: new Date(ISSUED).toISOString(),
  expiresAt: new Date(ISSUED + 30 * DAY_MS).toISOString()
}

class FakeMqttClient extends EventEmitter {
  options: Record<string, unknown> = {}
  ended = false
  publish(_topic: string, _message: unknown, _opts: unknown, cb: (error?: Error) => void): void {
    cb()
  }
  subscribe(_topic: unknown, _opts: unknown, cb: (error: Error | null) => void): void {
    cb(null)
  }
  end(_force?: boolean, _opts?: unknown, cb?: () => void): void {
    this.ended = true
    cb?.()
  }
  /** The gateway refuses a reconnect. */
  refuse(): void {
    this.emit("packetreceive", { cmd: "connack", reasonCode: NOT_AUTHORIZED })
    this.emit("error", new Error("Connection refused: Not authorized"))
    this.emit("close")
  }
}

/** A gateway that accepts one password, or nothing when `accepts` is undefined. */
const gateway = { accepts: undefined as string | undefined, clients: [] as FakeMqttClient[] }

type Ask = { url: string; authorization: string; body: Record<string, string> }

/** The platform's answers to asks, in order; the last repeats. Renewals are all refused. */
const platform = (...answers: (() => Response | Error)[]): Ask[] => {
  const asks: Ask[] = []
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/v1/provision/return")) {
      return Promise.resolve(refusal(401))
    }
    const { authorization = "" } = init.headers as Record<string, string>
    asks.push({ url, authorization, body: JSON.parse(init.body as string) as Ask["body"] })
    const answer = answers[Math.min(asks.length, answers.length) - 1]?.()
    return answer instanceof Response ? Promise.resolve(answer) : Promise.reject(answer)
  })
  return asks
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status })
const refusal = (status: number): Response => json(status, { message: "no" })
const waiting = (secret?: string): Response =>
  json(200, {
    data: { status: "waiting", askAgainSeconds: 60, ...(secret !== undefined && { secret }) }
  })
const approved = (secret: string): Response =>
  json(200, {
    data: {
      status: "approved",
      issued: {
        secret,
        credential: { expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() }
      }
    }
  })
const offline = (): Error => new TypeError("fetch failed")

const started: Device[] = []

const newDevice = (
  store: CredentialStore
): { device: Device; states: string[]; errors: Error[] } => {
  const device = new Device({
    capabilities: [{ key: "power", type: "onoff" }],
    provisioningUrl: "https://api.example.com",
    broker: { host: "gw.example.com" },
    store
  })
  const states: string[] = []
  const errors: Error[] = []
  device.onState((state) => states.push(state))
  device.onError((error) => errors.push(error))
  started.push(device)
  return { device, states, errors }
}

const seeded = async (stored: DeviceCredential): Promise<CredentialStore> => {
  const store = createMemoryCredentialStore()
  await store.save(stored)
  return store
}

/** Settle a promise early, so a rejection under fake timers is never unhandled. */
const outcome = async (promise: Promise<void>): Promise<unknown> =>
  promise.then(
    () => "connected",
    (error: unknown) => error
  )

beforeEach(() => {
  vi.useFakeTimers({
    now: ISSUED + 40 * DAY_MS,
    toFake: ["setTimeout", "clearTimeout", "Date"]
  })
  gateway.accepts = undefined
  gateway.clients = []
  vi.mocked(connect).mockImplementation(((options: Record<string, unknown>) => {
    const client = new FakeMqttClient()
    client.options = options
    gateway.clients.push(client)
    setTimeout(() => {
      if (options.password === gateway.accepts) {
        client.emit("connect", { properties: {} })
      } else {
        client.refuse()
      }
    }, 0)
    return client as unknown as MqttClient
  }) as unknown as typeof connect)
})

afterEach(async () => {
  await Promise.all(started.splice(0).map(async (device) => device.disconnect()))
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("a device whose credential has ended", () => {
  it("asks, restarts, asks again with the same secret, and connects once approved", async () => {
    const asks = platform(
      () => waiting("qm_ret_1"),
      () => waiting(),
      () => approved("qm_dsk_new")
    )
    const store = await seeded(credential)
    const first = newDevice(store)
    const before = outcome(first.device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(first.device.connectionState).toBe("waiting")
    expect(await store.load()).toMatchObject({ token: "qm_dsk_old", returnSecret: "qm_ret_1" })
    await first.device.disconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(ConnectionError.isError(await before)).toBe(true)

    gateway.accepts = "qm_dsk_new"
    const second = newDevice(store)
    const after = outcome(second.device.connect())
    await vi.advanceTimersByTimeAsync(59_000)
    expect(asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(await after).toBe("connected")
    expect(asks.map(({ body }) => body)).toEqual([
      {},
      { secret: "qm_ret_1" },
      { secret: "qm_ret_1" }
    ])
    expect(asks[0]?.authorization).toBe(`Basic ${btoa("dev_1:qm_dsk_old")}`)
    expect(await store.load()).toMatchObject({ deviceId: "dev_1", token: "qm_dsk_new" })
    expect(await store.load()).not.toHaveProperty("returnSecret")
    expect(await store.load()).not.toHaveProperty("endedCredential")
  })

  it("asks when its credential was replaced before it expired", async () => {
    vi.setSystemTime(ISSUED + 3_600_000)
    const asks = platform(() => waiting("qm_ret_1"))
    const { device } = newDevice(await seeded(credential))
    void outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(asks).toHaveLength(1)
    expect(device.connectionState).toBe("waiting")
  })

  it("stops, saying to claim it again, when it can't come back", async () => {
    platform(() => refusal(401))
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    const error = await result
    expect(CredentialError.isError(error)).toBe(true)
    expect(String(error)).toContain("claim the device again with a new claim code")
  })

  it("isn't started by a wrong clock: the gateway still takes the credential", async () => {
    const asks = platform(() => waiting("qm_ret_1"))
    gateway.accepts = "qm_dsk_old"
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(await result).toBe("connected")
    expect(asks).toEqual([])
  })

  it("isn't started while the platform says the credential still works", async () => {
    platform(() => refusal(409))
    const { device, states } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(ConnectionError.isError(await result)).toBe(true)
    expect(states).not.toContain("waiting")
  })

  it("reports an ask that failed, and goes on asking once it was told to wait", async () => {
    const asks = platform(
      offline,
      () => waiting("qm_ret_1"),
      offline,
      () => refusal(503),
      () => approved("qm_dsk_new")
    )
    const store = await seeded(credential)
    const first = newDevice(store)
    const failed = outcome(first.device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(ConnectionError.isError(await failed)).toBe(true)
    expect(first.errors.some((error) => ReturnError.isError(error))).toBe(true)

    gateway.accepts = "qm_dsk_new"
    const second = newDevice(store)
    const result = outcome(second.device.connect())
    await vi.advanceTimersByTimeAsync(400_000)
    expect(await result).toBe("connected")
    expect(asks).toHaveLength(5)
  })

  it("goes back to its request when the approval is taken back before its first use", async () => {
    const asks = platform(
      () => waiting("qm_ret_1"),
      () => approved("qm_dsk_taken"),
      () => refusal(401),
      () => waiting(),
      () => approved("qm_dsk_new")
    )
    gateway.accepts = "qm_dsk_new"
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(200_000)
    expect(await result).toBe("connected")
    expect(asks.map(({ authorization }) => atob(authorization.slice(6)))).toEqual([
      "dev_1:qm_dsk_old",
      "dev_1:qm_dsk_old",
      "dev_1:qm_dsk_taken",
      "dev_1:qm_dsk_old",
      "dev_1:qm_dsk_old"
    ])
    expect(asks[3]?.body).toEqual({ secret: "qm_ret_1" })
  })

  it("keeps the old credential when the store loses the new one", async () => {
    platform(
      () => waiting("qm_ret_1"),
      () => approved("qm_dsk_lost"),
      () => approved("qm_dsk_new")
    )
    gateway.accepts = "qm_dsk_new"
    const store = await seeded(credential)
    const { save } = store
    store.save = async (next) => (next.token === "qm_dsk_lost" ? undefined : save(next))
    const { device, errors } = newDevice(store)
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(200_000)
    expect(await result).toBe("connected")
    expect(errors.some(({ message }) => message.startsWith("the store did not keep"))).toBe(true)
  })

  it("goes on when the gateway refuses the new credential for a moment", async () => {
    platform(
      () => waiting("qm_ret_1"),
      () => approved("qm_dsk_new"),
      () => refusal(409)
    )
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(61_000)
    gateway.accepts = "qm_dsk_new"
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).toBe("connected")
  })

  it("goes on waiting when it restarts while the platform is away", async () => {
    const asks = platform(
      offline,
      () => refusal(503),
      () => approved("qm_dsk_new")
    )
    gateway.accepts = "qm_dsk_new"
    const { device } = newDevice(await seeded({ ...credential, returnSecret: "qm_ret_1" }))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(400_000)
    expect(await result).toBe("connected")
    expect(asks.map(({ body }) => body)).toEqual(Array(3).fill({ secret: "qm_ret_1" }))
  })

  it("stops going on once it is disconnected", async () => {
    platform(() => refusal(409))
    const { device } = newDevice(await seeded({ ...credential, returnSecret: "qm_ret_1" }))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    await device.disconnect()
    await vi.advanceTimersByTimeAsync(10)
    expect(ConnectionError.isError(await result)).toBe(true)
    expect(device.connectionState).toBe("closed")
  })

  it("is idle again once it has waited and can't come back", async () => {
    platform(
      () => waiting("qm_ret_1"),
      () => refusal(401)
    )
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(61_000)
    expect(CredentialError.isError(await result)).toBe(true)
    expect(device.connectionState).toBe("idle")
  })

  it("is idle after a first refusal for good, even when the client closes late", async () => {
    platform(() => refusal(401))
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(CredentialError.isError(await result)).toBe(true)
    gateway.clients[0]?.emit("close")
    expect(device.connectionState).toBe("idle")
  })

  it("leaves nothing running when what follows the connect fails, so a retry has one session", async () => {
    gateway.accepts = "qm_dsk_old"
    platform(() => refusal(409))
    // The manifest, which goes out first, is refused.
    const spy = vi
      .spyOn(FakeMqttClient.prototype, "publish")
      .mockImplementation((_topic, _message, _opts, cb) => {
        cb(new Error("not authorized"))
      })
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await result).not.toBe("connected")
    expect(device.connectionState).toBe("idle")
    spy.mockRestore()
    const retry = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(await retry).toBe("connected")
    expect(gateway.clients.map(({ ended }) => ended)).toEqual([true, false])
  })

  it("asks once at a time, and has one session, when it is refused before the manifest is out", async () => {
    gateway.accepts = "qm_dsk_old"
    const asks = platform(
      () => waiting("qm_ret_1"),
      () => waiting("qm_ret_2"),
      () => waiting(),
      () => approved("qm_dsk_new")
    )
    let fail: ((error?: Error) => void) | undefined
    const spy = vi
      .spyOn(FakeMqttClient.prototype, "publish")
      .mockImplementation((_topic, _message, _opts, cb) => {
        fail = cb
      })
    const { device } = newDevice(await seeded(credential))
    const result = outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    gateway.accepts = "qm_dsk_new"
    gateway.clients[0]?.refuse()
    await vi.advanceTimersByTimeAsync(10)
    fail?.(new Error("connection closed"))
    spy.mockRestore()
    await vi.advanceTimersByTimeAsync(10)
    expect(asks).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asks).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await result).toBe("connected")
    expect(asks).toHaveLength(4)
    expect(gateway.clients.map(({ ended }) => ended)).toEqual([true, false])
  })

  it("stores its request's secret later when the store was away", async () => {
    platform(
      () => waiting("qm_ret_1"),
      () => waiting()
    )
    const store = await seeded(credential)
    const { save } = store
    let fails = true
    store.save = async (next) => (fails ? Promise.reject(new Error("disk full")) : save(next))
    void outcome(newDevice(store).device.connect())
    await vi.advanceTimersByTimeAsync(10)
    fails = false
    await vi.advanceTimersByTimeAsync(61_000)
    expect((await store.load())?.returnSecret).toBe("qm_ret_1")
  })

  it("waits even when its request's secret can't be stored", async () => {
    platform(() => waiting("qm_ret_1"))
    const store = await seeded(credential)
    store.save = async () => Promise.reject(new Error("disk full"))
    const { device, errors } = newDevice(store)
    void outcome(device.connect())
    await vi.advanceTimersByTimeAsync(10)
    expect(device.connectionState).toBe("waiting")
    expect(errors.map(({ message }) => message)).toContain("disk full")
  })
})

describe("a credential that ends while the device runs", () => {
  const running = async (
    store: CredentialStore
  ): Promise<ReturnType<typeof newDevice> & { client: FakeMqttClient }> => {
    vi.setSystemTime(ISSUED + 3_600_000)
    gateway.accepts = "qm_dsk_old"
    const made = newDevice(store)
    const up = made.device.connect()
    await vi.advanceTimersByTimeAsync(0)
    await up
    return { ...made, client: gateway.clients[0] }
  }

  it("asks beside the same client, which then presents the new credential", async () => {
    platform(
      () => waiting("qm_ret_1"),
      () => approved("qm_dsk_new")
    )
    const store = await seeded(credential)
    const { device, client } = await running(store)
    client.refuse()
    await vi.advanceTimersByTimeAsync(0)
    expect(device.connectionState).toBe("waiting")
    client.emit("reconnect")
    client.refuse()
    expect(device.connectionState).toBe("waiting")
    expect(client.options.reconnectPeriod).toBeGreaterThanOrEqual(60_000)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.options).toMatchObject({ username: "dev_1", password: "qm_dsk_new" })
    expect(client.ended).toBe(false)
    client.emit("connect", { properties: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect(device.connectionState).toBe("connected")
    expect(await store.load()).not.toHaveProperty("endedCredential")
  })

  it("closes the device when it can't come back", async () => {
    platform(() => refusal(401))
    const { device, client, errors } = await running(await seeded(credential))
    client.refuse()
    await vi.advanceTimersByTimeAsync(0)
    expect(device.connectionState).toBe("closed")
    expect(client.ended).toBe(true)
    expect(errors.some((error) => CredentialError.isError(error))).toBe(true)
  })

  it("asks at most hourly about a credential that still works", async () => {
    const asks = platform(() => refusal(409))
    const { device, client } = await running(await seeded(credential))
    for (let n = 0; n < 3; n += 1) {
      client.refuse()
      await vi.advanceTimersByTimeAsync(60_000)
    }
    expect(asks).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(3_600_000)
    client.refuse()
    await vi.advanceTimersByTimeAsync(0)
    expect(asks).toHaveLength(2)
    await device.disconnect()
  })

  it("stops asking once the gateway accepts it after all", async () => {
    const asks = platform(offline)
    const { client } = await running(await seeded(credential))
    client.refuse()
    await vi.advanceTimersByTimeAsync(0)
    client.emit("connect", { properties: {} })
    await vi.advanceTimersByTimeAsync(7_200_000)
    expect(asks).toHaveLength(1)
  })
})

describe("askToReturn", () => {
  it("signs for a certificate with its key, and takes the certificate for a new one", async () => {
    vi.useRealTimers()
    const { privateKeyPem } = await generateDeviceCsr("dev_1")
    const { token: _token, ...rest } = credential
    const held: DeviceCredential = {
      ...rest,
      kind: "cert",
      privateKeyPem,
      certificatePem: "OLD",
      returnSecret: "qm_ret_1"
    }
    const asks = platform(() =>
      json(200, {
        data: { status: "approved", issued: { certificatePem: "NEW", caCertificatePem: "CA" } }
      })
    )
    const answer = await askToReturn("https://api.example.com/", held)
    const { body, authorization, url } = asks[0] ?? { body: {}, authorization: "", url: "" }
    expect(url).toBe("https://api.example.com/v1/provision/return")
    expect(authorization).toBe("")
    expect(body).toMatchObject({ certificatePem: "OLD", secret: "qm_ret_1" })

    const key = await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(privateKeyPem.replace(/-----[^-]+-----|\s/g, ""), "base64"),
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign"]
    )
    const { d: _d, key_ops: _ops, ...publicJwk } = await crypto.subtle.exportKey("jwk", key)
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await crypto.subtle.importKey(
        "jwk",
        publicJwk,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      ),
      Buffer.from(body.signature, "base64"),
      new TextEncoder().encode(`qualithm-return-v1\n${body.signedAt}\n${body.csrPem}`)
    )
    expect(verified).toBe(true)
    if (answer.status !== "approved") {
      throw new Error("not approved")
    }
    expect(answer.credential).toMatchObject({ certificatePem: "NEW", caCertificatePem: "CA" })
    expect(answer.credential.privateKeyPem).not.toBe(privateKeyPem)
  })

  it("reports an answer without a credential, and a credential it can't present", async () => {
    platform(() => json(200, { data: { status: "approved" } }))
    await expect(askToReturn("https://api.example.com", credential)).rejects.toThrow(
      "the answer carries no new credential"
    )
    const { token: _token, ...bare } = credential
    await expect(askToReturn("https://api.example.com", bare)).rejects.toBeInstanceOf(ReturnError)
    await expect(
      askToReturn("https://api.example.com", { ...bare, kind: "cert" })
    ).rejects.toBeInstanceOf(ReturnError)
  })

  it("names the status when the answer isn't readable", async () => {
    platform(() => new Response("<html>", { status: 502 }))
    await expect(askToReturn("https://api.example.com", credential)).rejects.toMatchObject({
      status: 502,
      message: "asking to reconnect failed with status 502"
    })
  })
})
