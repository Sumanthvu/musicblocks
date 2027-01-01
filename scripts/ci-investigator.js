/**
 * Music Blocks v3.8.0
 * Copyright (c) 2026 Sugar Labs
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { parseArgs } = require("util");
const {
    buildJestFailureManifest,
    hashId,
    parseManifest,
    extractFileFromZipBuffer,
    MANIFEST_ARTIFACT_NAME,
    MANIFEST_FILE_NAME
} = require("../.github/scripts/pr-ci-comparison");

const SHA = /^[0-9a-f]{40}$/i;
const TEST_FILE = /^js\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.test\.js$/;
const CONFIGURATIONS = ["base", "first", "second-only", "combined"];
const MAX_REPLAY_COMMITS = 10;
const MAX_CANDIDATES = 30;

function runCommand(command, args, cwd, options = {}) {
    const env = { ...process.env };
    delete env.CI_INVESTIGATOR_TOKEN;
    return spawnSync(command, args, {
        env,
        cwd,
        encoding: "utf8",
        timeout: 120000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        ...options
    });
}

function git(repo, args) {
    const result = runCommand("git", args, repo);
    if (result.status !== 0 || result.error) {
        throw new Error("git " + args[0] + " failed: " + (result.stderr || result.error));
    }
    return result.stdout.trim();
}

function commit(repo, ref) {
    if (typeof ref !== "string" || !SHA.test(ref))
        throw new Error("Use an exact 40-character commit SHA.");
    return git(repo, ["rev-parse", "--verify", ref + "^{commit}"]);
}

function singleParent(repo, sha) {
    const parents = git(repo, ["rev-list", "--parents", "-n", "1", sha]).split(" ");
    if (parents.length !== 2) throw new Error("Expected one parent for " + sha);
    return parents[1];
}

function validatePair(repo, base, first, second) {
    [base, first, second].forEach(ref => commit(repo, ref));
    const chain = git(repo, [
        "rev-list",
        "--first-parent",
        "--reverse",
        base + ".." + second
    ]).split(/\r?\n/);
    if (
        chain.length < 2 ||
        chain.length > MAX_REPLAY_COMMITS ||
        chain[0] !== first ||
        chain[chain.length - 1] !== second
    ) {
        throw new Error(
            "Expected the two selected commits in a bounded first-parent history (at most 10 commits)."
        );
    }
    let parent = base;
    for (const sha of chain) {
        if (singleParent(repo, sha) !== parent) {
            throw new Error("The replay requires a contiguous single-parent history.");
        }
        parent = sha;
    }
    return { background: chain.slice(1, -1), firstState: singleParent(repo, second) };
}

function validateTestPaths(tests) {
    if (
        !tests.length ||
        tests.some(file => !TEST_FILE.test(file) || file.split("/").includes(".."))
    ) {
        throw new Error("Specify repository-relative js/.../*.test.js paths.");
    }
}

async function githubRequest(endpoint, token, binary = false) {
    const headers = { Accept: "application/vnd.github+json" };
    if (token) headers.Authorization = "Bearer " + token;
    const response = await fetch("https://api.github.com" + endpoint, {
        headers,
        signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) throw new Error("GitHub request failed (HTTP " + response.status + ").");
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
}

function rankCandidates(history, tests, failingFiles, greenSha) {
    const testPaths = new Set(tests);
    const implementationPaths = new Set(
        tests.map(file => file.replace("/__tests__/", "/").replace(/\.test\.js$/, ".js"))
    );
    const failingSourcePaths = new Set(
        failingFiles.filter(
            file => file.startsWith("js/") && file.endsWith(".js") && !file.includes("/__tests__/")
        )
    );
    return history
        .map(candidate => {
            const evidence = {
                failingTests: candidate.files.filter(file => testPaths.has(file)),
                relatedImplementation: candidate.files.filter(file =>
                    implementationPaths.has(file)
                ),
                sharedSource: candidate.files.filter(file => failingSourcePaths.has(file)),
                lastGreen: candidate.sha === greenSha
            };
            return {
                sha: candidate.sha,
                subject: candidate.subject,
                distance: candidate.distance,
                replayable: candidate.distance < MAX_REPLAY_COMMITS,
                evidence
            };
        })
        .sort(
            (a, b) =>
                b.evidence.failingTests.length - a.evidence.failingTests.length ||
                b.evidence.relatedImplementation.length - a.evidence.relatedImplementation.length ||
                Number(b.evidence.lastGreen) - Number(a.evidence.lastGreen) ||
                b.evidence.sharedSource.length - a.evidence.sharedSource.length ||
                a.distance - b.distance
        );
}

function selectCandidate(ranked) {
    const selectedIndex = ranked.findIndex(candidate => candidate.replayable);
    if (selectedIndex === -1) throw new Error("No candidate fits the bounded replay history.");
    return {
        method: "automatic",
        selected: ranked[selectedIndex].sha,
        deferred: ranked.slice(0, selectedIndex).map(candidate => candidate.sha),
        ranked
    };
}

function parseCandidateHistory(output) {
    return output
        .split("\x1e")
        .filter(Boolean)
        .map(record => {
            const [sha, parents, subject, ...paths] = record.split("\0");
            if (!SHA.test(sha)) throw new Error("Malformed Git history record.");
            const files = paths
                .map((file, index) => (index === 0 ? file.replace(/^\r?\n/, "") : file))
                .filter(Boolean);
            return { sha, parents: parents ? parents.split(" ") : [], subject, files };
        });
}

function discoverCandidates(repo, second, tests, greenSha) {
    const history = parseCandidateHistory(
        git(repo, [
            "log",
            "--first-parent",
            "--max-count=" + (MAX_CANDIDATES + 1),
            "--format=%x1e%H%x00%P%x00%s",
            "--name-only",
            "-z",
            "--no-renames",
            second
        ])
    );
    if (!history.length || history[0].parents.length !== 1) {
        throw new Error("The failed commit must have one parent.");
    }
    const candidates = [];
    for (const item of history.slice(1)) {
        // Replays cannot cross a merge or root commit.
        if (item.parents.length !== 1) break;
        candidates.push({
            sha: item.sha,
            subject: item.subject,
            distance: candidates.length + 1,
            files: item.files
        });
    }
    return rankCandidates(candidates, tests, history[0].files, greenSha);
}

async function discoverIncident(repo, runId, explicitTests, token, firstOverride) {
    if (!/^\d+$/.test(runId)) throw new Error("Invalid GitHub Actions run ID.");
    const endpoint = "/repos/sugarlabs/musicblocks/actions";
    const run = await githubRequest(endpoint + "/runs/" + runId, token);
    if (
        run.name !== "CI" ||
        run.event !== "push" ||
        run.head_branch !== "master" ||
        run.head_repository?.full_name !== "sugarlabs/musicblocks" ||
        run.conclusion !== "failure"
    ) {
        throw new Error("Select a failed master push run.");
    }
    const query = new URLSearchParams({
        branch: "master",
        event: "push",
        status: "success",
        created: "<" + run.created_at,
        per_page: "100"
    });
    const runs = await githubRequest(
        endpoint + "/workflows/" + run.workflow_id + "/runs?" + query,
        token
    );
    const green = runs.workflow_runs.find(item => item.created_at < run.created_at);
    if (!green) throw new Error("No earlier successful master run found.");
    let tests = explicitTests;
    let expectedFailures;
    if (!tests.length) {
        const artifacts = await githubRequest(endpoint + "/runs/" + runId + "/artifacts", token);
        const artifact = artifacts.artifacts.find(
            item => item.name === MANIFEST_ARTIFACT_NAME && !item.expired
        );
        if (!artifact) throw new Error("No Jest manifest available; provide --test explicitly.");
        const zip = await githubRequest(
            endpoint + "/artifacts/" + artifact.id + "/zip",
            token,
            true
        );
        const manifest = parseManifest(
            extractFileFromZipBuffer(zip, MANIFEST_FILE_NAME).toString("utf8")
        );
        if (manifest.sha !== run.head_sha) throw new Error("CI manifest SHA does not match run.");
        expectedFailures = manifest.failures;
        tests = [
            ...new Set(manifest.failures.filter(item => item.job === "Jest").map(item => item.file))
        ];
    }
    validateTestPaths(tests);
    const second = commit(repo, run.head_sha);
    const ranked = discoverCandidates(repo, second, tests, green.head_sha);
    const selection = firstOverride
        ? { method: "manual", selected: commit(repo, firstOverride), deferred: [], ranked }
        : selectCandidate(ranked);
    const first = selection.selected;
    return {
        base: singleParent(repo, first),
        first,
        second,
        tests,
        runUrl: run.html_url,
        lastGreenUrl: green.html_url,
        expectedFailures,
        selection
    };
}

function classify(results) {
    const [base, first, second, combined] = CONFIGURATIONS.map(name =>
        results.find(result => result.name === name)
    );
    if (
        !base ||
        !first ||
        !second ||
        !combined ||
        results.some(result => result.status === "inconclusive")
    ) {
        return "inconclusive";
    }
    if (base.status !== "passed") return "baseline-failing";
    if (combined.status !== "failed") return "failure-not-reproduced";
    const failed = combined.manifest.failures;
    const standalonePassed = new Set([
        ...first.manifest.passedHashes,
        ...second.manifest.passedHashes
    ]);
    if (
        first.status === "passed" &&
        second.status === "passed" &&
        failed.length > 0 &&
        failed.every(item => item.kind === "assertion" && standalonePassed.has(hashId(item.key)))
    ) {
        return "interaction-reproduced";
    }
    const reproducedBy = result =>
        result.status === "failed" &&
        failed.every(item =>
            result.manifest.failures.some(
                other =>
                    item.key === other.key &&
                    item.errorFingerprint &&
                    item.errorFingerprint === other.errorFingerprint
            )
        );
    if (first.status === "passed" && reproducedBy(second)) return "second-alone-reproduces";
    if (second.status === "passed" && reproducedBy(first)) return "first-alone-reproduces";
    return "inconclusive";
}

function matchCiFailures(expected, combined) {
    if (!expected || !combined.manifest) return null;
    const actual = combined.manifest.failures;
    const matched = expected.filter(item =>
        actual.some(
            other =>
                other.key === item.key &&
                item.errorFingerprint &&
                other.errorFingerprint === item.errorFingerprint
        )
    );
    return {
        matched: matched.map(item => item.id),
        expectedCount: expected.length,
        actualCount: actual.length,
        exact: matched.length === expected.length && matched.length === actual.length
    };
}

function propertyReferences(diff, marker) {
    const references = new Map();
    let file = "";
    for (const line of diff.split(/\r?\n/)) {
        if (line.startsWith(marker === "-" ? "--- a/" : "+++ b/")) {
            file = line.slice(6);
        } else if (file && line.startsWith(marker) && !line.startsWith(marker.repeat(3))) {
            for (const match of line.matchAll(
                /\b(?:[A-Za-z_$][\w$]*\s*\.\s*)+([A-Za-z_$][\w$]*)/g
            )) {
                if (!references.has(match[1]))
                    references.set(match[1], { file, line: line.slice(1).trim() });
            }
        }
    }
    return references;
}

function findSourceHints(repo, incident) {
    const removed = propertyReferences(
        git(repo, [
            "diff",
            "--unified=0",
            "--no-color",
            incident.base,
            incident.first,
            "--",
            "js",
            ":(exclude,glob)**/__tests__/**"
        ]),
        "-"
    );
    const added = propertyReferences(
        git(repo, [
            "diff",
            "--unified=0",
            "--no-color",
            incident.firstState,
            incident.second,
            "--",
            ...incident.tests
        ]),
        "+"
    );
    const hints = [];
    for (const [name, source] of removed) {
        if (!added.has(name)) continue;
        const remaining = runCommand(
            "git",
            [
                "grep",
                "-q",
                "-F",
                "-e",
                "." + name,
                incident.first,
                "--",
                "js",
                ":(exclude,glob)**/__tests__/**"
            ],
            repo
        );
        if (remaining.status === 1 && !remaining.error) {
            hints.push({ property: name, removed: source, added: added.get(name) });
        }
    }
    return hints;
}

function describeChange(repo, sha) {
    const subject = git(repo, ["show", "-s", "--format=%s", sha]);
    const match = subject.match(/\(#(\d+)\)\s*$/);
    return { sha, pullRequest: match ? Number(match[1]) : null };
}

function changeLink(change, sha) {
    if (change?.pullRequest) {
        return (
            "[PR #" +
            change.pullRequest +
            "](https://github.com/sugarlabs/musicblocks/pull/" +
            change.pullRequest +
            ")"
        );
    }
    return (
        "[Commit " +
        sha.slice(0, 12) +
        "](https://github.com/sugarlabs/musicblocks/commit/" +
        sha +
        ")"
    );
}

function summarizeCause(report) {
    const first = changeLink(report.changes?.first, report.incident.first);
    const second = changeLink(report.changes?.second, report.incident.second);
    const failures =
        report.results.find(result => result.name === "combined")?.manifest?.failures || [];
    const count = failures.length;
    const tests = count === 1 ? "one test failure" : count + " test failures";
    const lines = [];
    switch (report.verdict) {
        case "interaction-reproduced":
            for (const hint of report.sourceHints || []) {
                lines.push(
                    first +
                        " removed runtime references to the `" +
                        hint.property +
                        "` property. " +
                        second +
                        " added test references to that same property."
                );
            }
            lines.push(
                first +
                    " and " +
                    second +
                    " passed the selected tests independently, but combining them reproduced " +
                    tests +
                    "."
            );
            lines.push(
                "The interaction is reproduced. " +
                    (report.sourceHints?.length
                        ? "The property references suggest a potential source of the failure."
                        : "The exact source-level cause still needs investigation.")
            );
            break;
        case "first-alone-reproduces":
        case "second-alone-reproduces": {
            const failing = report.verdict === "first-alone-reproduces" ? first : second;
            const passing = report.verdict === "first-alone-reproduces" ? second : first;
            lines.push(
                failing +
                    " independently reproduced the combined-state failure evidence. " +
                    passing +
                    " passed the selected tests. The failing change is the primary candidate for investigation."
            );
            break;
        }
        case "baseline-failing":
            lines.push(
                "The selected tests already failed before either change was applied. Earlier history requires investigation."
            );
            break;
        case "failure-not-reproduced":
            lines.push(
                "The combined changes passed the selected tests during replay. The original failure may depend on other conditions."
            );
            break;
        default:
            lines.push("The available replay evidence is insufficient to identify a likely cause.");
    }
    if (report.ciEvidence?.exact) {
        lines.push(
            "All " + report.ciEvidence.expectedCount + " original CI failure fingerprints matched."
        );
    } else if (report.ciEvidence) {
        lines.push("The original CI failure fingerprints did not match completely.");
    }
    return lines;
}
function formatReport(report) {
    const lines = [
        "# CI incident replay",
        "",
        "Verdict: **" + report.verdict + "**",
        "",
        "## Potential failure cause",
        "",
        ...summarizeCause(report).flatMap(line => [line, ""]),
        "Node: " + report.nodeVersion,
        "First candidate: " + report.incident.first,
        "Second candidate: " + report.incident.second,
        "Historical base: " + report.incident.base,
        "Intervening commits: " + (report.incident.background || []).length,
        ...(report.incident.runUrl ? ["Original CI: " + report.incident.runUrl] : []),
        "",
        "| Configuration | Result | Passed | Failed | Seconds |",
        "| --- | --- | ---: | ---: | ---: |"
    ];
    for (const result of report.results) {
        lines.push(
            "| " +
                result.name +
                " | " +
                result.status +
                " | " +
                (result.manifest?.numPassedTests ?? "-") +
                " | " +
                (result.manifest?.numFailedTests ?? "-") +
                " | " +
                (result.durationMs / 1000).toFixed(1) +
                " |"
        );
    }
    if (report.incident.selection) {
        const selection = report.incident.selection;
        lines.push("", "## Candidate selection", "", "Method: " + selection.method, "");
        const displayed = selection.ranked.filter(
            (candidate, index) => index < 5 || candidate.sha === selection.selected
        );
        for (const candidate of displayed) {
            const evidence = candidate.evidence;
            const reasons = [
                ...evidence.failingTests.map(file => "edited failing test " + file),
                ...evidence.relatedImplementation.map(
                    file => "edited corresponding implementation " + file
                ),
                ...evidence.sharedSource.map(file => "shares source changes in " + file),
                ...(evidence.lastGreen ? ["last green commit"] : [])
            ];
            lines.push(
                "- " +
                    candidate.sha.slice(0, 12) +
                    " " +
                    candidate.subject +
                    ": " +
                    (reasons.length ? reasons.join("; ") : "recent history only") +
                    (candidate.replayable ? "" : " (outside replay limit)") +
                    (candidate.sha === selection.selected ? " [selected]" : "")
            );
        }
        if (selection.deferred.length) {
            lines.push(
                "",
                "Higher-ranked candidates outside the replay limit: " +
                    selection.deferred.join(", ")
            );
        }
    }
    lines.push("", "## Reproduced assertions", "");
    for (const failure of report.results[3].manifest?.failures || []) {
        lines.push("- " + failure.id + " — " + (failure.errorPreview || ""));
    }
    if (report.ciEvidence) {
        lines.push(
            "",
            "Original CI assertion match: " +
                report.ciEvidence.matched.length +
                "/" +
                report.ciEvidence.expectedCount +
                "."
        );
    }
    if (report.sourceHints.length) {
        lines.push(
            "",
            "## Candidate source explanation",
            "",
            "These textual matches suggest a cause; they are not proof of runtime semantics."
        );
        for (const hint of report.sourceHints) {
            lines.push(
                "",
                "- Removed property " +
                    hint.property +
                    " in " +
                    hint.removed.file +
                    ": " +
                    hint.removed.line
            );
            lines.push("  New test reference in " + hint.added.file + ": " + hint.added.line);
        }
    }
    return lines.join("\n") + "\n";
}

function checkDependencyFiles(worktree, dependencyRoot) {
    for (const name of ["package.json", "package-lock.json"]) {
        const expected = fs.readFileSync(path.join(dependencyRoot, name));
        const actual = fs.readFileSync(path.join(worktree, name));
        if (!expected.equals(actual)) throw new Error("Dependency snapshot mismatch: " + name);
    }
}

function testEnvironment(workspace) {
    const env = {};
    for (const key of [
        "PATH",
        "Path",
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "TMPDIR",
        "PATHEXT"
    ]) {
        if (process.env[key]) env[key] = process.env[key];
    }
    return { ...env, HOME: workspace, USERPROFILE: workspace, CI: "true", TZ: "UTC" };
}

function cleanupWorkspace(repo, runDir, workspace, modules, created, linked) {
    if (path.dirname(workspace) !== runDir) throw new Error("Unexpected worktree path.");
    if (linked) {
        // Only unlink the junction created above. Never recurse into shared dependencies.
        if (!fs.lstatSync(modules).isSymbolicLink()) throw new Error("Unexpected dependency path.");
        fs.unlinkSync(modules);
    }
    if (created) git(repo, ["worktree", "remove", "--force", workspace]);
}

function runExperiment(repo, runDir, depsRoot, incident, name) {
    const workspace = path.join(runDir, "worktree-" + name);
    const resultFile = path.join(runDir, name + ".jest.json");
    const logFile = path.join(runDir, name + ".log");
    const start = Date.now();
    const ref =
        name === "first"
            ? incident.firstState
            : name === "combined"
              ? incident.second
              : incident.base;
    const result = { name, ref, status: "inconclusive", logFile: path.basename(logFile) };
    let created = false;
    let linked = false;
    const modules = path.join(workspace, "node_modules");
    try {
        git(repo, ["worktree", "add", "--quiet", "--detach", workspace, ref]);
        created = true;
        if (name === "base" || name === "second-only") {
            const changes = [...incident.background];
            if (name === "second-only") changes.push(incident.second);
            if (changes.length) git(workspace, ["cherry-pick", "--no-commit", ...changes]);
        }
        result.tree = git(workspace, ["write-tree"]);
        checkDependencyFiles(workspace, depsRoot);
        fs.symlinkSync(
            path.join(depsRoot, "node_modules"),
            modules,
            process.platform === "win32" ? "junction" : "dir"
        );
        linked = true;
        for (const file of incident.tests) {
            if (!fs.statSync(path.join(workspace, file)).isFile())
                throw new Error("Test file unavailable: " + file);
        }
        const test = runCommand(
            process.execPath,
            [
                path.join(modules, "jest/bin/jest.js"),
                "--runInBand",
                "--coverage=false",
                "--json",
                "--outputFile=" + resultFile,
                "--runTestsByPath",
                ...incident.tests
            ],
            workspace,
            { env: testEnvironment(workspace), timeout: 180000 }
        );
        fs.writeFileSync(logFile, (test.stdout || "") + "\n" + (test.stderr || ""));
        result.exitCode = test.status;
        if (test.error || !fs.existsSync(resultFile))
            throw new Error("Jest did not produce a result.");
        const raw = JSON.parse(fs.readFileSync(resultFile, "utf8"));
        result.manifest = buildJestFailureManifest(raw, {
            workspaceRoot: workspace,
            sha: result.tree
        });
        if (
            test.status === 0 &&
            raw.success &&
            raw.numPassedTests > 0 &&
            !result.manifest.failures.length
        ) {
            result.status = "passed";
        } else if (
            test.status === 1 &&
            raw.numFailedTests > 0 &&
            result.manifest.failures.length > 0 &&
            result.manifest.failures.every(item => item.kind === "assertion")
        ) {
            result.status = "failed";
        } else {
            result.reason = "Jest result did not establish a passing run or assertion failure.";
        }
    } catch (error) {
        result.reason = error.message;
        fs.appendFileSync(logFile, "\n" + error.message + "\n");
    } finally {
        try {
            cleanupWorkspace(repo, runDir, workspace, modules, created, linked);
        } catch (error) {
            result.status = "inconclusive";
            result.reason = "Cleanup failed: " + error.message;
            fs.appendFileSync(logFile, "\n" + result.reason + "\n");
        }
        result.durationMs = Date.now() - start;
    }
    return result;
}

async function main(args = process.argv.slice(2)) {
    const { values } = parseArgs({
        args,
        options: {
            "repo": { type: "string", default: path.resolve(__dirname, "..") },
            "deps": { type: "string" },
            "out": { type: "string", default: os.tmpdir() },
            "run-id": { type: "string" },
            "discover-only": { type: "boolean", default: false },
            "incident-file": { type: "string" },
            "base": { type: "string" },
            "first": { type: "string" },
            "second": { type: "string" },
            "test": { type: "string", multiple: true, default: [] }
        }
    });
    const repo = path.resolve(values.repo);

    if (
        values["incident-file"] &&
        (values["run-id"] || values.base || values.first || values.second || values.test.length)
    ) {
        throw new Error("Use --incident-file without other incident selection options.");
    }
    const incident = values["incident-file"]
        ? JSON.parse(fs.readFileSync(path.resolve(values["incident-file"]), "utf8"))
        : values["run-id"]
          ? await discoverIncident(
                repo,
                values["run-id"],
                values.test,
                process.env.CI_INVESTIGATOR_TOKEN,
                values.first
            )
          : { base: values.base, first: values.first, second: values.second, tests: values.test };
    if (
        values["incident-file"] &&
        (!incident ||
            !Array.isArray(incident.tests) ||
            !Array.isArray(incident.expectedFailures) ||
            !incident.expectedFailures.length)
    ) {
        throw new Error("Incident file must contain test paths and original CI failure evidence.");
    }
    Object.assign(incident, validatePair(repo, incident.base, incident.first, incident.second));
    validateTestPaths(incident.tests);
    if (values["discover-only"]) {
        process.stdout.write(JSON.stringify(incident, null, 4) + "\n");
        return incident;
    }
    if (!values.deps)
        throw new Error("Provide --deps with a checkout containing installed dependencies.");
    const depsRoot = path.resolve(values.deps);
    if (!fs.existsSync(path.join(depsRoot, "node_modules/jest/bin/jest.js"))) {
        throw new Error("Jest is missing from dependency checkout.");
    }
    const runDir = fs.mkdtempSync(path.join(path.resolve(values.out), "mb-ci-investigator-"));
    const results = [];
    for (const name of CONFIGURATIONS) {
        process.stdout.write("Testing " + name + "...\n");
        const result = runExperiment(repo, runDir, depsRoot, incident, name);
        results.push(result);
        process.stdout.write(
            name +
                ": " +
                result.status +
                (result.manifest
                    ? " (" +
                      result.manifest.numPassedTests +
                      " passed, " +
                      result.manifest.numFailedTests +
                      " failed)"
                    : "") +
                "\n"
        );
    }
    const ciEvidence = matchCiFailures(incident.expectedFailures, results[3]);
    const verdict = ciEvidence && !ciEvidence.exact ? "inconclusive" : classify(results);
    const sourceHints = verdict === "interaction-reproduced" ? findSourceHints(repo, incident) : [];
    const report = {
        incident,
        nodeVersion: process.version,
        verdict,
        ciEvidence,
        sourceHints,
        changes: {
            first: describeChange(repo, incident.first),
            second: describeChange(repo, incident.second)
        },
        results
    };
    const reportFile = path.join(runDir, "report.json");
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 4) + "\n");
    fs.writeFileSync(path.join(runDir, "report.md"), formatReport(report));
    process.stdout.write("Verdict: " + verdict + "\nReport: " + reportFile + "\n");
    return report;
}

if (require.main === module) {
    main().catch(error => {
        process.stderr.write(error.message + "\n");
        process.exitCode = 1;
    });
}

module.exports = {
    main,
    classify,
    matchCiFailures,
    propertyReferences,
    findSourceHints,
    formatReport,
    summarizeCause,
    discoverIncident,
    rankCandidates,
    selectCandidate,
    parseCandidateHistory,
    validatePair,
    validateTestPaths,
    checkDependencyFiles
};
