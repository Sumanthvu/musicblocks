/**
 * Music Blocks v3.8.0
 * Copyright (c) 2026 Sugar Labs
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const {
    classify,
    matchCiFailures,
    propertyReferences,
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

    it("rejects paths outside the allowed repository test directory", () => {
        expect(() => validateTestPaths(["js/blocks/__tests__/FlowBlocks.test.js"])).not.toThrow();
        expect(() => validateTestPaths(["js/../outside.test.js"])).toThrow();
        expect(() => validateTestPaths(["--config"])).toThrow();
        expect(() => validateTestPaths([])).toThrow();
    });
});
