# The test suite as its own derivation, attached to the package as
# `passthru.tests` (build with `nix build .#ima2-gen.tests`) and surfaced as a
# flake check. Kept separate from the runnable package so it never slows down
# `nix build .#ima2-gen` / `nix run`.
#
# Unlike the app (which runs straight from TypeScript via tsx), the suite needs
# the compiled .js emit: a number of "contract" tests read sibling .js files as
# source text (e.g. lib/composerSnapshot.js). So this derivation runs the tsc
# builds first, then the suite. HOME is writable in the sandbox, so the
# server-lifecycle / system tests (advertise file, shutdown cleanup, …) work.
#
# The derivation succeeds iff the suite passes; $out is just a marker holding
# the captured log.
{
  lib,
  stdenv,
  nodejs,
  git,
  python3,
  coreutils,
  src,
  rootModules,
  uiModules,
}:
stdenv.mkDerivation (finalAttrs: {
  pname = "ima2-gen-tests";
  version = (lib.importJSON (src + "/package.json")).version;
  inherit src;

  nativeBuildInputs = [ nodejs git python3 coreutils ];

  dontConfigure = true;

  buildPhase = ''
    runHook preBuild
    set -o pipefail
    # The default TMPDIR contains the unpacked checkout. The database guard
    # must still distinguish a path in the checkout from a temporary database.
    export TMPDIR="$TMPDIR/test-tmp"
    mkdir -p "$TMPDIR"
    export HOME="$TMPDIR"

    # The fixture deliberately spawns an absolute utility with an empty env.
    substituteInPlace tests/_agyArtifactFixture.ts \
      --replace-fail "/usr/bin/mkfifo" "${coreutils}/bin/mkfifo"

    # Flake sources have no .git. Release provenance therefore cannot prove
    # a recorded unit SHA here. Keep the guard fail-closed in this source-only
    # check instead of fabricating a Git history.
    substituteInPlace .release/required-units.json       --replace-fail '"wp9": "86bf459088ee03f12c2702c0391deb1c27b93043"' '"wp9": null'

    # Snapshot every source file (including tracked, ignored files) before
    # creating module links or build outputs.
    git init -q --initial-branch=dev
    git add --force -- .
    git -c user.name="Nix tests" -c user.email="tests@example.invalid" commit -qm "Flake source"

    ln -s ${rootModules}/node_modules node_modules
    ln -s ${uiModules}/node_modules ui/node_modules

    # Emit the .js artifacts that source-text contract tests read, plus the UI
    # bundle (some tests assert the app shell is served and check the Vite
    # build manifest / chunk splitting).
    echo "building server + cli (.js emit for contract tests)…"
    npm run build:server
    npm run build:cli
    echo "building UI bundle…"
    npm run ui:build

    echo "running test suite…"
    npm test 2>&1 | tee test-output.log

    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    cp test-output.log "$out/test-output.log"
    runHook postInstall
  '';

  meta = {
    description = "ima2-gen test suite (node --test, against compiled artifacts)";
    license = lib.licenses.mit;
  };
})
