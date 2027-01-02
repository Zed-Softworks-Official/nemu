# Docs

For what the code does and where it lives, use Graphify (`.agents/skills/graphify/SKILL.md`). It is the source of truth for code.

Planning and architecture direction live in this repo (`docs/adr/`, `CONTEXT.md`) and in Linear initiatives (Nemu team).

## Kept in this repo (public / deploy)

| File | Purpose |
|------|---------|
| [deployment/install.md](deployment/install.md) | Ubuntu Server installer (`get.nemu.sh`) |
| [deployment/usb-stick.md](deployment/usb-stick.md) | Reset a Controller, open support access or choose Canary with a USB stick |
| [deployment/os-test-source.md](deployment/os-test-source.md) | Try an OS release on one test Controller without publishing it |
| [../os/README.md](../os/README.md) | Building the nemuOS image and moving its pinned inputs |
| [deployment/subdomain-cutover.md](deployment/subdomain-cutover.md) | `nemu.sh` / `app.nemu.sh` / `get.nemu.sh` |
| [deployment/github-release-protections.md](deployment/github-release-protections.md) | GHCR tag and environment protections |
| [security/crypto-review-packet.md](security/crypto-review-packet.md) | Scope, threat model, code map and evidence for the external crypto review (NEM-124) |
