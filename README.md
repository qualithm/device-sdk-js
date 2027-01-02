# Device SDK

[![CI](https://github.com/qualithm/device-sdk-js/actions/workflows/ci.yaml/badge.svg)](https://github.com/qualithm/device-sdk-js/actions/workflows/ci.yaml)
[![codecov](https://codecov.io/gh/qualithm/device-sdk-js/graph/badge.svg)](https://codecov.io/gh/qualithm/device-sdk-js)
[![npm](https://img.shields.io/npm/v/@qualithm/device)](https://www.npmjs.com/package/@qualithm/device)

Device provisioning and connectivity SDK for JavaScript and TypeScript runtimes. It hides the device
lifecycle behind a single `connect()` call — claim once, persist the credential, and maintain an
auto-reconnecting MQTT-over-TLS session — on Node, Bun, and Deno.

**Not for deployed devices.** The SDK keeps the device credential in a file, and anyone with access
to the device can read it. Don't deploy a device built on this SDK until it supports protected
credential storage.

<!-- hub:about:start -->

[Qualithm](https://qualithm.com) connects what you build, secures it and keeps it running, from
prototype to production. To build with it, start from the [docs](https://docs.qualithm.com).

<!-- hub:about:end -->

<!-- hub:claims:start -->

<!-- hub:claims:end -->

## Features

- **One-call `connect()`** — claim a device, persist its credential, and open an MQTT-over-TLS
  session in a single call.
- **Restart-safe** — an idempotent state machine that claims once and reuses the stored credential
  across reboots and power cycles.
- **Crash-safe credential store** — atomic, `fsync`-backed persistence with a pluggable backend for
  constrained or hardened targets.
- **Token and certificate paths** — bearer-token auth out of the box, plus on-device key + CSR
  generation for the mTLS certificate path.
- **Command dispatch** — register a handler per capability key; the SDK subscribes `command/#`,
  decodes the payload, and routes a typed value.
- **Soft-AP onboarding** — serve the claim exchange on the device's own setup network, so the
  companion app provisions a device with no terminal in the loop.
- **Capability declaration** — the device publishes what it can do on connect, without hand-building
  the manifest JSON.
- **Runtime-agnostic** — runs on Node 20+, Bun, and Deno using only standard Web and Node APIs.

## Installation

```bash
bun add @qualithm/device
# or
npm install @qualithm/device
```

## Quick Start

```ts
import { Device } from "@qualithm/device"

const device = new Device({
  provisioningUrl: "https://api.qualithm.com",
  claimCode: process.env.QUALITHM_CLAIM_CODE,
  capabilities: [{ key: "temperature", type: "sensor", metric: "temperature", unit: "celsius" }]
})

device.onState((state) => console.log("state:", state))

await device.connect()
await device.publish(
  "telemetry",
  JSON.stringify({ ts: Date.now(), metrics: { temperature: 21.4 } })
)
```

The platform stores readings published to the `telemetry` topic as `{ ts, metrics }`: `ts` is the
reading time in epoch milliseconds, and `metrics` maps each metric name to a number. The only other
topic a device publishes on is `command/<key>`, to answer a command: `publish()` refuses any other
topic with a `TopicError`, because the gateway rejects it.

On first boot the SDK exchanges the claim code at `POST /v1/provision/claim` and persists the
returned credential. On every subsequent boot it loads the stored credential and skips claiming —
claim codes are single-use, so a power cycle never re-claims.

### Environments and the gateway

Set `provisioningUrl` to the API of the environment the claim code came from:

| Environment | `provisioningUrl`               |
| ----------- | ------------------------------- |
| Production  | `https://api.qualithm.com`      |
| Test        | `https://api.test.qualithm.com` |

The device claims at `provisioningUrl`. The claim response names the API URL for the device's zone,
which the SDK stores with the credential. Renewals go to that URL, as does certificate enrollment
with `qualithm-device provision`. A request that gets no response or a server error (5xx) there goes
once more to `provisioningUrl`. `Device` reports that miss through `onError`. Any other HTTP error
there, such as a refused credential, isn't sent to `provisioningUrl`. A credential stored by an
earlier SDK version has no API URL, so it renews at `provisioningUrl` until a renewal stores one.

Once a device has an API URL, changing `provisioningUrl` doesn't move it. To move a device to
another environment, claim it again with a claim code from there.

You don't configure the MQTT gateway. The claim response names the gateway for the device's zone,
and the SDK stores it with the credential, so every later boot connects to the same gateway.
`GET /zones` on the same API lists each zone's gateway. If a gateway answers that the device belongs
on another one, the SDK connects there and stores it in place of the old one.

To connect somewhere else, such as a local broker, set `broker.host` (and `broker.port`). A
configured host always wins over the claimed one. A credential stored by an SDK version before the
claimed broker has none, so it needs `broker.host` or a fresh claim.

## Usage

### Restart & power-cycle resilience

- **Idempotent `connect()`** — inspects persisted state and only claims when no credential exists;
  otherwise it connects directly.
- **Crash-safe credential store** — the default file store writes to a temp file, `fsync`s, then
  atomically renames, so a power loss mid-write cannot corrupt the credential.
- **Automatic reconnect** — a dropped or refused connection retries after a random wait whose
  ceiling doubles from `reconnectPeriodMs` (1 s) up to 30 s, and resets once connected, so a fleet
  never retries in lockstep. Subscriptions are re-established on resume. A connection refused
  because the team is at its plan's connected-device limit waits at least a minute longer each time,
  until one is accepted.
- **Publish retry** — when the gateway can't take a QoS 1 publish, it answers with a failed PUBACK
  and the SDK publishes the message again after a random wait, up to five attempts, before
  `publish()` rejects. Each QoS 1 message carries a `msg-id` user property that stays the same
  across its attempts, so the gateway stores it once. Set your own `msg-id` to choose the id.
- **Credential renewal** — a credential that expires is renewed every day, so a device that keeps
  running never needs claiming again, and one that was off for up to about four weeks reconnects by
  itself. The renewed credential is stored and read back before it's used. The old one works until
  then: if the gateway refuses the renewed one the first time, the device goes back to the old one
  and renews again later. Renewals are spread over three hours, so a fleet doesn't renew together. A
  credential that lives less than about a day and a half renews two thirds of the way through its
  lifetime instead. The device renews at its zone's API URL. A failed renewal keeps the old
  credential and retries.
- **Reconnecting after a long time away** — a device whose credential has ended asks to reconnect.
  Its state is `waiting` until someone on your team allows it, and `connect()` goes on waiting too,
  even across a restart. Once it is allowed, it stores its new credential and connects. A device
  that was refused goes on asking once a day, so the refusal can be undone. A device that was
  already running keeps its messages in memory meanwhile, as it does offline. A credential that
  can't reconnect, such as one you revoked, ends with a `CredentialError` that says to claim the
  device again. The device's own clock never decides this.
- **Pluggable storage** — supply your own `CredentialStore` (flash/NVS, secure element, keychain)
  for constrained or hardened targets.

### Certificate (mTLS) path

The device generates its own key pair and CSR; an operator mints the certificate, which the device
then stores and connects with:

```ts
import { generateDeviceCsr } from "@qualithm/device"

const { privateKeyPem, csrPem } = await generateDeviceCsr(deviceId)
// Submit csrPem to the operator mint flow, then persist the returned
// certificate alongside privateKeyPem as a `cert` credential.
```

### Commands & capabilities

Every device declares what it can do, with at least one capability: `new Device` throws a
`CapabilityError` without one. Dashboards and automations read the declaration, and the platform
validates every command against it before sending it. The manifest is published on every connect.
Register a handler per commandable key:

```ts
import { Device } from "@qualithm/device"

const device = new Device({
  provisioningUrl: "https://api.qualithm.com",
  claimCode: process.env.QUALITHM_CLAIM_CODE,
  capabilities: [
    { key: "power", type: "onoff" },
    { key: "brightness", type: "range", min: 0, max: 100, unit: "percent" },
    { key: "reboot", type: "trigger" }
  ]
})

device.onCommand<boolean>("power", (value) => setRelay(value))
device.onCommand<number>("brightness", (value) => setBrightness(value))
device.onCommand("reboot", () => restart()) // a trigger arrives with no value

await device.connect() // publishes the manifest and subscribes command/#
```

A command arrives on `command/<key>` with a JSON object payload — `{"value": ...}`, or `{}` for a
trigger. A malformed payload or a value that does not fit the declared capability is reported
through `onError` and never reaches the handler. The SDK acknowledges each command, and handles one
that comes again after a dropped connection only once. To change the capability set at runtime, call
`device.declareCapabilities([...])` again.

### Soft-AP provisioning

For onboarding without a terminal — the companion-app flow — the device serves the claim exchange
itself. While no credential is stored, `startProvisioning()` brings up the setup access point
through an `AccessPointController` and serves the exchange on it. On a NetworkManager host,
`createNmcliAccessPoint` is that controller. A successful claim persists the credential, drops the
AP, and hands off to `connect()`:

```ts
import { createNmcliAccessPoint, Device } from "@qualithm/device"

const device = new Device({
  provisioningUrl: "https://api.qualithm.com",
  name: "field-gateway",
  capabilities: [{ key: "temperature", type: "sensor", metric: "temperature", unit: "celsius" }]
})

await device.startProvisioning({
  accessPoint: createNmcliAccessPoint({ ssid: "qualithm-setup-field-gateway" }),
  onProvisioned: () => device.connect()
})
```

The companion app joins the setup network, reads `GET /provision/info`, and posts the claim code to
`POST /provision/claim`. The server never runs alongside a gateway session: it refuses to start once
a credential exists, and a successful claim stops it before the MQTT session opens. A failed claim
(bad code, unreachable platform) leaves the server running, so onboarding can be retried.

A single-radio device can't reach the platform while it hosts the setup network. Supply a
`HomeNetworkController` as `homeNetwork`, and the companion app sends the home Wi-Fi `ssid` and
`passphrase` with the claim code. The device answers `202 { "status": "joining" }`, drops the access
point, joins the home network, then claims from there. If the join or the claim fails, it forgets
the network and brings the access point back, so onboarding restarts. The companion app learns the
device's identity from the platform, not from the setup network.

### Error Handling

All errors extend `QualithmDeviceError`; each subclass exposes a static `isError()` for
`instanceof`-free narrowing. `PlanLimitError` extends `ConnectionError`, so a `ConnectionError`
handler still catches it; `connect()` rejects with it, and `onError` reports it for a reconnect.

```ts
import { ClaimError, CredentialError, PlanLimitError } from "@qualithm/device"

try {
  await device.connect()
} catch (error) {
  if (CredentialError.isError(error)) {
    // missing or unreadable credential
  } else if (PlanLimitError.isError(error)) {
    // the team is at its plan's connected-device limit: check Usage in the app
  } else if (ClaimError.isError(error)) {
    // claim code rejected or endpoint unreachable
  } else {
    throw error
  }
}
```

## API Reference

Full API documentation is generated with [TypeDoc](https://typedoc.org/):

```bash
bun run docs
# Output in docs/
```

## Examples

See the [`examples/`](examples/README.md) directory for runnable examples:

| Example                                                           | Description                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------ |
| [`basic-usage.ts`](examples/basic-usage.ts)                       | Configure a device, generate a CSR, claim + connect    |
| [`error-handling.ts`](examples/error-handling.ts)                 | Typed error hierarchy and `isError()` narrowing        |
| [`credential-persistence.ts`](examples/credential-persistence.ts) | Crash-safe file store; reuse the credential on restart |
| [`softap-provisioning.ts`](examples/softap-provisioning.ts)       | Serve the claim exchange on the device's setup network |

```bash
bun run examples/basic-usage.ts
```

## Development

### Prerequisites

- [Bun](https://bun.sh/) (recommended), Node.js 20+, or [Deno](https://deno.land/)

### Setup

```bash
bun install
```

### Building

```bash
bun run build
```

### Testing

```bash
bun run test              # unit tests
bun run test:integration  # integration tests
bun run test:coverage     # with coverage report
```

### Linting & Formatting

```bash
bun run lint
bun run format
bun run typecheck
```

### Benchmarks

```bash
bun run bench
```

## Support

<!-- hub:support:start -->

For help, email [support@qualithm.com](mailto:support@qualithm.com). Report a vulnerability
privately, with
[the report form](https://github.com/qualithm/device-sdk-js/security/advisories/new).

<!-- hub:support:end -->

## License

Apache-2.0

<!-- hub:licence:start -->

The licence covers this SDK's code. Using Qualithm itself is covered by the
[Terms of Service](https://qualithm.com/legal/terms) and the
[Privacy Policy](https://qualithm.com/legal/privacy).

<!-- hub:licence:end -->
