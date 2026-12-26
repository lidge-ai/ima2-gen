#!/usr/bin/env bash
# Restore the commit graph before the first substitution or build.
set -euo pipefail
if [[ ! -f .nix-commits.pack || ! -f .nix-head ]]; then
  echo "Run bash nix/check.sh from a full checkout to include Git history" >&2
  exit 1
fi
read -r revision < .nix-head
git init -q --initial-branch=dev
git index-pack --stdin < .nix-commits.pack
rm .nix-commits.pack .nix-head
git add --force -- .
# Bind the unpacked source to the original commit before exposing HEAD.
if [[ $(git write-tree) != "$(git rev-parse "$revision^{tree}")" ]]; then
  echo "Nix source tree does not match the checked-out revision" >&2
  exit 1
fi
git update-ref HEAD "$revision"
