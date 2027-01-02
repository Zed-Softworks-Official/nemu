# Nemu

Nemu manages smart homes through a controller in each home and cloud services for access outside the home network.

## Language

**Home**:
A smart-home environment managed by one Controller. One Account can access multiple Homes.

**Home timezone**:
The IANA timezone that defines a Home's calendar days and months. Historical buckets retain the Home timezone under which Nemu created them.

**Controller**:
The Nemu installation that manages one Home.

**Private alpha**:
The current product stage, in which access remains limited by a waitlist while Nemu completes the published beta requirements.

**Public beta**:
The product stage that begins when every beta requirement passes its acceptance checks and Nemu removes the waitlist.

**Controller identity**:
The cryptographic identity that a Controller creates and holds locally to prove which Home it represents.

**Controller ID**:
The public name of a Controller identity, computed from its identity key, so no other identity can hold it. Restoring a Home keeps the Controller ID.

**Controller instance**:
One active installation running under a Controller identity. Restoring a Home retires the previous Controller instance and creates a new one.

**Identity epoch**:
A generation number that identifies the active Controller instance for a Home.

**Account**:
A person's Nemu identity. An Account can have Memberships in multiple Homes.

**Membership**:
The relationship between one Account and one Home. A Membership has the Owner or Member role.

**Owner**:
The Membership role that can manage Devices, access, networking, updates, backups, and Relay configuration for a Home. All Owners are peers, and a Home must retain at least one Owner.

**Member**:
The Membership role that can commission, control, and remove Devices and manage Rooms but cannot administer the Home or its access. A Member can revoke their own Access Clients or leave the Home.

**Access Client**:
An authorized browser profile or native app installation that belongs to one Membership. Each Access Client is authorized and revoked separately.

**Access Client tombstone**:
The retained identity and public keys of a revoked Access Client. A tombstone prevents the old identity from receiving a new authorization.

**Access Client revocation**:
The Controller ending one Access Client's authorization. Clearing an Access Client's stored credentials on the phone or browser alone does not revoke it.
_Avoid_: Unpair, forget

**Leaving a Home**:
An Account ending its own Membership in a Home. Every Access Client of that Membership loses access, and the last Owner cannot leave.

**Access grant**:
A Controller-signed authorization that binds an Access Client's public keys to one Membership. The grant remains valid until the Controller revokes it.

**Local link**:
A direct connection from an Access Client to the Controller over the Home network, whose traffic never passes through the cloud. It carries the same Controller requests as the Relay, and reaching the Controller over one is the proof of being in the Home.
_Avoid_: Local session, LAN connection, LAN API

**Controller request**:
One sealed, signed request from an Access Client to the Controller. It is the same on a Local link and over the Relay, and it is the only way an Access Client asks the Controller for anything.
_Avoid_: Relay action, API call

**Controller session**:
A short-lived authorization Convex gives a Controller after the Controller signs a challenge with its Controller identity key.
_Avoid_: controller JWT, registration secret

**Local pairing**:
An Access Client receiving its Access grant from the Controller over a Local link. It requires a signed-in Account and one source of authority: a First-Owner claim, an Invitation, or the Account's active Membership (an Owner's or a Member's). No typed code is involved.
_Avoid_: Pairing code, code pairing

**Claim window**:
The period after a new Controller first registers, after an OS-level reset (on nemuOS, a Factory reset), or after an unclaimed Controller restarts, during which an unclaimed Controller accepts a First-Owner claim.

**First-Owner claim**:
A signed-in Account on the Home network taking ownership of an unclaimed Controller during its Claim window.

**Access Client approval**:
An existing Access Client of the same Membership, or an Owner, allowing a new Access Client to pair. Only a pairing request made over the Relay needs one (ADR-0039): Local pairing needs no approval, and neither does accepting an Invitation, because the Invitation is the Owner's approval.

**Channel handoff**:
A paired Access Client on one dashboard authorizing a new Access Client for the same Membership on the other channel's dashboard. It is not Local pairing and is not a Presence check.
_Avoid_: Canary pairing, origin transfer

**Invitation**:
An Owner's request to add an Account to a Home. An Invitation identifies the Account but grants no access until the Account accepts it from the Home network.

**Recovery Key**:
An offline secret that can authorize a new Owner Access Client when used from the Home network. It also unlocks the Backup key through a separate cryptographic derivation. It is the only secret an Owner keeps for a Home.
_Avoid_: Backup password, backup passphrase

**Home backup**:
An encrypted archive containing the local identity, local data including retained History, adapter state, configuration, and release information needed to recreate the same Home. The same archive is either saved as a file by an Owner or kept as a Cloud backup. The Controller signs every Home backup with its identity key, and a Controller restores only a backup signed by the Controller it came from.
_Avoid_: Snapshot, export

**Backup key**:
The key that encrypts a Home's backups. It has a generation number, and a new generation replaces it whenever someone stops being an Owner. The Controller and every Owner Access Client hold it, and the Recovery Key can unlock it when none of them is left.
_Avoid_: Recovery Key, backup password

**Local backup**:
A Home backup an Owner saves as a file on their own device over a Local link. The Controller keeps only a record of it: when, by whom, its size, Release and Backup key generation.
_Avoid_: Export, download

**Restore a Home**:
Restoring a Home backup onto an unclaimed Controller during its Claim window, instead of a First-Owner claim. It needs the Backup key from an Owner Access Client or the Recovery Key.
_Avoid_: Migration, import

**Cloud backup**:
A Home backup that the Controller stores in Convex on a schedule, for a Covered Home. Convex cannot read it.
_Avoid_: Remote backup, sync

**Plan**:
The subscription tier of an Account: Community, Nemu Cloud or Nemu Cloud Plus. A Plan belongs to an Account, not a Home, and pays only for hosted services. Everything local is free on every Plan. The stored values are `community`, `supporter` and `whale`.
_Avoid_: Tier, subscription level, Supporter, Whale

**Covered Home**:
A Home that gets hosted services, because the Plan of one of its Owners covers it or its Trial is active. Each Plan covers a limited number of the Homes its Account owns. Members' Plans never count.
_Avoid_: Paid Home, premium Home

**Trial**:
The one 30-day period in which a Home gets Nemu Cloud without a card. It belongs to the Home, not an Account, and a Home never gets a second one.
_Avoid_: Free plan, demo

**Room**:
A named physical area in a Home. A Device belongs to one Room, and its Components inherit that Room unless assigned to another Room.
_Avoid_: Group

**Device**:
An IoT unit that a Home can observe or control through Nemu. A phone, laptop, or other computer used to open the dashboard is not a Device.

**Device tombstone**:
The retained identity and metadata of a removed Device. A tombstone can restore history and metadata after a trustworthy protocol identity returns, but it is not an active Device.

**Component**:
An independently addressable part of a Device, such as one outlet in a power strip. Capabilities can belong to either a Device or a Component.

**Capability**:
A protocol-independent kind of state or control that a Device supports. Each Capability has a stable identity, kind, value type, unit, access rules, constraints, physical scope, and optional Component.

**Capability observation**:
An immutable value report for one Capability with distinct observation and receipt times. Its identity and observation time remain stable across retries and retained replay.

**Gauge Capability**:
A numeric Capability whose value describes a condition at one observation time and may rise or fall. Power, voltage, and current are Gauge Capabilities.

**Energy counter**:
A cumulative imported-energy or exported-energy Capability. Its value is nonnegative and remains monotonic within one Meter epoch.

**Scope total**:
A direct Capability that measures an entire Home, Device, or Component. Core never creates a Scope total by adding child Components; ambiguous direct Capabilities remain separate series.

**Device type**:
A presentation category that selects an icon and default layout for a Device. Device type does not determine controls or behavior. A Device whose category Core can't name has the Device type Other.

**Device state**:
The current typed values and availability of a Device's Capabilities. Each snapshot has a State epoch and revision.

**State epoch**:
An identifier for one in-memory Device-state lifetime. Clients discard cached state when Core rebuilds state under a new State epoch.

**Capability availability**:
The period during which one Capability has a current, usable value. It is independent of whether other Capabilities on the same Device are available.

**Trustworthy time**:
A Controller clock state accurate enough to validate observation times and run scheduled Automations.

**Command**:
A request to set one or more Device Capability values. Canonical Commands express absolute desired values.

**Identify**:
A one-off request that makes a Device signal its physical location, such as by blinking. It changes no Capability value and is not a Command.

**Device setting**:
A configuration value that a Protocol adapter reads and writes on a Device, such as power-on behaviour or fade duration. It is not a Capability: it has no History and is not an Automation target.

**Control surface**:
The product experience for frequent, live observation and direct control of Devices and Rooms. Both the mobile app and dashboard provide a Control surface; mobile is the primary one.

**Management surface**:
The product experience for configuration, administration, bulk work, long-form History, diagnostics, and other desktop-shaped workflows. The dashboard is the primary Management surface.

**Stable dashboard**:
The web dashboard published from Stable, served at `app.nemu.sh`. It manages Homes on the Stable Release channel.

**Canary dashboard**:
The web dashboard published from Canary, served at `canary.nemu.sh`. It manages Homes on the Canary Release channel. It is not a Release: no Home installs it.
_Avoid_: Canary build, dashboard preview

**Command outcome**:
The result of a Command. `accepted` is transitional, while `confirmed`, `rejected`, `failed`, and `unconfirmed` are final outcomes.

**Command ledger**:
A bounded record of Command IDs and outcomes used to prevent duplicate dispatch and answer retries.

**Capability manifest**:
A description of the Capability identities, constraints, contract versions, and operations shared by Core and a Protocol adapter.

**Protocol adapter**:
An isolated Controller process that integrates one IoT protocol, or a family of local device APIs, and translates it to and from Nemu's canonical model. Matter, Zigbee, and Wi-Fi each have one Protocol adapter. Wi-Fi alone is not a device protocol: the Wi-Fi Protocol adapter hosts every Wi-Fi integration.

**Wi-Fi integration**:
A first-party driver for a specific local device API or device family within the Wi-Fi Protocol adapter. The initial compatibility list contains Elgato Key Light and Key Light Air (first generation). Commissioning a Wi-Fi device does not make it exclusive to the Home: other apps and Homes on the network can still control it. Nemu does not support third-party or user-installed adapter plugins.

**Wi-Fi setup**:
Giving a new Wi-Fi device the network name and password it needs to join the Home network, before Commissioning. Nemu stores neither.
_Avoid_: Onboarding, provisioning

**Nearby device**:
A device that a Protocol adapter can see on the network but that is not a Device in this Home. A Nearby device on the compatibility list can be commissioned; others are shown as unsupported.
_Avoid_: Discovered device

**Commissioning**:
Adding a device to a Home as a Device through its Protocol adapter, started explicitly by an Owner or Member. Matter pairing, Zigbee permit-join, and adding a Wi-Fi device are all Commissioning.
_Avoid_: Pairing (reserved for Access Clients), adopting

**Matter Wi-Fi credentials**:
The Wi-Fi network name and password the Controller stores for Matter Commissioning of Wi-Fi Matter devices. They are unrelated to Wi-Fi integrations.
_Avoid_: Wi-Fi credentials, Wi-Fi settings

**Automation**:
A Controller-local rule with triggers, conditions, and actions over canonical Capabilities. Core persists and evaluates Automations and executes their actions through the same Command path used for direct control. Each action is a Command to one Device.

**Time trigger**:
An Automation trigger that fires at a time of day on chosen weekdays, once at a set date and time, or at sunrise or sunset with an offset. Times are read in the Home timezone.

**State trigger**:
An Automation trigger that fires when a Capability's value changes into a matching value or crosses a threshold, optionally only after it has stayed that way for a set time. It fires once on the transition into the matching state, not again while the state stays matched.

**Automation condition**:
A check that must hold when a trigger fires for the Automation to run: a time window, a weekday, or a Capability state. Every condition of an Automation must hold. A condition on an unavailable Capability is not met.

**Home location**:
Coarse coordinates, set by an Owner, that the Controller uses to compute sunrise and sunset for the Home. It stays on the Controller and in the encrypted Home backup.

**Automation run**:
One firing of an Automation, with whether it ran on time, ran late, or was skipped, and the Command outcome of each action. The Controller keeps a bounded record of Automation runs.

**History**:
Normalized Capability observations and derived rollups stored on the Controller under retention, downsampling, and disk-budget rules.

**History rollup**:
A time-bounded summary of Capability observations that preserves the measurements, coverage, Meter epochs, and gaps required by that Capability kind.

**History budget**:
The maximum Controller storage allocated to History. A separate free-space floor protects Commands, updates, and normal Controller operation.

**Estimated energy**:
Energy inferred by integrating power observations rather than by comparing cumulative energy readings. Estimated import and Estimated export are separate results for bidirectional power.

**Measured energy**:
Energy calculated from nonnegative changes in cumulative energy readings within one Meter epoch. It is unknown across a History gap, unavailable period, or uncertain Capability identity.

**Imported energy**:
Nonnegative energy delivered into the measured scope. It remains distinct from consumption and Exported energy.

**Exported energy**:
Nonnegative energy delivered out of the measured scope. It is never subtracted from Imported energy unless a caller explicitly requests a future net-energy metric.

**Meter epoch**:
An uninterrupted period during which one cumulative energy meter remains monotonic. Consumption is never calculated across Meter epochs.

**Home meter**:
A designation of at least one power, imported-energy, or exported-energy Capability as authoritative for a Home's total. All selected Capabilities belong to one Device or Component and measure the same physical scope.

**Home-meter designation period**:
An immutable interval during which one Home-meter designation defines Home results. Designation periods never reinterpret earlier Capability History.

**History gap**:
A period during which History recording was lost or suspended. Source unavailability and other reasons that no usable observation existed are Missing intervals, not History gaps.

**History health**:
The Controller's current ability to admit and retain eligible Capability observations.

**History coverage**:
The share of a bucket's actual elapsed duration covered by usable observations. Missing intervals and History gaps reduce coverage rather than count as zero.

**Missing interval**:
A period with no usable result because the source was unavailable or stale, no Home meter was designated, or a Meter-epoch or designation boundary prevented calculation.

**History availability**:
The retained portion of one History series that can still be queried. Its `availableSince` can move forward even though its permanent `recordingSince` does not change.

**History query snapshot**:
A complete History query result fixed to one `asOf` instant and one consistent version of retained data. Pagination does not change either.

**Capability freshness**:
The period after a Capability observation during which the value remains current enough for live display and derived results.

**History eligibility**:
Whether a Capability has the identity, constraints, and time metadata required for its observations to enter History. A History-ineligible Capability can still have a current value.

**Unattributed remainder**:
The portion of a Home-meter result not explained by an aligned, non-overlapping Contributor set. It exists only when the participating meters provide enough coverage and accuracy metadata.

**Contributor set**:
A collection of aligned meter results whose physical scopes are known not to overlap. A parent meter and its child meters cannot belong to the same Contributor set.

**Diagnostic log**:
A bounded Controller-local record of raw protocol payloads used for troubleshooting. It is not History or Product analytics.

**Relay**:
The short-lived cloud path used when an Access Client cannot reach a Controller over a Local link. Relay envelopes are encrypted end to end and contain no durable home model or history.

**Presence check**:
An operation the Controller accepts only over a Local link, as proof of being in the Home. A First-Owner claim, Local pairing of a new Access Client (including accepting an Invitation), Recovery Key recovery, and deleting a Home are the only Presence checks. Most other authorized operations work the same over the Relay, including Commissioning and Matter Wi-Fi credentials. ADR-0044 lists the few that need a Local link for another reason, such as changing Controller Wi-Fi.

**Release channel**:
The stream of Releases assigned to a Home. Stable is the default; an Owner can move a Home to Canary, and the Home installs that channel's Release only when it is newer than the installed Release.

**Release**:
A publication of the whole Controller platform on one Release channel, identified by one Platform version. It selects the version of every service the Home runs, together with the stack files for that version.
_Avoid_: Platform image, update bundle

**Platform version**:
The identity of one Release, shared by every service and stack file in it. A Release candidate's Platform version names the Stable Release it precedes and orders before it.
_Avoid_: Crate version, image tag

**Release candidate**:
A Canary Release offered for promotion to Stable. It keeps its own Platform version after promotion.
_Avoid_: Canary build, prerelease, beta

**Promotion**:
The publication of a Release candidate's unchanged build as a Stable Release with its own Platform version.
_Avoid_: Rebuild, stable cut

**Hotfix Release**:
A Stable Release whose build was not a Release candidate.
_Avoid_: Patch, emergency promotion

**Release manifest**:
The published description of one Release on a Release channel.
_Avoid_: Compose tarball, image tag

**Nemu-owned setting**:
A service setting that belongs to the Controller platform and that a Release may change. Device identity and protocol network state remain Home data.
_Avoid_: Default, config key

**Stack file**:
A Controller file that defines how the platform runs and that a Release may replace.
_Avoid_: Config file, compose file

**Home data**:
Secrets, protocol network state, and stored Home state that belong to the Home and survive a Release.
_Avoid_: Volume, local config

**Updater**:
The part of a Controller installation that installs Releases for that Home. On nemuOS it also installs OS releases.
_Avoid_: Watchtower, update service

**Log reader**:
The part of a Controller installation that reads and redacts Service logs for Core. It only reads logs and has no other duties.
_Avoid_: log daemon, log agent, log monitor

**Archiver**:
The part of a Controller installation that takes, encrypts and restores Home backups. It can make backups but cannot read them without a key given for one restore.
_Avoid_: Backup daemon, backup service

**Restarter**:
The part of a Controller installation that restarts Controller services that are down, by itself or when an Owner asks. It restarts services and has no other duties.
_Avoid_: Watchdog, supervisor, service manager

**Service restart**:
One attempt to bring back a Controller service that is down. It is automatic when the service is running but has stopped answering, or manual when an Owner asks for it. It never interrupts an Update, an OS update, a Home backup or a Home restore, and it changes no Release or Home data.
_Avoid_: Reboot, reset, redeploy

**Updater wrapper**:
The small host supervisor that starts the installed Updater and falls back to the previous Updater binary when the installed one fails. It also holds the pinned release-signing key.
_Avoid_: Watchdog, launcher

**Maintenance mode**:
A short Controller state in which the Home stops admitting Commands and quiesces adapters, while an Update or a Home restore replaces its data. It lasts until the Home passes its health gate. Taking a Home backup does not need it.
_Avoid_: Downtime, Update window

**Rollback snapshot**:
The restorable copy of Home data taken before the Release now installed. It remains until the next Release replaces it.
_Avoid_: Home backup, checkpoint

**Update**:
One run of the Updater in Maintenance mode that installs a Release or rolls one back. Checking for, downloading, or offering a Release is not part of an Update.
_Avoid_: Upgrade, deploy

**Update result**:
How the most recent Update ended: the Release was installed, the Home was rolled back (with a reason), or the rollback is stuck.
_Avoid_: Update log, install status

**nemuOS**:
The operating system image Nemu builds for a Controller. It is the only supported way to run one.
_Avoid_: NemuOS, Nemu OS, Firmware, Nemu image, Ubuntu install

**OS release**:
One publication of nemuOS on a Release channel, identified by an OS version. It ships separately from Releases, and a Home's Release channel covers both.
_Avoid_: Firmware, image update

**OS version**:
The identity of one build of nemuOS, separate from the Platform version. Stable gets an OS release under the same OS version Canary ran, so there are no OS candidates.
_Avoid_: Platform version, image tag, build number

**System slot**:
One of the two copies of nemuOS on a Controller's drive. One is active and the other is the spare.
_Avoid_: Partition, A/B side, bank

**OS update**:
One run of the Updater that writes an OS release to the spare System slot, restarts the Controller into it, and confirms it or falls back to the previous slot. It is not an Update: it changes no Release and no Home data.
_Avoid_: Update, upgrade, firmware update

**Trial start**:
The first start of a newly written System slot, before the Controller confirms it.
_Avoid_: Test boot, tryboot

**Update window**:
The daily period, in the Home timezone, in which the Controller may restart for an automatic OS update. It doesn't limit when Releases install.
_Avoid_: Maintenance window, Maintenance mode, schedule

**Controller restart**:
The whole Controller powering down and starting again. It is not a Service restart.
_Avoid_: Reboot, Service restart

**Controller Wi-Fi**:
The Wi-Fi network the Controller itself joins on nemuOS. It is not Wi-Fi setup, which is for Devices, and not Matter Wi-Fi credentials.
_Avoid_: Wi-Fi setup, Wi-Fi settings, Home Wi-Fi

**Factory reset**:
The OS-level reset on nemuOS, asked for from a USB stick at the Controller. It erases Home data and leaves an unclaimed Controller with a new Controller identity.
_Avoid_: Wipe, reinstall, Controller restart

**Support access**:
An SSH server on nemuOS that accepts one public key, named in a file on a USB stick. It is on until the stick is removed and the Controller restarts.
_Avoid_: Remote support, debug mode, backdoor

**Product analytics**:
Optional, cloud-bound usage and error reporting. Product analytics are disabled by default and require an explicit choice during setup.

**Error reporting**:
The Controller's part of Product analytics: scrubbed, pseudonymous runtime errors and crashes sent to the cloud only after an Owner consents for the Home.
_Avoid_: Observability, telemetry, crash reporting

**Controller health metrics**:
Controller-local operational readings such as CPU temperature, CPU and memory use, disk use, database size, History budget, the status of each Controller service, and the Controller's Relay and Convex links. Every Membership can read them. They support maintenance and updates and are distinct from Product analytics.

**Health trend**:
The Controller's 24-hour record of its own Controller health metrics and service-status changes. It is not History, does not count toward the History budget, and is not part of a Home backup.
_Avoid_: Health history, metrics history

**Controller health alert**:
A push notification that tells an Owner's phone that the Controller needs attention or has recovered. Each Owner turns it on for one phone and one Home. It never says what is wrong or which Home it is about.
_Avoid_: Health notification, system alert

**Audit log**:
An Owner-only, Controller-local record of security and administrative changes. Audit records follow explicit retention rules and are not Product analytics.

**Service log**:
A Controller service's own operational output, redacted under the same rules as a Support bundle. Only Owners can read it. Nemu reads it from the service when asked and never stores, backs up, or uploads it. It is distinct from the Diagnostic log and the Audit log.
_Avoid_: Docker logs, container logs

**Support bundle**:
An Owner-exported archive of Controller health and redacted local logs used for troubleshooting. It contains no private keys, credentials, Device identifiers, Commands, or Device state and is never uploaded automatically.
