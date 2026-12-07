// Weekly look at our pull requests on CapSoftware/Cap: human activity, merge
// conflicts, merges and closes, plus the criteria for dropping the fork
// (SMG.md, "When we drop the fork"). Reports only what changed.

export const WATCH_LABEL = "upstream-watch";

// Dropping the fork waits on these two (SMG.md, "When we drop the fork").
export const EXIT_PRS = [3963, 3964] as const;
// "Published often enough to rely on": no gap longer than this between
// official cap-web builds over the last EXIT_WINDOW_DAYS.
export const EXIT_MAX_GAP_DAYS = 14;
export const EXIT_WINDOW_DAYS = 60;

// Vendor or promotional comments already answered by not acting on them.
export const IGNORED: { pr: number; login: string }[] = [
	{ pr: 4158, login: "kim-ip2location" },
];

const KNOWN_BOTS = new Set([
	"greptile-apps",
	"vercel",
	"coderabbitai",
	"github-actions",
	"dependabot",
	"copilot-pull-request-reviewer",
]);

export type Activity = {
	kind: "comment" | "review" | "commit";
	id: string;
	url: string;
	at: string;
	login: string;
	isBot: boolean;
};

export type TrackedPr = {
	number: number;
	title: string;
	url: string;
	state: "OPEN" | "MERGED" | "CLOSED";
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	mergedAt?: string;
	closedAt?: string;
	author: string;
	activity: Activity[];
};

export type Finding =
	| { type: "activity"; pr: TrackedPr; activity: Activity }
	| { type: "conflict"; pr: TrackedPr }
	| { type: "merged"; pr: TrackedPr }
	| { type: "closed"; pr: TrackedPr };

export function isBot(login: string, typename?: string): boolean {
	return (
		typename === "Bot" ||
		login.endsWith("[bot]") ||
		KNOWN_BOTS.has(login.toLowerCase())
	);
}

export function findChanges(input: {
	prs: TrackedPr[];
	since: string;
	ignored?: { pr: number; login: string }[];
}): Finding[] {
	const ignored = input.ignored ?? IGNORED;
	const since = Date.parse(input.since);
	const findings: Finding[] = [];
	for (const pr of [...input.prs].sort((a, b) => a.number - b.number)) {
		if (pr.state === "MERGED" && pr.mergedAt && Date.parse(pr.mergedAt) > since)
			findings.push({ type: "merged", pr });
		if (pr.state === "CLOSED" && pr.closedAt && Date.parse(pr.closedAt) > since)
			findings.push({ type: "closed", pr });
		if (pr.state === "OPEN" && pr.mergeable === "CONFLICTING")
			findings.push({ type: "conflict", pr });
		const human = pr.activity
			.filter(
				(a) =>
					!a.isBot &&
					a.login !== pr.author &&
					Date.parse(a.at) > since &&
					!ignored.some((i) => i.pr === pr.number && i.login === a.login),
			)
			.sort((a, b) => a.at.localeCompare(b.at));
		for (const activity of human)
			findings.push({ type: "activity", pr, activity });
	}
	return findings;
}

export type ExitCheck = {
	merged: Record<number, boolean>;
	maxGapDays: number;
	builds: number;
	met: boolean;
};

export function checkExitCriteria(input: {
	prs: TrackedPr[];
	// Successful runs of upstream's docker-build-web.yml (ISO dates).
	builds: string[];
	now: Date;
}): ExitCheck {
	const merged: Record<number, boolean> = {};
	for (const n of EXIT_PRS)
		merged[n] = input.prs.some((p) => p.number === n && p.state === "MERGED");
	const now = input.now.getTime();
	const windowStart = now - EXIT_WINDOW_DAYS * 86_400_000;
	const times = input.builds
		.map((b) => Date.parse(b))
		.filter((t) => t >= windowStart && t <= now)
		.sort((a, b) => a - b);
	const points = [windowStart, ...times, now];
	let maxGap = 0;
	for (let i = 1; i < points.length; i++)
		maxGap = Math.max(maxGap, points[i] - points[i - 1]);
	const maxGapDays = Math.round((maxGap / 86_400_000) * 10) / 10;
	return {
		merged,
		maxGapDays,
		builds: times.length,
		met:
			Object.values(merged).every(Boolean) && maxGapDays <= EXIT_MAX_GAP_DAYS,
	};
}

// What makes two reports the same: a still-conflicting PR or an unchanged
// exit check does not reopen the conversation every week.
export function fingerprint(findings: Finding[], exit: ExitCheck): string {
	const keys = findings
		.map((f) =>
			f.type === "activity"
				? `activity:${f.pr.number}:${f.activity.id}`
				: `${f.type}:${f.pr.number}`,
		)
		.sort();
	if (exit.met) keys.push("exit:met");
	return new Bun.CryptoHasher("sha256")
		.update(keys.join("\n"))
		.digest("hex")
		.slice(0, 16);
}

const MARKER = /<!-- smg-upstream-watch fingerprint=([0-9a-f]+) -->/;

export function readFingerprint(body: string): string | undefined {
	return body.match(MARKER)?.[1];
}

// Something worth a human's time: activity, a conflict, a merge or close, or the exit criteria met.
export function isReportable(findings: Finding[], exit: ExitCheck): boolean {
	return findings.length > 0 || exit.met;
}

const day = (iso: string) => iso.slice(0, 10);

export function buildWatchIssue(input: {
	findings: Finding[];
	exit: ExitCheck;
	prs: TrackedPr[];
	since: string;
	now: Date;
}): { title: string; body: string; fingerprint: string } {
	const { findings, exit } = input;
	const of = (type: Finding["type"]) => findings.filter((f) => f.type === type);
	const lines: string[] = [
		`Changes on our \`CapSoftware/Cap\` pull requests since ${day(input.since)}.`,
		"",
	];
	const merged = of("merged");
	const closed = of("closed");
	if (merged.length || closed.length) {
		lines.push("## Merged or closed upstream", "");
		for (const f of [...merged, ...closed])
			lines.push(
				`- ${f.pr.url} ${f.type === "merged" ? "merged" : "closed without merge"}: ${f.pr.title}. Update the patch ledger in \`SMG.md\`.`,
			);
		lines.push("");
	}
	const activity = of("activity") as Extract<Finding, { type: "activity" }>[];
	if (activity.length) {
		lines.push(
			"## Maintainer or contributor activity",
			"",
			"Per `smg/fork-workflow.md` section 17, merge `main` into the branch, run its tests and push.",
			"",
		);
		for (const f of activity)
			lines.push(
				`- #${f.pr.number}: ${f.activity.kind} by \`${f.activity.login}\` on ${day(f.activity.at)}, ${f.activity.url}`,
			);
		lines.push("");
	}
	const conflicts = of("conflict");
	if (conflicts.length) {
		lines.push(
			"## Conflicting with upstream `main`",
			"",
			"Merge `main` into the branch, resolve, test and push (section 17).",
			"",
		);
		for (const f of conflicts) lines.push(`- ${f.pr.url} ${f.pr.title}`);
		lines.push("");
	}
	lines.push(
		"## Fork exit criteria",
		"",
		...EXIT_PRS.map(
			(n) => `- #${n}: ${exit.merged[n] ? "merged" : "not merged"}`,
		),
		`- Official \`cap-web\` image: ${exit.builds} build(s) in the last ${EXIT_WINDOW_DAYS} days, longest gap ${exit.maxGapDays} days (limit ${EXIT_MAX_GAP_DAYS}).`,
		exit.met
			? '- **Met.** Propose dropping the fork (`SMG.md`, "When we drop the fork").'
			: "- Not met: the fork stays.",
		"",
		"## Open pull requests",
		"",
		...input.prs
			.filter((p) => p.state === "OPEN")
			.sort((a, b) => a.number - b.number)
			.map((p) => `- ${p.url} ${p.title} (${p.mergeable.toLowerCase()})`),
		"",
	);
	const print = fingerprint(findings, exit);
	lines.push(`<!-- smg-upstream-watch fingerprint=${print} -->`);
	return {
		title: `Upstream PR activity (${day(input.now.toISOString())})`,
		body: lines.join("\n"),
		fingerprint: print,
	};
}
