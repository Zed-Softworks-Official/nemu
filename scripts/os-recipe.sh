# shellcheck shell=bash disable=SC2034
# The Nemu OS image recipe: where it is, how to build it and what it writes.
# Sourced by the scripts that cut an OS release and by the private test source,
# so a change to the recipe's interface is a change to this file only.

OS_RECIPE=os
OS_BOARD=pi5
OS_IDENTITY=release.json
OS_BUNDLE=nemu-os-$OS_BOARD.rugixb
# What the System slot checks the bundle with. It is not the file's SHA-256.
OS_BUNDLE_HASH=$OS_BUNDLE-hash
OS_IMAGE=nemu-os-$OS_BOARD.img.xz
OS_PACKAGES=nemu-os-$OS_BOARD.packages.tsv

# The git tree hash of the recipe at a commit, or nothing when it has none.
os_recipe_tree() {
  git rev-parse -q --verify "$1:$OS_RECIPE" || true
}

# build_os RECIPE_DIR OS_VERSION BUILD: prints the directory that then holds the
# files named above.
build_os() {
  "$1/build.sh" "$OS_BOARD" --os-version "$2" --build "$3" >&2 && echo "$1/out/$OS_BOARD"
}

# check_os RECIPE_DIR: the recipe's own check of what build_os wrote.
check_os() {
  "$1/check.sh" "$OS_BOARD" >&2
}
