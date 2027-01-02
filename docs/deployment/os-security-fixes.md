# Security fixes for nemuOS (maintainers)

On Ubuntu, the distribution's own fixes reach a Home's disk within about a day. On nemuOS, no fix reaches a Home until Nemu publishes an OS release. This page is how that happens.

Nothing here has run on a Raspberry Pi 5 yet. Publish no OS release until the hardware proof (NEM-570) ends in a go. The weekly pull request can be merged before that.

## The target

A fix for a flaw that is being exploited, or that can be reached from the Home network without signing in, reaches Stable **within 7 days of the upstream fix**. Everything else waits for the next monthly OS release.

This is the current target, not a promise to Homes. The operator can change it here.

The weekly run alone can't meet it. It runs once a week, and takes Debian as it was one to two days before. When you hear of such a flaw, start the refresh by hand the day after the fix is out. [debian-security-announce](https://lists.debian.org/debian-security-announce/) mails every Debian advisory.

## The weekly pull request

**nemuOS refresh** ([workflow](../../.github/workflows/nemu-os-refresh.yml)) runs every Monday. It moves [`os/lock.json`](../../os/lock.json) to the newest Debian snapshot and the newest version of every other pinned package. If a package in the `pi5` image changes, it opens a pull request into `canary` from the branch `refresh/nemu-os`, or updates the one that is still open. It never merges and never publishes.

1. **Read the top.** It says "Contains security fixes" or "No security fixes". "URGENT" means that the target above applies.
2. **Judge what the sources don't.** Read the urgent list first, exploited flaws before the rest. A rating describes the software, not a Controller: a flaw in a file system that no Home mounts can be rated as reachable. Expect "URGENT" on almost every pull request that moves the kernel. If you decide that a flaw doesn't touch a Controller, say why in a comment. Then read the list "For a person to judge".
3. **Read [Raspberry Pi's advisories](https://www.raspberrypi.com/security/) yourself.** The site refuses scripts. A flaw in the bootloader EEPROM needs its own answer, because no OS release rewrites it.
4. **Wait for the checks `pi5` and `vm`.** They build both images and start the `vm` one, and they start by themselves. GitHub holds the other checks until you select **Approve workflows to run**. Neither shows that a Raspberry Pi 5 starts.
5. **Merge it**, by squash or merge commit. A merge changes no Home.

**A check fails.** Find the package that broke it in the table. Fix the recipe in a pull request of its own and run the refresh again. Commits that you add to `refresh/nemu-os` stop the next refresh with an error, because it makes that branch anew. **Update branch** is fine.

**"Held back".** The refresh never takes a new major version of Docker's packages or Rugix, or a new minor version of Rugix Bakery while it is at 0.x. Move those by hand ([Move the lock](../../os/README.md#move-the-lock)). A new major version of Docker Engine gets an OS release of its own, because the previous System slot must still be able to read Docker's data. An old major version may stop getting security fixes, so don't leave one held for long.

**The run fails.** The error names the package that an upstream archive no longer has or has only in an older version, or the source that didn't answer. Move such a pin by hand if upstream withdrew the version on purpose. The refresh also installs the packages of the old lock, to compare. If an old one is gone, move that pin by hand once.

**"InRelease is refused".** The hashes of the packages from Raspberry Pi and Docker count only if the archive's `InRelease` is signed by the key pinned in [`signed-archive.mjs`](../../scripts/os-refresh/signed-archive.mjs). Neither archive sets `Valid-Until`, so an old signed `InRelease` can hold a fix back unnoticed, but it can't move a pin to an older version. If an archive announces a new key, get it from [Raspberry Pi](https://archive.raspberrypi.com/debian/raspberrypi.gpg.key) or [Docker](https://download.docker.com/linux/debian/gpg), compare its fingerprint with a second source that they publish, write it to `scripts/os-refresh/` with `gpg --dearmor`, and change the fingerprint. Never do this only because a run failed.

**Try it.** Run the workflow with `from_snapshot` set to an older time, for example `20261101T000000Z`. It writes the description to the run's summary and to the artifact `nemu-os-refresh`, and opens nothing. On your computer, with what [the image recipe](../../os/README.md#build) needs, Node 22, `xz` and `gpgv`:

```bash
scripts/os-refresh/refresh.mjs /tmp/refresh --from-snapshot 20261101T000000Z
```

## The monthly OS release

Once a month, when at least one refresh has been merged since the last cut:

1. Merge the open refresh pull request.
2. [Run the virtual machine test, then cut an OS release](install.md#publishing-an-os-release-maintainers) on `canary`. Every Canary Home installs it and restarts.
3. Watch the Canary Homes. No minimum time is set.
4. Merge `canary` into `master` and promote that OS version. `os/` on `master` must be what was cut, so do this before the next refresh is merged into `canary`.

## An urgent fix

Start with the refresh pull request that has the fix.

**When `canary` can go to Stable:** do the monthly release now. Test, cut, watch, promote.

**When it can't:** build the fix from `master`.

1. Take only the lock to `master`, on a branch whose name starts with `promote/`:

   ```bash
   git fetch origin
   git switch -c promote/os-urgent-fix origin/master
   git checkout origin/refresh/nemu-os -- os/lock.json
   git commit -m "fix(os): move the lock for an urgent security fix"
   ```

   If the refresh is merged already, take the file from `origin/canary`.
2. Open a pull request into `master`. It builds `pi5` only, so also start **Actions → nemuOS** by hand on your branch. Wait for `pi5` and `vm`, and merge it with a merge commit.
3. Run **Publish OS release** on `master` with the action `urgent`. It goes to Stable without having run on a Canary Home.
4. Merge the sync pull request into `canary` that the run opens. OS versions that were cut earlier can't be promoted any more, so cut a new one from `canary`.

## Withdraw a bad OS release

Run **Publish OS release** with the action `withdraw` and the OS version, on `canary` or `master`. It takes effect on both channels, and no Home installs that version from then on. [What each channel serves next](install.md#publishing-an-os-release-maintainers).

It doesn't undo anything on a Home that already runs the version. That Home keeps it until it is offered a newer one, so fix the fault and cut again. A Home where the version fails its health gate goes back to its previous System slot by itself.

## Who can cut and sign one

Anyone with write access to this repository can start **Publish OS release**. No second person has to approve a run. The workflow signs with the secret `NEMU_RELEASE_SIGNING_KEY`, so nobody needs the key itself. What goes into a cut is reviewed earlier: `canary` and `master` take changes only through pull requests, and `os/` needs a review by its code owner ([GitHub release protections](github-release-protections.md)).

## Set up once

- **Allow Actions to open pull requests:** Settings → Actions → General → **Allow GitHub Actions to create and approve pull requests**. The organization can disallow it too. While it is off, the refresh pushes its branch, then fails with a link for opening the pull request by hand.
- **Get told when a run fails.** GitHub mails the person who last changed the workflow's schedule. Check that this is someone who reads it.
- **Keep the schedule alive.** GitHub runs it from `master` only, so it starts once the workflow has reached `master`. In a public repository it stops after 60 days without activity, and has to be enabled again under Actions.
