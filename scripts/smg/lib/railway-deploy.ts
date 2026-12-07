// Decides, from what Railway and GitHub report, whether Cap Web is deploying
// a commit of smg, already did, or needs a manual deploy because Railway never
// received the push (it happened on the 2026-11-13, 11-19 and 12-01 syncs).

export const CAP_WEB = {
	projectId: "d280f647-7fe5-4bd2-b5f7-2c1826711eaf",
	environmentId: "c69cb47f-c519-443a-b063-866b813005f3",
	serviceId: "3035d845-1a7e-43c5-8c15-c61db41ff384",
	statusUrl: "https://cap.solomediagroup.com/api/status",
} as const;

// Same list as .railway/railway.ts; the live one from Railway wins when available.
export const DEFAULT_WATCH_PATTERNS = [
	"/apps/web/**",
	"/smg/web.Dockerfile",
	"/packages/**",
	"/patches/**",
	"/package.json",
	"/bun.lock",
	"/bunfig.toml",
	"/turbo.json",
	"/tsconfig.json",
];

export type Deployment = {
	id: string;
	status: string;
	createdAt: string;
	commitHash?: string;
};

export type CiState = "pending" | "success" | "failure" | "missing";

export type Step =
	| { kind: "wait"; reason: string }
	| { kind: "deploy"; reason: string }
	| { kind: "healthcheck"; reason: string }
	| { kind: "fail"; reason: string };

const IN_PROGRESS = new Set([
	"QUEUED",
	"WAITING",
	"INITIALIZING",
	"BUILDING",
	"DEPLOYING",
	"NEEDS_APPROVAL",
]);
const FAILED = new Set(["FAILED", "CRASHED"]);

// Railway matches watch patterns from the repo root, with gitignore-style globs.
export function touchesWatchPatterns(
	files: string[],
	patterns: string[],
): boolean {
	const globs = patterns.map((p) => new Bun.Glob(p.replace(/^\//, "")));
	return files.some((file) => globs.some((glob) => glob.match(file)));
}

export function latestForCommit(
	deployments: Deployment[],
	sha: string,
): Deployment | undefined {
	return deployments
		.filter((d) => d.commitHash === sha)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

type StepInput = {
	deployment?: Deployment;
	ci: CiState;
	watched: boolean;
	// How long ago SMG CI finished on the push, or how long we have waited for it to show up.
	msSinceCi: number;
	graceMs: number;
	alreadyTriggered: boolean;
	// Whether the commit is still the head of smg. Railway also skips a commit
	// when a newer push arrives; deploying it then would roll production back.
	isHead: boolean;
};

export function nextStep(input: StepInput): Step {
	const step = decide(input);
	if (step.kind === "deploy" && !input.isHead) {
		return {
			kind: "healthcheck",
			reason: "smg moved past this commit, so the newer push deploys instead",
		};
	}
	return step;
}

function decide(input: StepInput): Step {
	const d = input.deployment;
	if (d) {
		if (d.status === "SUCCESS" || d.status === "REMOVED") {
			return {
				kind: "healthcheck",
				reason: `deployment ${d.id} is ${d.status}`,
			};
		}
		if (IN_PROGRESS.has(d.status)) {
			return { kind: "wait", reason: `deployment ${d.id} is ${d.status}` };
		}
		if (FAILED.has(d.status)) {
			return { kind: "fail", reason: `deployment ${d.id} is ${d.status}` };
		}
		if (d.status === "SKIPPED") {
			if (!input.watched) {
				return {
					kind: "healthcheck",
					reason: "Railway skipped it: no watched path changed",
				};
			}
			if (input.alreadyTriggered) {
				return { kind: "wait", reason: "manual deploy requested" };
			}
			return {
				kind: "deploy",
				reason: `Railway skipped ${d.id} although watched paths changed`,
			};
		}
		return { kind: "wait", reason: `deployment ${d.id} is ${d.status}` };
	}
	if (input.ci === "failure") {
		return {
			kind: "fail",
			reason: "SMG CI failed on the push, so Railway's Wait for CI holds it",
		};
	}
	if (input.ci === "pending") {
		return { kind: "wait", reason: "SMG CI is still running on the push" };
	}
	if (input.ci === "missing") {
		return input.msSinceCi < input.graceMs
			? { kind: "wait", reason: "no SMG CI run for the push yet" }
			: { kind: "fail", reason: "SMG CI never ran on the push" };
	}
	if (!input.watched) {
		return {
			kind: "healthcheck",
			reason: "no watched path changed, so Railway has nothing to build",
		};
	}
	if (input.alreadyTriggered) {
		return { kind: "wait", reason: "manual deploy requested" };
	}
	if (input.msSinceCi < input.graceMs) {
		return {
			kind: "wait",
			reason: "SMG CI passed; giving Railway time to start the deployment",
		};
	}
	return {
		kind: "deploy",
		reason: "SMG CI passed but Railway started no deployment",
	};
}
