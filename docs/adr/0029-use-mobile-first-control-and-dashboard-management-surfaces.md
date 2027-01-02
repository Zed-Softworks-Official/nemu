# Use mobile-first Control and dashboard Management surfaces

Nemu will make the mobile app the primary Control surface for everyday live Device and Room control and essential Device setup. The dashboard retains the same ordinary direct control as a secondary Control surface, and is the sole full Management surface for membership administration, Automations, detailed History and energy analysis, diagnostics, detailed Controller health, networking and Relay configuration, Release channel changes, backups and restores, and bulk operations. Mobile supports Home selection, separate per-Home Access Client pairing, self-revocation, leaving a Home, Device commissioning, Device renaming, Room assignment, and removal, and Room creation, renaming, and deletion. Deleting a Room on mobile or the dashboard moves every Device in it, and every Component assigned to it, to one chosen Room or to No Room and deletes it in one step. Nemu has no user-defined Group model initially; Rooms are its only control grouping. Focused mobile summaries and alerts are allowed, but dense configuration, drill-down analysis, and bulk work are not.

The first mobile delivery is a complete live-control loop: Home selection and pairing, a Room and Device list, current state, individual Capability controls, and Command feedback. When the Controller is unreachable over both LAN and Relay, mobile marks cached state stale, disables controls, and does not queue Commands for later execution. Device setup and other mobile workflows follow this slice. A lower-friction BLE Access Client-pairing flow follows the first slice; it is distinct from mobile-assisted Device commissioning. Mobile awareness is in-app only initially and does not send operating-system push notifications.

## Amended mobile scope

Amended on 2026-11-23 for the mobile redesign. Mobile Settings shows every Membership the installed Release and whether a newer one is available. Owners also get Install update and Roll back, whether the Relay is connected, and a Controller health summary; these work the same over LAN and Relay. Mobile shows or hides Owner-only actions using the Membership role the Controller reports for the current session, and Core still enforces every permission (ADR-0005, ADR-0006). Changing the Release channel, backups and restores, Membership and Invitation management, networking, Automations, diagnostics, and bulk work stay dashboard-only.

## Amended System screen

Amended on 2026-11-30 for the System page. Mobile has a read-only System screen in the drawer, not a tab, because tabs are reserved for daily use. It shows every Membership the current Controller health metrics and service status over LAN or Relay. It has no trends, diagnostics, logs, or actions; the dashboard System page keeps the 24-hour trends, and diagnostics and Support bundle export stay dashboard-only. The Controller health rows leave mobile Settings. Health alerts remain in-app and display-only until a later amendment adds push notifications.

## Amended Service logs

Amended on 2026-11-30 for Service logs (ADR-0042). For Owners only, a tap on a service on the mobile System screen opens that service's Service log in a read-only sheet: live tail over LAN, a snapshot over Relay. Members can't open it. Search, time ranges, download, and every other diagnostic stay dashboard-only. This replaces "logs" in the System screen amendment above; the rest of that amendment stands.

## Amended Controller network

Amended on 2027-01-01 for Controller Wi-Fi (NEM-566). Mobile Settings shows every Membership how the Controller is connected, over LAN or Relay. Owners on a Local link also join, change and forget Controller Wi-Fi there, because the phone is often the only Access Client in reach while a Controller moves to another network. This replaces "networking" in the lists of dashboard-only work above; Relay configuration stays dashboard-only.

## Amended Controller health alerts

Amended on 2027-01-01 for Controller health alerts (NEM-233). An Owner can turn on operating-system push notifications for Controller health in mobile Settings, for one phone and one Home at a time. They are off until the Owner turns them on and the phone allows notifications. This replaces "in-app only" above and "in-app and display-only" in the System screen amendment, for Controller health only. Members get no push notifications, and Automations and Devices send none.

Amended by ADR-0055 (NEM-615): Convex sends these only for a Home that a paid Plan or a Trial covers. Other Homes still see Controller health in the app. An Owner's choice is kept while the Home isn't covered, and alerts start again when it is.

Core raises an alert when a health metric or a service has been in warning or critical for 5 minutes, or when the Restarter gives up on a service (ADR-0053). Core leaves a service that the Restarter is still restarting to the Restarter, so a restart that works sends nothing. The Relay and Convex links raise no alert, because an alert can't leave while they are down. An alert isn't repeated while its condition lasts. A condition ends after 10 minutes clear of its warning threshold by a margin: 5 °C for the CPU temperature, 5 points for CPU load, and 3 points for memory and disk. Core reports one recovery when no alerted condition is left. Conditions that start together send one alert.

Core keeps what it has alerted on, and any alert it has not delivered, in a file on its own volume, outside Home backups and Rollback snapshots. A Core restart therefore neither repeats an alert nor loses its recovery. The 5-minute and 10-minute waits start again after a restart.

A notification holds no content. Core sends production Convex only the alert type, with its Controller session, and the session says which Controller it is. Convex sends one of two fixed texts through the Expo Push Service, "Controller needs attention" or "Controller health recovered". Neither names the Home, a service, a Device or a value. The only data in the notification is the ID of the phone's registration, so the app can open the System page of the right Home. Expo, Apple and Google learn that some Controller needs attention and which phone was told, and nothing else about the Home.
