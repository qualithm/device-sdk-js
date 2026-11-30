/**
 * Claim-code exchange against the Qualithm provisioning endpoint.
 *
 * A device presents its single-use claim code to `POST /v1/provision/claim`; the
 * platform mints a per-device token credential and returns the device identity.
 * The result is shaped into a {@link DeviceCredential} ready for persistence.
 */

import { ClaimError } from "./errors.js"
import type { BrokerEndpoint, CredentialKind, DeviceCredential } from "./types.js"
import { parseApiUrl, trimTrailingSlash } from "./url.js"

/** Body sent to the provisioning endpoint. */
export type ClaimRequest = {
  /** The single-use claim code, as issued: it starts with `qm_clm_`. */
  code: string
  /** Optional human-friendly device name. */
  name?: string
}

type ClaimData = {
  deviceId: string
  scopeId: string
  teamId: string
  secret: string
  broker?: unknown
  apiUrl?: unknown
  credential?: {
    kind?: CredentialKind
    expiresAt?: string | null
  }
}

type ClaimEnvelope = {
  success?: boolean
  message?: string
  data?: ClaimData
}

/**
 * Read the `broker` a provisioning response carries. An older platform omits it, and a malformed
 * value is ignored rather than trusted, so either leaves the device on its configured broker.
 *
 * @param value - The response's `data.broker`
 * @returns The broker, or `undefined` when absent or malformed
 */
export const parseBroker = (value: unknown): BrokerEndpoint | undefined => {
  if (typeof value !== "object" || value === null) {
    return undefined
  }
  const { host, port } = value as { host?: unknown; port?: unknown }
  if (typeof host !== "string" || host === "" || typeof port !== "number") {
    return undefined
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined
  }
  return { host, port }
}

/**
 * The `broker` and `apiUrl` a provisioning response names for the device's zone. Each one the
 * response omits, or names malformed, stays as `current` has it.
 *
 * @param data - The response's `data`
 * @param current - The credential the response replaces, if any
 * @returns The fields to spread into the new credential
 */
export const zoneEndpoints = (
  data: { broker?: unknown; apiUrl?: unknown },
  current?: DeviceCredential
): Pick<DeviceCredential, "broker" | "apiUrl"> => {
  const broker = parseBroker(data.broker) ?? current?.broker
  const apiUrl = parseApiUrl(data.apiUrl) ?? current?.apiUrl
  return {
    ...(broker !== undefined && { broker }),
    ...(apiUrl !== undefined && { apiUrl })
  }
}

const safeJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/**
 * Exchange a claim code for a persistable device credential.
 *
 * @param provisioningUrl - Base URL of the provisioning API.
 * @param request - The claim code and optional device name.
 * @throws {@link ClaimError} when the endpoint is unreachable or rejects the code.
 */
export const claimDevice = async (
  provisioningUrl: string,
  request: ClaimRequest
): Promise<DeviceCredential> => {
  const url = `${trimTrailingSlash(provisioningUrl)}/v1/provision/claim`

  let response: Response
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request)
    })
  } catch (error) {
    throw new ClaimError(
      "could not reach the provisioning endpoint: check the network connection and provisioningUrl",
      { cause: error }
    )
  }

  const envelope = (await safeJson(response)) as ClaimEnvelope | null
  const data = envelope?.data
  if (!response.ok || data === undefined) {
    const message = envelope?.message ?? `claim failed with status ${String(response.status)}`
    throw new ClaimError(message, { status: response.status })
  }

  return {
    deviceId: data.deviceId,
    teamId: data.teamId,
    scopeId: data.scopeId,
    kind: data.credential?.kind ?? "token",
    token: data.secret,
    issuedAt: new Date().toISOString(),
    ...(typeof data.credential?.expiresAt === "string" && { expiresAt: data.credential.expiresAt }),
    ...zoneEndpoints(data)
  }
}
