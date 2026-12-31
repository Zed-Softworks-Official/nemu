#!/bin/bash
# Writes /usr/share/nemu-os/packages.tsv: name, version, licence.
set -euo pipefail

# The licences a package's copyright file names. Debian's machine-readable
# format has a License field for each; older files point to the common texts.
licences() {
  local file="/usr/share/doc/$1/copyright"
  # Docker's packages have no copyright file, and libcrypt1's is prose.
  case "$1" in
    docker-*) echo Apache-2.0; return ;;
    libcrypt1) echo LGPL-2.1+; return ;;
  esac
  [ -s "$file" ] || return 0
  { sed -nE 's/^License:[[:space:]]*([^[:space:]].*)$/\1/Ip' "$file" | grep . ||
    grep -oE '/usr/share/common-licenses/[A-Za-z0-9.+-]*[A-Za-z0-9+]' "$file" | sed 's|.*/||'; } |
    sort -u | paste -sd, | sed 's/,/, /g' || true
}

mkdir -p /usr/share/nemu-os
{
  printf 'name\tversion\tlicence\n'
  dpkg-query -W -f '${Package}\t${Version}\n' | sort | while IFS=$'\t' read -r name version; do
    licence=$(licences "$name")
    printf '%s\t%s\t%s\n' "$name" "$version" "${licence:-unknown}"
  done
} >/usr/share/nemu-os/packages.tsv
