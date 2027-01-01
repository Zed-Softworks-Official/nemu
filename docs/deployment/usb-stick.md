# Reset a Controller or open support access with a USB stick

A small file on a USB stick tells a Controller on NemuOS to do one of these at its next start:

- [reset itself](#factory-reset) to a new, unclaimed Controller
- [let a supporter in](#support-access) over SSH
- [put a new Home on Canary](#canary-for-a-new-home)

No screen, keyboard or app is needed, and it works when the Home on the Controller is broken. Whoever can plug a stick into the Controller is allowed to do this.

None of this has run on a Raspberry Pi 5 yet.

## Prepare the stick

1. Use a USB stick with the FAT32 or exFAT format. Most are sold that way.
2. Save one of the files below as `nemu-setup.json` at the top of the stick, not in a folder. Windows can hide the end of a name, so check that it isn't `nemu-setup.json.txt`.
3. Plug the stick into the Controller, then restart the Controller: unplug its power, wait ten seconds and plug it in again.

A screen on the Controller shows what the file did, or why it was refused. Without a screen, a Factory reset shows on the stick itself, as described below.

## Factory reset

```json
{
    "version": 1,
    "factoryReset": { "id": "2027-01-02" }
}
```

This erases Home data, saved Controller Wi-Fi networks, the downloaded services and the log. The Controller keeps the OS version that runs. It then sets itself up again, with a new Controller ID and an open Claim window, which needs Ethernet. To bring the old Home back, restore a Home backup onto it.

Make up the `id`: 1 to 64 letters, digits, dots, dashes and underscores. The Controller resets once for each ID. To reset it again, change the ID.

When the erasing can no longer be stopped, the Controller writes the ID to `nemu-reset-done.txt` on the stick. You can leave the stick in: it never resets the Controller twice. If the power goes off during a reset, the Controller finishes it at the next start, even if you have taken the stick out.

The Controller refuses a reset:

- when it can't write to the stick. Some sticks have a switch that locks them.
- while it checks a new OS version after an OS update. Wait 15 minutes and restart it.
- when the stick is already marked with this ID. Change the ID.

A reset doesn't overwrite every block of the drive. Somebody with the right tools may still find old data on it. Destroy the drive if that matters.

The old Home stays in the Owner's Account until they remove it.

## Support access

```json
{
    "version": 1,
    "supportAccess": {
        "publicKey": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA... supporter"
    }
}
```

The Controller starts an SSH server that accepts this one key, for the user `root`, from the network the Controller is on. No password is ever accepted. The supporter signs in with `ssh root@<address>`, and has full access to everything on the Controller.

Put in exactly one public key, as one line, the way `ssh-keygen` writes it to its `.pub` file. Ed25519, ECDSA, RSA and security keys work. The Controller refuses a file with more than one key or with options before the key.

To close support access, take the stick out and restart the Controller. Taking the stick out alone closes nothing. The server makes a new host key at every start, so SSH warns about a changed host after a restart.

## Canary for a new Home

```json
{
    "version": 1,
    "channel": "canary"
}
```

The first start of a new Controller then installs the newest Canary Release. Keep the stick in until you can claim the Controller. The file changes nothing on a Controller that already has a Home.

## More about the file

- One file can ask for several things. A Factory reset with `"channel": "canary"` leaves a new Home on Canary, as long as the stick stays in until you can claim it.
- `version` must be 1. The Controller ignores fields it doesn't know, but refuses the whole file when one that it knows is wrong, and then does nothing in it.
- The file can have up to 16 KB.
- The Controller reads only removable USB drives, never the drive it starts from. A USB hard drive, and the few sticks that call themselves a fixed drive, don't count.
- Nothing on the stick is ever run, and nothing is written to it except `nemu-reset-done.txt`.
