# Reach the Controller over Local links instead of LAN certificates

Status: accepted; implemented in NEM-318. Amended on 2027-01-01 to let Matter commissioning and Matter Wi-Fi setup run over the Relay (see "Actions that need a Local link").

This supersedes the LAN TLS paragraph of ADR-0009. It amends ADR-0011 (Convex keeps no ACME records), ADR-0023 (one protocol, now one envelope format on every path), ADR-0034 (the LAN-only actions become a Local link rule), ADR-0039 (how Presence is proven), ADR-0042 (the Service log tail runs only on a Local link) and ADR-0043 (how clients read Update status while Core is down).

The web dashboard runs on `https://app.nemu.sh`, so the browser only lets it reach the Controller over a connection it trusts. Until now that meant a publicly trusted certificate per Controller: a `nemu-<id>.lan.nemu.sh` hostname, DNS-01 orders through Convex with Vercel DNS credentials, a renewal loop, and a self-signed fallback that made first setup start with a "Trust controller" page. Pairing doesn't need any of it. The Controller already proves who it is by signing with its identity key, which the client checks against the Controller ID (ADR-0041), and Relay envelopes are already sealed end to end (ADR-0001). TLS was there only because browsers demand it.

We drop LAN certificates entirely and reach the Controller over a **Local link**: a direct connection over the Home network.

- **Browser.** A WebRTC data channel to Core. The browser and Core exchange offers through a short-lived Convex mailbox that signed-in Accounts can use before pairing. Core signs its offer, including its DTLS fingerprint, with its identity key. Only host addresses are offered, with no STUN or TURN, so a Local link is always a direct LAN path. Away from home the browser uses the Relay.
- **Mobile app.** A plain WebSocket to Core, found over mDNS or a typed IP address, trusting only the Controller key it pinned at pairing. It needs no internet, so ADR-0003 still holds.
- **One message format.** Every request from an Access Client, on every path, is a sealed, signed envelope. The action set becomes the only Access Client API. The HTTP API for Access Clients and Local sessions are retired. Core keeps plain HTTP only for health, identify and the WebSocket upgrade, and stops serving TLS.
- **Presence.** Core tags each request with the path it arrived on. Some actions require a Local link. "Actions that need a Local link" below lists them.
- **Updater.** While Core is up, the browser asks Core to set up a second WebRTC link to the Updater. Core passes the offer over the Unix socket and vouches for the Updater's answer in its own signed response, so the link stays open while Core is paused or restarting. The Updater accepts offers only from its socket. The app reads the ADR-0043 status body over plain HTTP on 6369. The LAN certificate file, CORS and private-network-access headers go.
- **Convex.** It loses the LAN hostname, LAN IP, certificate and CSR fields, the ACME accounts, the DNS-01 flow, and the Vercel DNS credentials. It gains only short-lived connection offers, which are traffic metadata under privacy rule 3, and lists unclaimed Controllers by public IP only while their Claim window is open.

## Actions that need a Local link

Amended on 2027-01-01 (NEM-619). This ADR first kept every Matter and Wi-Fi action on Local links. That carried over ADR-0034's interim limit, which existed because Convex could read Relay envelopes. They are now sealed end to end (ADR-0001, NEM-63), so Convex can't read a pairing code or a Wi-Fi password, and the reason for the limit is gone.

**Allowed over the Relay, for Owners and Members:** starting Matter commissioning, and reading or saving the Matter Wi-Fi network. Authorization is the same as on a Local link. Each commissioning started over the Relay writes the Audit log entry ADR-0034 describes, with no Device identifiers, pairing code or credentials. Reading Matter Wi-Fi returns whether a network is saved and its name, never the password, on either path.

**Still only on a Local link:**

- **Presence checks:** First-Owner claim, Local pairing (including accepting an Invitation), Recovery Key recovery and deleting a Home. Reaching the Controller over the Home network is the proof.
- **Controller Wi-Fi:** scanning, joining, confirming and forgetting the network the Controller itself uses (ADR-0054). This is not Matter Wi-Fi. A wrong change can cut the Controller off, and the Owner must be there to confirm it.
- **Recovery Key and Home files:** replacing the Recovery Key, saving or reading a local backup, and restoring a Home.
- **Direct connections:** the Service log tail (ADR-0042) and opening an Updater link.

Everything else works the same on both paths. A new action that needs a Local link is added to this list, with its reason.

The limit on Matter stays in Core and the clients until NEM-98 ships. Until then, Core refuses these actions over the Relay with `unsupported_action`.

We considered keeping the limit as defense in depth. Someone who records Relay envelopes and later gets the Controller's private key could open them and read a Wi-Fi password. We accept that: the same person could already open every other recorded request. Keeping the limit would leave a person whose phone fell back to the Relay unable to add a Device they are standing next to, which is the case ADR-0034 set out to fix.

## Considered options

- **Keep certificates as an optional fallback.** Rejected. It keeps every cost (DNS credentials in Convex, the CSR loop, hostnames) for a path nobody needs once Local links work.
- **Chrome's Local Network Access** (plain HTTP to the LAN after a permission prompt). Rejected. It works only in Chromium browsers and swaps one prompt for another.
- **Serve the dashboard from the Controller over HTTP.** Rejected. An insecure page loses Web Crypto, service workers and sign-in.
- **WebRTC for the mobile app too.** Rejected. Setting up the connection would need the cloud, which breaks control during internet outages, and a native app has no mixed-content or certificate limits to work around.
- **Keep HTTP and Local sessions, and add an encrypted channel underneath.** Rejected. It leaves two ways to authenticate an Access Client and two surfaces to secure.
- **The Updater sets up its own links through Convex.** Rejected. It would need Convex credentials and a cloud path to the Updater, which ADR-0043 rules out.

## Consequences

- The web dashboard needs internet to open a Local link. It already needed internet to load.
- A browser opened while Core is already down for an Update shows "Restarting…" until Core answers. The app still sees the live step.
- `nemu-core` runs with host networking so it can offer its real LAN addresses for WebRTC.
- The app needs iOS's Local Network permission and a cleartext exception for local addresses. Security comes from the envelopes, not the transport.
- The Controller's signed registration no longer carries a LAN IP or hostname, so its wire format and test vectors change.
- Clients and Controllers switch together, with no period in which both protocols work. This lands before the Open Beta.

## Implementation notes

- **One crate, one port per endpoint.** The WebRTC endpoint is the `local-link` crate (`nemu-local-link`, ADR-0038). Every link of an endpoint shares one UDP port: Core's 6368 and the Updater's 6369. With host networking, the LAN must reach TCP and UDP 6368 and TCP and UDP 6369.
- **Link limits.** Core's WebRTC endpoint holds at most 4 unclaimed links per Account, for offers from a browser that hasn't paired yet. Once an Access Client's request claims a link, the link no longer counts against its Account; that Access Client holds at most 4 open Local links, whatever carries them, so two browsers on one Account each get their own.
- **Pushes take one path.** Capability changes and Access Client approval events go to an Access Client's watches on an open Local link if it has one, otherwise to its Relay watches, never both.
- **Update status is polled.** The browser reads the status body over its Updater link, and the app over plain HTTP on 6369, on the Update follower's poll. The Updater pushes nothing.
- **Android cleartext is allowed for every address.** Android can't scope a cleartext rule to private address ranges, so the app permits it everywhere. Its cloud URLs are all `https://`, and Local links carry only sealed envelopes. iOS uses `NSAllowsLocalNetworking`.
- **Claim window discovery.** Convex lists an unclaimed Controller to Accounts on the same public network: its public IPv4 address, or its IPv6 /64 prefix, kept only while the Claim window is open.
- **No pairing token in the clear.** A Local link's handshakes aren't sealed, and the app's link is plain `ws://`, so every `nemu-pairing` token is sealed to the Controller. A signed run seals it in the pair request. A Recovery Key run starts with the same signed start and seals the token to it (HPKE info `nemu-recovery-token-v1`), so a listener on the LAN can't replay it into a signed run.
- **The Updater link's status body.** Each `{"type":"status","read":n}` message gets the status body that plain HTTP on 6369 serves, plus the same `read` number, so the browser matches a reply to its read. The browser's keepalive needs no reply.
- **Retired Convex fields stay optional.** The `controllers` table keeps its LAN address, hostname and certificate fields optional so older rows still match. Nothing writes them, and `migrations:clearLanTlsFields` clears them. They leave the schema once that migration has run in every deployment.
- **Dropped HTTP routes.** The audit log, History budget and History health routes went with Core's authenticated HTTP API, with no sealed request in their place yet.
- **Home deletion is deferred.** No handshake or sealed request deletes a Home. Canary had none either.
- **Delete `*.lan.nemu.sh` records before revoking Convex's Vercel token.** Each record maps a Controller ID to a private LAN IP, and nothing in the system can remove them after this change. Before Convex's Vercel token is revoked or unset, list every `*.lan.nemu.sh` record in the Vercel DNS zone and delete it. The zone listing finds them all, so this doesn't depend on Convex's `lanHostname` values.
