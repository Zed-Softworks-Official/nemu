# Try an OS release from a private test source

A private test source offers an OS release to one test Controller. Use it for update bundles that must never be published, such as the deliberately broken ones of the OS update hardware check (NEM-582).

It runs on your computer and uploads nothing. It signs with a throwaway key that it makes, so no other Controller accepts what it serves. It also serves the live channel's Release manifest, signed again with that key, because the Updater takes both manifests from one address.

Nothing on this page has run on a Raspberry Pi 5 yet.

## Before you start

- The test Controller must run Nemu OS, and you need a root shell on it.
- Your computer and the Controller must be on the same network. Your computer must accept connections on port 8574.
- Your computer needs Rust, `jq` and Python 3. To build a bundle, it also needs what [the image recipe](../../os/README.md) needs.

## 1. Get a bundle

Build one of these on your computer. Choose an OS version newer than the one the Controller runs.

```bash
scripts/os-test-source.sh build 0.1.5 good
scripts/os-test-source.sh build 0.1.6 no-docker   # starts, but Docker is disabled
scripts/os-test-source.sh build 0.1.7 no-start    # the kernel panics
```

Each command prints the directory with the files.

You can also use the `nemu-os-pi5` artifact of a dry run of **Publish OS release**. Unpack it into a directory of its own, and keep the `.rugixb-hash` file beside the bundle. The test source refuses a bundle without it. The Updater never installs the build that it already runs, so a dry run of an unchanged recipe is not offered.

## 2. Serve it

```bash
scripts/os-test-source.sh serve .os-test-source/bundles/0.1.6-no-docker
```

The command prints the address and the public key that the Controller needs, then serves both Release channels until you stop it. If the address is not one the Controller can reach, pass `--url`.

To offer another bundle, stop the command and start it with the other directory. To withdraw a version, start it again with `--withdraw`:

```bash
scripts/os-test-source.sh serve .os-test-source/bundles/0.1.5-good --withdraw 0.1.5
```

The key stays in `.os-test-source/key`, so the Controller needs no change between bundles. The Release manifest is a copy from the moment the command starts.

## 3. Point the Controller at it

Run this on the Controller as root, with the address and the key from step 2.

```bash
url=http://192.168.1.20:8574
key='<public key>'

cd /opt/nemu/updater
[ -e release-public-key.real ] || cp -p release-public-key release-public-key.real
printf '%s\n' "$key" >release-public-key

mkdir -p /etc/systemd/system/nemu-updater.service.d
printf '[Service]\nEnvironment=NEMU_RELEASE_BASE_URL=%s\n' "$url" \
  >/etc/systemd/system/nemu-updater.service.d/test-source.conf
systemctl daemon-reload
systemctl restart nemu-updater
```

Check that the Controller reads the test source:

```bash
NEMU_RELEASE_BASE_URL="$url" /opt/nemu/updater/wrapper status
```

`os.osRelease.result` must be `available`, with the OS version you serve. It is `noneToInstall` when you withdrew that version. If it is `failed` with a signature error, the key is wrong.

## 4. Wait for the bundle to be written

The Controller downloads the bundle and writes it to its spare System slot by itself, at its next hourly check. Run `status` again to follow it. `os.update.step` goes from `downloading` to `writing` to `readyToRestart`, and `slot` names the slot that holds the bundle. The Controller doesn't restart into it yet.

If it fails, `os.lastUpdateResult.error` says why, and the Controller tries again at the next hourly check. While it runs, the Controller refuses an Update, a Home backup and a Home restore.

If you withdraw the version or serve another bundle, the Controller drops the one it wrote at its next hourly check. If you only stop the command, it keeps it.

## 5. Point the Controller back

Run this on the Controller as root.

```bash
cd /opt/nemu/updater
mv release-public-key.real release-public-key
rm /etc/systemd/system/nemu-updater.service.d/test-source.conf
systemctl daemon-reload
systemctl restart nemu-updater
/opt/nemu/updater/wrapper status
```

`os.osRelease.result` must not be `failed`. If a test bundle was waiting for a restart, `os.update` goes away at the next hourly check.

A Controller that kept a test bundle still runs it. It takes no OS release from the live channel until the channel offers a newer OS version. To return it to a published OS release at once, write the image to its drive again.

When you no longer need the test source, delete `.os-test-source/` on your computer.
