import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { $ } from "bun";
import {
	CAP_WEB,
	type CiState,
	DEFAULT_WATCH_PATTERNS,
	type Deployment,
	latestForCommit,
	nextStep,
	touchesWatchPatterns,
} from "./lib/railway-deploy.ts";

// Confirms Cap Web on Railway runs a given smg commit (or skipped it on
// purpose), deploys it when Railway never got the push, and checks /api/status.
// RAILWAY_TOKEN is read from the environment and never printed.

const { values } = parseArgs({
	options: {
		repo: { type: "string" },
		sha: { type: "string" },
		"timeout-minutes": { type: "string", default: "75" },
		"dry-run": { type: "boolean", default: false },
	},
});
const repo = values.repo;
const token = process.env.RAILWAY_TOKEN;
if (!repo || !values.sha || !token) {
	console.error(
		"Usage: RAILWAY_TOKEN=… bun scripts/smg/railway-verify.ts --repo <owner/name> --sha <commit> [--dry-run]",
	);
	process.exit(1);
}
const sha = (await $`git rev-parse ${values.sha}`.text()).trim();
const dryRun = values["dry-run"] ?? false;
const deadline = Date.now() + Number(values["timeout-minutes"]) * 60_000;
const POLL_MS = 30_000;
const GRACE_MS = 5 * 60_000;

async function summary(line: string) {
	console.log(line);
	const file = process.env.GITHUB_STEP_SUMMARY;
	if (file) await appendFile(file, `${line}\n\n`);
}

// A project token goes in Project-Access-Token; an account or team token is a Bearer.
let authHeader: "project" | "bearer" = "project";
async function railway<T>(
	query: string,
	variables: Record<string, unknown>,
): Promise<T> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (authHeader === "project") headers["Project-Access-Token"] = token ?? "";
		else headers.Authorization = `Bearer ${token}`;
		const res = await fetch("https://backboard.railway.com/graphql/v2", {
			method: "POST",
			headers,
			body: JSON.stringify({ query, variables }),
		});
		const json = (await res.json().catch(() => ({}))) as {
			data?: T;
			errors?: { message: string }[];
		};
		const notAuthorized =
			res.status === 401 ||
			json.errors?.some((e) => /not authorized|unauthorized/i.test(e.message));
		if (notAuthorized && attempt === 0 && authHeader === "project") {
			authHeader = "bearer";
			continue;
		}
		if (!res.ok || json.errors?.length || !json.data) {
			throw new Error(
				`Railway API ${res.status}: ${json.errors?.map((e) => e.message).join("; ") ?? "no data"}`,
			);
		}
		return json.data;
	}
	throw new Error("Railway API: the token was not accepted");
}

async function listDeployments(): Promise<{
	deployments: Deployment[];
	watchPatterns: string[];
}> {
	const data = await railway<{
		deployments: {
			edges: {
				node: {
					id: string;
					status: string;
					createdAt: string;
					meta: Record<string, unknown> | null;
				};
			}[];
		};
	}>(
		`query($input: DeploymentListInput!) {
			deployments(first: 30, input: $input) {
				edges { node { id status createdAt meta } }
			}
		}`,
		{
			input: {
				projectId: CAP_WEB.projectId,
				environmentId: CAP_WEB.environmentId,
				serviceId: CAP_WEB.serviceId,
			},
		},
	);
	const nodes = data.deployments.edges.map((e) => e.node);
	const manifest = nodes.find((n) => n.meta?.serviceManifest)?.meta
		?.serviceManifest as { build?: { watchPatterns?: string[] } } | undefined;
	return {
		deployments: nodes.map((n) => ({
			id: n.id,
			status: n.status,
			createdAt: n.createdAt,
			commitHash:
				typeof n.meta?.commitHash === "string" ? n.meta.commitHash : undefined,
		})),
		watchPatterns: manifest?.build?.watchPatterns?.length
			? manifest.build.watchPatterns
			: DEFAULT_WATCH_PATTERNS,
	};
}

async function deployCommit() {
	await railway<{ serviceInstanceDeployV2: string }>(
		`mutation($serviceId: String!, $environmentId: String!, $commitSha: String!) {
			serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha)
		}`,
		{
			serviceId: CAP_WEB.serviceId,
			environmentId: CAP_WEB.environmentId,
			commitSha: sha,
		},
	);
}

// SMG CI on the push to smg is what Railway's Wait for CI waits for.
async function ciState(): Promise<{ state: CiState; finishedAt?: number }> {
	const runs =
		(await $`gh run list --repo ${repo} --workflow smg-ci.yml --event push --commit ${sha} --json status,conclusion,updatedAt --limit 5`.json()) as {
			status: string;
			conclusion: string;
			updatedAt: string;
		}[];
	const run = runs[0];
	if (!run) return { state: "missing" };
	if (run.status !== "completed") return { state: "pending" };
	return {
		state: run.conclusion === "success" ? "success" : "failure",
		finishedAt: Date.parse(run.updatedAt),
	};
}

async function healthcheck(): Promise<boolean> {
	for (let attempt = 1; attempt <= 6; attempt++) {
		const res = await fetch(CAP_WEB.statusUrl).catch(() => undefined);
		if (res?.status === 200) {
			await summary(`\`${CAP_WEB.statusUrl}\` returned 200.`);
			return true;
		}
		console.log(`status check ${attempt}: ${res ? res.status : "no response"}`);
		await Bun.sleep(10_000);
	}
	await summary(`\`${CAP_WEB.statusUrl}\` did not return 200.`);
	return false;
}

const parent =
	(await $`git rev-parse ${`${sha}^1`}`.nothrow().quiet()).exitCode === 0;
const changed = parent
	? (await $`git diff --name-only ${`${sha}^1`} ${sha}`.text())
			.split("\n")
			.filter(Boolean)
	: [];

const started = Date.now();
let triggered = false;
let lastReason = "";
await summary(`Verifying the Cap Web deployment of \`${sha}\`.`);
while (Date.now() < deadline) {
	const { deployments, watchPatterns } = await listDeployments();
	const watched = touchesWatchPatterns(changed, watchPatterns);
	const ci = await ciState();
	// Railway also skips a commit when a newer push lands; never deploy one smg moved past.
	const head = (await $`git ls-remote origin refs/heads/smg`.text()).split(
		"\t",
	)[0];
	const step = nextStep({
		deployment: latestForCommit(deployments, sha),
		ci: ci.state,
		watched,
		msSinceCi: Date.now() - (ci.finishedAt ?? started),
		graceMs: GRACE_MS,
		alreadyTriggered: triggered,
		isHead: head === sha,
	});
	if (step.reason !== lastReason) {
		console.log(`${new Date().toISOString()} ${step.kind}: ${step.reason}`);
		lastReason = step.reason;
	}
	if (step.kind === "healthcheck") {
		await summary(`Railway: ${step.reason}.`);
		process.exit((await healthcheck()) ? 0 : 1);
	}
	if (step.kind === "fail") {
		await summary(`Railway: ${step.reason}.`);
		process.exit(1);
	}
	if (step.kind === "deploy") {
		if (dryRun) {
			await summary(`[dry-run] would deploy \`${sha}\`: ${step.reason}.`);
			process.exit(0);
		}
		await deployCommit();
		triggered = true;
		await summary(`Deployed \`${sha}\` by hand: ${step.reason}.`);
	}
	await Bun.sleep(POLL_MS);
}
await summary(`Timed out waiting for Railway (${lastReason}).`);
process.exit(1);
