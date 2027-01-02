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
  ReturnError,
  TopicError
} from "./errors.js"
import { ProvisioningServer, type ProvisioningServerOptions } from "./provision-server.js"
import {
  isExpired,
  RENEW_SPREAD_MS,
  renewalDeadline,
  renewalTime,
  renewCredential,
  sameSecret
} from "./renew.js"
import { askToReturn } from "./return.js"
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
/** The ceiling of the first wait before asking to come back again, when asking failed. */
const RETURN_RETRY_BASE_MS = 60_000
/** The largest such wait, and how long a credential that still works isn't asked about again. */
const RETURN_RETRY_CAP_MS = 3_600_000
/** The CONNACK reasons that can mean the credential is wrong: a bad password, or not authorized. */
const CREDENTIAL_REASON_CODES = new Set<unknown>([0x86, 0x87])
/** The longest delay `setTimeout` accepts; a later renewal is re-armed when it fires. */
const MAX_TIMER_MS = 2_147_483_647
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

/**
 * The other credential after a renewal, until the gateway accepts one of the two. `tried` is false
 * while it is the replaced one, and true once the device has gone back to that and this is the
 * renewed one.
 */
type Standby = { credential: DeviceCredential; tried: boolean }

/** How one renewal attempt ended. */
type Renewal = { ok: true; credential: DeviceCredential } | { ok: false; error: Error }

/** Whether a credential's device has asked to come back and the gateway hasn't accepted it since. */
const isReturning = ({ returnSecret, endedCredential }: DeviceCredential): boolean =>
  returnSecret !== undefined || endedCredential !== undefined

/** Keep a timer from holding the process open, where the runtime can. */
const unref = (timer: ReturnType<typeof setTimeout>): void => {
  if (typeof timer === "object" && "unref" in timer) {
    timer.unref()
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
  private credential: DeviceCredential | null = null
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
  private standby: Standby | null = null
  /** Whether the gateway refused every credential the device holds since it last connected. */
  private refused = false
  /** Whether the device waits for a person to let it back in. */
  private waiting = false
  /** Whether a request to come back is under way beside the reconnecting client. */
  private returning = false
  /** Ends the current pause between two asks. */
  private endPause: (() => void) | null = null
  /** Armed while the platform has just said that the refused credential still works. */
  private askTimer: ReturnType<typeof setTimeout> | null = null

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
    return this.credential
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
   *
   * When the gateway refuses the stored credential because it expired or was replaced, the device
   * asks to reconnect. Its state is then `waiting` until a person on the team allows it, which can
   * take days, and this call goes on waiting too.
   *
   * @throws {@link CredentialError} when the credential can't reconnect: claim the device again.
   */
  async connect(): Promise<void> {
    const stored = await this.provision()
    // With time left, connecting comes first: after an outage, a fleet would renew all at once.
    const deadline = renewalDeadline(stored)
    const renewal =
      deadline !== undefined && deadline <= Date.now() ? await this.renew(stored) : undefined
    const credential = renewal?.ok === true ? renewal.credential : stored
    this.credential = credential
    try {
      await this.openOrReturn(credential)
    } catch (error) {
      if (this.state !== "closed") {
        // Nothing is left running: it may connect or be provisioned again.
        this.setState("idle")
      }
      throw error
    }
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
    this.endPause?.()
    if (this.askTimer !== null) {
      clearTimeout(this.askTimer)
      this.askTimer = null
    }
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

  /** End a session that opened, when what follows the connect fails: a retry opens its own. */
  private dropClient(): void {
    const { client } = this
    if (client === null) {
      return
    }
    this.client = null
    this.commandSubscribed = false
    this.hasConnectedOnce = false
    this.clearRenewal()
    this.endPause?.()
    client.end(true)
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
   * to it. The old one stays in use, and stored, until the new one is saved. It is kept in memory
   * until the gateway accepts one of them, in case the new one is refused.
   * A failure is reported through `onError` and retried later. No response
   * or a server error (5xx) from the API URL is reported too, once
   * `provisioningUrl` has renewed it and the new credential is saved.
   *
   * @returns the new credential, or the error when renewal failed
   */
  private async renew(credential: DeviceCredential): Promise<Renewal> {
    let renewed: DeviceCredential
    let fallback: Error | undefined
    // Renew without the gateway, so a renewal that names none keeps the one current when it
    // finishes: a redirect may have saved a new one while the request was out.
    const { broker: _enrolled, ...unrouted } = credential
    try {
      const fresh = await atApiUrl(
        this.options.provisioningUrl,
        credential,
        async (baseUrl) => renewCredential(baseUrl, unrouted),
        (missed) => {
          fallback = missed
        }
      )
      const broker = fresh.broker ?? this.credential?.broker ?? credential.broker
      renewed = { ...fresh, ...(broker !== undefined && { broker }) }
      await this.saveRenewed(renewed, credential)
    } catch (error) {
      this.renewFailures += 1
      const failure = asError(error)
      this.emitError(failure)
      return { ok: false, error: failure }
    }
    this.renewFailures = 0
    this.standby = { credential, tried: false }
    this.credential = renewed
    const { client } = this
    if (client !== null) {
      // The next reconnect presents the new credential.
      Object.assign(client.options, this.credentialOptions(renewed))
    }
    if (fallback !== undefined) {
      this.emitError(fallback)
    }
    return { ok: true, credential: renewed }
  }

  /**
   * Store a renewed credential and read it back, so one the store lost or damaged is never used.
   *
   * @throws {@link RenewalError} when it doesn't read back; `replaced` is stored again
   */
  private async saveRenewed(renewed: DeviceCredential, replaced: DeviceCredential): Promise<void> {
    await this.store.save(renewed)
    let cause: unknown
    try {
      if (sameSecret(await this.store.load(), renewed)) {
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

  /**
   * After a refusal, present the other credential of the last renewal: first the replaced one, then
   * the renewed one again. The gateway may have ended the replaced one already, and can refuse a
   * device for other reasons, so a refusal alone never discards the renewed one.
   */
  private presentStandby(client: MqttClient): void {
    const { credential, standby } = this
    if (credential === null || standby === null) {
      return
    }
    const { broker } = credential
    this.credential = { ...standby.credential, ...(broker !== undefined && { broker }) }
    this.standby = standby.tried ? null : { credential, tried: true }
    Object.assign(client.options, this.credentialOptions(this.credential))
  }

  /** The gateway accepted a credential: store it if it is the replaced one, and renew it later. */
  private settleStandby(): void {
    const { credential, standby } = this
    this.standby = null
    if (credential === null || standby?.tried !== true) {
      return
    }
    void this.store.save(credential).catch((error: unknown) => {
      this.emitError(asError(error))
    })
    this.scheduleRenewal()
  }

  /** Arm the timer for the next renewal of the current credential, or a retry after a failure. */
  private scheduleRenewal(lastError?: Error): void {
    this.clearRenewal()
    const { credential } = this
    if (credential === null || this.state === "closed") {
      return
    }
    if (RenewalError.isError(lastError) && !lastError.retryable) {
      return
    }
    const due = renewalTime(credential)
    if (due === undefined) {
      return
    }
    const wait =
      this.renewFailures > 0
        ? reconnectDelay(this.renewFailures, RENEW_RETRY_BASE_MS, RENEW_RETRY_CAP_MS)
        : renewalWait(credential, due)
    const timer = setTimeout(
      () => {
        void this.onRenewalTimer()
      },
      Math.min(MAX_TIMER_MS, Math.max(0, wait))
    )
    unref(timer)
    this.renewTimer = timer
  }

  private async onRenewalTimer(): Promise<void> {
    this.renewTimer = null
    const { credential } = this
    if (credential === null || this.state === "closed") {
      return
    }
    const due = renewalTime(credential)
    if (due !== undefined && due > Date.now() && this.renewFailures === 0) {
      // A timer capped below a far-off renewal re-arms instead.
      this.scheduleRenewal()
      return
    }
    const renewal = await this.renew(credential)
    this.scheduleRenewal(renewal.ok ? undefined : renewal.error)
  }

  private clearRenewal(): void {
    if (this.renewTimer !== null) {
      clearTimeout(this.renewTimer)
      this.renewTimer = null
    }
  }

  /** Open the session, asking to come back for as long as the credential has ended. */
  private async openOrReturn(credential: DeviceCredential): Promise<void> {
    let failures = 0
    for (;;) {
      this.refused = false
      try {
        await this.openConnection(this.credential ?? credential)
        return
      } catch (error) {
        const current = this.credential ?? credential
        // The clock alone starts nothing: the gateway was tried, and the platform has the last word.
        const back = this.mayHaveEnded(current)
          ? await this.comeBack(current, isReturning(current))
          : undefined
        if (back !== undefined) {
          continue
        }
        // Once it has asked, a failure on the way back never ends the wait: a restart could come days
        // later, or a new credential take a moment to work.
        if (this.isSettled() || !isReturning(this.credential ?? credential)) {
          throw error
        }
        failures += 1
        this.setState("reconnecting")
        await this.pause(reconnectDelay(failures, RETURN_RETRY_BASE_MS, RETURN_RETRY_CAP_MS))
        if (this.isSettled()) {
          throw error
        }
      }
    }
  }

  /**
   * Ask to come back until a person lets the device in, then store the credential it was given.
   *
   * @param credential - The refused credential
   * @param patient - Whether to go on after an ask that failed before the device was told to wait
   * @param client - The client it asks beside, if any: once that one is dropped, it stops asking
   * @returns the new credential, or `undefined` when there is none to wait for: the platform says
   *   the old one still works, the device has connected or closed, or the first ask failed
   * @throws {@link CredentialError} when the credential can't reconnect
   */
  private async comeBack(
    credential: DeviceCredential,
    patient: boolean,
    client?: MqttClient
  ): Promise<DeviceCredential | undefined> {
    const isOver = (): boolean =>
      this.isSettled() || (client !== undefined && this.client !== client)
    this.clearRenewal()
    let asking = credential
    let failures = 0
    let isKept = true
    try {
      while (!isOver()) {
        let wait: number
        if (!isKept) {
          isKept = await this.keep(asking)
        }
        try {
          const held = asking
          const answer = await atApiUrl(this.options.provisioningUrl, held, async (baseUrl) =>
            askToReturn(baseUrl, held)
          )
          if (answer.status === "approved") {
            const { endedCredential: _older, ...ended } = held
            const back = { ...answer.credential, endedCredential: ended }
            await this.saveRenewed(back, held)
            this.standby = null
            return isOver() ? undefined : this.adopt(back)
          }
          if (answer.secret !== undefined) {
            asking = this.adopt({ ...held, returnSecret: answer.secret })
            isKept = await this.keep(asking)
          }
          failures = 0
          wait = answer.askAgainMs
          if (!isOver()) {
            this.waiting = true
            this.setState("waiting")
          }
        } catch (error) {
          const status = ReturnError.isError(error) ? error.status : undefined
          if (status === 409) {
            return undefined
          }
          if (status === 401 && asking.endedCredential !== undefined) {
            // The approval was taken back before its credential was used: ask with the old one.
            asking = this.adopt(asking.endedCredential)
            isKept = false
            continue
          }
          if (status === 401) {
            throw new CredentialError(
              "the stored credential has ended and can't reconnect: claim the device again with a new claim code",
              { cause: error }
            )
          }
          this.emitError(asError(error))
          if (!patient && !this.waiting) {
            return undefined
          }
          failures += 1
          wait = reconnectDelay(failures, RETURN_RETRY_BASE_MS, RETURN_RETRY_CAP_MS)
        }
        await this.pause(wait)
      }
      return undefined
    } finally {
      this.waiting = false
    }
  }

  /** Whether a credential the gateway didn't accept is worth asking about. */
  private mayHaveEnded(credential: DeviceCredential): boolean {
    return this.refused || isExpired(credential)
  }

  /** Whether there is nothing left to come back for: the session is up, or closed for good. */
  private isSettled(): boolean {
    return this.state === "closed" || this.state === "connected"
  }

  private adopt(credential: DeviceCredential): DeviceCredential {
    this.credential = credential
    return credential
  }

  /** Wait, until the device connects or closes. */
  private async pause(ms: number): Promise<void> {
    if (this.isSettled()) {
      return
    }
    await new Promise<void>((resolve) => {
      const end = (): void => {
        clearTimeout(timer)
        this.endPause = null
        resolve()
      }
      const timer = setTimeout(end, Math.min(MAX_TIMER_MS, ms))
      this.endPause = end
    })
  }

  /**
   * Ask to come back beside a client that goes on reconnecting, so the messages it holds are sent
   * once the device is let in. A credential that can't come back closes the device.
   */
  private async returnBeside(client: MqttClient): Promise<void> {
    const { credential } = this
    if (credential === null || this.returning || this.askTimer !== null) {
      return
    }
    this.returning = true
    try {
      const back = await this.comeBack(credential, true, client)
      if (this.client !== client) {
        return
      }
      if (back !== undefined) {
        // The next reconnect presents it.
        this.refused = false
        Object.assign(client.options, this.credentialOptions(back))
      } else if (!this.isSettled()) {
        // Refused for another reason, which the client waits out. Ask again only after a while.
        this.askTimer = setTimeout(() => {
          this.askTimer = null
        }, RETURN_RETRY_CAP_MS)
        unref(this.askTimer)
      }
      this.scheduleRenewal()
    } catch (error) {
      if (this.client !== client) {
        return
      }
      this.emitError(asError(error))
      await this.disconnect()
    } finally {
      this.returning = false
    }
  }

  /** The gateway accepted the credential: drop what was kept in case it couldn't come back. */
  private settleReturn(): void {
    this.refused = false
    const { credential } = this
    if (credential === null || !isReturning(credential)) {
      return
    }
    const { returnSecret: _secret, endedCredential: _ended, ...kept } = credential
    void this.keep(this.adopt(kept))
  }

  /** Store a credential, reporting a failure through `onError`. Resolves to whether it is stored. */
  private async keep(credential: DeviceCredential): Promise<boolean> {
    try {
      await this.store.save(credential)
      return true
    } catch (error) {
      this.emitError(asError(error))
      return false
    }
  }

  private async openConnection(credential: DeviceCredential, redirects = 0): Promise<void> {
    this.setState("connecting")
    const client = connect(this.buildClientOptions(credential))
    this.client = client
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
      if (this.standby?.tried === true && !sameSecret(this.credential, credential)) {
        // Refused with the renewed credential: once more with the one it replaced.
        await this.openConnection(this.credential ?? credential, redirects)
        return
      }
      const saved = this.redirectSave
      if (saved !== null && redirects < MAX_REDIRECTS) {
        this.redirectSave = null
        await saved
        await this.openConnection(this.credential ?? credential, redirects + 1)
        return
      }
      this.redirectSave = null
      throw error
    }
    try {
      await this.publishManifest()
      await this.ensureCommandSubscription()
    } catch (error) {
      if (this.state !== "closed") {
        this.dropClient()
        this.setState("idle")
      }
      throw error
    }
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
        this.refused = this.standby?.tried !== false
        this.presentStandby(client)
      }
      const port = typeof client.options.port === "number" ? client.options.port : DEFAULT_PORT
      const target = redirectTarget(packet, port)
      if (target !== undefined) {
        this.followRedirect(client, target)
      }
    })
    client.on("connect", () => {
      this.planLimitRefusal = undefined
      this.settleStandby()
      this.settleReturn()
      this.setState("connected")
      this.endPause?.()
      if (this.hasConnectedOnce) {
        // A reconnect re-declares the manifest; the platform upserts it.
        void this.publishManifest().catch((error: unknown) => {
          this.emitError(asError(error))
        })
      }
      this.hasConnectedOnce = true
    })
    client.on("reconnect", () => {
      this.setState(this.waiting ? "waiting" : "reconnecting")
    })
    client.on("close", () => {
      this.planLimitRefusal = undefined
      // A client whose first connection failed is dropped, and may close only after that.
      if (this.state === "closed" || this.client !== client) {
        return
      }
      this.setState(this.waiting ? "waiting" : "reconnecting")
      const { credential } = this
      // Before the first connection, connect() asks.
      if (this.hasConnectedOnce && credential !== null && this.mayHaveEnded(credential)) {
        void this.returnBeside(client)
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
    const moved: DeviceCredential = { ...credential, broker: target }
    this.credential = moved
    this.redirectSave = this.store.save(moved).catch((error: unknown) => {
      this.emitError(asError(error))
    })
  }

  /**
   * mqtt.js 5 retries on a fixed `reconnectPeriod`, but reads that option each
   * time it arms its retry timer (`_setupReconnect`, from its own `close`
   * listener or `_cleanUp`). Keeping `client.options.reconnectPeriod` at the
   * next backoff delay varies the wait per attempt while mqtt.js keeps owning
   * the timer, so `end()` still clears it and never re-arms it. The `close`
   * listener is prepended to run before mqtt.js's own. After a plan-limit
   * refusal, or while the device waits to be let back in, each wait grows by
   * {@link PLAN_LIMIT_RETRY_MS} until a connect is accepted.
   */
  private bindReconnectBackoff(client: MqttClient): void {
    const base = this.options.reconnectPeriodMs ?? DEFAULT_RECONNECT_MS
    if (base <= 0) {
      return
    }
    let failures = 0
    const arm = (): void => {
      const wait = reconnectDelay(Math.max(1, failures), base)
      client.options.reconnectPeriod =
        this.planLimited || this.waiting ? PLAN_LIMIT_RETRY_MS + wait : wait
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
