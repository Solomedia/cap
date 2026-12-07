import { appendFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { $ } from "bun";
import { disableInheritedWorkflows } from "./disable-workflows.ts";
import { type MigrationChange, reviewMigrations } from "./lib/migration-sql.ts";
import {
	buildConflictIssue,
	buildDivergedIssue,
	buildSyncPr,
	conflictIssueBranch,
	DIVERGED_ISSUE_TITLE,
	hasMigrations,
	LABELS,
	mirrorAction,
	shouldOpenSyncPr,
	syncBranchName,
	syncMergeSubject,
} from "./lib/sync.ts";

const { values } = parseArgs({
	options: {
		repo: { type: "string" },
		"dry-run": { type: "boolean", default: false },
	},
});
const repo = values.repo;
if (!repo) {
	console.error(
		"Usage: bun scripts/smg/sync.ts --repo <owner/name> [--dry-run]",
	);
	process.exit(1);
}
// --dry-run reads everything and prints what it would do; it writes nothing to GitHub.
const dryRun = values["dry-run"] ?? false;
async function act(description: string, run: () => Promise<unknown>) {
	if (dryRun) {
		console.log(`[dry-run] would ${description}`);
		return;
	}
	await run();
}

// In Actions, the outcome also goes to the run's summary page.
async function summary(line: string) {
	console.log(line);
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) await appendFile(file, `${line}\n\n`);
}

const lines = (text: string) => text.split("\n").filter(Boolean);
const sha = async (ref: string) =>
	(await $`git rev-parse ${ref}`.text()).trim();

let labelsReady = false;
async function ensureLabels() {
	if (labelsReady || dryRun) return;
	const colors: Record<string, string> = {
		[LABELS.sync]: "0e8a16",
		[LABELS.conflict]: "d93f0b",
		[LABELS.migrations]: "fbca04",
		[LABELS.migrationsApproved]: "0e8a16",
		[LABELS.needsHuman]: "b60205",
	};
	for (const [name, color] of Object.entries(colors)) {
		await $`gh label create ${name} --repo ${repo} --color ${color} --force`.quiet();
	}
	labelsReady = true;
}

async function openIssue(issue: {
	title: string;
	body: string;
	labels: string[];
}) {
	await act(`open issue "${issue.title}"`, async () => {
		await ensureLabels();
		const url = (
			await $`gh issue create --repo ${repo} --title ${issue.title} --body ${issue.body} --label ${issue.labels.join(",")}`.text()
		).trim();
		await summary(`Opened ${url}`);
	});
}

// Conflicts and a diverged main are reported as issues; forks start with issues off.
const { hasIssuesEnabled } =
	(await $`gh repo view ${repo} --json hasIssuesEnabled`.json()) as {
		hasIssuesEnabled: boolean;
	};
if (!hasIssuesEnabled) {
	const fix = `gh repo edit ${repo} --enable-issues`;
	if (!dryRun) {
		console.error(
			`Issues are disabled on ${repo}; the sync reports conflicts as issues. Run: ${fix}`,
		);
		process.exit(1);
	}
	console.log(
		`[dry-run] issues are disabled on ${repo}; a real run needs: ${fix}`,
	);
}
type Issue = { number: number; title: string; body: string };
const listIssues = async (args: string[]) =>
	hasIssuesEnabled
		? ((await $`gh issue list --repo ${repo} --state open ${args} --json number,title,body`.json()) as Issue[])
		: [];

// 1. Keep main an exact mirror. A plain push can only fast-forward.
await $`git fetch origin main smg`.quiet();
await $`git fetch upstream main`.quiet();
const originMain = await sha("origin/main");
const upstreamMain = await sha("upstream/main");
const originIsAncestor =
	(
		await $`git merge-base --is-ancestor origin/main upstream/main`
			.nothrow()
			.quiet()
	).exitCode === 0;

const action = mirrorAction({ originMain, upstreamMain, originIsAncestor });
if (action === "diverged") {
	const open = await listIssues([
		"--search",
		`"${DIVERGED_ISSUE_TITLE}" in:title`,
	]);
	if (open.length === 0) {
		const aheadCommits = lines(
			await $`git log --format=${"%h %s"} upstream/main..origin/main`.text(),
		);
		await openIssue(buildDivergedIssue({ aheadCommits }));
	}
	await summary(
		"`main` diverged from upstream; stopped without touching `smg`.",
	);
	process.exit(0);
}

// Nothing new upstream and smg already has main: exit green without writing anything.
const smgBehind = async (ref: string) =>
	Number((await $`git rev-list --count ${`origin/smg..${ref}`}`.text()).trim());
if (action === "up-to-date" && (await smgBehind("origin/main")) === 0) {
	await summary(
		`No new upstream commits; \`main\` and \`smg\` are current at ${upstreamMain.slice(0, 7)}.`,
	);
	process.exit(0);
}

const addedWorkflows = lines(
	await $`git diff --name-only --diff-filter=A origin/main upstream/main -- .github/workflows/`.text(),
);
if (action === "push") {
	await act(`fast-forward main to ${upstreamMain.slice(0, 7)}`, async () => {
		await $`git push origin upstream/main:refs/heads/main`;
		await summary(
			`Fast-forwarded \`main\` ${originMain.slice(0, 7)}..${upstreamMain.slice(0, 7)}.`,
		);
	});
}

// 2. New upstream workflows arrive with the push: turn them off and cancel what they started.
await disableInheritedWorkflows({
	repo,
	dryRun,
	waitFor: dryRun ? [] : addedWorkflows,
});

// 3. Anything for smg to take? In a dry run main was not pushed, so compare with upstream.
if (!dryRun) await $`git fetch origin main`.quiet();
const mainRef = dryRun && action === "push" ? "upstream/main" : "origin/main";
if ((await smgBehind(mainRef)) === 0) {
	await summary("`smg` already contains `main`.");
	process.exit(0);
}

// 4. One sync PR at a time: an open one (pending, red or held for a human) blocks the next.
const syncPrs = (
	(await $`gh pr list --repo ${repo} --state open --base smg --json number,headRefName`.json()) as {
		number: number;
		headRefName: string;
	}[]
).filter((pr) => pr.headRefName.startsWith("sync/upstream-"));
if (syncPrs.length > 0) {
	await summary(
		`Waiting: sync PR ${syncPrs.map((pr) => `#${pr.number}`).join(", ")} is still open.`,
	);
	process.exit(0);
}

const openConflict = (await listIssues(["--label", LABELS.conflict])).find(
	(issue) => issue.title !== DIVERGED_ISSUE_TITLE,
);
// An open conflict issue keeps its branch, so whoever is resolving it is not moved.
const branch =
	(openConflict && conflictIssueBranch(openConflict.body)) ??
	syncBranchName(new Date());

// 5. Trial merge in a throwaway worktree, so a local run never touches your checkout.
const worktree = await mkdtemp(join(tmpdir(), "smg-sync-"));
await $`git worktree add --detach ${worktree} origin/smg`.quiet();
const trial = await $`git merge --no-commit --no-ff ${mainRef}`
	.cwd(worktree)
	.nothrow()
	.quiet();
const conflicted = lines(
	await $`git diff --name-only --diff-filter=U`.cwd(worktree).text(),
);
await $`git merge --abort`.cwd(worktree).nothrow().quiet();
await $`git worktree remove --force ${worktree}`.quiet();
if (trial.exitCode !== 0 || conflicted.length > 0) {
	const conflicts = [];
	for (const file of conflicted) {
		const smgCommits = lines(
			await $`git log --first-parent --format=${"%h %s"} ${`${mainRef}..origin/smg`} -- ${file}`.text(),
		);
		conflicts.push({ file, smgCommits });
	}
	const issue = buildConflictIssue({ branch, conflicts });
	if (!openConflict) {
		await openIssue(issue);
	} else if (openConflict.body.trim() !== issue.body.trim()) {
		await act(`update issue #${openConflict.number}`, async () => {
			await ensureLabels();
			await $`gh issue edit ${openConflict.number} --repo ${repo} --body ${issue.body} --add-label ${issue.labels.join(",")}`.quiet();
			await summary(`Updated conflict issue #${openConflict.number}.`);
		});
	} else {
		await summary(
			`Conflict issue #${openConflict.number} is open and already current.`,
		);
	}
	await summary(`Merge conflict in ${conflicted.length} file(s).`);
	process.exit(0);
}
if (
	!shouldOpenSyncPr({
		openConflictIssues: openConflict ? 1 : 0,
		openSyncPrs: syncPrs.length,
	})
) {
	await summary(
		`\`main\` now merges cleanly, but conflict issue #${openConflict?.number} is open; close it to resume syncs.`,
	);
	process.exit(0);
}

// 6. Classify the migrations this sync brings (fail closed).
const migrations = hasMigrations(
	lines(await $`git diff --name-only ${`origin/smg...${mainRef}`}`.text()),
);
const migrationChanges: MigrationChange[] = [];
for (const line of lines(
	await $`git diff --name-status --no-renames ${`origin/smg...${mainRef}`} -- packages/database/migrations/`.text(),
)) {
	const [status, path] = line.split("\t");
	const read = await $`git show ${`${mainRef}:${path}`}`.nothrow().quiet();
	migrationChanges.push({
		path,
		status,
		sql: read.exitCode === 0 && path.endsWith(".sql") ? read.text() : undefined,
	});
}
const migrationReview = reviewMigrations(migrationChanges);

// 7. Let GitHub write (and sign) the merge commit on a fresh branch.
const smgSha = await sha("origin/smg");
const date = branch
	.match(/(\d{4})(\d{2})(\d{2})/)
	?.slice(1)
	.join("-");
await act(`create ${branch} and merge main into it`, async () => {
	await $`gh api -X POST repos/${repo}/git/refs -f ref=${`refs/heads/${branch}`} -f sha=${smgSha}`.quiet();
	await $`gh api -X POST repos/${repo}/merges -f base=${branch} -f head=main -f commit_message=${`Merge upstream main into smg (${date})`}`.quiet();
});

// 8. Open the PR with its labels (the CI migration gate reads them), then arm auto-merge.
const commits = lines(
	await $`git log --no-merges --format=${"%h%x09%s"} ${`origin/smg..${mainRef}`}`.text(),
).map((line) => {
	const [commitSha, ...subject] = line.split("\t");
	return { sha: commitSha, subject: subject.join("\t") };
});
const pr = buildSyncPr({ branch, commits, migrations, migrationReview });
const autoMergeNote = pr.autoMerge
	? "yes"
	: `no (${LABELS.needsHuman}: migrations need a human)`;
if (dryRun) {
	console.log(
		`[dry-run] would open PR "${pr.title}" with labels ${pr.labels.join(", ")}`,
	);
	console.log(`[dry-run] auto-merge: ${autoMergeNote}`);
	if (migrations.length > 0) {
		console.log(`[dry-run] migrations:\n${migrations.join("\n")}`);
		for (const s of migrationReview.statements) console.log(`  additive: ${s}`);
		for (const r of migrationReview.reasons)
			console.log(`  needs a human: ${r}`);
	}
	process.exit(0);
}
await ensureLabels();
const url = (
	await $`gh pr create --repo ${repo} --base smg --head ${branch} --title ${pr.title} --body ${pr.body} --label ${pr.labels.join(",")}`.text()
).trim();
await summary(
	`Opened ${url} (${commits.length} commits, auto-merge: ${autoMergeNote}).`,
);
if (pr.autoMerge) {
	const prNumber = Number(url.split("/").pop());
	await $`gh pr merge ${url} --repo ${repo} --auto --merge --subject ${syncMergeSubject(branch, prNumber)}`;
	await summary("Auto-merge armed: it merges when `ci-ok` passes.");
}

// The PR itself can start pull_request runs of upstream workflows; cancel them.
await disableInheritedWorkflows({ repo, dryRun: false, waitMs: 0 });
