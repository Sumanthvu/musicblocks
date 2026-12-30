# CI failure interaction investigator (prototype)

This experimental, read-only CLI replays two selected single-parent commits in four fresh Git worktrees: the background without either candidate, background with the first candidate, background with the second candidate, and the actual combined commit. Intervening commits are replayed in their original order in every configuration that omits the first candidate.

It reuses the repository's Jest failure manifest logic and records precise assertion identities, tree hashes, test counts, error fingerprints and elapsed time. The standalone Jest runs must pass, and each assertion that fails in the combined state must have passed in at least one standalone run before the tool claims an interaction. A patch conflict, missing test, dependency mismatch or runner error is inconclusive.

## Replay the December 29 regression

Run from the prototype checkout, with the historical commits fetched and dependencies installed in a separate checkout with the exact same package manifest and lockfile.

    node scripts/ci-investigator.js --run-id 52542256966 --test js/blocks/__tests__/FlowBlocks.test.js --deps <dependency-checkout> --out <existing-output-directory>

For offline replay, use the exact commits:

    node scripts/ci-investigator.js --base f1ecd90ea168e6a80d35eef65811449efcee877a --first 214ca3974e9b264ab239bd7d38e29379f2469681 --second 945b0020b99f5763b00bcf3709ec8608cd5a0f78 --test js/blocks/__tests__/FlowBlocks.test.js --deps <dependency-checkout> --out <existing-output-directory>

GitHub discovery reads the workflow run and the last earlier green master run. With a read-only `CI_INVESTIGATOR_TOKEN` and no explicit `--test`, it retrieves the repository's existing Jest failure manifest artifact, verifies the commit SHA, and selects the failed test files. The result must reproduce the original assertion identities and error fingerprints. The token is not passed to the test subprocess.

    node scripts/ci-investigator.js --run-id 52542256966 --discover-only

Use the discovery-only mode to inspect the original failure and proposed commit pair before executing tests. Each run retains raw Jest results and logs as well as JSON and Markdown diagnostic reports in a unique output directory. Temporary worktrees are removed.

## First verified incident

[Issue #12015](https://github.com/sugarlabs/musicblocks/issues/12015) involved a state flag removed by PR #11368 and later expected by new tests in PR #11648. The historical replay produced:

| Configuration       | Passed | Failed |
| ------------------- | -----: | -----: |
| Before both commits |     76 |      0 |
| PR #11368 alone     |     76 |      0 |
| PR #11648 alone     |     78 |      0 |
| Both commits        |     76 |      2 |

Both combined-state failure identities and normalized error fingerprints exactly matched the original [CI run](https://github.com/sugarlabs/musicblocks/actions/runs/52542256966). The source comparison also found removed and newly added references to `inDuplicate`. On Windows with Node 20, the four experiments took approximately 7.7 minutes including checkout and cleanup. This validates diagnostic accuracy for this case; it does not establish a time saving over manual investigation.

## Second verified incident

[Issue #11905](https://github.com/sugarlabs/musicblocks/issues/11905) was the saved-moment toolbar integration failure after PR #11608. The live discovery and replay command was:

    node scripts/ci-investigator.js --run-id 52182861719 --deps <dependency-checkout> --out <existing-output-directory>

| Configuration               | Passed | Failed |
| --------------------------- | -----: | -----: |
| Before both commits         |     60 |      0 |
| Previous green commit alone |     60 |      0 |
| Failing commit alone        |     59 |      1 |
| Both commits                |     59 |      1 |

The replay matched the original [CI run](https://github.com/sugarlabs/musicblocks/actions/runs/52182861719) assertion and error fingerprint. The verdict was `second-alone-reproduces`, demonstrating that the investigator does not automatically attribute every failure to an interaction.

## Additional verified historical incidents

| Incident                                                                                | Before both | First only | Second only | Combined | CI fingerprint matches | Verdict                 |
| --------------------------------------------------------------------------------------- | ----------: | ---------: | ----------: | -------: | ---------------------: | ----------------------- |
| [December 21 AST export, #11451](https://github.com/sugarlabs/musicblocks/issues/11451) |       101/0 |      101/0 |       101/3 |    101/3 |                    3/3 | Second alone reproduces |
| [December 23 31-EDO, #11579](https://github.com/sugarlabs/musicblocks/issues/11579)     |       168/0 |      187/0 |       168/0 |    186/1 |                    1/1 | Interaction reproduced  |

Counts are passed/failed focused Jest assertions. The December 21 verdict is relative to the selected previous green commit, not a conclusion about all earlier changes.

The commands were:

    node scripts/ci-investigator.js --run-id 50815413656 --deps <older-dependency-checkout> --out <existing-output-directory>

    node scripts/ci-investigator.js --run-id 51205969267 --first 7cb4314221cef466ce75aaa4018ebc7221b06255 --deps <older-dependency-checkout> --out <existing-output-directory>

The second command explicitly selects the known test PR #11210; the tool retained three intervening commits in the background, and the combined state was the actual failed CI commit from PR #10296. This demonstrates the non-consecutive replay but does not establish automatic discovery of that earlier candidate.

Across the four historical incidents, all seven original failing assertions were reproduced with identical normalized error fingerprints. The repository-wide test run after the prototype changes passed 404 suites (22,275 tests). Further evaluation should measure candidate selection, checkout overhead and diagnosis time against a manual workflow.

## Prototype boundaries

- The replay supports two selected commits in a first-parent chain of at most ten single-parent commits. The first candidate defaults to the last earlier green run; use an explicit `--first` SHA to investigate an earlier change. The combined and first-candidate states correspond to actual recorded Git history; a conflict in a reconstructed state is inconclusive.
- Test execution is local and intended only for trusted historical commits. Git worktrees provide filesystem separation, not a security sandbox. Untrusted fork code and arbitrary dependency installation are out of scope.
- Tests are focused Jest suites, not full CI. A confirmed interaction is limited to the tests and exact configurations evaluated.
- Existing dependency installations are reused only when both package files match byte-for-byte. This avoids installing new versions during replay.
- No GitHub writes, PR creation, test rewrites or automated repairs are performed.

The initial benchmark is [#12015](https://github.com/sugarlabs/musicblocks/issues/12015). The existing master alert and failure comparison infrastructure remain the source of CI incident metadata.
