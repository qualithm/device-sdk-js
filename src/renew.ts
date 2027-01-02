/**
 * Development-credential renewal: a credential is replaced well before it
 * expires, through `POST /v1/provision/credentials/renew`, so a device never
 * has to be claimed again while it keeps running.
 */

import "reflect-metadata"

import * as x509 from "@peculiar/x509"

import { zoneEndpoints } from "./claim.js"
import { generateDeviceCsr } from "./csr.js"
import { RenewalError } from "./errors.js"
import type { DeviceCredential } from "./types.js"
import { trimTrailingSlash } from "./url.js"

x509.cryptoProvider.set(crypto)

/** How old a credential gets before it is renewed, in milliseconds: a day. */
export const RENEW_EVERY_MS = 86_400_000
/** The most added to that, and waited after a late start, so a fleet doesn't renew together. */
export const RENEW_SPREAD_MS = 10_800_000
/** The share of a credential's lifetime after which renewing it comes before connecting. */
export const RENEW_BY_FRACTION = 2 / 3

const PROOF_PREFIX = "qualithm-renew-v1"
const EC_KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" }
const EC_SIGN_ALGORITHM = { name: "ECDSA", hash: "SHA-256" }

/** When a credential becomes valid and when it expires. */
export type CredentialLifetime = { start: number; end: number }

/**
 * The lifetime of a credential: the certificate's validity for a certificate,
 * issue to expiry for a token.
 *
 * @returns `undefined` for a credential that never expires, or a certificate
 *   that can't be read
 */
export const credentialLifetime = (
  credential: DeviceCredential
): CredentialLifetime | undefined => {
  if (credential.kind === "cert" && credential.certificatePem !== undefined) {
    try {
      const certificate = new x509.X509Certificate(credential.certificatePem)
      return { start: certificate.notBefore.getTime(), end: certificate.notAfter.getTime() }
    } catch {
      // An unreadable certificate has no lifetime to act on; the gateway judges it.
      return undefined
    }
  }
  if (credential.expiresAt === undefined) {
    return undefined
  }
  return { start: Date.parse(credential.issuedAt), end: Date.parse(credential.expiresAt) }
}

/**
 * When renewing a credential can't wait any longer: once {@link RENEW_BY_FRACTION} of its
 * lifetime has passed. A device that starts later than this renews before it connects.
 *
 * @returns epoch milliseconds, or `undefined` for a credential that never expires
 */
export const renewalDeadline = (credential: DeviceCredential): number | undefined => {
  const lifetime = credentialLifetime(credential)
  return lifetime && lifetime.start + (lifetime.end - lifetime.start) * RENEW_BY_FRACTION
}

/** A credential's own share of {@link RENEW_SPREAD_MS}, the same each time it is asked for. */
const renewalSpread = ({ deviceId, issuedAt }: DeviceCredential): number => {
  let share = 0
  for (const char of deviceId + issuedAt) {
    share = (share * 31 + char.charCodeAt(0)) % (RENEW_SPREAD_MS / 1000)
  }
  return share * 1000
}

/**
 * When to renew a credential: once it is {@link RENEW_EVERY_MS} old, plus its own share of
 * {@link RENEW_SPREAD_MS}, or at its {@link renewalDeadline} when that comes first.
 *
 * @returns epoch milliseconds, or `undefined` for a credential that never expires
 */
export const renewalTime = (credential: DeviceCredential): number | undefined => {
  const lifetime = credentialLifetime(credential)
  const deadline = renewalDeadline(credential)
  if (lifetime === undefined || deadline === undefined) {
    return undefined
  }
  return Math.min(deadline, lifetime.start + RENEW_EVERY_MS + renewalSpread(credential))
}

/** Whether two credentials hold the same secret, whichever gateway they name. */
export const sameSecret = (a: DeviceCredential | null, b: DeviceCredential): boolean =>
  a !== null &&
  a.deviceId === b.deviceId &&
  a.kind === b.kind &&
  a.token === b.token &&
  a.privateKeyPem === b.privateKeyPem &&
  a.certificatePem === b.certificatePem

/** Whether a credential's expiry has passed by this device's clock, which may be wrong. */
export const isExpired = (credential: DeviceCredential, now: number = Date.now()): boolean => {
  const lifetime = credentialLifetime(credential)
  return lifetime !== undefined && lifetime.end <= now
}

/** The credential in a response that replaces one the device holds. */
export type IssuedData = {
  secret?: string
  broker?: unknown
  apiUrl?: unknown
  credential?: { expiresAt?: string | null }
  certificatePem?: string
  caCertificatePem?: string
}

/**
 * The credential a response gives in place of `current`, for the same device and of the same kind.
 *
 * @param current - The credential it replaces
 * @param data - The response's credential
 * @param issuedAt - When the device asked, as ISO-8601
 * @param privateKeyPem - The key a new certificate was asked for
 * @returns the credential to store, or `undefined` when the response carries none
 */
export const issuedCredential = (
  current: DeviceCredential,
  data: IssuedData,
  issuedAt: string,
  privateKeyPem?: string
): DeviceCredential | undefined => {
  const { expiresAt: _expiry, returnSecret: _secret, endedCredential: _ended, ...kept } = current
  const { certificatePem, caCertificatePem, secret } = data
  const expiresAt = data.credential?.expiresAt
  const next = {
    ...kept,
    issuedAt,
    ...(typeof expiresAt === "string" && { expiresAt }),
    ...zoneEndpoints(data, current)
  }
  if (current.kind === "cert") {
    return certificatePem === undefined || privateKeyPem === undefined
      ? undefined
      : {
          ...next,
          privateKeyPem,
          certificatePem,
          ...(caCertificatePem !== undefined && { caCertificatePem })
        }
  }
  return secret === undefined ? undefined : { ...next, token: secret }
}

type RenewEnvelope = { message?: string; data?: IssuedData }

const safeJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json()
  } catch {
    return null
  }
}

const toBase64 = (bytes: ArrayBuffer): string => Buffer.from(bytes).toString("base64")

/** Sign a proof with the certificate credential's current key: raw `r || s`, base64. */
export const signProof = async (privateKeyPem: string, message: string): Promise<string> => {
  const der = x509.PemConverter.decodeFirst(privateKeyPem)
  const key = await crypto.subtle.importKey("pkcs8", der, EC_KEY_ALGORITHM, false, ["sign"])
  const signature = await crypto.subtle.sign(
    EC_SIGN_ALGORITHM,
    key,
    new TextEncoder().encode(message)
  )
  return toBase64(signature)
}

const post = async (
  url: string,
  init: { headers: Record<string, string>; body?: string }
): Promise<IssuedData> => {
  let response: Response
  try {
    response = await fetch(url, { method: "POST", ...init })
  } catch (error) {
    throw new RenewalError(
      "could not reach the provisioning endpoint to renew the credential: check the network connection",
      { cause: error }
    )
  }
  const envelope = (await safeJson(response)) as RenewEnvelope | null
  const data = envelope?.data
  if (!response.ok || data === undefined) {
    const message = envelope?.message ?? `renewal failed with status ${String(response.status)}`
    throw new RenewalError(message, { status: response.status })
  }
  return data
}

/**
 * Exchange a credential for a fresh one with the same lifetime. The old
 * credential stays valid until the fresh one is first used, so a renewal that
 * is interrupted leaves the device working.
 *
 * @param baseUrl - Base URL of the API to renew at. {@link Device} passes the
 *   credential's `apiUrl`, or its `provisioningUrl` when the credential names none. When the
 *   `apiUrl` gives no response or a server error (5xx), `Device` renews once more at
 *   `provisioningUrl`
 * @param credential - The credential in use
 * @param now - The current time, for the certificate proof
 * @throws {@link RenewalError} when the platform can't be reached or refuses
 */
export const renewCredential = async (
  baseUrl: string,
  credential: DeviceCredential,
  now: () => number = Date.now
): Promise<DeviceCredential> => {
  const url = `${trimTrailingSlash(baseUrl)}/v1/provision/credentials/renew`
  const issuedAt = new Date(now()).toISOString()

  if (credential.kind === "cert") {
    if (credential.privateKeyPem === undefined || credential.certificatePem === undefined) {
      throw new RenewalError(
        "stored certificate credential is missing its private key or certificate"
      )
    }
    const next = await generateDeviceCsr(credential.deviceId)
    const signedAt = issuedAt
    const signature = await signProof(
      credential.privateKeyPem,
      `${PROOF_PREFIX}\n${signedAt}\n${next.csrPem}`
    )
    const data = await post(url, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        certificatePem: credential.certificatePem,
        csrPem: next.csrPem,
        signedAt,
        signature
      })
    })
    const renewed = issuedCredential(credential, data, issuedAt, next.privateKeyPem)
    if (renewed === undefined) {
      throw new RenewalError("the renewal response carries no certificate")
    }
    return renewed
  }

  if (credential.token === undefined || credential.token === "") {
    throw new RenewalError("stored token credential is missing its secret")
  }
  const data = await post(url, {
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${btoa(`${credential.deviceId}:${credential.token}`)}`
    }
  })
  const renewed = issuedCredential(credential, data, issuedAt)
  if (renewed === undefined) {
    throw new RenewalError("the renewal response carries no secret")
  }
  return renewed
}
