# Docs

For what the code does and where it lives, use Graphify (`.agents/skills/graphify/SKILL.md`). It is the source of truth for code.

Planning and architecture direction live in Superhuman Docs:

**[Nemu](https://docs.superhuman.com/d/_d06TiZ2FvM1)**

Read **Target Architecture** and **Beta Roadmap** there (the repo skill `.agents/skills/nemu-docs/SKILL.md` routes to them) when planning product changes.

## Kept in this repo (public / deploy)

| File | Purpose |
|------|---------|
| [deployment/install.md](deployment/install.md) | Ubuntu Server installer (`get.nemu.sh`) |
| [deployment/subdomain-cutover.md](deployment/subdomain-cutover.md) | `nemu.sh` / `app.nemu.sh` / `get.nemu.sh` |
| [deployment/github-release-protections.md](deployment/github-release-protections.md) | GHCR tag and environment protections |
| [security/crypto-review-packet.md](security/crypto-review-packet.md) | Scope, threat model, code map and evidence for the external crypto review (NEM-124) |

These files are the canonical copies. The Superhuman Docs table may hold older copies.
