/**
 * Error hierarchy for the Qualithm Device SDK.
 *
 * All errors extend {@link QualithmDeviceError}. Use the static `isError()`
 * method on each class for type narrowing without `instanceof`.
 *
 * @example
 * ```ts
 * if (ClaimError.isError(err)) {
 *   // err is ClaimError
 * }
 * ```
 */

const DEVICE_ERROR_TAG = "QualithmDeviceError" as const
const CLAIM_ERROR_TAG = "ClaimError" as const
const CREDENTIAL_ERROR_TAG = "CredentialError" as const
const CONNECTION_ERROR_TAG = "ConnectionError" as const
const ENROLL_ERROR_TAG = "EnrollError" as const
const CAPABILITY_ERROR_TAG = "CapabilityError" as const
const COMMAND_ERROR_TAG = "CommandError" as const
const PROVISIONING_ERROR_TAG = "ProvisioningError" as const
const PAYLOAD_TOO_LARGE_ERROR_TAG = "PayloadTooLargeError" as const
const RENEWAL_ERROR_TAG = "RenewalError" as const
const RETURN_ERROR_TAG = "ReturnError" as const
const TOPIC_ERROR_TAG = "TopicError" as const

/** Base error for all device SDK errors. */
export class QualithmDeviceError extends Error {
  /** Discriminant tag for identifying error types without `instanceof`. */
  readonly tag: string = DEVICE_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "QualithmDeviceError"
  }

  /** Type-narrowing check for any device SDK error. */
  static isError(value: unknown): value is QualithmDeviceError {
    return value instanceof QualithmDeviceError
  }
}

/** Failure exchanging a claim code at the provisioning endpoint. */
export class ClaimError extends QualithmDeviceError {
  /** Discriminant tag — always `"ClaimError"`. */
  override readonly tag = CLAIM_ERROR_TAG

  /** HTTP status returned by the provisioning endpoint, if any. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = "ClaimError"
    this.status = options?.status
  }

  /** Type-narrowing check for ClaimError. */
  static override isError(value: unknown): value is ClaimError {
    return value instanceof ClaimError
  }
}

/** Missing, invalid, or unreadable persisted credential. */
export class CredentialError extends QualithmDeviceError {
  /** Discriminant tag — always `"CredentialError"`. */
  override readonly tag = CREDENTIAL_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "CredentialError"
  }

  /** Type-narrowing check for CredentialError. */
  static override isError(value: unknown): value is CredentialError {
    return value instanceof CredentialError
  }
}

/** A publish on a topic the gateway doesn't accept. */
export class TopicError extends QualithmDeviceError {
  /** Discriminant tag — always `"TopicError"`. */
  override readonly tag = TOPIC_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "TopicError"
  }

  /** Type-narrowing check for TopicError. */
  static override isError(value: unknown): value is TopicError {
    return value instanceof TopicError
  }
}

/** Failure renewing a credential before it expires. */
export class RenewalError extends QualithmDeviceError {
  /** Discriminant tag — always `"RenewalError"`. */
  override readonly tag = RENEWAL_ERROR_TAG

  /** HTTP status returned by the provisioning endpoint, if any. */
  readonly status: number | undefined

  /** False when the platform says this credential can never be renewed. */
  readonly retryable: boolean

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = "RenewalError"
    this.status = options?.status
    this.retryable = options?.status !== 409
  }

  /** Type-narrowing check for RenewalError. */
  static override isError(value: unknown): value is RenewalError {
    return value instanceof RenewalError
  }
}

/** Failure asking the platform to let a device whose credential has ended come back. */
export class ReturnError extends QualithmDeviceError {
  /** Discriminant tag — always `"ReturnError"`. */
  override readonly tag = RETURN_ERROR_TAG

  /** HTTP status returned by the provisioning endpoint, if any. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = "ReturnError"
    this.status = options?.status
  }

  /** Type-narrowing check for ReturnError. */
  static override isError(value: unknown): value is ReturnError {
    return value instanceof ReturnError
  }
}

/** Failure establishing or maintaining the MQTT-over-TLS connection. */
export class ConnectionError extends QualithmDeviceError {
  /** Discriminant tag — always `"ConnectionError"`. */
  override readonly tag = CONNECTION_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ConnectionError"
  }

  /** Type-narrowing check for ConnectionError. */
  static override isError(value: unknown): value is ConnectionError {
    return value instanceof ConnectionError
  }
}

/**
 * A connection the gateway refused because the team is at its plan's connected-device limit
 * (CONNACK `0x97`). It extends {@link ConnectionError}, so existing handlers still match, and
 * keeps its tag. The message is the gateway's reason string.
 */
export class PlanLimitError extends ConnectionError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "PlanLimitError"
  }

  /** Type-narrowing check for PlanLimitError. */
  static override isError(value: unknown): value is PlanLimitError {
    return value instanceof PlanLimitError
  }
}

/** Failure enrolling for an mTLS certificate credential via CSR submission. */
export class EnrollError extends QualithmDeviceError {
  /** Discriminant tag — always `"EnrollError"`. */
  override readonly tag = ENROLL_ERROR_TAG

  /** HTTP status returned by the provisioning endpoint, if any. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.name = "EnrollError"
    this.status = options?.status
  }

  /** Type-narrowing check for EnrollError. */
  static override isError(value: unknown): value is EnrollError {
    return value instanceof EnrollError
  }
}

/** An invalid capability key or declaration, rejected before it reaches the platform. */
export class CapabilityError extends QualithmDeviceError {
  /** Discriminant tag — always `"CapabilityError"`. */
  override readonly tag = CAPABILITY_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "CapabilityError"
  }

  /** Type-narrowing check for CapabilityError. */
  static override isError(value: unknown): value is CapabilityError {
    return value instanceof CapabilityError
  }
}

/** Failure of the soft-AP provisioning server lifecycle. */
export class ProvisioningError extends QualithmDeviceError {
  /** Discriminant tag — always `"ProvisioningError"`. */
  override readonly tag = PROVISIONING_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "ProvisioningError"
  }

  /** Type-narrowing check for ProvisioningError. */
  static override isError(value: unknown): value is ProvisioningError {
    return value instanceof ProvisioningError
  }
}

/** A publish that exceeds the gateway's advertised event payload ceiling. */
export class PayloadTooLargeError extends QualithmDeviceError {
  /** Discriminant tag — always `"PayloadTooLargeError"`. */
  override readonly tag = PAYLOAD_TOO_LARGE_ERROR_TAG

  /** The ceiling the gateway advertised in CONNACK, in bytes. */
  readonly maxBytes: number

  /** The payload size that was refused, in bytes. */
  readonly actualBytes: number

  constructor(message: string, options?: ErrorOptions & { maxBytes: number; actualBytes: number }) {
    super(message, options)
    this.name = "PayloadTooLargeError"
    this.maxBytes = options?.maxBytes ?? 0
    this.actualBytes = options?.actualBytes ?? 0
  }

  /** Type-narrowing check for PayloadTooLargeError. */
  static override isError(value: unknown): value is PayloadTooLargeError {
    return value instanceof PayloadTooLargeError
  }
}

/** An inbound command that is malformed or does not fit the declared capability. */
export class CommandError extends QualithmDeviceError {
  /** Discriminant tag — always `"CommandError"`. */
  override readonly tag = COMMAND_ERROR_TAG

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "CommandError"
  }

  /** Type-narrowing check for CommandError. */
  static override isError(value: unknown): value is CommandError {
    return value instanceof CommandError
  }
}
