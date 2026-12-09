# Build the Wi-Fi Protocol adapter in Rust

Status: accepted. Applies the Protocol adapter boundary from ADR-0002 and ADR-0019.

The Wi-Fi Protocol adapter is a Rust crate under `platform/`, one process that hosts every Wi-Fi integration. ADR-0036 moved the Matter adapter to TypeScript only because matter.js is the one mature Matter stack. Wi-Fi integrations need nothing like that: the first one, Elgato Key Light, needs only mDNS and plain HTTP. Core already parses adapter payloads in Rust, so Core and the adapter share those payload types through one crate and can't drift apart. A Rust process also uses a fraction of a Node process's memory on a small Controller.

## Considered options

- **TypeScript, reusing the Matter adapter's MQTT bus, payload validators and health check.** Rejected because sharing the payload types with Core prevents more drift than reusing the adapter-side code saves, and the memory cost of a second Node process buys nothing here.

## Consequences

Protocol adapters are written in two languages. Code shared by adapters belongs to whichever language the adapter uses. Nemu does not move it into a cross-language package. Anything both languages must agree on goes in the MQTT contract.
