/**
 * Asking to come back with a credential that has ended, through `POST /v1/provision/return`. Asking
 * gives no access: a person on the device's team lets it back in, and the answer then carries a new
 * credential.
 */

import { generateDeviceCsr } from "./csr.js"
import { ReturnError } from "./errors.js"
import { issuedCredential, type IssuedData, signProof } from "./renew.js"
import type { DeviceCredential } from "./types.js"
import { trimTrailingSlash } from "./url.js"

const PROOF_PREFIX = "qualithm-return-v1"
/** The wait before asking again when the answer names none, in seconds. */
const DEFAULT_ASK_AGAIN_S = 60

/** The platform's answer to a device that asks to come back. */
export type ReturnAnswer =
  | {
      status: "waiting"
      /** A new request's secret, given only once. */
      secret?: string
      askAgainMs: number
    }
  | { status: "approved"; credential: DeviceCredential }

type ReturnEnvelope = {
  message?: string
  data?: { status?: string; secret?: string; askAgainSeconds?: number; issued?: IssuedData }
}

/** The body, and the headers, that prove which credential the device holds. */
const proofOf = async (
  credential: DeviceCredential
): Promise<{
  headers: Record<string, string>
  body: Record<string, string>
  privateKeyPem?: string
}> => {
  const headers = { "content-type": "application/json" }
  const secret = credential.returnSecret
  const sent: Record<string, string> = secret === undefined ? {} : { secret }
  if (credential.kind === "cert") {
    const { certificatePem } = credential
    if (credential.privateKeyPem === undefined || certificatePem === undefined) {
      throw new ReturnError(
        "stored certificate credential is missing its private key or certificate"
      )
    }
    const { csrPem, privateKeyPem } = await generateDeviceCsr(credential.deviceId)
    const signedAt = new Date().toISOString()
    const signature = await signProof(
      credential.privateKeyPem,
      `${PROOF_PREFIX}\n${signedAt}\n${csrPem}`
    )
    return {
      headers,
      body: { ...sent, certificatePem, csrPem, signedAt, signature },
      privateKeyPem
    }
  }
  if (credential.token === undefined || credential.token === "") {
    throw new ReturnError("stored token credential is missing its secret")
  }
  const basic = btoa(`${credential.deviceId}:${credential.token}`)
  return { headers: { ...headers, authorization: `Basic ${basic}` }, body: sent }
}

/**
 * Ask to come back with a credential that expired or was replaced.
 *
 * @param baseUrl - Base URL of the API to ask
 * @param credential - The ended credential, with the secret of the request it made, if any
 * @returns Whether the device still waits, or the credential it was given
 * @throws {@link ReturnError} when the platform can't be reached or refuses. Status `401` means the
 *   credential can never come back, and `409` that it still works or can't come back for now
 */
export const askToReturn = async (
  baseUrl: string,
  credential: DeviceCredential
): Promise<ReturnAnswer> => {
  const { headers, body, privateKeyPem } = await proofOf(credential)
  let response: Response
  try {
    response = await fetch(`${trimTrailingSlash(baseUrl)}/v1/provision/return`, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    })
  } catch (error) {
    throw new ReturnError(
      "could not reach the provisioning endpoint to ask to reconnect: check the network connection",
      { cause: error }
    )
  }
  const envelope = (await response.json().catch(() => null)) as ReturnEnvelope | null
  const data = envelope?.data
  const { status } = response
  if (!response.ok || data === undefined) {
    throw new ReturnError(
      envelope?.message ?? `asking to reconnect failed with status ${String(status)}`,
      { status }
    )
  }
  if (data.status === "approved") {
    const next = issuedCredential(
      credential,
      data.issued ?? {},
      new Date().toISOString(),
      privateKeyPem
    )
    if (next === undefined) {
      throw new ReturnError("the answer carries no new credential", { status })
    }
    return { status: "approved", credential: next }
  }
  return {
    status: "waiting",
    ...(typeof data.secret === "string" && { secret: data.secret }),
    askAgainMs: (data.askAgainSeconds ?? DEFAULT_ASK_AGAIN_S) * 1000
  }
}
