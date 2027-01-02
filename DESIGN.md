---
version: alpha
name: Nemu
description: One design language for the Nemu landing page, dashboard and mobile app.
---

# Nemu design

Nemu has one design language on three surfaces. Scale, density and input method change between them. Color, type, shape, icons, states and words do not.

## Overview

Nemu is a house at night. The rooms are graphite, and blue is the light that is on. A sleepy chick in a nightcap looks after it. The interface is calm, exact and honest about what it does not know.

| Surface | Job | Density | UI source |
| --- | --- | --- | --- |
| Landing, `apps/web` | Explain Nemu to a visitor | Open, one idea per section | `@nemu/ui`, `components/landing` |
| Dashboard, `apps/dashboard` | Manage and inspect a Home | Dense, tables and grids | `@nemu/ui`, `components/dashboard` |
| Mobile, `apps/mobile` | Control a Home in one hand | One column, one task per screen | `components/ui`, `components/native-*` |

### Priority order

When two requirements compete, the earlier one wins:

1. The state shown is true. Stale, unknown and unconfirmed values say so.
2. The person can see what to do next.
3. The same concept has the same icon, color role and words on every surface.
4. The platform's own control, gesture and navigation.
5. Polish.

This file is the target, and some existing code misses it. It wins over that code and over any installed design skill. Bring the part you are changing into line, and name any other gap you notice in your report. Where this file is silent, follow the platform for behavior and the dashboard for looks.

## Work in four passes

1. **Frame.** Name who opens the screen, what they need to learn or do, and every state the data can be in: loading, empty, live, stale, failed, and not permitted. Done when each state has a planned look.
2. **Match.** Find the same concept on the other surface and read its code. Done when you can name its icon, color role, label and states, or you have confirmed it has no counterpart.
3. **Build.** Use the owner in [Components](#components) and the tokens. Done when every color is a token and every shared sentence comes from `@nemu/controller`.
4. **Inspect.** Render every state from pass 1, at 390px and at full width on web. Compare it with the other surface. Done when you have seen every state and can say what each border, icon, label and color means.

## Colors

[tokens.css](packages/ui/src/styles/tokens.css) holds every value. Dark is the primary theme, and mobile is dark only. NativeWind never applies the `.dark` block to the root, so [global.css](apps/mobile/src/global.css) repeats it, and [colors.ts](apps/mobile/src/constants/colors.ts) repeats the values that native props need as hex. Change them together. `pnpm agent:check` fails when they differ.

| Role | Token | Use |
| --- | --- | --- |
| Canvas | `background` | Page, screen and sheet |
| Surface | `card` | A group of related content |
| Floating | `popover` | Menus and dialogs |
| Quiet fill | `muted` | Icon tiles, tracks, pressed rows, log lines |
| Text | `foreground`, `muted-foreground` | Primary text, then supporting text |
| Light | `primary` | The main action, and anything on, online, healthy or selected |
| Caution | `warning` | Stale, degraded, unreachable, unconfirmed or needs attention. Nothing is lost, and the person can wait |
| Failure | `destructive` | Failed, refused, down, or an action that deletes |

- Blue means "on" or "do this". Healthy is `primary`. Nemu has no green and no `success` token.
- Give one action per view the filled `primary` button. Secondary actions are `outline`.
- A concept keeps its role everywhere. Show an unreachable Controller as `warning` on both surfaces. Show Relay as neutral, because it is a normal path.
- Pair each status color with a word. Put the color on the icon, the edge or that short word, and keep sentences in `foreground` or `muted-foreground`. In the light theme, `warning` is too pale for small text.
- On a `primary` fill, text and icons use `primary-foreground`.
- On mobile, Lucide icons, spinners, placeholders, navigator options and native controls take `colors.*` from `colors.ts`, not a class. Add a missing token there, and the check will tell you its hex value.
- A raw color is allowed only when it is data, such as the color of a bulb or the warm-to-cool track.

## Typography

Manrope is the only brand typeface. Use the system monospace face for IDs, versions, keys and logs, and for nothing else. Weights are regular, `font-medium` and `font-semibold`. Titles inside the product are `font-medium`. `font-semibold` belongs to the landing page and full-screen titles.

| Role | Dashboard | Mobile |
| --- | --- | --- |
| Page or screen title | `text-[1.75rem] leading-9 tracking-tight font-medium` | `text-xl font-medium` |
| Full-screen title, such as pairing | `text-2xl font-semibold tracking-tight` | `text-3xl font-semibold` |
| Section title | `text-lg font-medium` | `text-lg font-medium` |
| Card or row title | `text-base font-medium`, or `text-sm` in a dense row | `text-base font-medium` |
| Body, label, value | `text-sm` | `text-sm` |
| Meta | `text-xs text-muted-foreground` | `text-xs text-muted-foreground` |
| Statistic | `text-2xl font-medium tabular-nums tracking-tight` | same |

- Numbers that change or line up use `tabular-nums`.
- Prose longer than one line uses `leading-relaxed` and stays under about 65 characters per line.
- On mobile, import `Text` from `~/components/ui/text`. Manrope loads as one family per weight, and that component picks the family from the weight class.

## Layout

- Group with space first, then alignment, then a surface. Add a card only around content that belongs together, and never put a card inside a card.
- The steps are `gap-1` from a title to its detail, `gap-2` between buttons, `gap-3` inside a block, `gap-4` between cards, and `gap-6` between sections.
- Dashboard cards use the padding of `Card`, with `size="sm"` for tiles. On mobile, cards use `p-4`, screens `p-8` and sheets `p-6`.
- Dashboard pages are `Page`, then `PageHeader`, then content. The `(app)` layout owns page width.
- Every mobile target is at least 44pt on iOS and 48dp on Android. `Button` and `Input` already meet this. For anything smaller, add `hitSlop` and leave padding around the control, because Android clips `hitSlop` to the parent.
- A size class draws the same size on every surface. `font-size: 16px` in the mobile `:root` keeps it so, because NativeWind otherwise uses 14.

## Shapes and depth

- Every corner is `rounded-sm`. `rounded-full` is for circles and progress tracks. Native sheets use a corner radius of 4.
- A card is `bg-card` with a hairline edge: `ring-1 ring-foreground/10` on web, `border border-border` on mobile.
- Depth comes from the steps between `background`, `card` and `popover`. Add no shadow beyond the ones in `Card` and the floating web components.
- A notice may sit inside a card. It is the one bordered block that can.
- Keyboard focus is a solid `ring-ring`. At `/50` the ring falls under the 3:1 contrast minimum.

## Icons

Use Lucide everywhere, with the default stroke. The native tab bar is the exception: choose the SF Symbol and the Material symbol that show the same object.

| Concept | Icon |
| --- | --- |
| Home, Devices, Rooms | `Home`, `Lamp`, `DoorOpen` |
| Automations, Energy, System | `Workflow`, `Zap`, `Server` |
| Settings, switch Home | `Settings`, `ChevronsUpDown` |
| Light, climate, outlet, sensor or other Device | `Lightbulb`, `Thermometer`, `Unplug`, `Radio` |
| Battery, low battery | `BatteryMedium`, `BatteryLow` |
| Problem, offline | `TriangleAlert`, `ServerOff` |
| Retry or refresh, busy | `RefreshCw`, `LoaderCircle` |
| Add, edit, delete, close | `Plus`, `Pencil`, `Trash2`, `X` |
| Restart, log, backup | `RotateCw`, `Logs`, `Archive` |
| Connection: Home network, Relay, connecting, offline, needs a Plan | `House`, `Wifi`, `LoaderCircle`, `ServerOff`, `CloudOff` |
| Plan, Trial | `Cloud` |
| Access Client, person, people | `Laptop`, `User`, `Users` |
| Recovery Key or Backup key, owners only | `KeyRound`, `Lock` |
| Home meter, Device gone | `Gauge`, `CircleOff` |
| Pair by radio, scan a code | `RadioTower`, `ScanLine` |
| Search, filter, no match | `Search`, `ListFilter`, `SearchX` |
| Run or resume, pause, schedules paused | `Play`, `Pause`, `ClockAlert` |
| Live tail off: left the Home network, idle, ended | `WifiOff`, `TimerOff`, `CircleStop` |
| Download, copy, older lines left out | `Download`, `Copy`, `Scissors` |
| Included in a Plan | `Check` |
| Use current location, sign out | `LocateFixed`, `LogOut` |
| Step: done, current, upcoming | `CircleCheck`, `CircleDot`, `Circle` |
| Opens a page | `ArrowUpRight` on the dashboard, `ChevronRight` in a mobile row |

- Icons are 16px in buttons and rows, and 20px in tiles and notices. An icon tile is a `size-10 rounded-sm bg-muted` square, or `size-9` in a dense row.
- Add an icon when it identifies a Device, a state or an action. Otherwise use the word alone.
- A Device's icon comes from its type through `deviceKind` in `@nemu/controller`, never from its name.
- A status icon appears on both surfaces or on neither.
- A new concept gets a row in this table.

## Motion

- Motion explains a state change or confirms a touch. Everything else holds still.
- Feedback takes 100 to 160ms. Menus and dialogs take up to 200ms. Native navigation and sheets keep the platform's timing.
- Enter and exit on `cubic-bezier(0.23, 1, 0.32, 1)`. Animate `transform` and `opacity`.
- Web buttons press with `active:translate-y-px`. Mobile rows and icon buttons press with `active:bg-muted`, and mobile `Button` carries its own press color.
- Under reduced motion, replace movement with a fade. Spinners keep spinning.
- Scroll reveals belong to the landing page, once per section, through its `Reveal` component.

## States

| State | Treatment |
| --- | --- |
| On | The Device tile lights: `bg-primary/10`, a `primary/25` edge, and the icon tile turns solid `primary` with a `primary-foreground` icon |
| Loading | Web: `Skeleton` in the shape of the content, under the real header. Mobile: one `primary` spinner |
| Reloading | Keep the current values, and show a spinner with "Updating…" |
| Empty | Icon tile, title, one sentence, and one action that fixes it. When empty is good news, leave out the action |
| Stale | Keep the last values in `muted-foreground`, say "Last known" or "Last updated …", and disable controls. Fade the controls, not the values |
| First load failed | `Empty` with `failed`, which announces it, and "Try again" |
| Refresh failed | Treat the data as stale and put a `destructive` notice above it |
| Busy button | `Button` with `busy` and a changed label: "Saving…". Disable it too |
| Busy notice | `Notice` with `busy`, such as "Connecting…" |
| Missing value | "Unknown" in a sentence or statistic, "—" in a table cell |

- **Notice.** Use `Notice` with a tone, a title, one sentence and an `outline` action. It owns the edge, fill, icon and announcement. A screen shows one notice per cause, so a section adds none when the screen already has it.
- **Command.** A control shows the reported state and then the outcome of the Command: sending, accepted, then one of confirmed, rejected, failed or unconfirmed. Accepted is not confirmed ([ADR 0015](docs/adr/0015-distinguish-command-acceptance-from-confirmation.md)). Unconfirmed is `warning`, because the Device may have acted. An unreachable Controller disables controls, and nothing is queued ([ADR 0029](docs/adr/0029-use-mobile-first-control-and-dashboard-management-surfaces.md)). `useCommandTracker` and `commandStatus` in `@nemu/controller` own this on both surfaces. A control sends one Command at a time, and a slider sends on release. A connection lost before the answer is unconfirmed.
- **Confirmation.** Any action that the person cannot undo asks first: delete, revoke, leave, roll back, or dismiss for good. The title is a question that names the object, the body says what is lost, and the button repeats the title's verb. Web uses `AlertDialog` as it is built. Mobile expands in place, with the action on the left and a `ghost` Cancel after it. Both take the same words from the `…Confirmation` copy in `@nemu/controller`.
- **Edit.** A saved value that is typed, such as a name, a time or a location, shows as text beside a button that names the change: "Rename", "Change timezone". The button opens a `Dialog` on web and a `ControllerSheet` of its own on mobile. It closes once the change is saved and stays open with a notice when it fails. The web Automation editor asks before it closes on unsaved changes. Switches, sliders, pickers and search fields act in place.
- **Create.** A new Room, Device, Automation or Invitation gets its own page on both surfaces, reached from a button that names it. Its fields are on the page, not in a dialog or sheet.
- **Retry.** "Try again" calls `reload` from the hook that read the data. Do not remount a screen to read again.

## Voice

Write the way a calm person explains something: what happened, what is safe, and what to do next.

- "The Controller can’t be reached, so these values may be out of date. Nothing is saved to send later."
- "No figure is shown rather than a guess."

Rules:

- Use sentence case. Terms defined in [CONTEXT.md](CONTEXT.md) keep their capitals and their exact meaning: Home, Room, Device, Controller, Automation. A phone or browser is an Access Client, not a Device.
- Buttons start with a verb. Retrying is always "Try again", taking a Device out of a Home is always "Remove", and hiding something is "Dismiss", always the word on a `Button` and never an `X`: `ghost` beside another action, `outline` alone. A Device without a Room is in "No Room".
- Failures read "Couldn’t save the Room." Say "Home network", not "LAN". The connection is "Home network", "Relay", "Connecting…", "Offline" or "Remote access needs a Cloud Plan" (`connectionCopy`).
- Use curly apostrophes, `…` for work in progress, and ` · ` between metadata. Titles and buttons have no period.
- Put copy in `@nemu/controller` as soon as the concept belongs to both apps, even when you build one of them first. Confirmations, failure titles, and the unreachable, stale and connection words are in `copy.ts`. Automation words are in `automation-text.ts`.
- Copy that names the Access Client takes `'phone'` or `'browser'`. Text that cannot know which says "phone or browser".

## Brand

- The tagline is "Control everything. Share nothing." The second sentence is in `primary`. Landing headlines follow the same shape: two short sentences, the second in blue.
- The mascot carries the humor, and the text stays plain. Use it on the landing page, on first run, and on full-page empty states. Keep it off working screens.
- Import art from `@nemu/assets` and use it as drawn. `LICENSE-ART` covers it. The logo has the flat blue outline, and the emotes have the thick black outline. Keep the two styles apart.
- `logo-dark.png` goes on dark backgrounds. On web, `Logo` from `@nemu/ui` switches the file by theme.

## Components

| Need | Web | Mobile |
| --- | --- | --- |
| Action | `Button` | `Button` from `~/components/ui/button` |
| Text | HTML elements | `Text` from `~/components/ui/text` |
| Surface | `Card` | `Card` from `~/components/ui/card` |
| On or off | `Switch` | `NativeToggle` |
| Level | `Slider` | `LevelSlider` |
| Color | `DeviceColorInput` | `ColorSlider` |
| Choice | `Select` | `NativePicker` |
| Status | `Badge` | `Text` in the status color, with the same word and icon |
| Text entry | `Input` | `Input` from `~/components/ui/input` |
| Notice | `Notice` | `Notice` from `~/components/ui/notice` |
| Empty | `Empty` | `Empty` from `~/components/ui/empty` |
| Device icon | `DeviceIcon` in a tile | `DeviceIconTile` |
| Detail | `Dialog`, or a page | `ControllerSheet` with `SheetSection` |
| Edit a saved value | `Dialog` | `ControllerSheet`, as its own sheet route |
| Create something new | A page with `PageHeader` | A screen with `ScreenHeader` |
| Header | `PageHeader` | `ScreenHeader` |
| Chart | `ChartContainer` | None. Mobile shows today's figures ([ADR 0031](docs/adr/0031-shape-surface-overviews-around-their-roles.md)) |

When a piece is missing, add it to `packages/ui` for web, or to `apps/mobile/src/components/ui` for mobile, with the same name and variants as its counterpart. Native controls keep their `Native` names. `packages/ui` components are for web only, because they render DOM elements.

## Reject generated-design reflexes

These are signs that nobody designed the screen. Replace each one:

| Reflex | Instead |
| --- | --- |
| Gradients, glows, glass, blobs or textures | A step between surface tokens |
| Uppercase or tracked labels above a title | The title alone |
| A grid of identical metric cards | One strip, with the important figure first |
| A pill around ordinary metadata | Muted text |
| A card around every section | Space and a heading |
| "Oops!", "Success!", emoji or exclamation marks | What happened, in one sentence |
| A greeting or a slogan as a product page title | The name of the page |

## Skills

Each skill adds technique. The look comes from this file.

| Task | Skill | Keep from Nemu |
| --- | --- | --- |
| Web motion | `emil-design-eng` | The press style and timings above. Use Radix, not Base UI |
| Mobile motion and gestures | `animate-expo` | The press style and timings above, `expo-router/native-tabs`, NativeWind classes, and the Gesture Handler 3 hooks |
| Web keyboard, focus, forms and ARIA | `better-accessibility` | Radix dialogs, and the solid `ring-ring` focus style |
| Recording the user's design corrections here | `/learn-taste`, run by the user | The section names in this file |
