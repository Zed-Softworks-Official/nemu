# shellcheck shell=bash disable=SC2034
# The release public key that every Controller pins. Sourced by the scripts that
# publish, which read a published manifest only after it verifies with this key.
# A test sets RELEASE_PUBLIC_KEY to a key of its own.

RELEASE_PUBLIC_KEY="${RELEASE_PUBLIC_KEY:-$(cat "$(dirname "${BASH_SOURCE[0]}")/../os/recipes/nemu/files/usr/share/nemu-os/first-start/release-public-key")}"
