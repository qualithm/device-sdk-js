import { afterEach, describe, expect, it, vi } from "vitest"

import { claimDevice, parseBroker } from "../../claim.js"
import { ClaimError } from "../../errors.js"

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  })

afterEach(() => {
  vi.restoreAllMocks()
})

describe("claimDevice", () => {
  it("maps a successful claim into a token credential", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        data: { deviceId: "d", scopeId: "s", teamId: "t", secret: "qm_dsk_abc" }
      })
    )

    const credential = await claimDevice("https://api.example.com/", { code: "qm_clm_x.y" })

    expect(credential.deviceId).toBe("d")
    expect(credential.kind).toBe("token")
    expect(credential.token).toBe("qm_dsk_abc")
  })

  it("stores the broker the platform returns for the device's zone", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        data: {
          deviceId: "d",
          scopeId: "s",
          teamId: "t",
          secret: "qm_dsk_abc",
          broker: { host: "gw.test-sg-sin-a.qualithm.com", port: 8883 }
        }
      })
    )

    const credential = await claimDevice("https://api.example.com", { code: "qm_clm_x.y" })

    expect(credential.broker).toEqual({ host: "gw.test-sg-sin-a.qualithm.com", port: 8883 })
  })

  it("leaves the broker and API URL unset when an older platform omits them", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ data: { deviceId: "d", scopeId: "s", teamId: "t", secret: "qm_dsk_abc" } })
    )

    const credential = await claimDevice("https://api.example.com", { code: "qm_clm_x.y" })

    expect(credential).not.toHaveProperty("broker")
    expect(credential).not.toHaveProperty("apiUrl")
  })

  it("stores the API URL the platform returns for the device's zone", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        data: {
          deviceId: "d",
          scopeId: "s",
          teamId: "t",
          secret: "qm_dsk_abc",
          apiUrl: "https://api.test-sg-sin-a.qualithm.com/"
        }
      })
    )

    const credential = await claimDevice("https://api.test.qualithm.com", { code: "qm_clm_x.y" })

    expect(credential.apiUrl).toBe("https://api.test-sg-sin-a.qualithm.com")
  })

  it("ignores an API URL that isn't an https origin", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        data: {
          deviceId: "d",
          scopeId: "s",
          teamId: "t",
          secret: "qm_dsk_abc",
          apiUrl: "http://localhost:3000"
        }
      })
    )

    const credential = await claimDevice("http://localhost:3000", { code: "qm_clm_x.y" })

    expect(credential).not.toHaveProperty("apiUrl")
  })

  it("throws ClaimError on a non-2xx response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ message: "nope" }, 401))

    await expect(claimDevice("https://api.example.com", { code: "bad" })).rejects.toBeInstanceOf(
      ClaimError
    )
  })

  it("throws ClaimError when the endpoint is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"))

    await expect(claimDevice("https://api.example.com", { code: "x" })).rejects.toBeInstanceOf(
      ClaimError
    )
  })
})

describe("parseBroker", () => {
  it("accepts a host and port", () => {
    expect(parseBroker({ host: "gw.example.com", port: 8883 })).toEqual({
      host: "gw.example.com",
      port: 8883
    })
  })

  it("ignores a missing or malformed broker", () => {
    for (const value of [
      undefined,
      null,
      "gw.example.com",
      { host: "", port: 8883 },
      { host: "gw.example.com" },
      { host: "gw.example.com", port: "8883" },
      { host: "gw.example.com", port: 0 },
      { host: "gw.example.com", port: 65536 },
      { host: "gw.example.com", port: 88.5 }
    ]) {
      expect(parseBroker(value)).toBeUndefined()
    }
  })
})
