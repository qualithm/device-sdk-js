/**
 * Device capabilities and the command wire format.
 *
 * A device declares what it can do as a manifest published to the reserved
 * `capabilities` topic on connect; the platform delivers commands to a live
 * device on `command/<capabilityKey>` with a JSON object payload —
 * `{"value": ...}`, or `{}` for a `trigger`.
 */

import { CapabilityError, CommandError } from "./errors.js"

/** The capability kinds a device may declare. */
export type CapabilityType = "onoff" | "range" | "enum" | "trigger" | "sensor"

/** A JSON-serializable value carried by a command payload. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

/** Declaration of an on/off control, e.g. a relay. Commands carry `{"value": boolean}`. */
export type OnOffDeclaration = {
  /** Capability key, unique per device; must survive an MQTT topic level unescaped. */
  key: string
  /** Discriminant for an on/off control. */
  type: "onoff"
}

/** Declaration of a numeric range control, e.g. a dimmer. Commands carry `{"value": number}`. */
export type RangeDeclaration = {
  /** Capability key, unique per device; must survive an MQTT topic level unescaped. */
  key: string
  /** Discriminant for a range control. */
  type: "range"
  /** Lowest accepted value. */
  min: number
  /** Highest accepted value. */
  max: number
  /** UI step hint; a hint only, never a validation constraint. */
  step?: number
  /** Display unit, e.g. `"percent"`. */
  unit?: string
}

/** Declaration of a closed-set control. Commands carry `{"value": "option"}`. */
export type EnumDeclaration = {
  /** Capability key, unique per device; must survive an MQTT topic level unescaped. */
  key: string
  /** Discriminant for an enum control. */
  type: "enum"
  /** The accepted values; at least one non-empty string. */
  options: string[]
}

/** Declaration of a momentary action, e.g. a reboot. Commands carry `{}`. */
export type TriggerDeclaration = {
  /** Capability key, unique per device; must survive an MQTT topic level unescaped. */
  key: string
  /** Discriminant for a momentary action. */
  type: "trigger"
}

/**
 * Declaration of a read-only reading. Declarative only, so a dashboard can
 * place a widget before any telemetry has arrived; it takes no commands.
 */
export type SensorDeclaration = {
  /** Capability key, unique per device; must survive an MQTT topic level unescaped. */
  key: string
  /** Discriminant for a read-only reading. */
  type: "sensor"
  /** The metric name this sensor reports: 1 to 64 ASCII letters, digits, `_`, `.` or `-`. */
  metric: string
  /** Display unit, e.g. `"celsius"`. */
  unit?: string
}

/** One capability as firmware declares it through the SDK. */
export type CapabilityDeclaration =
  | OnOffDeclaration
  | RangeDeclaration
  | EnumDeclaration
  | TriggerDeclaration
  | SensorDeclaration

/** One capability entry in the published manifest. */
export type ManifestCapability = {
  /** Capability key. */
  key: string
  /** Capability kind. */
  type: CapabilityType
  /**
   * Type-specific configuration: `min`/`max`/`step`/`unit` for `range`,
   * `options` for `enum`, `metric`/`unit` for `sensor`.
   */
  config: Record<string, JsonValue>
}

/** The manifest published to the reserved `capabilities` topic on connect. */
export type CapabilityManifest = {
  /** Every capability the device currently has. */
  capabilities: ManifestCapability[]
}

/**
 * A decoded command payload: a value for settable capability types, nothing
 * for a `trigger`.
 */
export type CommandPayload = { kind: "trigger" } | { kind: "value"; value: JsonValue }

/** A capability key has to survive an MQTT topic level unescaped. */
const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i

/** The metric names the platform stores; it leaves out a sensor declared with any other. */
const METRIC_NAME_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/

const textDecoder = new TextDecoder()

/** Whether `key` is a valid capability key, checked the way the platform does. */
export function isValidCapabilityKey(key: string): boolean {
  return KEY_PATTERN.test(key)
}

/** Each capability type, and the declaration fields it takes besides `key` and `type`. */
const FIELDS: Record<CapabilityType, readonly string[]> = {
  onoff: [],
  range: ["min", "max", "step", "unit"],
  enum: ["options"],
  trigger: [],
  sensor: ["metric", "unit"]
}

const isCapabilityType = (value: unknown): value is CapabilityType =>
  typeof value === "string" && Object.hasOwn(FIELDS, value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value)

function optionalUnit(key: string, fields: Record<string, unknown>): { unit?: string } {
  if (!("unit" in fields)) {
    return {}
  }
  const { unit } = fields
  if (typeof unit !== "string") {
    throw new CapabilityError(`capability ${key} has a unit that is not a string: use a string`)
  }
  return { unit }
}

function buildConfig(
  key: string,
  type: CapabilityType,
  fields: Record<string, unknown>
): Record<string, JsonValue> {
  switch (type) {
    case "onoff":
    case "trigger":
      return {}
    case "range": {
      const { min, max } = fields
      if (!isFiniteNumber(min) || !isFiniteNumber(max)) {
        throw new CapabilityError(`range capability ${key} needs finite min and max values`)
      }
      if (min >= max) {
        throw new CapabilityError(`range capability ${key} needs min lower than max`)
      }
      const config: Record<string, JsonValue> = { min, max }
      if ("step" in fields) {
        const { step } = fields
        if (!isFiniteNumber(step) || step <= 0) {
          throw new CapabilityError(
            `range capability ${key} has an invalid step: use a positive number`
          )
        }
        config.step = step
      }
      return { ...config, ...optionalUnit(key, fields) }
    }
    case "enum": {
      const { options } = fields
      if (
        !Array.isArray(options) ||
        options.length === 0 ||
        !options.every((option) => typeof option === "string" && option !== "")
      ) {
        throw new CapabilityError(
          `enum capability ${key} has no options or an empty one: give at least one non-empty string option`
        )
      }
      return { options: [...(options as string[])] }
    }
    case "sensor": {
      const { metric } = fields
      if (typeof metric !== "string" || metric === "") {
        throw new CapabilityError(`sensor capability ${key} has no metric name: set metric`)
      }
      if (!METRIC_NAME_PATTERN.test(metric)) {
        throw new CapabilityError(
          `sensor capability ${key} has an invalid metric name ${JSON.stringify(metric)}: use 1 to 64 letters, digits, "_", "." or "-"`
        )
      }
      return { metric, ...optionalUnit(key, fields) }
    }
  }
}

function buildEntry(declaration: unknown): ManifestCapability {
  if (typeof declaration !== "object" || declaration === null || Array.isArray(declaration)) {
    throw new CapabilityError(
      "a capability declaration is not an object: give each one a key and a type"
    )
  }
  const fields = declaration as Record<string, unknown>
  const { key, type } = fields
  if (typeof key !== "string" || !isValidCapabilityKey(key)) {
    throw new CapabilityError(
      `capability key ${String(key)} is not valid: use 1 to 64 letters, digits, "_" or "-", starting with a letter or digit`
    )
  }
  if (!isCapabilityType(type)) {
    throw new CapabilityError(
      `capability ${key} has an unknown type ${String(type)}: use onoff, range, enum, trigger or sensor`
    )
  }
  const allowed = FIELDS[type]
  for (const name of Object.keys(fields)) {
    if (name !== "key" && name !== "type" && !allowed.includes(name)) {
      throw new CapabilityError(`capability ${key} of type ${type} takes no ${name}: remove it`)
    }
  }
  return { key, type, config: buildConfig(key, type, fields) }
}

/**
 * Validate declarations and build the manifest the platform's ingest worker
 * parses. Invalid declarations throw a {@link CapabilityError} here, on the
 * device, rather than being rejected silently after publish. The input is
 * checked at runtime too, for callers the types don't reach.
 */
export function buildManifest(declarations: CapabilityDeclaration[]): CapabilityManifest {
  const input: unknown = declarations
  if (!Array.isArray(input) || input.length === 0) {
    throw new CapabilityError("no capabilities declared: declare at least one")
  }
  const seen = new Set<string>()
  const capabilities: ManifestCapability[] = []
  for (const declaration of input) {
    const entry = buildEntry(declaration)
    if (seen.has(entry.key)) {
      throw new CapabilityError(
        `capability key ${entry.key} is declared twice: give each capability its own key`
      )
    }
    seen.add(entry.key)
    capabilities.push(entry)
  }
  return { capabilities }
}

/**
 * Decode an inbound command payload against the command wire format: always a
 * JSON object — `{"value": ...}` for settable types, `{}` for a trigger. Anything else throws a {@link CommandError}.
 */
export function decodeCommandPayload(data: Uint8Array): CommandPayload {
  let json: unknown
  try {
    json = JSON.parse(textDecoder.decode(data))
  } catch {
    throw new CommandError("command payload is not valid JSON")
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) {
    throw new CommandError("command payload is not a JSON object")
  }
  const keys = Object.keys(json)
  if (keys.length === 0) {
    return { kind: "trigger" }
  }
  if (keys.length === 1 && keys[0] === "value") {
    return { kind: "value", value: (json as { value: JsonValue }).value }
  }
  throw new CommandError('command payload is neither {"value": ...} nor {}')
}

/**
 * Check a decoded command against the capability as declared on this device.
 * A mismatch throws a {@link CommandError}; the platform validates at enqueue
 * time, so a mismatch here means the command arrived out of band.
 */
export function validateCommandValue(
  declaration: CapabilityDeclaration,
  payload: CommandPayload
): void {
  const { key } = declaration
  switch (declaration.type) {
    case "trigger":
      if (payload.kind !== "trigger") {
        throw new CommandError(`capability ${key} is a trigger and takes no value`)
      }
      return
    case "sensor":
      throw new CommandError(`capability ${key} is a read-only sensor`)
    case "onoff":
      if (payload.kind !== "value" || typeof payload.value !== "boolean") {
        throw new CommandError(`capability ${key} needs a boolean value`)
      }
      return
    case "range":
      if (
        payload.kind !== "value" ||
        typeof payload.value !== "number" ||
        !Number.isFinite(payload.value)
      ) {
        throw new CommandError(`capability ${key} needs a numeric value`)
      }
      if (payload.value < declaration.min || payload.value > declaration.max) {
        throw new CommandError(
          `capability ${key} value is outside ${String(declaration.min)}..${String(declaration.max)}`
        )
      }
      return
    case "enum":
      if (
        payload.kind !== "value" ||
        typeof payload.value !== "string" ||
        !declaration.options.includes(payload.value)
      ) {
        throw new CommandError(`capability ${key} needs one of its declared options`)
      }
      return
  }
}
