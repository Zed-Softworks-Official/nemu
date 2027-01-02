# Try an OS release from a private test source

A private test source offers an OS release to one test Controller. Use it for update bundles that must never be published, such as the deliberately broken ones of the OS update hardware check (NEM-582).

It runs on your computer and uploads nothing. It signs with a throwaway key that it makes, so no other Controller accepts what it serves. It also serves the live channel's Release manifest, signed again with that key, because the Updater takes both manifests from one address.

Nothing on this page has run on a Raspberry Pi 5 yet.

## Before you start

- The test Controller must run nemuOS, and you need a root shell on it.
- Its drive must be sold as 32 GB or larger. nemuOS doesn't set up a Home on a smaller one. 64 GB or more is recommended, for longer History.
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

The Controller downloads the bundle and writes it to its spare System slot by itself, at its next hourly check. Run `status` again to follow it. `os.update.step` goes from `downloading` to `writing` to `readyToRestart`, and `slot` names the slot that holds the bundle. The Controller restarts into it only inside the Update window or when you ask.

If it fails, `os.lastUpdateResult.error` says why, and the Controller tries again at the next hourly check. While it runs, the Controller refuses an Update, a Home backup and a Home restore.

If you withdraw the version or serve another bundle, the Controller drops the one it wrote at its next hourly check, or earlier if it is about to restart into it. If you only stop the command, it keeps it.

## 5. Install it

The Controller restarts into it by itself inside the Update window, and `os.restartExpectedAt` says when. To install it at once, run this on the Controller as root. You don't have to wait for step 4: if the bundle you serve now isn't written yet, the Controller downloads and writes it first. Then it stops the Home's services and restarts.

```bash
perl -MIO::Socket::UNIX -e '
  $updater = IO::Socket::UNIX->new("/opt/nemu/run/updater.sock") or die "no Updater: $!";
  print $updater qq({"op":"installOsRelease"}\n);
  print <$updater>'
```

The answer is `{"ok":true,"started":true}`. A refusal is `"ok":false` with a code in `reason` and the words in `error`. The Controller refuses when there is no OS release to install, when another job holds the host, in Maintenance mode, while a device is being added, and when an Update or a Rollback that was cut off isn't finished. If the download is cut off, ask again. Otherwise the Controller tries again at its next hourly check and waits for the Update window.

`os.update.step` goes through `stoppingServices`, `restarting` and `checkingHealth`, and `fallingBack` if the check fails. Without a shell, read the same step from another computer with `curl http://<controller>:6369`. Nothing answers while the Controller restarts.

Then `os.update` goes away and `os.lastUpdateResult` says how it ended, with `startedAt` and `finishedAt` in Unix seconds:

| `outcome` | What happened |
| --- | --- |
| `installed` | The Controller runs the new OS version and has confirmed its slot |
| `fellBack` with reason `unhealthy` | The service in `reason.service` worked before and not for a full minute by 8 minutes of uptime. Expect `docker` from the `no-docker` bundle |
| `fellBack` with reason `didNotStart` | The new slot never reached the Updater. Expect this from the `no-start` bundle |
| `fellBack` with reason `interrupted` | The Controller went down during the health check, twice |
| `fellBack` with reason `notConfirmed` | The services worked, but Rugix gave `reason.error` |
| `failed` | The Controller never restarted. `error` says why |

After `fellBack` the Controller runs the previous OS version, and it never writes that build again. To try again, build the bundle again under a newer OS version.

If the Controller goes down once during the health check, it returns to the previous OS version without a result. `os.update` is `readyToRestart` again with `interruptedStarts` at 1, and you can ask once more. The same happens, without the count, if it goes down while it stops the services.

The `no-docker` bundle needs a `nemu-updater.service` with `Wants=docker.service`. A Controller that was first started before that change has `Requires=docker.service` in `/etc/systemd/system/nemu-updater.service`. There the Updater never runs without Docker, so the trial guard ends the Trial start after 10 minutes and the reason is `didNotStart`.

## 6. Point the Controller back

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
