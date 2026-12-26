# Sourced from the test derivation before any build or source substitutions.
if [[ ! -f .nix-commits.pack || ! -f .nix-head ]]; then
  echo "Run bash nix/check.sh from a full checkout to include Git history" >&2
  exit 1
fi
read -r revision < .nix-head
git init -q --initial-branch=dev
git unpack-objects -q < .nix-commits.pack
rm .nix-commits.pack .nix-head
git add --force -- .
# Bind the unpacked source to the original commit before exposing HEAD.
test "$(git write-tree)" = "$(git rev-parse "$revision^{tree}")"
git update-ref HEAD "$revision"
