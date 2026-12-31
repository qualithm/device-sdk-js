import { EventEmitter } from "node:events"

import { connect, type MqttClient } from "mqtt"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { Device } from "../../device.js"
import { CredentialError, RenewalError } from "../../errors.js"
import { renewalTime } from "../../renew.js"
import { createMemoryCredentialStore } from "../../store.js"
import type { CredentialStore, DeviceCredential } from "../../types.js"

vi.mock("mqtt", () => ({ connect: vi.fn() }))

class FakeMqttClient extends EventEmitter {
  options: Record<string, unknown> = {}
  publish(_topic: string, _message: unknown, _opts: unknown, cb: (error?: Error) => void): void {
    cb()
  }
  subscribe(_topic: unknown, _opts: unknown, cb: (error: Error | null) => void): void {
    cb(null)
  }
  end(_force?: boolean, _opts?: unknown, cb?: () => void): void {
    cb?.()
  }
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const ISSUED = Date.parse("2026-01-01T00:00:00Z")
const RENEW_PATH = "/v1/provision/credentials/renew"
const ZONE_URL = "https://api.sg-sin-a.qualithm.com"

const credential: DeviceCredential = {
  deviceId: "dev_1",
  teamId: "t",
  scopeId: "s",
  kind: "token",
  token: "qm_dsk_old",
  issuedAt: new Date(ISSUED).toISOString(),
  expiresAt: new Date(ISSUED + 30 * DAY_MS).toISOString()
}

/** Just past the moment `credential` renews, from its issue. */
const FIRST_RENEWAL_MS = (renewalTime(credential) ?? 0) - ISSUED + 1

const renewedBody = (secret: string, now: number, apiUrl?: string): Response =>
  new Response(
    JSON.stringify({
      data: {
        secret,
        credential: { expiresAt: new Date(now + 30 * DAY_MS).toISOString() },
        ...(apiUrl !== undefined && { apiUrl })
      }
    }),
    { status: 201 }
  )

const newDevice = (store: CredentialStore): Device =>
  new Device({
    capabilities: [{ key: "power", type: "onoff" }],
    provisioningUrl: "https://api.example.com",
    broker: { host: "gw.example.com" },
    store
  })

const seeded = async (stored: DeviceCredential): Promise<CredentialStore> => {
  const store = createMemoryCredentialStore()
  await store.save(stored)
  return store
}

const connectWith = async (device: Device, client: FakeMqttClient): Promise<void> => {
  vi.mocked(connect).mockReturnValue(client as unknown as MqttClient)
  const pending = device.connect()
  await vi.advanceTimersByTimeAsync(0)
  client.emit("connect", { properties: {} })
  await pending
}

beforeEach(() => {
  vi.useFakeTimers({ now: ISSUED, toFake: ["setTimeout", "clearTimeout", "Date"] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("Device credential renewal", () => {
  it("renews daily and presents the new token on the next reconnect", async () => {
    const fetchMock = vi.fn(async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded(credential)
    const device = newDevice(store)
    const client = new FakeMqttClient()
    await connectWith(device, client)

    await vi.advanceTimersByTimeAsync(DAY_MS - 1)
    expect(fetchMock).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(3 * HOUR_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((await store.load())?.token).toBe("qm_dsk_new")
    expect(device.identity?.token).toBe("qm_dsk_new")
    expect(client.options).toMatchObject({ username: "dev_1", password: "qm_dsk_new" })

    // And every day after that, for as long as it runs.
    await vi.advanceTimersByTimeAsync(9 * DAY_MS)
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(8)
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(10)
    await device.disconnect()
  })

  it("keeps the old credential when a renewal is interrupted, then retries", async () => {
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const store = await seeded(credential)
    const save = vi.spyOn(store, "save").mockRejectedValueOnce(new Error("power lost"))
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)
    expect(errors.map((error) => error.message)).toEqual(["power lost"])
    expect((await store.load())?.token).toBe("qm_dsk_old")
    expect(device.identity?.token).toBe("qm_dsk_old")

    await vi.advanceTimersByTimeAsync(60_000)
    expect(save).toHaveBeenCalledTimes(2)
    expect((await store.load())?.token).toBe("qm_dsk_new")
    expect(device.identity?.token).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("stops retrying a credential the platform says can't be renewed", async () => {
    const fetchMock = vi.fn(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "credential does not expire" }), { status: 409 })
      )
    )
    vi.stubGlobal("fetch", fetchMock)
    const errors: Error[] = []
    const device = newDevice(await seeded(credential))
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(25 * DAY_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(RenewalError.isError(errors[0])).toBe(true)
    await device.disconnect()
  })

  it("comes back by itself after 25 days away, renewing before it connects", async () => {
    vi.setSystemTime(ISSUED + 25 * DAY_MS)
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const device = newDevice(await seeded(credential))
    await connectWith(device, new FakeMqttClient())

    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ password: "qm_dsk_new" })
    await device.disconnect()
  })

  it("connects with the old credential when a due renewal fails", async () => {
    vi.setSystemTime(ISSUED + 25 * DAY_MS)
    vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("fetch failed")))
    const device = newDevice(await seeded(credential))
    device.onError(() => undefined)
    await connectWith(device, new FakeMqttClient())

    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ password: "qm_dsk_old" })
    await device.disconnect()
  })

  it("refuses to connect with an expired credential", async () => {
    vi.setSystemTime(ISSUED + 31 * DAY_MS)
    const device = newDevice(await seeded(credential))

    await expect(device.connect()).rejects.toBeInstanceOf(CredentialError)
    await expect(device.connect()).rejects.toThrow("claim the device again with a new claim code")
    expect(connect).not.toHaveBeenCalled()
  })

  it("schedules nothing for a credential without an expiry", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const { expiresAt: _expiry, ...forever } = credential
    const device = newDevice(await seeded(forever))
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(400 * DAY_MS)
    expect(fetchMock).not.toHaveBeenCalled()
    await device.disconnect()
  })

  it("renews at the API URL the stored credential names", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
    )
    vi.stubGlobal("fetch", fetchMock)
    const device = newDevice(await seeded({ ...credential, apiUrl: ZONE_URL }))
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${ZONE_URL}${RENEW_PATH}`])
    expect(device.identity).toMatchObject({ token: "qm_dsk_new", apiUrl: ZONE_URL })
    await device.disconnect()
  })

  it("renews at provisioningUrl while the credential names no API URL", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
    )
    vi.stubGlobal("fetch", fetchMock)
    const device = newDevice(await seeded(credential))
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://api.example.com${RENEW_PATH}`
    ])
    await device.disconnect()
  })

  it("renews next at the API URL a renewal names", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Promise.resolve(renewedBody("qm_dsk_new", Date.now(), ZONE_URL))
    )
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded(credential)
    const device = newDevice(store)
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)
    expect((await store.load())?.apiUrl).toBe(ZONE_URL)
    await vi.advanceTimersByTimeAsync(DAY_MS + 3 * HOUR_MS)

    expect(fetchMock.mock.calls.slice(0, 2).map(([url]) => url)).toEqual([
      `https://api.example.com${RENEW_PATH}`,
      `${ZONE_URL}${RENEW_PATH}`
    ])
    await device.disconnect()
  })

  it("renews a due credential at its API URL before connecting", async () => {
    vi.setSystemTime(ISSUED + 25 * DAY_MS)
    const fetchMock = vi.fn(async (_url: string) =>
      Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
    )
    vi.stubGlobal("fetch", fetchMock)
    const device = newDevice(await seeded({ ...credential, apiUrl: ZONE_URL }))
    await connectWith(device, new FakeMqttClient())

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${ZONE_URL}${RENEW_PATH}`])
    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ password: "qm_dsk_new" })
    await device.disconnect()
  })

  it("renews at provisioningUrl when the API URL gives no response, and reports the miss", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      new URL(url).origin === ZONE_URL
        ? Promise.reject(new TypeError("fetch failed"))
        : Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
    )
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded({ ...credential, apiUrl: ZONE_URL })
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${ZONE_URL}${RENEW_PATH}`,
      `https://api.example.com${RENEW_PATH}`
    ])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(RenewalError)
    expect(errors[0]?.message).toBe(
      `no response from ${ZONE_URL}: provisioningUrl answered instead`
    )
    expect(await store.load()).toMatchObject({ token: "qm_dsk_new", apiUrl: ZONE_URL })
    await device.disconnect()
  })

  it("reports the miss at the API URL only once the renewed credential is saved", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new URL(url).origin === ZONE_URL
          ? Promise.reject(new TypeError("fetch failed"))
          : Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
      )
    )
    const memory = await seeded({ ...credential, apiUrl: ZONE_URL })
    const events: string[] = []
    const store: CredentialStore = {
      load: async () => memory.load(),
      save: async (saved) => {
        events.push(`saved ${saved.token ?? saved.kind}`)
        await memory.save(saved)
      },
      clear: async () => memory.clear()
    }
    const device = newDevice(store)
    device.onError((error) => {
      events.push(`error ${error.message}`)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(events).toEqual([
      "saved qm_dsk_new",
      `error no response from ${ZONE_URL}: provisioningUrl answered instead`
    ])
    await device.disconnect()
  })

  it("reports a failed save, not the miss, when the renewed credential can't be stored", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new URL(url).origin === ZONE_URL
          ? Promise.reject(new TypeError("fetch failed"))
          : Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
      )
    )
    const memory = await seeded({ ...credential, apiUrl: ZONE_URL })
    const store: CredentialStore = {
      load: async () => memory.load(),
      save: async () => Promise.reject(new CredentialError("credential store is full")),
      clear: async () => memory.clear()
    }
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(errors.map((error) => error.message)).toEqual(["credential store is full"])
    expect((await memory.load())?.token).toBe("qm_dsk_old")
    await device.disconnect()
  })

  it("keeps the old credential and reports both misses when neither URL responds", async () => {
    const fetchMock = vi.fn(async (_url: string) => Promise.reject(new TypeError("fetch failed")))
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded({ ...credential, apiUrl: ZONE_URL })
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${ZONE_URL}${RENEW_PATH}`,
      `https://api.example.com${RENEW_PATH}`
    ])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toBeInstanceOf(RenewalError)
    expect(errors[0]?.message).toBe(
      `no response from ${ZONE_URL}, then at provisioningUrl: could not reach the provisioning endpoint to renew the credential: check the network connection`
    )
    expect(errors[0]?.cause).toBeInstanceOf(AggregateError)
    expect((await store.load())?.token).toBe("qm_dsk_old")
    await device.disconnect()
  })

  it("renews at provisioningUrl when the API URL answers with a server error", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      new URL(url).origin === ZONE_URL
        ? Promise.resolve(
            new Response(JSON.stringify({ message: "origin unreachable" }), { status: 530 })
          )
        : Promise.resolve(renewedBody("qm_dsk_new", Date.now()))
    )
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded({ ...credential, apiUrl: ZONE_URL })
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${ZONE_URL}${RENEW_PATH}`,
      `https://api.example.com${RENEW_PATH}`
    ])
    expect(errors).toHaveLength(1)
    expect(errors[0]?.message).toBe(`${ZONE_URL} answered 530: provisioningUrl answered instead`)
    expect((await store.load())?.token).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("doesn't try provisioningUrl when the API URL refuses the credential", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      Promise.resolve(new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 }))
    )
    vi.stubGlobal("fetch", fetchMock)
    const store = await seeded({ ...credential, apiUrl: ZONE_URL })
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${ZONE_URL}${RENEW_PATH}`])
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ status: 401, message: "unauthorized" })
    expect((await store.load())?.token).toBe("qm_dsk_old")
    await device.disconnect()
  })

  it("connects before it renews while the credential has days left, then spreads renewing", async () => {
    vi.setSystemTime(ISSUED + 5 * DAY_MS)
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const fetchMock = vi.fn(async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    vi.stubGlobal("fetch", fetchMock)
    const device = newDevice(await seeded(credential))
    await connectWith(device, new FakeMqttClient())

    expect(vi.mocked(connect).mock.calls[0]?.[0]).toMatchObject({ password: "qm_dsk_old" })
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1.5 * HOUR_MS - 1)
    expect(fetchMock).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await device.disconnect()
  })

  it("never spreads a late renewal past two thirds of the lifetime", async () => {
    vi.setSystemTime(ISSUED + 20 * DAY_MS - HOUR_MS)
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    const fetchMock = vi.fn(async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    vi.stubGlobal("fetch", fetchMock)
    const device = newDevice(await seeded(credential))
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(HOUR_MS)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await device.disconnect()
  })
})

describe("Device renewal and the store", () => {
  const damaged: [string, (saved: DeviceCredential) => DeviceCredential | null | Error][] = [
    ["is gone", () => null],
    ["is cut short", (saved) => ({ ...saved, token: saved.token?.slice(0, 4) ?? "" })],
    ["can't be read", () => new CredentialError("could not read the credential")]
  ]

  it.each(damaged)("never uses a renewed credential that %s when read back", async (_, read) => {
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const memory = await seeded(credential)
    const store: CredentialStore = {
      load: async () => {
        const saved = await memory.load()
        const back = saved?.token === "qm_dsk_new" ? read(saved) : saved
        return back instanceof Error ? Promise.reject(back) : back
      },
      save: async (saved) => memory.save(saved),
      clear: async () => memory.clear()
    }
    const errors: Error[] = []
    const device = newDevice(store)
    device.onError((error) => {
      errors.push(error)
    })
    const client = new FakeMqttClient()
    await connectWith(device, client)

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(errors[0]?.message).toContain("did not keep the renewed credential")
    expect(client.options.password).not.toBe("qm_dsk_new")
    expect(device.identity?.token).toBe("qm_dsk_old")
    expect((await store.load())?.token).toBe("qm_dsk_old")
    await device.disconnect()
  })
})

describe("The first use of a renewed credential", () => {
  const refuse = (client: FakeMqttClient, reasonCode = 0x87): void => {
    client.emit("packetreceive", { cmd: "connack", reasonCode })
  }

  const renewed = async (): Promise<{
    client: FakeMqttClient
    device: Device
    store: CredentialStore
  }> => {
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const store = await seeded(credential)
    const device = newDevice(store)
    device.onError(() => undefined)
    const client = new FakeMqttClient()
    await connectWith(device, client)
    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)
    expect(client.options.password).toBe("qm_dsk_new")
    return { client, device, store }
  }

  it("gets back in with the old credential when the new one is refused", async () => {
    const { client, device, store } = await renewed()
    refuse(client)
    expect(client.options.password).toBe("qm_dsk_old")
    // Until the gateway accepts one, the renewed credential stays stored.
    expect((await store.load())?.token).toBe("qm_dsk_new")

    client.emit("connect", { properties: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect(device.identity?.token).toBe("qm_dsk_old")
    expect((await store.load())?.token).toBe("qm_dsk_old")

    // It renews again within three hours.
    await vi.advanceTimersByTimeAsync(3 * HOUR_MS)
    expect(client.options.password).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("returns to the new credential when the old one is refused too", async () => {
    const { client, device, store } = await renewed()
    refuse(client)
    refuse(client)
    expect(client.options.password).toBe("qm_dsk_new")
    refuse(client)
    expect(client.options.password).toBe("qm_dsk_new")
    client.emit("connect", { properties: {} })
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load())?.token).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("keeps presenting the new credential when the link drops or the plan's limit refuses it", async () => {
    const { client, device } = await renewed()
    client.emit("close")
    refuse(client, 0x97)
    expect(client.options.password).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("forgets the old credential once the new one is accepted", async () => {
    const { client, device } = await renewed()
    client.emit("connect", { properties: {} })
    refuse(client)
    expect(client.options.password).toBe("qm_dsk_new")
    await device.disconnect()
  })

  it("gets in with the old credential on a start whose renewed one is refused", async () => {
    vi.setSystemTime(ISSUED + 25 * DAY_MS)
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const store = await seeded(credential)
    const device = newDevice(store)
    device.onError(() => undefined)
    const [first, second] = [new FakeMqttClient(), new FakeMqttClient()]
    vi.mocked(connect)
      .mockReturnValueOnce(first as unknown as MqttClient)
      .mockReturnValueOnce(second as unknown as MqttClient)
    const pending = device.connect()
    await vi.advanceTimersByTimeAsync(0)
    refuse(first)
    first.emit("error", new Error("Connection refused: Not authorized"))
    await vi.advanceTimersByTimeAsync(0)
    second.emit("connect", { properties: {} })
    await pending

    expect(vi.mocked(connect).mock.calls.map(([options]) => options)).toMatchObject([
      { password: "qm_dsk_new" },
      { password: "qm_dsk_old" }
    ])
    expect((await store.load())?.token).toBe("qm_dsk_old")
    await device.disconnect()
  })
})

describe("Device renewal across a redirect", () => {
  const enrolled = { host: "gw.sg-sin-a.example.com", port: 8883 }
  const home = { host: "gw.de-fra-a.example.com", port: 8884 }

  /** Hold the renewal's response until the test releases it. */
  const heldRenewal = (body: () => Response): { release: () => void } => {
    let release = (): void => undefined
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Promise<Response>((resolve) => {
            release = () => {
              resolve(body())
            }
          })
      )
    )
    return {
      release: () => {
        release()
      }
    }
  }

  const redirect = (client: FakeMqttClient): void => {
    client.emit("packetreceive", {
      cmd: "connack",
      reasonCode: 0x9d,
      properties: { serverReference: `${home.host}:${String(home.port)}` }
    })
  }

  it("keeps a redirect saved during a renewal whose response names no gateway", async () => {
    const held = heldRenewal(() => renewedBody("qm_dsk_new", Date.now()))
    const store = await seeded({ ...credential, broker: enrolled })
    const device = newDevice(store)
    const client = new FakeMqttClient()
    await connectWith(device, client)

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)
    redirect(client)
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load())?.broker).toEqual(home)
    held.release()
    await vi.advanceTimersByTimeAsync(0)

    expect(await store.load()).toMatchObject({ token: "qm_dsk_new", broker: home })
    expect(device.identity?.broker).toEqual(home)
    await device.disconnect()
  })

  it("takes the gateway a renewal's response names over a redirect", async () => {
    const named = { host: "gw.us-nyc-a.example.com", port: 8883 }
    const held = heldRenewal(
      () =>
        new Response(
          JSON.stringify({
            data: {
              secret: "qm_dsk_new",
              credential: { expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() },
              broker: named
            }
          }),
          { status: 201 }
        )
    )
    const store = await seeded({ ...credential, broker: enrolled })
    const device = newDevice(store)
    const client = new FakeMqttClient()
    await connectWith(device, client)

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)
    redirect(client)
    await vi.advanceTimersByTimeAsync(0)
    held.release()
    await vi.advanceTimersByTimeAsync(0)

    expect((await store.load())?.broker).toEqual(named)
    await device.disconnect()
  })

  it("keeps the enrolled gateway when neither a redirect nor the response names one", async () => {
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const store = await seeded({ ...credential, broker: enrolled })
    const device = newDevice(store)
    await connectWith(device, new FakeMqttClient())

    await vi.advanceTimersByTimeAsync(FIRST_RENEWAL_MS)

    expect(await store.load()).toMatchObject({ token: "qm_dsk_new", broker: enrolled })
    await device.disconnect()
  })

  it("keeps the enrolled gateway when a due renewal before connecting names none", async () => {
    vi.setSystemTime(ISSUED + 25 * DAY_MS)
    vi.stubGlobal("fetch", async () => Promise.resolve(renewedBody("qm_dsk_new", Date.now())))
    const store = await seeded({ ...credential, broker: enrolled })
    const device = newDevice(store)
    await connectWith(device, new FakeMqttClient())

    expect(await store.load()).toMatchObject({ token: "qm_dsk_new", broker: enrolled })
    await device.disconnect()
  })
})
