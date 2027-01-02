# Subdomain cutover

Production hostnames for Nemu’s hosted surfaces and the controller installer.

| Hostname | App / asset | Platform |
| -------- | ----------- | -------- |
| `https://nemu.sh` | Marketing (`@nemu/web`) | Vercel |
| `https://app.nemu.sh` | Dashboard (`@nemu/dashboard`) | Vercel |
| `https://get.nemu.sh` | Installer (`install.sh` + compose assets from `@nemu/web` `public/`) | Vercel (same project as marketing) |

## DNS

1. Point `nemu.sh` and `www` (optional) at the marketing Vercel project.
2. Point `app.nemu.sh` at the dashboard Vercel project.
3. CNAME `get.nemu.sh` at the **same** Vercel project as `nemu.sh`.
4. In the Vercel project for marketing, add domain `get.nemu.sh`. Host-based routing serves `/install.sh` at `/` via [`apps/web/src/proxy.ts`](../../apps/web/src/proxy.ts) (+ `beforeFiles` rewrite in `next.config.ts`). `vercel.json` alone is not enough: App Router `/` wins over afterFiles rewrites.

## Environment

| Variable | Production value |
| -------- | ---------------- |
| `NEXT_PUBLIC_SITE_URL` | `https://nemu.sh` |
| `NEXT_PUBLIC_DASHBOARD_URL` | `https://app.nemu.sh` |
| `NEXT_PUBLIC_CONVEX_URL` | Convex deployment URL |

Controller CORS allowlist includes `https://app.nemu.sh` (and legacy `https://dashboard.nemu.sh` during transition).

## Clerk JWT templates

Access Clients pair with a Clerk token whose audience Convex never receives (ADR-0039). Core accepts only that audience, so pairing fails on any Clerk instance without the template. Create it on the **development** and the **production** instance before deploying a release that pairs with it. Both were created on 2026-11-30 for NEM-219.

To recreate it:

- [ ] On the instance's JWT templates page in the Clerk dashboard, create a blank template named `nemu-pairing`.
- [ ] Set its claims to the audience and the Account fields Core reads:

  ```json
  {
      "aud": "nemu-pairing",
      "email": "{{user.primary_email_address}}",
      "email_verified": "{{user.email_verified}}",
      "name": "{{user.full_name}}"
  }
  ```

- [ ] Set its token lifetime to 60 seconds. Clients mint it just before each pair request, and ADR-0039 relies on its short lifetime.
- [ ] Keep the existing `convex` template unchanged. Convex calls still use it.
- [ ] Pair a test Access Client against a Canary Controller to confirm the template works.

## Installer assets

Built into the marketing deploy via [`scripts/vercel-build-web.sh`](../../scripts/vercel-build-web.sh):

- `https://get.nemu.sh` → `install.sh`
- `https://get.nemu.sh/zigbee2mqtt/configuration.yaml` (seeded on a new Home)
- `https://get.nemu.sh/fetch-matter-roots.sh` and `matter-roots.sha256`

Stack files (`docker-compose.yml`, `mosquitto.conf`) are not served on their own. They ship inside the signed Release manifests at `https://get.nemu.sh/releases/{stable,canary}.json`, which `vercel.json` rewrites to the `nemu-release-channels` Blob store.

Sources of truth: [`scripts/install.sh`](../../scripts/install.sh), [`infra/prod/`](../../infra/prod/).

## Checklist

- [ ] Domains attached in Vercel (marketing + dashboard + `get.nemu.sh`)
- [ ] Clerk allowed origins / redirect URLs include `https://app.nemu.sh`
- [ ] Clerk `nemu-pairing` JWT template exists on the development and production instances (see [Clerk JWT templates](#clerk-jwt-templates))
- [ ] Convex production deployment wired; `NEMU_CONVEX_SITE_URL` documented for installs
- [ ] GHCR package `ghcr.io/zed-softworks-official/nemu-core` is public (Homes pull Release images without auth)
- [ ] Canary publish workflow succeeds on Blacksmith runners
