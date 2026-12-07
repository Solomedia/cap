import type { MigrationReview } from "./migration-sql.ts";

export type MirrorAction = "push" | "up-to-date" | "diverged";

const MIGRATIONS_PREFIX = "packages/database/migrations/";

export const LABELS = {
	sync: "upstream-sync",
	conflict: "upstream-conflict",
	migrations: "has-migrations",
	migrationsApproved: "migrations-approved",
	needsHuman: "needs-human",
} as const;

export const DIVERGED_ISSUE_TITLE = "main diverged from upstream";

// Keeps the PR body well under GitHub's 65,536-character limit.
const MAX_LISTED_COMMITS = 200;

export function mirrorAction(input: {
	originMain: string;
	upstreamMain: string;
	originIsAncestor: boolean;
}): MirrorAction {
	if (input.originMain === input.upstreamMain) return "up-to-date";
	return input.originIsAncestor ? "push" : "diverged";
}

export function hasMigrations(changedFiles: string[]): string[] {
	return changedFiles.filter((file) => file.startsWith(MIGRATIONS_PREFIX));
}

// One sync PR at a time: a red or pending one blocks the next, so nothing stacks.
export function shouldOpenSyncPr(input: {
	openConflictIssues: number;
	openSyncPrs: number;
}): boolean {
	return input.openConflictIssues === 0 && input.openSyncPrs === 0;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function syncBranchName(now: Date): string {
	const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
	return `sync/upstream-${date}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
}

function branchDate(branch: string): string {
	const match = branch.match(/(\d{4})(\d{2})(\d{2})-\d{4}$/);
	if (!match) throw new Error(`Not a sync branch name: ${branch}`);
	return `${match[1]}-${match[2]}-${match[3]}`;
}

export function syncMergeSubject(branch: string, prNumber: number): string {
	return `Sync upstream ${branchDate(branch)} (#${prNumber})`;
}

export function buildSyncPr(input: {
	branch: string;
	commits: { sha: string; subject: string }[];
	migrations: string[];
	// Classification of the migration SQL; required when `migrations` is not empty.
	migrationReview?: MigrationReview;
}): { title: string; body: string; labels: string[]; autoMerge: boolean } {
	const count = input.commits.length;
	const hasSchemaChanges = input.migrations.length > 0;
	// Fail closed: migrations without a review count as needing a human.
	const additive = hasSchemaChanges && input.migrationReview?.additive === true;
	const lines = [
		`Merges ${count} upstream ${count === 1 ? "commit" : "commits"} from \`CapSoftware/Cap:main\` into \`smg\`.`,
		"",
	];
	if (hasSchemaChanges) {
		lines.push(
			"## Database migrations",
			"",
			"Migrations run when Cap Web starts, and rolling back a deployment does not roll back the schema. Railway's automatic MySQL backups and point-in-time recovery cover a bad migration.",
			"",
			...input.migrations.map((file) => `- \`${file}\``),
			"",
		);
		if (additive) {
			lines.push(
				`Every statement is additive (new tables, indexes, columns or constraints), so the sync bot added \`${LABELS.migrationsApproved}\` and this PR auto-merges when \`ci-ok\` passes:`,
				"",
				...(input.migrationReview?.statements ?? []).map((s) => `- ${s}`),
				"",
			);
		} else {
			lines.push(
				`Not every statement is additive, so this PR is labeled \`${LABELS.needsHuman}\` and does not auto-merge. Read the SQL, add \`${LABELS.migrationsApproved}\` if it is safe, then merge by hand with a merge commit.`,
				"",
				...(input.migrationReview?.reasons.length
					? input.migrationReview.reasons
					: ["The migration SQL was not classified."]
				).map((r) => `- ${r}`),
				"",
			);
		}
	}
	lines.push(
		"## Upstream commits",
		"",
		...input.commits
			.slice(0, MAX_LISTED_COMMITS)
			.map((c) => `- ${c.sha} ${c.subject}`),
	);
	if (count > MAX_LISTED_COMMITS) {
		lines.push(`- …and ${count - MAX_LISTED_COMMITS} more`);
	}
	const labels: string[] = [LABELS.sync];
	if (hasSchemaChanges) {
		labels.push(
			LABELS.migrations,
			additive ? LABELS.migrationsApproved : LABELS.needsHuman,
		);
	}
	return {
		title: `Sync upstream ${branchDate(input.branch)} (${count} ${count === 1 ? "commit" : "commits"})`,
		body: lines.join("\n"),
		labels,
		autoMerge: !hasSchemaChanges || additive,
	};
}

const RESOLVE_BRANCH = /git switch -c (sync\/upstream-\d{8}-\d{4}) /;

// The branch an open conflict issue tells people to resolve on, so updating
// the issue never moves someone who already started.
export function conflictIssueBranch(body: string): string | undefined {
	return body.match(RESOLVE_BRANCH)?.[1];
}

export function buildConflictIssue(input: {
	branch: string;
	conflicts: { file: string; smgCommits: string[] }[];
}): { title: string; body: string; labels: string[] } {
	const files = input.conflicts.flatMap(({ file, smgCommits }) => [
		`- \`${file}\``,
		...(smgCommits.length > 0
			? smgCommits.map((c) => `  - ${c}`)
			: ["  - no `smg` commit touched this file directly"]),
	]);
	return {
		title: `Upstream sync conflict (${branchDate(input.branch)})`,
		body: [
			"Merging `main` into `smg` conflicts. The weekly sync keeps `main` current and updates this issue, but opens no sync PR until it is closed.",
			"",
			"## Conflicting files and the `smg` commits that touched them",
			"",
			...files,
			"",
			"## Resolve",
			"",
			"```bash",
			"git fetch origin",
			`git switch -c ${input.branch} origin/smg`,
			"git merge origin/main",
			"# resolve; when upstream merged one of our patches, keep upstream's version",
			`git push origin ${input.branch}`,
			"```",
			"",
			"Open a PR into `smg` with `Closes #<this issue>` and merge it with a merge commit.",
		].join("\n"),
		labels: [LABELS.conflict, LABELS.needsHuman],
	};
}

export function buildDivergedIssue(input: { aheadCommits: string[] }): {
	title: string;
	body: string;
	labels: string[];
} {
	return {
		title: DIVERGED_ISSUE_TITLE,
		body: [
			"`main` must be an exact mirror of `CapSoftware/Cap:main`, but it has commits upstream does not. The sync stopped and did not touch `smg`.",
			"",
			"## Commits only on `Solomedia/cap:main`",
			"",
			...input.aheadCommits.map((c) => `- ${c}`),
			"",
			"Move these commits to a `feat/*` or `internal/*` branch, reset `main` to upstream (needs an owner, since force pushes are blocked), and close this issue.",
		].join("\n"),
		labels: [LABELS.conflict, LABELS.needsHuman],
	};
}
