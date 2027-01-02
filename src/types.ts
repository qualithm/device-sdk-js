/**
 * Public types for the Qualithm Device SDK.
 *
 * @packageDocumentation
 */

import type { CapabilityDeclaration } from "./capability.js"

/** A gateway the device connects to over MQTT/TLS. */
export type BrokerEndpoint = {
  /** Gateway host, e.g. `gw.sg-sin-a.qualithm.com`. */
  host: string
  /** TLS port. */
  port: number
}

/** Which credential mechanism a device authenticates with. */
export type CredentialKind = "token" | "cert"

/**
 * A device credential persisted across restarts.
 *
 * The credential is written to the {@link CredentialStore} after a successful
 * claim so that a power cycle reconnects without re-claiming (claim codes are
 * single-use). For the token path only {@link DeviceCredential.token} is set;
 * for the certificate path the key/cert/chain fields are set instead.
 */
export type DeviceCredential = {
  /** The device's stable ID, used as the MQTT client id. Treat it as an opaque string. */
  deviceId: string
  /** The owning team (tenant boundary). */
  teamId: string
  /** The scope the device belongs to. */
  scopeId: string
  /** Which authentication mechanism this credential uses. */
  kind: CredentialKind
  /** Bearer secret for the token path; presented as the MQTT password. */
  token?: string
  /** PEM-encoded private key for the certificate path. */
  privateKeyPem?: string
  /** PEM-encoded device certificate for the certificate path. */
  certificatePem?: string
  /** PEM-encoded issuing CA chain, so the device can assemble its chain. */
  caCertificatePem?: string
  /** ISO-8601 time the credential was issued/stored. */
  issuedAt: string
  /** ISO-8601 expiry, when the credential is time-bounded. */
  expiresAt?: string
  /**
   * The gateway the platform assigned for the device's zone at claim, certificate enrollment or
   * renewal. Used when no broker host is configured.
   */
  broker?: BrokerEndpoint
  /**
   * The https origin of the device's zone API, which the platform names at claim, certificate
   * enrollment and renewal. Renewals go there. Unset in a credential from an older platform or SDK,
   * which renews at {@link DeviceOptions.provisioningUrl}.
   */
  apiUrl?: string
  /**
   * The secret of this device's request to come back, kept while it waits for a person to let it
   * in. Only the device that sends it gets the new credential.
   */
  returnSecret?: string
  /** The ended credential this one was given in place of, until the gateway accepts this one. */
  endedCredential?: DeviceCredential
}

/**
 * Lifecycle state of a {@link Device} connection.
 *
 * `idle` → `provisioning` (first boot only) → `connecting` → `connected`;
 * a dropped link transitions to `reconnecting` until the next `connected`.
 * `waiting` means the credential has ended, and a person on the team must allow the device to reconnect.
 * `closed` is terminal: after an explicit {@link Device.disconnect}, or once a running device's
 * credential can't reconnect. A `connect()` that fails leaves the device `idle`.
 */
export type ConnectionState =
  | "idle"
  | "provisioning"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "waiting"
  | "closed"

/**
 * Pluggable, restart-safe credential persistence.
 *
 * The default implementation is a crash-safe file store
 * ({@link createFileCredentialStore}); embedded targets can supply their own
 * backend (flash/NVS, secure element, keychain) by implementing this contract.
 */
export type CredentialStore = {
  /** Load the persisted credential, or `null` when none exists yet. */
  load: () => Promise<DeviceCredential | null>
  /** Persist the credential atomically (durable across power loss). */
  save: (credential: DeviceCredential) => Promise<void>
  /** Remove any persisted credential. */
  clear: () => Promise<void>
}

/** MQTT gateway connection settings. */
export type BrokerOptions = {
  /**
   * Gateway host. Leave unset to use the broker the platform returned at enrollment; set it only
   * to override that.
   */
  host?: string
  /** TLS port. Overrides the enrolled broker's port; `8883` when `host` is set without a port. */
  port?: number
  /** PEM CA bundle used to trust the gateway server certificate. */
  ca?: string | string[]
  /** Whether to reject an untrusted server certificate. Defaults to `true`. */
  rejectUnauthorized?: boolean
}

/** Options for constructing a {@link Device}. */
export type DeviceOptions = {
  /**
   * Provisioning API base URL for the device's environment, e.g. `https://api.qualithm.com`. The
   * claim goes here, and so does a renewal while the stored credential names no `apiUrl` or that
   * URL gives no response or a server error (5xx). Once a device has an `apiUrl`, changing this
   * doesn't move it to another environment: claim it again there.
   */
  provisioningUrl: string
  /** MQTT gateway connection settings. The host defaults to the broker returned at enrollment. */
  broker?: BrokerOptions
  /** One-time claim code, used only on first boot when no credential is stored. */
  claimCode?: string
  /** Optional human-friendly device name set at claim time. */
  name?: string
  /** Where the credential is persisted. Defaults to a crash-safe file store. */
  store?: CredentialStore
  /**
   * Capabilities the device declares to the platform, published as a manifest
   * on every connect. Required, with at least one entry: a device that declares
   * nothing sends data no dashboard or automation can use. A missing, empty or invalid list throws a `CapabilityError` from
   * the constructor.
   */
  capabilities: [CapabilityDeclaration, ...CapabilityDeclaration[]]
  /**
   * Reconnect backoff base in milliseconds. Defaults to `1000`. Each
   * consecutive failure doubles the ceiling of a random wait, up to 30 s; a
   * successful connect resets it. `0` disables reconnecting.
   */
  reconnectPeriodMs?: number
  /** Keep-alive interval in seconds. Defaults to `60`. */
  keepaliveSeconds?: number
}
