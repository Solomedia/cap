import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { LABELS } from "./lib/sync.ts";
import {
	type Activity,
	buildWatchIssue,
	checkExitCriteria,
	findChanges,
	isBot,
	isReportable,
	readFingerprint,
	type TrackedPr,
	WATCH_LABEL,
} from "./lib/upstream-watch.ts";

const { values } = parseArgs({
	options: {
		repo: { type: "string" },
		upstream: { type: "string", default: "CapSoftware/Cap" },
		since: { type: "string" },
		"dry-run": { type: "boolean", default: false },
	},
});
const repo = values.repo;
if (!repo) {
	console.error(
		"Usage: bun scripts/smg/upstream-watch.ts --repo <owner/name> [--since <ISO date>] [--dry-run]",
	);
	process.exit(1);
}
const dryRun = values["dry-run"] ?? false;
const [owner] = repo.split("/");
const [upOwner, upName] = (values.upstream ?? "CapSoftware/Cap").split("/");
const now = new Date();

async function summary(line: string) {
	console.log(line);
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) await appendFile(file, `${line}\n\n`);
}

// Window: since the last successful watch run, or the last week on the first run.
async function windowStart(): Promise<string> {
	if (values.since) return new Date(values.since).toISOString();
	const runs =
		(await $`gh run list --repo ${repo} --workflow smg-upstream-watch.yml --status success --limit 5 --json databaseId,createdAt`
			.nothrow()
			.quiet()
			.json()
			.catch(() => [])) as { databaseId: number; createdAt: string }[];
	const current = Number(process.env.GITHUB_RUN_ID ?? 0);
	const last = runs.find((r) => r.databaseId !== current);
	return (
		last?.createdAt ?? new Date(now.getTime() - 7 * 86_400_000).toISOString()
	);
}

type Author = { login: string; __typename?: string } | null;
type PrNode = {
	number: number;
	title: string;
	url: string;
	state: TrackedPr["state"];
	mergeable: TrackedPr["mergeable"];
	mergedAt: string | null;
	closedAt: string | null;
	author: Author;
	headRepositoryOwner: { login: string } | null;
	comments: {
		nodes: { id: string; url: string; createdAt: string; author: Author }[];
	};
	reviews: {
		nodes: {
			id: string;
			url: string;
			submittedAt: string | null;
			author: Author;
		}[];
	};
	commits: {
		nodes: {
			commit: {
				oid: string;
				url: string;
				committedDate: string;
				authors: {
					nodes: { user: { login: string } | null; name: string | null }[];
				};
			};
		}[];
	};
};

const PR_QUERY = `query($owner: String!, $name: String!, $head: String!) {
	repository(owner: $owner, name: $name) {
		pullRequests(headRefName: $head, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) {
			nodes {
				number title url state mergeable mergedAt closedAt
				author { login __typename }
				headRepositoryOwner { login }
				comments(last: 50) { nodes { id url createdAt author { login __typename } } }
				reviews(last: 50) { nodes { id url submittedAt author { login __typename } } }
				commits(last: 50) { nodes { commit { oid url committedDate authors(first: 3) { nodes { name user { login } } } } } }
			}
		}
	}
}`;

async function prsForBranch(branch: string): Promise<PrNode[]> {
	const res =
		(await $`gh api graphql -f query=${PR_QUERY} -F owner=${upOwner} -F name=${upName} -F head=${branch}`.json()) as {
			data: { repository: { pullRequests: { nodes: PrNode[] } } };
		};
	return res.data.repository.pullRequests.nodes.filter(
		(pr) => pr.headRepositoryOwner?.login === owner,
	);
}

function toTracked(pr: PrNode): TrackedPr {
	const activity: Activity[] = [];
	for (const c of pr.comments.nodes) {
		const login = c.author?.login ?? "ghost";
		activity.push({
			kind: "comment",
			id: c.id,
			url: c.url,
			at: c.createdAt,
			login,
			isBot: isBot(login, c.author?.__typename),
		});
	}
	for (const r of pr.reviews.nodes) {
		if (!r.submittedAt) continue;
		const login = r.author?.login ?? "ghost";
		activity.push({
			kind: "review",
			id: r.id,
			url: r.url,
			at: r.submittedAt,
			login,
			isBot: isBot(login, r.author?.__typename),
		});
	}
	for (const { commit } of pr.commits.nodes) {
		const first = commit.authors.nodes[0];
		const login = first?.user?.login ?? first?.name ?? "unknown";
		activity.push({
			kind: "commit",
			id: commit.oid,
			url: commit.url,
			at: commit.committedDate,
			login,
			isBot: isBot(login),
		});
	}
	return {
		number: pr.number,
		title: pr.title,
		url: pr.url,
		state: pr.state,
		mergeable: pr.mergeable,
		mergedAt: pr.mergedAt ?? undefined,
		closedAt: pr.closedAt ?? undefined,
		author: pr.author?.login ?? "",
		activity,
	};
}

// Our upstream PRs come from feat/* branches of the fork (branched from main, SMG.md).
const branches = (
	await $`gh api ${`repos/${repo}/branches`} --paginate --jq .[].name`.text()
)
	.split("\n")
	.filter((b) => b.startsWith("feat/"));
const prs: TrackedPr[] = [];
for (const branch of branches) {
	let nodes = await prsForBranch(branch);
	// GitHub computes mergeability lazily; ask again while it is UNKNOWN.
	for (
		let attempt = 0;
		attempt < 3 &&
		nodes.some((n) => n.state === "OPEN" && n.mergeable === "UNKNOWN");
		attempt++
	) {
		await Bun.sleep(5_000);
		nodes = await prsForBranch(branch);
	}
	prs.push(...nodes.map(toTracked));
}

const builds = (
	await $`gh api ${`repos/${upOwner}/${upName}/actions/workflows/docker-build-web.yml/runs?status=success&per_page=50`} --jq .workflow_runs[].created_at`.text()
)
	.split("\n")
	.filter(Boolean);

const since = await windowStart();
const findings = findChanges({ prs, since });
const exit = checkExitCriteria({ prs, builds, now });
const issue = buildWatchIssue({ findings, exit, prs, since, now });

await summary(
	`Checked ${prs.length} upstream PR(s) (${prs.filter((p) => p.state === "OPEN").length} open) since ${since}: ${findings.length} change(s), fork exit criteria ${exit.met ? "met" : "not met"} (longest cap-web gap ${exit.maxGapDays} days).`,
);
if (!isReportable(findings, exit)) {
	await summary("Nothing new upstream; no issue opened.");
	process.exit(0);
}

const [latest] =
	(await $`gh issue list --repo ${repo} --label ${WATCH_LABEL} --state all --limit 1 --json number,state,body`.json()) as {
		number: number;
		state: "OPEN" | "CLOSED";
		body: string;
	}[];
if (latest && readFingerprint(latest.body) === issue.fingerprint) {
	await summary(`Same findings as #${latest.number}; nothing to update.`);
	process.exit(0);
}
if (dryRun) {
	console.log(
		`[dry-run] would ${latest?.state === "OPEN" ? `update #${latest.number}` : "open an issue"}:\n\n${issue.title}\n\n${issue.body}`,
	);
	process.exit(0);
}
await $`gh label create ${WATCH_LABEL} --repo ${repo} --color 1d76db --force`.quiet();
await $`gh label create ${LABELS.needsHuman} --repo ${repo} --color b60205 --force`.quiet();
if (latest?.state === "OPEN") {
	await $`gh issue edit ${latest.number} --repo ${repo} --title ${issue.title} --body ${issue.body}`.quiet();
	await $`gh issue comment ${latest.number} --repo ${repo} --body ${`New upstream activity since ${since.slice(0, 10)}; the description has the current report.`}`.quiet();
	await summary(`Updated #${latest.number}.`);
} else {
	const url = (
		await $`gh issue create --repo ${repo} --title ${issue.title} --body ${issue.body} --label ${`${WATCH_LABEL},${LABELS.needsHuman}`}`.text()
	).trim();
	await summary(`Opened ${url}.`);
}
