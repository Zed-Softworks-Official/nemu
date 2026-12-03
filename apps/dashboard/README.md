# `@nemu/dashboard`

Authenticated Nemu control UI. Deployed at [app.nemu.sh](https://app.nemu.sh).

## Development

```bash
# from repo root
pnpm dev:dashboard

# or with the marketing site
pnpm dev:web
```

Runs on port **3001** by default.

## Environment

See [`.env.example`](../../.env.example). Required public origins:

- `NEXT_PUBLIC_SITE_URL` — marketing site
- `NEXT_PUBLIC_DASHBOARD_URL` — this app

Optional, for the Channel handoff between the Stable and Canary dashboards (ADR-0046):

- `NEXT_PUBLIC_RELEASE_CHANNEL` — the Release channel this dashboard serves: `stable` (default) or `canary`
- `NEXT_PUBLIC_OTHER_DASHBOARD_URL` — the other channel's dashboard; defaults to `https://canary.nemu.sh` on Stable and `https://app.nemu.sh` on Canary

Uses the same Clerk application and Convex deployment as `@nemu/web`.
