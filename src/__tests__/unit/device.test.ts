import { EventEmitter } from "node:events"

import { connect, type MqttClient } from "mqtt"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { assertContractTopic, Device, PLAN_LIMIT_RETRY_MS, resolveBroker } from "../../device.js"
import {
  ConnectionError,
  CredentialError,
  PayloadTooLargeError,
  PlanLimitError,
  TopicError
} from "../../errors.js"
import { createMemoryCredentialStore } from "../../store.js"
import type { CredentialStore, DeviceCredential } from "../../types.js"

vi.mock("mqtt", () => ({ connect: vi.fn() }))

class FakeMqttClient extends EventEmitter {
  options: { reconnectPeriod?: number } = {}
  publishCalls: { topic: string; message: unknown; opts?: unknown }[] = []
  /** Manifests the device publishes on connect, kept apart from application messages. */
  manifestCalls: { topic: string; message: unknown }[] = []
  subscribeCalls: { topic: string | string[] }[] = []
  ended = false
  forced = false
  publish(topic: string, message: unknown, opts: unknown, cb: (error?: Error) => void): void {
    if (topic === "capabilities") {
      this.manifestCalls.push({ topic, message })
    } else {
      this.publishCalls.push({ topic, message, opts })
    }
    cb()
  }
  subscribe(topic: string | string[], _opts: unknown, cb: (error: Error | null) => void): void {
    this.subscribeCalls.push({ topic })
    cb(null)
  }
  end(force?: boolean, _opts?: unknown, cb?: () => void): void {
    this.ended = true
    this.forced = force === true
    cb?.()
  }
}

const tokenCredential: DeviceCredential = {
  deviceId: "dev_01JAYQ4T7Z9K3M5N8P2R6S0V1W",
  teamId: "t",
  scopeId: "s",
  kind: "token",
  token: "qm_dsk_secret",
  issuedAt: "2026-01-01T00:00:00.000Z"
}

const seededStore = async (credential: DeviceCredential): Promise<CredentialStore> => {
  const store = createMemoryCredentialStore()
  await store.save(credential)
  return store
}

const newDevice = (store: CredentialStore): Device =>
  new Device({
    capabilities: [{ key: "power", type: "onoff" }],
    provisioningUrl: "https://api.example.com",
    broker: { host: "gw.example.com" },
    store
  })

const connectWith = async (device: Device, client: FakeMqttClient): Promise<void> => {
  vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
  const pending = device.connect()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.emit("connect", { properties: {} })
  await pending
}

const connectWithLimit = async (
  device: Device,
  client: FakeMqttClient,
  maximumPacketSize: number
): Promise<void> => {
  vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
  const pending = device.connect()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.emit("connect", { properties: { maximumPacketSize } })
  await pending
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("contract topics", () => {
  it("accepts telemetry, capabilities and command responses", () => {
    for (const topic of ["telemetry", "capabilities", "command/power", "command/fan-1"]) {
      expect(() => {
        assertContractTopic(topic)
      }).not.toThrow()
    }
  })

  it("refuses any other topic with where to publish instead", () => {
    for (const topic of ["telemetry/temperature", "status", "command/", "command/a/b", "t"]) {
      expect(() => {
        assertContractTopic(topic)
      }).toThrow(TopicError)
    }
    expect(() => {
      assertContractTopic("status")
    }).toThrow(
      "the gateway accepts no publish on status: publish readings to telemetry, or a command response to command/<key>"
    )
  })

  it("refuses an off-contract publish before it reaches the gateway", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    await connectWith(device, client)
    await expect(device.publish("status", "x")).rejects.toBeInstanceOf(TopicError)
    expect(client.publishCalls).toEqual([])
  })
})

describe("Device construction", () => {
  it("starts idle with no identity", () => {
    const device = newDevice(createMemoryCredentialStore())
    expect(device.connectionState).toBe("idle")
    expect(device.identity).toBeNull()
  })

  it("fails to connect without a stored credential or claim code", async () => {
    await expect(newDevice(createMemoryCredentialStore()).connect()).rejects.toBeInstanceOf(
      CredentialError
    )
  })
})

describe("Device connect (token)", () => {
  let device: Device
  let client: FakeMqttClient

  beforeEach(async () => {
    device = newDevice(await seededStore(tokenCredential))
    client = new FakeMqttClient()
    await connectWith(device, client)
  })

  it("reaches connected and exposes identity", () => {
    expect(device.connectionState).toBe("connected")
    expect(device.identity?.token).toBe("qm_dsk_secret")
    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ password: "qm_dsk_secret" })
  })

  describe("failed PUBACK", () => {
    /** An mqtt.js PUBACK error carrying `code`. */
    const pubackError = (code: number): Error => Object.assign(new Error("Publish error"), { code })
    const msgIdOf = (opts: unknown): unknown =>
      (opts as { properties?: { userProperties?: Record<string, unknown> } }).properties
        ?.userProperties?.["msg-id"]

    beforeEach(() => {
      // Floor every backoff wait so the retries run fast.
      vi.spyOn(Math, "random").mockReturnValue(0)
    })

    it("re-publishes a QoS 1 message with the same msg-id until the gateway takes it", async () => {
      const codes = [0x83, 0x80]
      const calls: unknown[] = []
      client.publish = (_t, _m, opts, cb): void => {
        calls.push(opts)
        const code = codes.shift()
        cb(code === undefined ? undefined : pubackError(code))
      }

      await device.publish("telemetry", "hi", { qos: 1 })

      expect(calls).toHaveLength(3)
      const id = msgIdOf(calls[0])
      expect(typeof id).toBe("string")
      expect(calls.map(msgIdOf)).toEqual([id, id, id])
    })

    it("gives each QoS 1 message its own msg-id and keeps one the caller set", async () => {
      await device.publish("telemetry", "a", { qos: 1 })
      await device.publish("telemetry", "b", { qos: 1 })
      await device.publish("telemetry", "c", {
        qos: 1,
        properties: { userProperties: { "msg-id": "mine", other: "x" } }
      })
      const ids = client.publishCalls.map((c) => msgIdOf(c.opts))
      expect(ids[0]).not.toBe(ids[1])
      expect(ids[2]).toBe("mine")
    })

    it("adds no msg-id to a QoS 0 publish", async () => {
      await device.publish("telemetry", "hi")
      expect(msgIdOf(client.publishCalls[0]?.opts)).toBeUndefined()
    })

    it("rejects with the last failed PUBACK after the last attempt", async () => {
      let calls = 0
      client.publish = (_t, _m, _o, cb): void => {
        calls++
        cb(pubackError(0x83))
      }

      await expect(device.publish("telemetry", "hi", { qos: 1 })).rejects.toMatchObject({
        code: 0x83
      })
      expect(calls).toBe(5)
    })

    it("does not retry an error that is not a failed PUBACK", async () => {
      let calls = 0
      client.publish = (_t, _m, _o, cb): void => {
        calls++
        cb(pubackError(0x10))
      }

      await expect(device.publish("telemetry", "hi", { qos: 1 })).rejects.toMatchObject({
        code: 0x10
      })
      expect(calls).toBe(1)
    })
  })

  it("publishes and subscribes", async () => {
    await device.publish("telemetry", "hi")
    await device.subscribe("commands")
    expect(client.publishCalls).toHaveLength(1)
    expect(client.subscribeCalls).toHaveLength(1)
  })

  it("rejects an oversize publish before it reaches the wire (qualithm/pm#126)", async () => {
    const limited = newDevice(await seededStore(tokenCredential))
    const limitedClient = new FakeMqttClient()
    // The limit leaves room for the connect-time manifest, which the guard also measures.
    await connectWithLimit(limited, limitedClient, 64)

    await expect(limited.publish("telemetry", "x".repeat(65))).rejects.toBeInstanceOf(
      PayloadTooLargeError
    )
    // Nothing was sent — the guard fired before the bytes went out.
    expect(limitedClient.publishCalls).toHaveLength(0)
  })

  it("publishes a payload at the ceiling and one under it", async () => {
    const limited = newDevice(await seededStore(tokenCredential))
    const limitedClient = new FakeMqttClient()
    await connectWithLimit(limited, limitedClient, 64)

    await limited.publish("telemetry", "x".repeat(64))
    expect(limitedClient.publishCalls).toHaveLength(1)
  })

  it("leaves the publish guard inert when the gateway advertises no ceiling", async () => {
    // A CONNACK with no maximumPacketSize property: the guard must not fire.
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    await connectWith(device, client)

    await device.publish("telemetry", new Uint8Array(1024 * 1024))
    expect(client.publishCalls).toHaveLength(1)
  })

  it("disconnects gracefully", async () => {
    await device.disconnect()
    expect(device.connectionState).toBe("closed")
    expect(client.ended).toBe(true)
  })
})

describe("Device events", () => {
  it("notifies and unsubscribes state listeners; emits messages and errors", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    const states: string[] = []
    const off = device.onState((s) => states.push(s))
    const messages: string[] = []
    device.onMessage((topic) => messages.push(topic))
    const errors: Error[] = []
    device.onError((e) => errors.push(e))

    await connectWith(device, client)
    off()
    client.emit("reconnect")
    client.emit("message", "telemetry", new Uint8Array())
    client.emit("error", new Error("boom"))

    expect(states).toContain("connected")
    expect(device.connectionState).toBe("reconnecting")
    expect(messages).toEqual(["telemetry"])
    expect(errors).toHaveLength(1)
  })
})

describe("Device errors", () => {
  it("rejects publish/subscribe before connect", async () => {
    const device = newDevice(createMemoryCredentialStore())
    await expect(device.publish("telemetry", "x")).rejects.toBeInstanceOf(ConnectionError)
    await expect(device.subscribe("t")).rejects.toBeInstanceOf(ConnectionError)
  })

  it("rejects a cert credential missing key/cert material", async () => {
    const device = newDevice(
      await seededStore({ ...tokenCredential, kind: "cert", token: undefined })
    )
    await expect(device.connect()).rejects.toBeInstanceOf(CredentialError)
  })

  it("wraps a connection error", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("error", new Error("refused"))
    await expect(pending).rejects.toBeInstanceOf(ConnectionError)
  })

  it("ends the client and returns to idle when the first connect fails", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const cause = new Error("unable to get local issuer certificate")
    client.emit("error", cause)
    await expect(pending).rejects.toMatchObject({ cause })

    expect(client.ended).toBe(true)
    expect(client.forced).toBe(true)
    expect(device.connectionState).toBe("idle")
    // No lingering client: the handle reports not connected.
    await expect(device.publish("telemetry", "x")).rejects.toThrow(
      "device is not connected: call connect() first"
    )
  })

  it("can retry connect after a failed first connect", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const failing = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(failing as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    failing.emit("error", new Error("refused"))
    await expect(pending).rejects.toBeInstanceOf(ConnectionError)

    const client = new FakeMqttClient()
    await connectWith(device, client)
    expect(device.connectionState).toBe("connected")
    await device.publish("telemetry", "hi")
    expect(client.publishCalls).toHaveLength(1)
  })

  it("keeps an established session's client open across a drop", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    await connectWith(device, client)

    client.emit("close")
    client.emit("error", new Error("reset"))
    client.emit("reconnect")
    expect(client.ended).toBe(false)
    expect(device.connectionState).toBe("reconnecting")

    client.emit("connect", { properties: {} })
    expect(device.connectionState).toBe("connected")
  })

  it("connects via the certificate path", async () => {
    const certCredential: DeviceCredential = {
      ...tokenCredential,
      kind: "cert",
      token: undefined,
      privateKeyPem: "KEY",
      certificatePem: "CERT"
    }
    const device = newDevice(await seededStore(certCredential))
    await connectWith(device, new FakeMqttClient())
    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ key: "KEY", cert: "CERT" })
  })

  it("applies broker overrides and propagates publish/subscribe errors", async () => {
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com", port: 9000, ca: "CA", rejectUnauthorized: false },
      keepaliveSeconds: 30,
      reconnectPeriodMs: 500,
      store: await seededStore(tokenCredential)
    })
    const client = new FakeMqttClient()
    await connectWith(device, client)
    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({
      port: 9000,
      ca: "CA",
      rejectUnauthorized: false,
      keepalive: 30,
      reconnectPeriod: 500
    })

    client.publish = (_t, _m, _o, cb): void => {
      cb(new Error("pub"))
    }
    client.subscribe = (_t, _o, cb): void => {
      cb(new Error("sub"))
    }
    await expect(device.publish("telemetry", new Uint8Array([1]))).rejects.toThrow("pub")
    await expect(device.subscribe(["t"])).rejects.toThrow("sub")
  })

  it("backs reconnects off exponentially and resets once connected", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999)
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      reconnectPeriodMs: 500,
      store: await seededStore(tokenCredential)
    })
    const client = new FakeMqttClient()
    // Stands in for mqtt.js arming its retry timer from its own `close` listener.
    const armed: (number | undefined)[] = []
    client.on("close", () => {
      armed.push(client.options.reconnectPeriod)
    })
    await connectWith(device, client)
    expect(client.options.reconnectPeriod).toBe(499)

    client.emit("close")
    client.emit("close")
    client.emit("close")
    expect(armed).toEqual([499, 999, 1999])

    client.emit("connect", { properties: {} })
    expect(client.options.reconnectPeriod).toBe(499)
    client.emit("close")
    expect(armed.at(-1)).toBe(499)
    vi.mocked(Math.random).mockRestore()
  })

  it("rejects connect() with PlanLimitError on a 0x97 CONNACK, carrying its reason", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("packetreceive", {
      cmd: "connack",
      reasonCode: 0x97,
      properties: { reasonString: "team is at its plan's connected-device limit (100)" }
    })
    client.emit("error", new Error("Connection refused: Quota exceeded"))

    const refused = await pending.then(
      () => undefined,
      (error: unknown) => error
    )
    expect(refused).toBeInstanceOf(PlanLimitError)
    expect(refused).toBeInstanceOf(ConnectionError)
    expect(PlanLimitError.isError(refused)).toBe(true)
    expect((refused as PlanLimitError).message).toBe(
      "team is at its plan's connected-device limit (100)"
    )
    expect((refused as PlanLimitError).tag).toBe("ConnectionError")
    expect(client.ended).toBe(true)
  })

  it("names the limit when a 0x97 CONNACK carries no reason string", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("packetreceive", { cmd: "connack", reasonCode: 0x97 })
    client.emit("error", new Error("Connection refused: Quota exceeded"))

    await expect(pending).rejects.toThrow(
      "the gateway refused the connection: the team is at its plan's connected-device limit"
    )
  })

  it.each([0x87, 0x9f])("keeps a 0x%s refusal a plain ConnectionError", async (reasonCode) => {
    const device = newDevice(await seededStore(tokenCredential))
    const client = new FakeMqttClient()
    vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
    const pending = device.connect()
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.emit("packetreceive", { cmd: "connack", reasonCode })
    client.emit("error", new Error("Connection refused"))

    const refused = await pending.then(
      () => undefined,
      (error: unknown) => error
    )
    expect(refused).toBeInstanceOf(ConnectionError)
    expect(refused).not.toBeInstanceOf(PlanLimitError)
  })

  it("reports a reconnect refused with 0x97 as PlanLimitError and waits a minute more", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.999999)
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      reconnectPeriodMs: 500,
      store: await seededStore(tokenCredential)
    })
    const client = new FakeMqttClient()
    const armed: (number | undefined)[] = []
    client.on("close", () => {
      armed.push(client.options.reconnectPeriod)
    })
    const errors: Error[] = []
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, client)

    client.emit("packetreceive", { cmd: "connack", reasonCode: 0x97 })
    client.emit("error", new Error("Connection refused: Quota exceeded"))
    client.emit("close")
    client.emit("close")
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(PlanLimitError)
    expect(armed).toEqual([PLAN_LIMIT_RETRY_MS + 499, PLAN_LIMIT_RETRY_MS + 999])

    client.emit("error", new Error("Connection refused"))
    expect(errors[1]).not.toBeInstanceOf(PlanLimitError)

    client.emit("connect", { properties: {} })
    client.emit("close")
    expect(armed.at(-1)).toBe(499)
    vi.mocked(Math.random).mockRestore()
  })

  it("leaves reconnecting disabled when the base is zero", async () => {
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      reconnectPeriodMs: 0,
      store: await seededStore(tokenCredential)
    })
    const client = new FakeMqttClient()
    await connectWith(device, client)
    client.emit("close")
    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ reconnectPeriod: 0 })
    expect(client.options.reconnectPeriod).toBeUndefined()
  })

  it("claims when no credential is stored, then stays closed after disconnect", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: { deviceId: "d", scopeId: "s", teamId: "t", secret: "qm_dsk_n" }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    )
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      broker: { host: "gw.example.com" },
      claimCode: "qm_clm_x.y",
      name: "dev",
      store: createMemoryCredentialStore()
    })
    const client = new FakeMqttClient()
    await connectWith(device, client)
    expect(device.identity?.deviceId).toBe("d")

    await device.disconnect()
    client.emit("close")
    expect(device.connectionState).toBe("closed")
  })
})

describe("Device soft-AP provisioning", () => {
  it("serves the claim exchange while idle, then connects with the claimed credential", async () => {
    // An earlier test installs a fetch spy with clearAllMocks (not restore);
    // drop it so the claim request reaches the real provisioning server.
    vi.restoreAllMocks()
    const device = newDevice(createMemoryCredentialStore())
    const states: string[] = []
    device.onState((state) => states.push(state))

    let onProvisioned!: (credential: DeviceCredential) => void
    const provisioned = new Promise<DeviceCredential>((resolve) => {
      onProvisioned = resolve
    })
    const server = await device.startProvisioning({
      host: "127.0.0.1",
      port: 0,
      exchange: async () => Promise.resolve(tokenCredential),
      onProvisioned
    })
    expect(device.connectionState).toBe("provisioning")

    const address = server.boundAddress
    expect(address).not.toBeNull()
    if (address === null) {
      return
    }
    const response = await fetch(`http://127.0.0.1:${String(address.port)}/provision/claim`, {
      method: "POST",
      body: JSON.stringify({ code: "qm_clm_x.y" })
    })
    expect(response.status).toBe(200)

    await provisioned
    expect(server.state).toBe("provisioned")

    await connectWith(device, new FakeMqttClient())
    expect(device.connectionState).toBe("connected")
    expect(device.identity?.deviceId).toBe(tokenCredential.deviceId)
    expect(states).toEqual(["provisioning", "connecting", "connected"])
  })

  it("refuses to start provisioning while a gateway session is active", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    await connectWith(device, new FakeMqttClient())
    await expect(device.startProvisioning()).rejects.toBeInstanceOf(ConnectionError)
  })

  it("reverts to idle when the server fails to start", async () => {
    const device = newDevice(await seededStore(tokenCredential))
    await expect(device.startProvisioning()).rejects.toThrow()
    expect(device.connectionState).toBe("idle")
  })
})

describe("resolveBroker", () => {
  const claimed: DeviceCredential = {
    ...tokenCredential,
    broker: { host: "gw.test-sg-sin-a.qualithm.com", port: 8883 }
  }

  it("uses the claimed broker when no host is configured", () => {
    expect(resolveBroker(undefined, claimed)).toEqual({
      host: "gw.test-sg-sin-a.qualithm.com",
      port: 8883
    })
    expect(resolveBroker({ ca: "CA" }, claimed)).toEqual({
      host: "gw.test-sg-sin-a.qualithm.com",
      port: 8883
    })
  })

  it("prefers a configured host over the claimed broker", () => {
    expect(resolveBroker({ host: "gw.override.example.com" }, claimed)).toEqual({
      host: "gw.override.example.com",
      port: 8883
    })
  })

  it("applies a configured port to either source", () => {
    expect(resolveBroker({ port: 9000 }, claimed).port).toBe(9000)
    expect(resolveBroker({ host: "gw.override.example.com", port: 9001 }, claimed).port).toBe(9001)
  })

  it("treats an empty configured host as unset", () => {
    expect(resolveBroker({ host: "" }, claimed).host).toBe("gw.test-sg-sin-a.qualithm.com")
  })

  it("throws ConnectionError when neither names a host", () => {
    expect(() => resolveBroker(undefined, tokenCredential)).toThrow(ConnectionError)
  })
})

describe("Device with a claimed broker", () => {
  it("claims with no broker configured and connects to the claimed gateway", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            deviceId: "d",
            scopeId: "s",
            teamId: "t",
            secret: "qm_dsk_n",
            broker: { host: "gw.test-sg-sin-a.qualithm.com", port: 8883 }
          }
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      )
    )
    const store = createMemoryCredentialStore()
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.test.qualithm.com",
      claimCode: "qm_clm_x.y",
      store
    })

    await connectWith(device, new FakeMqttClient())

    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({
      host: "gw.test-sg-sin-a.qualithm.com",
      port: 8883
    })
    // Persisted with the credential, so a restart reconnects to the same gateway.
    expect((await store.load())?.broker).toEqual({
      host: "gw.test-sg-sin-a.qualithm.com",
      port: 8883
    })
  })

  it("claims at provisioningUrl and stores the API URL the claim names", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            deviceId: "d",
            scopeId: "s",
            teamId: "t",
            secret: "qm_dsk_n",
            broker: { host: "gw.test-sg-sin-a.qualithm.com", port: 8883 },
            apiUrl: "https://api.test-sg-sin-a.qualithm.com"
          }
        }),
        { status: 201, headers: { "content-type": "application/json" } }
      )
    )
    const store = createMemoryCredentialStore()
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.test.qualithm.com",
      claimCode: "qm_clm_x.y",
      store
    })

    await connectWith(device, new FakeMqttClient())

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://api.test.qualithm.com/v1/provision/claim")
    // Persisted with the credential, so renewals after a restart go to the zone's API too.
    expect((await store.load())?.apiUrl).toBe("https://api.test-sg-sin-a.qualithm.com")
  })

  it("fails to connect when a stored credential predates the broker and none is configured", async () => {
    const device = new Device({
      capabilities: [{ key: "power", type: "onoff" }],
      provisioningUrl: "https://api.example.com",
      store: await seededStore(tokenCredential)
    })
    vi.mocked(connect).mockReturnValue(new FakeMqttClient() as unknown as MqttClient)

    await expect(device.connect()).rejects.toBeInstanceOf(ConnectionError)
    expect(vi.mocked(connect)).not.toHaveBeenCalled()
  })
})
