import { describe, expect, test } from "bun:test";
import {
	buildWatchIssue,
	checkExitCriteria,
	findChanges,
	fingerprint,
	isBot,
	isReportable,
	readFingerprint,
	type TrackedPr,
} from "../lib/upstream-watch.ts";

const SINCE = "2026-11-30T22:00:00Z";
const NOW = new Date("2026-12-07T22:00:00Z");

const pr = (overrides: Partial<TrackedPr> = {}): TrackedPr => ({
	number: 4112,
	title: "fix(extension): grant the microphone",
	url: "https://github.com/CapSoftware/Cap/pull/4112",
	state: "OPEN",
	mergeable: "MERGEABLE",
	author: "us",
	activity: [],
	...overrides,
});
const act = (
	login: string,
	at: string,
	kind: "comment" | "review" | "commit" = "comment",
) => ({
	kind,
	id: `${login}-${at}`,
	url: `https://github.com/x/${login}`,
	at,
	login,
	isBot: isBot(login),
});

describe("isBot", () => {
	test.each(["vercel[bot]", "greptile-apps", "github-actions"])(
		"%s is a bot",
		(login) => {
			expect(isBot(login)).toBe(true);
		},
	);
	test("a GraphQL Bot typename is a bot", () => {
		expect(isBot("someapp", "Bot")).toBe(true);
	});
	test("the maintainer is not", () => {
		expect(isBot("richiemcilroy", "User")).toBe(false);
	});
});

describe("findChanges", () => {
	test("reports human activity since the window, not ours or bots'", () => {
		const findings = findChanges({
			since: SINCE,
			prs: [
				pr({
					activity: [
						act("richiemcilroy", "2026-12-03T10:00:00Z", "commit"),
						act("richiemcilroy", "2026-11-13T04:35:00Z", "commit"),
						act("us", "2026-12-04T10:00:00Z"),
						act("greptile-apps[bot]", "2026-12-04T10:00:00Z", "review"),
						act("vercel[bot]", "2026-12-04T10:00:00Z"),
					],
				}),
			],
		});
		expect(findings).toHaveLength(1);
		expect(findings[0].type).toBe("activity");
	});

	test("ignores the dismissed vendor comment on #4158", () => {
		expect(
			findChanges({
				since: SINCE,
				prs: [
					pr({
						number: 4158,
						activity: [act("kim-ip2location", "2026-12-02T00:00:00Z")],
					}),
				],
			}),
		).toEqual([]);
	});

	test("reports conflicts and recent merges and closes", () => {
		const types = findChanges({
			since: SINCE,
			prs: [
				pr({ number: 1, mergeable: "CONFLICTING" }),
				pr({ number: 2, state: "MERGED", mergedAt: "2026-12-05T00:00:00Z" }),
				pr({ number: 3, state: "CLOSED", closedAt: "2026-12-05T00:00:00Z" }),
				pr({ number: 4, state: "CLOSED", closedAt: "2026-11-01T00:00:00Z" }),
			],
		}).map((f) => `${f.type}:${f.pr.number}`);
		expect(types).toEqual(["conflict:1", "merged:2", "closed:3"]);
	});
});

describe("checkExitCriteria", () => {
	const weekly = Array.from({ length: 9 }, (_, i) =>
		new Date(NOW.getTime() - i * 7 * 86_400_000 - 3_600_000).toISOString(),
	);

	test("not met while #3963 or #3964 is open", () => {
		const exit = checkExitCriteria({
			prs: [pr({ number: 3963, state: "MERGED" }), pr({ number: 3964 })],
			builds: weekly,
			now: NOW,
		});
		expect(exit.merged).toEqual({ 3963: true, 3964: false });
		expect(exit.met).toBe(false);
	});

	test("not met while the official image goes weeks without a build", () => {
		const exit = checkExitCriteria({
			prs: [
				pr({ number: 3963, state: "MERGED" }),
				pr({ number: 3964, state: "MERGED" }),
			],
			builds: ["2026-11-04T00:00:00Z", "2026-11-16T00:00:00Z"],
			now: NOW,
		});
		expect(exit.maxGapDays).toBeGreaterThan(14);
		expect(exit.met).toBe(false);
	});

	test("met when both are merged and builds are weekly", () => {
		const exit = checkExitCriteria({
			prs: [
				pr({ number: 3963, state: "MERGED" }),
				pr({ number: 3964, state: "MERGED" }),
			],
			builds: weekly,
			now: NOW,
		});
		expect(exit.maxGapDays).toBeLessThanOrEqual(7);
		expect(exit.met).toBe(true);
	});
});

describe("buildWatchIssue", () => {
	const exit = checkExitCriteria({ prs: [], builds: [], now: NOW });

	test("stays quiet when nothing changed", () => {
		expect(isReportable([], exit)).toBe(false);
	});

	test("a still-conflicting PR keeps the same fingerprint week after week", () => {
		const findings = findChanges({
			since: SINCE,
			prs: [pr({ mergeable: "CONFLICTING" })],
		});
		const later = findChanges({
			since: "2026-12-07T22:00:00Z",
			prs: [pr({ mergeable: "CONFLICTING" })],
		});
		expect(fingerprint(findings, exit)).toBe(fingerprint(later, exit));
	});

	test("new activity changes the fingerprint and lands in the body", () => {
		const prs = [
			pr({ activity: [act("richiemcilroy", "2026-12-03T10:00:00Z")] }),
		];
		const findings = findChanges({ since: SINCE, prs });
		const issue = buildWatchIssue({
			findings,
			exit,
			prs,
			since: SINCE,
			now: NOW,
		});
		expect(issue.title).toBe("Upstream PR activity (2026-12-07)");
		expect(issue.body).toContain("comment by `richiemcilroy`");
		expect(readFingerprint(issue.body)).toBe(issue.fingerprint);
		expect(issue.fingerprint).not.toBe(fingerprint([], exit));
	});
});
