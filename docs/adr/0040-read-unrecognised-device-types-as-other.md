# Read unrecognised Device types as Other

Status: accepted; to be implemented in NEM-192.

Device type is a fixed list with an Other value: light, switch, strip, lock, cover, fan, climate, contact, occupancy, sensor, other. Each adapter maps its own protocol's vocabulary onto that list at its boundary, as ADR-0002 does for descriptors, so words like Zigbee2MQTT's `router` or `enddevice` never reach the domain or the clients. Anything a reader doesn't recognise becomes Other: in Core when it reads a stored value, and in Access Clients when they read the wire. Device type only chooses how a Device is shown, so an older client showing a generic icon for a newer type is the right outcome. This is not an ADR-0016 incompatibility, which covers requests the Controller can't perform and state a client can't interpret.

## Considered options

- **A strict enum on the wire.** Rejected. Adding a Device type would become a protocol-incompatible change, and older Access Clients would drop Devices they could otherwise show and control.
- **Keep an open string and normalize better.** Rejected. Clients would still have nothing reliable to choose a presentation from, and the dashboard would keep guessing from names and models.
- **A CHECK constraint on the column.** Rejected. Adding a Device type would need a schema migration, and Core's own type already guards what it writes. Reading unrecognised values as Other also covers rows restored from an older backup.
