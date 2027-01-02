/**
 * The {@link Device} handle: a restart-safe state machine that claims once,
 * persists its credential, and maintains an auto-reconnecting MQTT-over-TLS
 * session to the Qualithm gateway.
 *
 * On first boot it exchanges a claim code and stores the resulting credential;
 * on every subsequent boot it loads the stored credential and skips claiming
 * (claim codes are single-use). The underlying MQTT client reconnects; the
 * device grows its delay exponentially with jitter (`backoff.ts`).
 */

import {
  connect,
  type IClientOptions,
  type IClientPublishOptions,
  type IClientSubscribeOptions,
  type IPublishPacket,
  type MqttClient
} from "mqtt"

import { reconnectDelay } from "./backoff.js"
import {
  buildManifest,
  type CapabilityDeclaration,
  decodeCommandPayload,
  isValidCapabilityKey,
  validateCommandValue
} from "./capability.js"
import { claimDevice } from "./claim.js"
import {
  CapabilityError,
  ConnectionError,
  CredentialError,
  PayloadTooLargeError,
  PlanLimitError,
  RenewalError,
  TopicError
} from "./errors.js"
import { ProvisioningServer, type ProvisioningServerOptions } from "./provision-server.js"
import {
  assertNotExpired,
  RENEW_SPREAD_MS,
  renewalDeadline,
  renewalTime,
  renewCredential,
  sameSecret
} from "./renew.js"
import { createFileCredentialStore } from "./store.js"
import type {
  BrokerEndpoint,
  BrokerOptions,
  ConnectionState,
  CredentialStore,
  DeviceCredential,
  DeviceOptions
} from "./types.js"
import { atApiUrl } from "./url.js"

const DEFAULT_PORT = 8883
const DEFAULT_RECONNECT_MS = 1000
const DEFAULT_KEEPALIVE_S = 60
const DEFAULT_STORE_PATH = ".qualithm/credential.json"
const MQTT_PROTOCOL_VERSION = 5
const COMMAND_TOPIC_PREFIX = "command/"
const COMMAND_TOPIC_FILTER = "command/#"
const MANIFEST_TOPIC = "capabilities"
const TELEMETRY_TOPIC = "telemetry"
/** Publishes of one message, including the first, before a failed PUBACK is final. */
const PUBLISH_ATTEMPTS = 5
/** The ceiling of the first wait before re-publishing, in milliseconds. */
const PUBLISH_RETRY_BASE_MS = 500
/** The largest wait before re-publishing, in milliseconds. */
const PUBLISH_RETRY_CAP_MS = 10_000
/** The ceiling of the first wait before retrying a failed renewal, in milliseconds. */
const RENEW_RETRY_BASE_MS = 60_000
/** The largest wait before retrying a failed renewal, in milliseconds. */
const RENEW_RETRY_CAP_MS = 3_600_000
/** The CONNACK reasons that can mean the credential is wrong: a bad password, or not authorized. */
const CREDENTIAL_REASON_CODES = new Set<unknown>([0x86, 0x87])
/**
 * The longest a renewal timer runs before it looks at the clock again. Timers stand still while a
 * computer sleeps, so one armed for a day would fire long after the renewal was due.
 */
const RENEW_CHECK_MS = 3_600_000
/** How long to wait after the platform says a credential can't be renewed, in case that changes. */
const RENEW_REFUSED_MS = 86_400_000
/** User property naming one message across its re-publishes, for gateway dedup. */
const MSG_ID_PROPERTY = "msg-id"
/** The user property that names a command. */
const COMMAND_ID_PROPERTY = "command-id"
/** Command ids kept to drop a repeat: more than the platform has in retry for one device. */
const COMMANDS_KEPT = 16

/**
 * Refuse a topic the gateway doesn't accept a publish on: anything but
 * `telemetry`, `capabilities` or a `command/<key>` response.
 *
 * @throws {@link TopicError} for any other topic
 */
export const assertContractTopic = (topic: string): void => {
  if (topic === TELEMETRY_TOPIC || topic === MANIFEST_TOPIC) {
    return
  }
  if (
    topic.startsWith(COMMAND_TOPIC_PREFIX) &&
    isValidCapabilityKey(topic.slice(COMMAND_TOPIC_PREFIX.length))
  ) {
    return
  }
  throw new TopicError(
    `the gateway accepts no publish on ${topic}: publish readings to telemetry, or a command response to command/<key>`
  )
}

/** True when `error` is a PUBACK whose reason code says the gateway did not take the message. */
const isFailedPuback = (error: Error): boolean =>
  "code" in error && typeof error.code === "number" && error.code >= 0x80

/** Publish options carrying a `msg-id` user property, keeping one the caller set. */
const withMsgId = (options: IClientPublishOptions): IClientPublishOptions => {
  const userProperties = options.properties?.userProperties ?? {}
  if (MSG_ID_PROPERTY in userProperties) {
    return options
  }
  return {
    ...options,
    properties: {
      ...options.properties,
      userProperties: { ...userProperties, [MSG_ID_PROPERTY]: crypto.randomUUID() }
    }
  }
}

/** `credential` without the other credential of its last renewal. */
const alone = ({ previous: _previous, ...credential }: DeviceCredential): DeviceCredential =>
  credential

/**
 * `credential` with the two credentials of its last renewal swapped, so the other is presented
 * next, or undefined when there is no other, or it has expired.
 */
const swapped = (credential: DeviceCredential): DeviceCredential | undefined => {
  const { previous, broker } = credential
  const end = previous && credentialLifetime(previous)?.end
  if (previous === undefined || (end !== undefined && end <= Date.now())) {
    return undefined
  }
  return {
    ...alone(previous),
    ...(broker !== undefined && { broker }),
    previous: alone(credential)
  }
}

/** Listener notified on every connection-state transition. */
export type StateListener = (state: ConnectionState) => void
/** Listener notified for each inbound application message. */
export type MessageListener = (topic: string, payload: Uint8Array) => void
/** Listener notified for transport-level errors. */
export type ErrorListener = (error: Error) => void
/**
 * Handler for commands addressed to one capability key. A settable
 * capability's handler receives the decoded value; a `trigger` capability's
 * handler is invoked with `undefined`.
 */
export type CommandHandler<V = unknown> = (value: V) => void

const toMessage = (payload: string | Uint8Array): string | Buffer =>
  typeof payload === "string" ? payload : Buffer.from(payload)

const asError = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value))

/** The CONNACK reason code for a connection refused by the plan's connected-device limit. */
const PLAN_LIMIT_REASON_CODE = 0x97

/** The message when a `0x97` CONNACK carries no reason string. */
const PLAN_LIMIT_DEFAULT_MESSAGE =
  "the gateway refused the connection: the team is at its plan's connected-device limit"

/** The least wait before reconnecting after a plan-limit refusal, so slots can free. */
export const PLAN_LIMIT_RETRY_MS = 60_000

/** CONNACK reason codes that name another gateway: `0x9C` Use another server, `0x9D` Server moved. */
const REDIRECT_REASON_CODES: ReadonlySet<number> = new Set([0x9c, 0x9d])

/** How many redirects one `connect()` follows before it gives up. */
const MAX_REDIRECTS = 3

/**
 * Read the first gateway a CONNACK Server Reference names. The property is a space-separated list
 * of `host[:port]` references, with an IPv6 host in brackets.
 *
 * @param reference - The CONNACK's Server Reference
 * @param port - The port to use when the reference names none
 * @returns The gateway, or undefined when the reference names none
 */
export const parseServerReference = (
  reference: string,
  port: number
): BrokerEndpoint | undefined => {
  const first = reference.trim().split(/\s+/)[0] ?? ""
  const match = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(first)
  if (match === null) {
    return undefined
  }
  const host = (match.at(1) ?? "").replace(/^\[|\]$/g, "")
  const portText = match.at(2)
  const named = portText === undefined ? port : Number(portText)
  if (host === "" || named < 1 || named > 65535) {
    return undefined
  }
  return { host, port: named }
}

/** The message of a CONNACK refused by the plan's connected-device limit, if this is one. */
const planLimitMessage = (packet: unknown): string | undefined => {
  if (typeof packet !== "object" || packet === null) {
    return undefined
  }
  const { cmd, reasonCode, properties } = packet as {
    cmd?: unknown
    reasonCode?: unknown
    properties?: { reasonString?: unknown }
  }
  if (cmd !== "connack" || reasonCode !== PLAN_LIMIT_REASON_CODE) {
    return undefined
  }
  const reason = properties?.reasonString
  return typeof reason === "string" && reason !== "" ? reason : PLAN_LIMIT_DEFAULT_MESSAGE
}

/** Whether this is a CONNACK that refuses the device, perhaps for its credential. */
const isCredentialRefusal = (packet: unknown): boolean => {
  const { cmd, reasonCode } = (packet ?? {}) as { cmd?: unknown; reasonCode?: unknown }
  return cmd === "connack" && CREDENTIAL_REASON_CODES.has(reasonCode)
}

/**
 * How long to wait before renewing `credential`, due at `due`. One already overdue, as after an
 * outage, waits a random share of {@link RENEW_SPREAD_MS}, but never past its deadline.
 */
const renewalWait = (credential: DeviceCredential, due: number): number => {
  const now = Date.now()
  const left = (renewalDeadline(credential) ?? due) - now
  return due > now ? due - now : Math.min(left, Math.random() * RENEW_SPREAD_MS)
}

/** The gateway a refusing CONNACK sends the device to, if it names one. */
const redirectTarget = (packet: unknown, port: number): BrokerEndpoint | undefined => {
  if (typeof packet !== "object" || packet === null) {
    return undefined
  }
  const { cmd, reasonCode, properties } = packet as {
    cmd?: unknown
    reasonCode?: unknown
    properties?: { serverReference?: unknown }
  }
  if (cmd !== "connack" || typeof reasonCode !== "number") {
    return undefined
  }
  const reference = properties?.serverReference
  if (!REDIRECT_REASON_CODES.has(reasonCode) || typeof reference !== "string") {
    return undefined
  }
  return parseServerReference(reference, port)
}

/**
 * Choose the gateway to connect to. A configured host wins; otherwise the device uses the broker
 * the platform returned at enrollment, so it needs no hardcoded host. A configured port overrides
 * either source's port.
 *
 * @param configured - The `broker` passed to the {@link Device}
 * @param credential - The stored credential, carrying the enrolled broker
 * @throws {@link ConnectionError} when neither names a host
 */
export const resolveBroker = (
  configured: BrokerOptions | undefined,
  credential: DeviceCredential
): BrokerEndpoint => {
  if (configured?.host !== undefined && configured.host !== "") {
    return { host: configured.host, port: configured.port ?? DEFAULT_PORT }
  }
  if (credential.broker !== undefined) {
    return { host: credential.broker.host, port: configured?.port ?? credential.broker.port }
  }
  throw new ConnectionError(
    "no broker host is configured and the stored credential names none: set broker.host"
  )
}

/**
 * A connected Qualithm device.
 *
 * @example
 * ```ts
 * const device = new Device({
 *   provisioningUrl: "https://api.qualithm.com",
 *   claimCode: process.env.QUALITHM_CLAIM_CODE
 * })
 * await device.connect()
 * await device.publish(
 *   "telemetry",
 *   JSON.stringify({ ts: Date.now(), metrics: { temperature: 21.4 } })
 * )
 * ```
 */
export class Device {
  private readonly options: DeviceOptions
  private readonly store: CredentialStore
  private readonly stateListeners = new Set<StateListener>()
  private readonly messageListeners = new Set<MessageListener>()
  private readonly errorListeners = new Set<ErrorListener>()
  private readonly commandHandlers = new Map<string, CommandHandler>()
  /** The ids of the last commands received, oldest first, kept across reconnects. */
  private readonly receivedCommands = new Set<string>()
  private declaredCapabilities = new Map<string, CapabilityDeclaration>()
  private manifestJson: string | null = null
  private commandSubscribed = false
  private hasConnectedOnce = false
  private client: MqttClient | null = null
  /** The credential to present next, with the other one of its last renewal until one is accepted. */
  private credential: DeviceCredential | null = null
  /** The credential the connection in progress, or the open one, was made with. */
  private presented: DeviceCredential | null = null
  /** The last write to the store, so writes land in the order they were made. */
  private writes: Promise<unknown> = Promise.resolve()
  /** Whether a gateway has redirected this device since it started. */
  private redirected = false
  /** The save of the gateway the last redirect named, while one is pending. */
  private redirectSave: Promise<void> | null = null
  /** The message of a plan-limit refusal, until its connection closes or a connect succeeds. */
  private planLimitRefusal: string | undefined = undefined
  /** Whether the last refusal was the plan's limit, so the next reconnect waits longer. */
  private planLimited = false
  private state: ConnectionState = "idle"
  /**
   * The event payload ceiling the gateway advertised in CONNACK
   * (`maximumPacketSize`, qualithm/pm#126). `null` until the first successful
   * connect; the publish guard only fires once the gateway has told us the
   * limit, so an unadvertised connection is never blocked client-side.
   */
  private maxEventBytes: number | null = null
  private renewTimer: ReturnType<typeof setTimeout> | null = null
  private renewFailures = 0
  /** When to renew, in epoch milliseconds, and the longest that may be away. */
  private renewAt = 0
  private renewWait = 0
  private renewing = false

  constructor(options: DeviceOptions) {
    this.options = options
    this.store = options.store ?? createFileCredentialStore(DEFAULT_STORE_PATH)
    // The type requires a non-empty list; JavaScript callers get the same rule at runtime.
    const declared = options.capabilities as CapabilityDeclaration[] | undefined
    if (declared === undefined || declared.length === 0) {
      throw new CapabilityError("no capabilities declared: declare at least one in capabilities")
    }
    this.setCapabilities(declared)
  }

  /** The current connection state. */
  get connectionState(): ConnectionState {
    return this.state
  }

  /** The active device credential once provisioned, otherwise `null`. */
  get identity(): DeviceCredential | null {
    return this.credential && alone(this.credential)
  }

  /** Subscribe to connection-state transitions. Returns an unsubscribe function. */
  onState(listener: StateListener): () => void {
    this.stateListeners.add(listener)
    return () => this.stateListeners.delete(listener)
  }

  /** Subscribe to inbound messages. Returns an unsubscribe function. */
  onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener)
    return () => this.messageListeners.delete(listener)
  }

  /** Subscribe to transport errors. Returns an unsubscribe function. */
  onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener)
    return () => this.errorListeners.delete(listener)
  }

  /**
   * Register a handler for commands addressed to one capability key.
   *
   * The SDK subscribes `command/#` once and dispatches by key, decoding the
   * payload first: a settable capability's handler receives the decoded value;
   * a `trigger` capability's handler is invoked with no value.
   * A malformed payload or a throwing handler is reported through `onError`
   * without interrupting dispatch. Returns an unregister function.
   */
  onCommand<V>(key: string, handler: CommandHandler<V>): () => void {
    if (!isValidCapabilityKey(key)) {
      throw new CapabilityError(
        `capability key ${key} is not valid: use 1 to 64 letters, digits, "_" or "-", starting with a letter or digit`
      )
    }
    if (this.declaredCapabilities.get(key)?.type === "sensor") {
      throw new CapabilityError(`capability ${key} is a read-only sensor and takes no commands`)
    }
    this.commandHandlers.set(key, handler as CommandHandler)
    void this.ensureCommandSubscription().catch((error: unknown) => {
      this.emitError(asError(error))
    })
    return () => {
      this.commandHandlers.delete(key)
    }
  }

  /**
   * Declare (or re-declare) the device's capability set. The manifest is
   * validated locally, published on the current session, and re-published on
   * every subsequent connect. Throws a `CapabilityError` on an invalid
   * declaration.
   */
  async declareCapabilities(declarations: CapabilityDeclaration[]): Promise<void> {
    this.setCapabilities(declarations)
    await this.publishManifest()
  }

  /**
   * Start soft-AP provisioning mode: serve the claim exchange on the device's
   * setup network until the companion app claims the device.
   *
   * Only available before a gateway session exists — never alongside one. A
   * successful claim persists the credential, stops the server and the setup
   * access point, and invokes `onProvisioned`; `connect()` then proceeds with
   * the stored credential. While the server is serving, the device's state is
   * `provisioning`.
   *
   * @throws {@link ConnectionError} when a gateway session is active or the
   * device is closed.
   * @throws {@link ProvisioningError} when the device is already provisioned
   * or the server fails to start.
   */
  async startProvisioning(
    options?: Omit<ProvisioningServerOptions, "provisioningUrl" | "store">
  ): Promise<ProvisioningServer> {
    if (this.state !== "idle" && this.state !== "provisioning") {
      throw new ConnectionError(
        "cannot start provisioning while a gateway session is active: call disconnect() first"
      )
    }
    const server = new ProvisioningServer({
      ...options,
      provisioningUrl: this.options.provisioningUrl,
      store: this.store,
      deviceName: options?.deviceName ?? this.options.name,
      onProvisioned: async (credential) => {
        this.credential = credential
        await options?.onProvisioned?.(credential)
      }
    })
    this.setState("provisioning")
    try {
      await server.start()
    } catch (error) {
      this.setState("idle")
      throw error
    }
    return server
  }

  /**
   * Provision (claim once, or load the stored credential) and open the
   * auto-reconnecting MQTT-over-TLS session. Resolves once connected.
   */
  async connect(): Promise<void> {
    const stored = await this.provision()
    assertNotExpired(stored)
    this.credential = stored
    // With time left, connecting comes first: after an outage, a fleet would renew all at once.
    const deadline = renewalDeadline(stored)
    if (deadline !== undefined && deadline <= Date.now()) {
      await this.renew(stored)
    }
    await this.openConnection()
    this.scheduleRenewal()
  }

  /**
   * Publish a payload to a (device-relative) topic: `telemetry` for
   * readings, or `command/<key>` for a command response. The gateway accepts
   * no other topic.
   *
   * A QoS 1 publish carries a `msg-id` user property. When the gateway answers
   * it with a failed PUBACK (reason code 0x80 or above), it is published again
   * with the same `msg-id`, after a capped, jittered backoff, so the gateway
   * stores it once.
   *
   * @throws {@link TopicError} for a topic the gateway doesn't accept.
   * @throws {@link PayloadTooLargeError} when the payload exceeds the ceiling
   * the gateway advertised in CONNACK (qualithm/pm#126) — caught before the bytes
   * go on the wire, so the device is told rather than silently dropped.
   * @throws the last failed PUBACK's error once every attempt has failed.
   */
  async publish(
    topic: string,
    payload: string | Uint8Array,
    options?: IClientPublishOptions
  ): Promise<void> {
    assertContractTopic(topic)
    const client = this.requireClient()
    const message = toMessage(payload)
    const max = this.maxEventBytes
    if (max !== null && message.length > max) {
      throw new PayloadTooLargeError(
        `event payload of ${String(message.length)} bytes exceeds the gateway's ${String(max)}-byte limit`,
        { maxBytes: max, actualBytes: message.length }
      )
    }
    const opts = options?.qos === 1 ? withMsgId(options) : (options ?? {})
    for (let attempt = 1; ; attempt++) {
      try {
        await this.publishOnce(attempt === 1 ? client : this.requireClient(), topic, message, opts)
        return
      } catch (error) {
        if (!(error instanceof Error) || !isFailedPuback(error) || attempt >= PUBLISH_ATTEMPTS) {
          throw error
        }
        await new Promise((resolve) =>
          setTimeout(resolve, reconnectDelay(attempt, PUBLISH_RETRY_BASE_MS, PUBLISH_RETRY_CAP_MS))
        )
      }
    }
  }

  private async publishOnce(
    client: MqttClient,
    topic: string,
    message: string | Buffer,
    options: IClientPublishOptions
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      client.publish(topic, message, options, (error) => {
        if (error) {
          reject(error)
          return
        }
        resolve()
      })
    })
  }

  /** Subscribe to one or more (device-relative) topic filters. */
  async subscribe(topic: string | string[], options?: IClientSubscribeOptions): Promise<void> {
    const client = this.requireClient()
    await new Promise<void>((resolve, reject) => {
      client.subscribe(topic, options ?? { qos: 0 }, (error) => {
        if (error) {
          reject(error)
          return
        }
        resolve()
      })
    })
  }

  /** Gracefully close the session. The state becomes `closed` (terminal). */
  async disconnect(): Promise<void> {
    this.setState("closed")
    this.clearRenewal()
    const { client } = this
    if (client === null) {
      return
    }
    await new Promise<void>((resolve) => {
      client.end(false, {}, () => {
        resolve()
      })
    })
    this.client = null
    this.commandSubscribed = false
    this.hasConnectedOnce = false
  }

  /** Load the stored credential, or claim once and persist it. */
  private async provision(): Promise<DeviceCredential> {
    const existing = await this.store.load()
    if (existing !== null) {
      return existing
    }

    const { claimCode } = this.options
    if (claimCode === undefined || claimCode === "") {
      throw new CredentialError(
        "no stored credential and no claim code: set claimCode to claim the device"
      )
    }

    this.setState("provisioning")
    const claimed = await claimDevice(this.options.provisioningUrl, {
      code: claimCode,
      ...(this.options.name !== undefined && { name: this.options.name })
    })
    await this.store.save(claimed)
    return claimed
  }

  /**
   * Renew `credential` at its zone's API URL, store the new one and read it back, then switch
   * to it. The old one stays in use, and stored, until the new one is saved, and is stored with it
   * until the gateway accepts one of them, in case the new one is refused.
   *
   * A renewed credential that hasn't been accepted yet can be refused here too: the other one is
   * tried next. A failure is reported through `onError` and retried later. No response
   * or a server error (5xx) from the API URL is reported too, once
   * `provisioningUrl` has renewed it and the new credential is saved.
   *
   * @returns the error when renewal failed
   */
  private async renew(credential: DeviceCredential, other = true): Promise<Error | undefined> {
    let fallback: Error | undefined
    // Renew without the gateway, so a renewal that names none keeps the one current when it
    // finishes: a redirect may have saved a new one while the request was out.
    const { broker: _enrolled, ...unrouted } = alone(credential)
    try {
      const fresh = await atApiUrl(
        this.options.provisioningUrl,
        credential,
        async (baseUrl) => renewCredential(baseUrl, unrouted),
        (missed) => {
          fallback = missed
        }
      )
      await this.write(async () => this.keepRenewed(fresh, credential))
    } catch (error) {
      if (other && RenewalError.isError(error) && error.status === 401 && this.presentOther()) {
        return this.renew(this.credential ?? credential, false)
      }
      this.renewFailures += 1
      const failure = asError(error)
      this.emitError(failure)
      return failure
    }
    this.renewFailures = 0
    if (fallback !== undefined) {
      this.emitError(fallback)
    }
    return undefined
  }

  /**
   * Store a renewed credential and read it back, so one the store lost or damaged is never used,
   * then present it at the next connection.
   *
   * @throws {@link RenewalError} when it doesn't read back; the one in use is stored again
   */
  private async keepRenewed(fresh: DeviceCredential, replaced: DeviceCredential): Promise<void> {
    const broker = fresh.broker ?? this.credential?.broker ?? replaced.broker
    const renewed = {
      ...fresh,
      ...(broker !== undefined && { broker }),
      previous: alone(replaced)
    }
    await this.store.save(renewed)
    let cause: unknown
    try {
      if (sameSecret(await this.store.load(), renewed)) {
        this.present(renewed)
        return
      }
    } catch (error) {
      cause = error
    }
    await this.store.save(this.credential ?? replaced)
    throw new RenewalError(
      "the store did not keep the renewed credential: the device stays on the one it has",
      { cause }
    )
  }

  /** Run one write to the store after those before it, so an older one never lands last. */
  private async write(task: () => Promise<void>): Promise<void> {
    const done = this.writes.then(task)
    this.writes = done.catch(() => undefined)
    return done
  }

  /** Store the credential as it is when this write's turn comes. A failure goes to `onError`. */
  private async storeCredential(): Promise<void> {
    await this.write(async () => {
      if (this.credential !== null) {
        await this.store.save(this.credential)
      }
    }).catch((error: unknown) => {
      this.emitError(asError(error))
    })
  }

  /** Present `credential` at the next connection. */
  private present(credential: DeviceCredential): void {
    this.credential = credential
    if (this.client !== null) {
      Object.assign(this.client.options, this.credentialOptions(credential))
    }
  }

  /**
   * After a refusal, present the other credential of the last renewal next. Refusals take turns
   * between the two for as long as neither is accepted: the gateway may have ended either, and can
   * refuse a device for other reasons, so a refusal alone never discards one.
   *
   * @returns whether there is another to present
   */
  private presentOther(): boolean {
    const next = this.credential && swapped(this.credential)
    if (!next) {
      return false
    }
    this.present(next)
    return true
  }

  /**
   * The gateway accepted the credential this connection was made with: it is the one to keep, and
   * the other one of its renewal is forgotten. Going back to the replaced one means renewing again.
   */
  private accepted(): void {
    const { credential, presented } = this
    if (credential?.previous === undefined || !sameSecret(presented, credential)) {
      // Nothing to settle, or a renewal finished while this connection was being made.
      return
    }
    this.credential = alone(credential)
    void this.storeCredential()
    this.scheduleRenewal()
  }

  /** Set when to renew the current credential next, or to retry after a failure. */
  private scheduleRenewal(lastError?: Error): void {
    this.clearRenewal()
    const { credential } = this
    if (credential === null || this.state === "closed") {
      return
    }
    const due = renewalTime(credential)
    if (due === undefined) {
      return
    }
    if (RenewalError.isError(lastError) && !lastError.retryable) {
      this.renewWait = RENEW_REFUSED_MS
    } else if (this.renewFailures > 0) {
      this.renewWait = reconnectDelay(this.renewFailures, RENEW_RETRY_BASE_MS, RENEW_RETRY_CAP_MS)
    } else {
      this.renewWait = Math.max(0, renewalWait(credential, due))
    }
    this.renewAt = Date.now() + this.renewWait
    this.armRenewal()
  }

  /** Arm the timer that looks at the clock, at the renewal or an hour from now. */
  private armRenewal(): void {
    this.clearRenewal()
    const now = Date.now()
    // A clock set back would otherwise put the renewal off by as much.
    this.renewAt = Math.min(this.renewAt, now + this.renewWait)
    const timer = setTimeout(
      () => {
        void this.onRenewalTimer()
      },
      Math.min(RENEW_CHECK_MS, Math.max(0, this.renewAt - now))
    )
    // A pending renewal never keeps the process alive.
    if (typeof timer === "object" && "unref" in timer) {
      timer.unref()
    }
    this.renewTimer = timer
  }

  private async onRenewalTimer(): Promise<void> {
    this.renewTimer = null
    const { credential } = this
    if (credential === null || this.state === "closed" || this.renewing) {
      return
    }
    if (Date.now() < this.renewAt && !this.renewOverdue()) {
      this.armRenewal()
      return
    }
    this.renewing = true
    const error = await this.renew(credential)
    this.renewing = false
    this.scheduleRenewal(error)
  }

  /** Whether renewing can't wait for its turn: past the deadline, with no failed attempt to space out. */
  private renewOverdue(): boolean {
    const deadline = this.credential && renewalDeadline(this.credential)
    return typeof deadline === "number" && deadline <= Date.now() && this.renewFailures === 0
  }

  private clearRenewal(): void {
    if (this.renewTimer !== null) {
      clearTimeout(this.renewTimer)
      this.renewTimer = null
    }
  }

  /**
   * Open a connection with the current credential.
   *
   * @param redirects - how many redirects this `connect()` has followed
   * @param other - whether the other credential of the last renewal may still be tried
   */
  private async openConnection(redirects = 0, other = true): Promise<void> {
    const { credential } = this
    if (credential === null) {
      throw new CredentialError("no credential to connect with")
    }
    this.setState("connecting")
    const client = connect(this.buildClientOptions(credential))
    this.client = client
    this.presented = credential
    this.bindClientEvents(client)
    try {
      await this.waitForConnect(client)
    } catch (error) {
      // A failed first connect must not leave mqtt.js reconnecting in the
      // background, which keeps the process alive. Reconnects after an
      // established session are handled by the client and never reach here.
      this.client = null
      this.setState("idle")
      client.end(true)
      if (other && !sameSecret(this.credential, credential)) {
        // Refused with one credential of the last renewal: once more with the other.
        await this.openConnection(redirects, false)
        return
      }
      const saved = this.redirectSave
      if (saved !== null && redirects < MAX_REDIRECTS) {
        this.redirectSave = null
        await saved
        await this.openConnection(redirects + 1, other)
        return
      }
      this.redirectSave = null
      throw error
    }
    await this.publishManifest()
    await this.ensureCommandSubscription()
  }

  private buildClientOptions(credential: DeviceCredential): IClientOptions {
    const { broker } = this.options
    // A redirect outranks a configured host for the rest of this process.
    const endpoint =
      this.redirected && credential.broker !== undefined
        ? credential.broker
        : resolveBroker(broker, credential)
    const base: IClientOptions = {
      host: endpoint.host,
      port: endpoint.port,
      protocol: "mqtts",
      protocolVersion: MQTT_PROTOCOL_VERSION,
      clientId: credential.deviceId,
      clean: true,
      keepalive: this.options.keepaliveSeconds ?? DEFAULT_KEEPALIVE_S,
      reconnectPeriod: this.options.reconnectPeriodMs ?? DEFAULT_RECONNECT_MS,
      ...(broker?.ca !== undefined && { ca: broker.ca }),
      ...(broker?.rejectUnauthorized !== undefined && {
        rejectUnauthorized: broker.rejectUnauthorized
      })
    }

    return { ...base, ...this.credentialOptions(credential) }
  }

  /** The client options that present `credential` to the gateway. */
  private credentialOptions(credential: DeviceCredential): IClientOptions {
    if (credential.kind === "cert") {
      if (credential.privateKeyPem === undefined || credential.certificatePem === undefined) {
        throw new CredentialError(
          "stored certificate credential is missing its private key or certificate"
        )
      }
      return { key: credential.privateKeyPem, cert: credential.certificatePem }
    }

    if (credential.token === undefined || credential.token === "") {
      throw new CredentialError("stored token credential is missing its secret")
    }
    return { username: credential.deviceId, password: credential.token }
  }

  private bindClientEvents(client: MqttClient): void {
    this.bindReconnectBackoff(client)
    client.on("packetreceive", (packet) => {
      const limited = planLimitMessage(packet)
      if (limited !== undefined) {
        this.planLimitRefusal = limited
        this.planLimited = true
      }
      if (isCredentialRefusal(packet)) {
        this.presentOther()
      }
      const port = typeof client.options.port === "number" ? client.options.port : DEFAULT_PORT
      const target = redirectTarget(packet, port)
      if (target !== undefined) {
        this.followRedirect(client, target)
      }
    })
    client.on("connect", () => {
      this.planLimitRefusal = undefined
      this.accepted()
      this.setState("connected")
      if (this.hasConnectedOnce) {
        // A reconnect re-declares the manifest; the platform upserts it.
        void this.publishManifest().catch((error: unknown) => {
          this.emitError(asError(error))
        })
      }
      this.hasConnectedOnce = true
    })
    client.on("reconnect", () => {
      // The client reads its options straight after this, so they hold what it presents.
      this.presented = this.credential
      if (this.renewOverdue() && !this.renewing) {
        // Back after weeks asleep: renew now, rather than when the timer next looks.
        this.clearRenewal()
        void this.onRenewalTimer()
      }
      this.setState("reconnecting")
    })
    client.on("close", () => {
      this.planLimitRefusal = undefined
      if (this.state !== "closed") {
        this.setState("reconnecting")
      }
    })
    client.on("message", (topic, payload, packet) => {
      if (topic.startsWith(COMMAND_TOPIC_PREFIX)) {
        if (this.isRepeatedCommand(packet)) {
          return
        }
        this.dispatchCommand(topic, payload)
      }
      this.emitMessage(topic, payload)
    })
    client.on("error", (error) => {
      this.emitError(this.planLimitError(error) ?? error)
    })
  }

  /**
   * Point `client` at the gateway a CONNACK named, so its next reconnect goes there, and store it
   * with the credential so the next start does too. A failed save surfaces through `onError`; the
   * session still follows the redirect.
   */
  private followRedirect(client: MqttClient, target: BrokerEndpoint): void {
    Object.assign(client.options, {
      host: target.host,
      hostname: target.host,
      servername: target.host,
      port: target.port
    })
    this.redirected = true
    const { credential } = this
    if (credential === null) {
      return
    }
    this.credential = { ...credential, broker: target }
    this.redirectSave = this.storeCredential()
  }

  /**
   * mqtt.js 5 retries on a fixed `reconnectPeriod`, but reads that option each
   * time it arms its retry timer (`_setupReconnect`, from its own `close`
   * listener or `_cleanUp`). Keeping `client.options.reconnectPeriod` at the
   * next backoff delay varies the wait per attempt while mqtt.js keeps owning
   * the timer, so `end()` still clears it and never re-arms it. The `close`
   * listener is prepended to run before mqtt.js's own. After a plan-limit
   * refusal each wait grows by {@link PLAN_LIMIT_RETRY_MS} until a connect is
   * accepted.
   */
  private bindReconnectBackoff(client: MqttClient): void {
    const base = this.options.reconnectPeriodMs ?? DEFAULT_RECONNECT_MS
    if (base <= 0) {
      return
    }
    let failures = 0
    const arm = (): void => {
      const wait = reconnectDelay(Math.max(1, failures), base)
      client.options.reconnectPeriod = this.planLimited ? PLAN_LIMIT_RETRY_MS + wait : wait
    }
    client.on("connect", () => {
      failures = 0
      this.planLimited = false
      arm()
    })
    client.prependListener("close", () => {
      failures += 1
      arm()
    })
  }

  private setCapabilities(declarations: CapabilityDeclaration[]): void {
    this.manifestJson = JSON.stringify(buildManifest(declarations))
    this.declaredCapabilities = new Map(declarations.map((d) => [d.key, d]))
  }

  /** Publish the capability manifest, when one is declared and a session is live. */
  private async publishManifest(): Promise<void> {
    if (this.manifestJson === null || this.state !== "connected") {
      return
    }
    await this.publish(MANIFEST_TOPIC, this.manifestJson)
  }

  /** Subscribe `command/#` once per session, when at least one handler is registered. */
  private async ensureCommandSubscription(): Promise<void> {
    if (this.commandSubscribed || this.commandHandlers.size === 0 || this.state !== "connected") {
      return
    }
    // At QoS 1 the client acknowledges each command, so the platform knows it arrived.
    await this.subscribe(COMMAND_TOPIC_FILTER, { qos: 1 })
    this.commandSubscribed = true
  }

  /**
   * Whether a command has already been received, remembering it if not. The platform sends a command
   * again on a new connection when it saw no acknowledgement, under the same `command-id`.
   */
  private isRepeatedCommand(packet: IPublishPacket | undefined): boolean {
    const id = packet?.properties?.userProperties?.[COMMAND_ID_PROPERTY]
    if (typeof id !== "string") {
      return false
    }
    if (this.receivedCommands.has(id)) {
      return true
    }
    this.receivedCommands.add(id)
    for (const oldest of this.receivedCommands) {
      if (this.receivedCommands.size <= COMMANDS_KEPT) {
        break
      }
      this.receivedCommands.delete(oldest)
    }
    return false
  }

  /**
   * Route one inbound `command/<key>` message to its registered handler. A
   * malformed payload, a value that does not fit the declared capability, or
   * a throwing handler surfaces through `onError` — never by escaping into
   * the client's message loop.
   */
  private dispatchCommand(topic: string, payload: Uint8Array): void {
    const key = topic.slice(COMMAND_TOPIC_PREFIX.length)
    const handler = this.commandHandlers.get(key)
    if (handler === undefined) {
      return
    }
    try {
      const decoded = decodeCommandPayload(payload)
      const declared = this.declaredCapabilities.get(key)
      if (declared !== undefined) {
        validateCommandValue(declared, decoded)
      }
      handler(decoded.kind === "value" ? decoded.value : undefined)
    } catch (error) {
      this.emitError(asError(error))
    }
  }

  private async waitForConnect(client: MqttClient): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onConnect = (connack?: { properties?: { maximumPacketSize?: number } }): void => {
        client.removeListener("error", onError)
        // Capture the gateway's advertised event ceiling (qualithm/pm#126) for the
        // publish guard. An absent property leaves the guard inert.
        const advertised = connack?.properties?.maximumPacketSize
        this.maxEventBytes = typeof advertised === "number" ? advertised : null
        resolve()
      }
      const onError = (error: Error): void => {
        client.removeListener("connect", onConnect)
        reject(
          this.planLimitError(error) ??
            new ConnectionError("could not connect to the gateway", { cause: error })
        )
      }
      client.once("connect", onConnect)
      client.once("error", onError)
    })
  }

  /** `error` as a {@link PlanLimitError} when the CONNACK before it was a plan-limit refusal. */
  private planLimitError(error: Error): PlanLimitError | undefined {
    const message = this.planLimitRefusal
    return message === undefined ? undefined : new PlanLimitError(message, { cause: error })
  }

  private requireClient(): MqttClient {
    if (this.client === null) {
      throw new ConnectionError("device is not connected: call connect() first")
    }
    return this.client
  }

  private setState(state: ConnectionState): void {
    this.state = state
    for (const listener of this.stateListeners) {
      listener(state)
    }
  }

  private emitMessage(topic: string, payload: Uint8Array): void {
    for (const listener of this.messageListeners) {
      listener(topic, payload)
    }
  }

  private emitError(error: Error): void {
    for (const listener of this.errorListeners) {
      listener(error)
    }
  }
}
