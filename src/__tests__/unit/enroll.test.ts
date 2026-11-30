import { afterEach, describe, expect, it, vi } from "vitest"

import { enrollDeviceCertificate } from "../../enroll.js"
import { EnrollError } from "../../errors.js"
import type { DeviceCredential } from "../../types.js"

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

describe("enrollDeviceCertificate", () => {
  it("submits a CSR authenticated as Basic deviceId:token and returns a cert credential", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" }
      })
    )

    const credential = await enrollDeviceCertificate("https://api.example.com/", tokenCredential)

    expect(credential.kind).toBe("cert")
    expect(credential.deviceId).toBe(tokenCredential.deviceId)
    expect(credential.certificatePem).toBe("cert-pem")
    expect(credential.caCertificatePem).toBe("ca-pem")
    expect(credential.privateKeyPem).toContain("BEGIN PRIVATE KEY")

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://api.example.com/v1/provision/credentials/cert")
    const headers = init.headers as Record<string, string>
    expect(headers.authorization).toBe(`Basic ${btoa(`${tokenCredential.deviceId}:qm_dsk_secret`)}`)
    const body = JSON.parse(init.body as string) as { csrPem: string }
    expect(body.csrPem).toContain("BEGIN CERTIFICATE REQUEST")
  })

  it("takes the broker from the enrollment response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        data: {
          certificatePem: "cert-pem",
          caCertificatePem: "ca-pem",
          broker: { host: "gw.sg-sin-a.qualithm.com", port: 8883 }
        }
      })
    )

    const credential = await enrollDeviceCertificate("https://api.example.com", {
      ...tokenCredential,
      broker: { host: "gw.old.qualithm.com", port: 8883 }
    })

    expect(credential.broker).toEqual({ host: "gw.sg-sin-a.qualithm.com", port: 8883 })
  })

  it("keeps the claimed broker when the enrollment response has none", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
    )

    const credential = await enrollDeviceCertificate("https://api.example.com", {
      ...tokenCredential,
      broker: { host: "gw.test-sg-sin-a.qualithm.com", port: 8883 }
    })

    expect(credential.broker).toEqual({ host: "gw.test-sg-sin-a.qualithm.com", port: 8883 })
  })

  it("takes the API URL from the enrollment response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        data: {
          certificatePem: "cert-pem",
          caCertificatePem: "ca-pem",
          apiUrl: "https://api.sg-sin-a.qualithm.com"
        }
      })
    )

    const credential = await enrollDeviceCertificate("https://api.example.com", {
      ...tokenCredential,
      apiUrl: "https://api.old.qualithm.com"
    })

    expect(credential.apiUrl).toBe("https://api.sg-sin-a.qualithm.com")
  })

  it("keeps the claimed API URL when the enrollment response has none", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ data: { certificatePem: "cert-pem", caCertificatePem: "ca-pem" } })
    )

    const credential = await enrollDeviceCertificate("https://api.example.com", {
      ...tokenCredential,
      apiUrl: "https://api.test-sg-sin-a.qualithm.com"
    })

    expect(credential.apiUrl).toBe("https://api.test-sg-sin-a.qualithm.com")
  })

  it("throws EnrollError when the credential has no token", async () => {
    const certCredential: DeviceCredential = { ...tokenCredential, kind: "cert", token: undefined }
    await expect(
      enrollDeviceCertificate("https://api.example.com", certCredential)
    ).rejects.toBeInstanceOf(EnrollError)
  })

  it("throws EnrollError on a non-2xx response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ message: "bad csr" }, 400))

    await expect(
      enrollDeviceCertificate("https://api.example.com", tokenCredential)
    ).rejects.toBeInstanceOf(EnrollError)
  })

  it("throws EnrollError with a generic message when the response body isn't JSON", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("not json", { status: 500, headers: { "content-type": "text/plain" } })
    )

    await expect(
      enrollDeviceCertificate("https://api.example.com", tokenCredential)
    ).rejects.toThrow("enrollment failed with status 500")
  })

  it("throws EnrollError when the endpoint is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNREFUSED"))

    await expect(
      enrollDeviceCertificate("https://api.example.com", tokenCredential)
    ).rejects.toBeInstanceOf(EnrollError)
  })
})
