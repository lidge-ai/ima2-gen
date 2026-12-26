#!/usr/bin/env bash
# Check the committed source. Pass only reachable commit objects, never the
# checkout's .git directory (remotes, credential headers, hooks or local refs).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
head=$(git rev-parse HEAD)
if ! git diff --quiet "$head" --; then
  echo "Commit tracked changes before checking HEAD" >&2
  exit 1
fi
if [[ $(git rev-parse --is-shallow-repository) != false ]]; then
  echo "Nix tests need a full checkout for release ancestry" >&2
  exit 1
fi
if [[ -n ${GITHUB_SHA:-} && $head != "$GITHUB_SHA" ]]; then
  echo "Nix checkout does not match GITHUB_SHA" >&2
  exit 1
fi
scratch=${RUNNER_TEMP:-"$HOME/.cache/ima2-gen/scratch/nix"}
mkdir -p "$scratch"
source_dir=$(mktemp -d "$scratch/ima2-source.XXXXXXXX")
trap 'rm -rf "$source_dir"' EXIT
git archive "$head" | tar -x -C "$source_dir"
git rev-list "$head" | git pack-objects --stdout > "$source_dir/.nix-commits.pack"
echo "$head" > "$source_dir/.nix-head"
nix flake check "path:$source_dir" --print-build-logs
