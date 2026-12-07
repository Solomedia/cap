import { describe, expect, test } from "bun:test";
import {
	DEFAULT_WATCH_PATTERNS,
	type Deployment,
	latestForCommit,
	nextStep,
	touchesWatchPatterns,
} from "../lib/railway-deploy.ts";

const SHA = "a".repeat(40);
const deployment = (status: string, createdAt = "2026-12-07T18:00:00Z") =>
	({ id: "d1", status, createdAt, commitHash: SHA }) satisfies Deployment;
const base = {
	ci: "success" as const,
	watched: true,
	msSinceCi: 10 * 60_000,
	graceMs: 5 * 60_000,
	alreadyTriggered: false,
	isHead: true,
};

describe("touchesWatchPatterns", () => {
	test("matches the web app, packages and the Dockerfile", () => {
		expect(
			touchesWatchPatterns(["apps/web/app/page.tsx"], DEFAULT_WATCH_PATTERNS),
		).toBe(true);
		expect(touchesWatchPatterns(["bun.lock"], DEFAULT_WATCH_PATTERNS)).toBe(
			true,
		);
		expect(
			touchesWatchPatterns(["smg/web.Dockerfile"], DEFAULT_WATCH_PATTERNS),
		).toBe(true);
	});

	test("ignores docs, scripts, workflows and the desktop app", () => {
		expect(
			touchesWatchPatterns(
				[
					"SMG.md",
					"scripts/smg/sync.ts",
					".github/workflows/smg-sync.yml",
					"apps/desktop/src/main.rs",
				],
				DEFAULT_WATCH_PATTERNS,
			),
		).toBe(false);
	});
});

describe("latestForCommit", () => {
	test("picks the newest deployment of that commit", () => {
		const list: Deployment[] = [
			{
				id: "old",
				status: "SKIPPED",
				createdAt: "2026-12-07T10:00:00Z",
				commitHash: SHA,
			},
			{
				id: "other",
				status: "SUCCESS",
				createdAt: "2026-12-07T12:00:00Z",
				commitHash: "b",
			},
			{
				id: "new",
				status: "BUILDING",
				createdAt: "2026-12-07T11:00:00Z",
				commitHash: SHA,
			},
		];
		expect(latestForCommit(list, SHA)?.id).toBe("new");
		expect(latestForCommit(list, "c")).toBeUndefined();
	});
});

describe("nextStep", () => {
	test("checks health once the deployment succeeded", () => {
		expect(nextStep({ ...base, deployment: deployment("SUCCESS") }).kind).toBe(
			"healthcheck",
		);
	});

	test.each(["QUEUED", "WAITING", "BUILDING", "DEPLOYING", "INITIALIZING"])(
		"waits while the deployment is %s",
		(status) => {
			expect(nextStep({ ...base, deployment: deployment(status) }).kind).toBe(
				"wait",
			);
		},
	);

	test.each(["FAILED", "CRASHED"])("fails when the deployment %s", (status) => {
		expect(nextStep({ ...base, deployment: deployment(status) }).kind).toBe(
			"fail",
		);
	});

	test("a skip is fine when no watched path changed", () => {
		expect(
			nextStep({ ...base, watched: false, deployment: deployment("SKIPPED") })
				.kind,
		).toBe("healthcheck");
	});

	test("deploys when Railway skipped a commit that changed watched paths", () => {
		expect(nextStep({ ...base, deployment: deployment("SKIPPED") }).kind).toBe(
			"deploy",
		);
	});

	test("waits for SMG CI, which Railway's Wait for CI waits for", () => {
		expect(nextStep({ ...base, ci: "pending" }).kind).toBe("wait");
	});

	test("fails when SMG CI failed on the push", () => {
		expect(nextStep({ ...base, ci: "failure" }).kind).toBe("fail");
	});

	test("gives Railway a grace period after CI before deploying by hand", () => {
		expect(nextStep({ ...base, msSinceCi: 60_000 }).kind).toBe("wait");
		expect(nextStep(base).kind).toBe("deploy");
	});

	test("never deploys a commit smg has moved past", () => {
		expect(
			nextStep({ ...base, isHead: false, deployment: deployment("SKIPPED") })
				.kind,
		).toBe("healthcheck");
		expect(nextStep({ ...base, isHead: false }).kind).toBe("healthcheck");
	});

	test("deploys by hand only once", () => {
		expect(nextStep({ ...base, alreadyTriggered: true }).kind).toBe("wait");
	});

	test("does not deploy a commit that changed nothing Railway builds", () => {
		expect(nextStep({ ...base, watched: false }).kind).toBe("healthcheck");
	});

	test("fails when SMG CI never ran on the push", () => {
		expect(nextStep({ ...base, ci: "missing", msSinceCi: 60_000 }).kind).toBe(
			"wait",
		);
		expect(nextStep({ ...base, ci: "missing" }).kind).toBe("fail");
	});
});
