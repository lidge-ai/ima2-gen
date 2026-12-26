# 01 CI and dependency verification

Base dev 37592256f03469cb8ee1065ebca2764ef20a125b. CI-only lane. Package upgrades and the production audit are handled separately.

1. Recheck the failing scheduled Nix derivation (#439). Provide Git metadata from the clean flake source before generating outputs, Python for ComfyUI, a pinned FIFO tool and a temp directory outside the checkout. Preserve every test and the process guard. Exercise the preparation against an exported tree.
2. Reject inconsistent optional peers (#407) on both root and UI lockfiles using npm's own dependency tree. Prove rejection with an incompatible installed peer and acceptance with a compatible or absent optional peer.
3. Keep the full PR suite and a bounded timeout with room above the 304.589 s measured on Dependabot #555. Check the workflow contract, both typechecks, inventory, builds and npm test.
4. Check workflow changes against dev. No trigger, permission, approval, release, tag, deployment or dependency changes. Verify Nix at the pushed branch and review independently before integration.
