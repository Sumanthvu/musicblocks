/** @jest-environment node */
/**
 * Music Blocks v3.8.0
 * Copyright (c) 2026 Sugar Labs
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const {
    main,
    discoverIncident,
    classify,
    matchCiFailures,
    summarizeCause,
    propertyReferences,
    rankCandidates,
    selectCandidate,
    parseCandidateHistory,
    validateTestPaths
} = require("../ci-investigator");
const { hashId } = require("../../.github/scripts/pr-ci-comparison");

describe("CI incident investigator", () => {
    const failure = { key: "test-key", kind: "assertion", errorFingerprint: "error" };
    const result = (name, status, failures = [], passedHashes = []) => ({
        name,
        status,
        manifest: { failures, passedHashes }
    });

    it("identifies an interaction only when failing assertions passed in a standalone run", () => {
        const results = [
            result("base", "passed"),
            result("first", "passed"),
            result("second-only", "passed", [], [hashId(failure.key)]),
            result("combined", "failed", [failure])
        ];
        expect(classify(results)).toBe("interaction-reproduced");
        results[2].manifest.passedHashes = [];
        expect(classify(results)).toBe("inconclusive");
        results[1].manifest.passedHashes = [hashId(failure.key)];
        expect(classify(results)).toBe("interaction-reproduced");
    });

    it("identifies a failure that the second commit reproduces independently", () => {
        const results = [
            result("base", "passed"),
            result("first", "passed"),
            result("second-only", "failed", [failure]),
            result("combined", "failed", [failure])
        ];
        expect(classify(results)).toBe("second-alone-reproduces");
        results[2].manifest.failures = [{ ...failure, errorFingerprint: "different" }];
        expect(classify(results)).toBe("inconclusive");
    });

    it("refuses to attribute a failure when the base already fails or a checkout is inconclusive", () => {
        const results = [
            result("base", "failed", [failure]),
            result("first", "passed"),
            result("second-only", "passed", [], [hashId(failure.key)]),
            result("combined", "failed", [failure])
        ];
        expect(classify(results)).toBe("baseline-failing");
        results[0].status = "passed";
        results[2].status = "inconclusive";
        expect(classify(results)).toBe("inconclusive");
    });

    it("requires the same CI assertion identities and error fingerprints", () => {
        const expected = [{ ...failure, id: "CI test" }];
        const combined = result("combined", "failed", [failure]);
        expect(matchCiFailures(expected, combined)).toEqual({
            matched: ["CI test"],
            expectedCount: 1,
            actualCount: 1,
            exact: true
        });
        combined.manifest.failures = [{ ...failure, errorFingerprint: "different" }];
        expect(matchCiFailures(expected, combined).exact).toBe(false);
    });

    it("finds the final member of removed and added property references", () => {
        const removed = propertyReferences(
            "--- a/js/turtle-singer.js\n-        this.inDuplicate = false;",
            "-"
        );
        const added = propertyReferences(
            "+++ b/js/blocks/__tests__/FlowBlocks.test.js\n+        expect(tur.singer.inDuplicate).toBe(true);",
            "+"
        );
        expect(removed.get("inDuplicate")).toEqual({
            file: "js/turtle-singer.js",
            line: "this.inDuplicate = false;"
        });
        expect(added.has("inDuplicate")).toBe(true);
        expect(added.has("singer")).toBe(false);
    });

    it("parses the NUL-delimited history and preserves filenames containing spaces", () => {
        const first = "a".repeat(40);
        const second = "b".repeat(40);
        const parent = "c".repeat(40);
        const records = parseCandidateHistory(
            "\x1e" +
                first +
                "\0" +
                second +
                "\0subject with\ta tab\0\njs/file with spaces.js\0" +
                "\x1e" +
                second +
                "\0" +
                parent +
                "\0empty change\0"
        );
        expect(records).toEqual([
            {
                sha: first,
                parents: [second],
                subject: "subject with\ta tab",
                files: ["js/file with spaces.js"]
            },
            { sha: second, parents: [parent], subject: "empty change", files: [] }
        ]);
    });

    describe("candidate ranking", () => {
        const testFile = "js/turtleactions/__tests__/PitchActions.test.js";
        const implementation = "js/turtleactions/PitchActions.js";
        const candidate = (sha, distance, files) => ({ sha, distance, files, subject: sha });

        it("prefers changes to the failing test over a newer green commit", () => {
            const ranking = rankCandidates(
                [
                    candidate("green", 1, ["js/logo.js"]),
                    candidate("implementation", 2, [implementation]),
                    candidate("test-change", 4, [testFile])
                ],
                [testFile],
                ["js/logo.js"],
                "green"
            );
            expect(ranking.map(item => item.sha)).toEqual([
                "test-change",
                "implementation",
                "green"
            ]);
            expect(selectCandidate(ranking).selected).toBe("test-change");
            expect(ranking[0].evidence.failingTests).toEqual([testFile]);
            expect(ranking[1].evidence.relatedImplementation).toEqual([implementation]);
        });

        it("reports a relevant older candidate outside the replay budget", () => {
            const ranking = rankCandidates(
                [candidate("green", 1, []), candidate("older-test-change", 22, [testFile])],
                [testFile],
                [],
                "green"
            );
            expect(ranking[0].replayable).toBe(false);
            expect(selectCandidate(ranking)).toMatchObject({
                selected: "green",
                deferred: ["older-test-change"]
            });
        });

        it("uses the last green commit or recency when no direct evidence exists", () => {
            const history = [candidate("recent", 1, ["js/logo.js"]), candidate("green", 3, [])];
            expect(
                selectCandidate(rankCandidates(history, [testFile], ["js/logo.js"], "green"))
                    .selected
            ).toBe("green");
            expect(
                selectCandidate(rankCandidates(history, [testFile], ["js/logo.js"], "missing"))
                    .selected
            ).toBe("recent");
            expect(() => selectCandidate([])).toThrow(/No candidate/);
        });
    });

    it("rejects paths outside the allowed repository test directory", () => {
        expect(() => validateTestPaths(["js/blocks/__tests__/FlowBlocks.test.js"])).not.toThrow();
        expect(() => validateTestPaths(["js/../outside.test.js"])).toThrow();
        expect(() => validateTestPaths(["--config"])).toThrow();
        expect(() => validateTestPaths([])).toThrow();
    });
});

describe("automatic investigation entry points", () => {
    it("rejects conflicting online and saved incident inputs before reading files", async () => {
        await expect(main(["--incident-file", "missing.json", "--run-id", "123"])).rejects.toThrow(
            /without other incident selection/
        );
    });

    it("rejects a failed run from a different head repository", async () => {
        const request = jest.spyOn(global, "fetch").mockResolvedValue({
            ok: true,
            json: async () => ({
                name: "CI",
                event: "push",
                head_branch: "master",
                conclusion: "failure",
                head_repository: { full_name: "someone/musicblocks" }
            })
        });
        try {
            await expect(discoverIncident(".", "123", [], undefined)).rejects.toThrow(
                /failed master push run/
            );
            expect(request).toHaveBeenCalledTimes(1);
        } finally {
            request.mockRestore();
        }
    });
});

describe("maintainer cause summary", () => {
    const report = {
        incident: { first: "a".repeat(40), second: "b".repeat(40) },
        changes: { first: { pullRequest: 123 }, second: { pullRequest: 456 } },
        results: [{ name: "combined", manifest: { failures: [{}, {}] } }],
        sourceHints: [{ property: "exampleProperty" }],
        ciEvidence: { exact: true, expectedCount: 2 }
    };

    it("explains a reproduced interaction using actual property references and PR links", () => {
        const summary = summarizeCause({ ...report, verdict: "interaction-reproduced" }).join(" ");
        expect(summary).toContain("[PR #123](https://github.com/sugarlabs/musicblocks/pull/123)");
        expect(summary).toContain("[PR #456](https://github.com/sugarlabs/musicblocks/pull/456)");
        expect(summary).toContain("exampleProperty");
        expect(summary).toContain("2 test failures");
        expect(summary).toContain("potential source");
        expect(summary).toContain("2 original CI failure fingerprints matched");
    });

    it("describes an independently reproduced failure without claiming an interaction", () => {
        const summary = summarizeCause({ ...report, verdict: "second-alone-reproduces" }).join(" ");
        expect(summary).toContain("independently reproduced");
        expect(summary).not.toContain("exampleProperty");
    });

    it("acknowledges inconclusive evidence and supports commits without PR numbers", () => {
        const summary = summarizeCause({
            ...report,
            verdict: "inconclusive",
            ciEvidence: { exact: false }
        }).join(" ");
        expect(summary).toContain("insufficient");
        expect(summary).toContain("did not match completely");
        const fallback = summarizeCause({
            ...report,
            changes: undefined,
            verdict: "first-alone-reproduces"
        }).join(" ");
        expect(fallback).toContain("commit/" + report.incident.first);
    });
});
