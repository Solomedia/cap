import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	isAdditiveStatement,
	reviewMigrations,
	splitStatements,
} from "../lib/migration-sql.ts";

const MIGRATIONS = join(
	import.meta.dir,
	"../../../packages/database/migrations",
);

describe("isAdditiveStatement", () => {
	test.each([
		"CREATE TABLE `a` (`id` varchar(15) NOT NULL, CONSTRAINT `a_id` PRIMARY KEY(`id`))",
		"CREATE TABLE IF NOT EXISTS `a` (`id` int)",
		"CREATE INDEX `a_idx` ON `a` (`b`,`c`)",
		"CREATE UNIQUE INDEX `a_idx` ON `a` (`b`)",
		// Drizzle's MySQL dialect omits the COLUMN keyword.
		"ALTER TABLE `developer_api_keys` ADD `mode` varchar(8) DEFAULT 'live' NOT NULL",
		"ALTER TABLE `a` ADD COLUMN `b` int",
		"ALTER TABLE `a` ADD `b` int, ADD `c` int",
		"ALTER TABLE `a` ADD INDEX `b_idx` (`b`)",
		"ALTER TABLE `t` ADD CONSTRAINT `fk` FOREIGN KEY (`x`) REFERENCES `u`(`id`) ON DELETE restrict ON UPDATE no action",
		"ALTER TABLE `users` ADD `emailDomain` varchar(255) GENERATED ALWAYS AS (LOWER(TRIM(SUBSTRING_INDEX(`email`, '@', -1)))) STORED",
		"CREATE TABLE `a` (`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP)",
		// Keywords inside identifiers and strings don't count.
		"ALTER TABLE `a` ADD `drop` varchar(8) DEFAULT 'truncate me'",
	])("allows %p", (sql) => {
		expect(isAdditiveStatement(sql)).toBe(true);
	});

	test.each([
		"DROP TABLE `a`",
		"DROP INDEX `a_idx` ON `a`",
		"TRUNCATE TABLE `a`",
		"ALTER TABLE `a` DROP COLUMN `b`",
		"ALTER TABLE `a` ADD `c` int, DROP COLUMN `b`",
		"ALTER TABLE `a` ADD `b` int, DROP INDEX `c`",
		"ALTER TABLE `a` MODIFY COLUMN `b` varchar(15) NOT NULL",
		"ALTER TABLE `a` CHANGE `b` `c` int",
		"ALTER TABLE `a` RENAME COLUMN `b` TO `c`",
		"ALTER TABLE `a` ADD PRIMARY KEY(`id`)",
		"ALTER TABLE `a` DROP PRIMARY KEY",
		"RENAME TABLE `a` TO `b`",
		"UPDATE `a` SET `b` = 1",
		"INSERT INTO `a` VALUES (1)",
		"DELETE FROM `a`",
		"SET FOREIGN_KEY_CHECKS = 0",
		"something we cannot parse",
	])("needs a human for %p", (sql) => {
		expect(isAdditiveStatement(sql)).toBe(false);
	});
});

describe("splitStatements", () => {
	test("splits on Drizzle breakpoints and semicolons, not inside strings", () => {
		expect(
			splitStatements(
				"CREATE INDEX `a` ON `t` (`x`);--> statement-breakpoint\nALTER TABLE `t` ADD `y` varchar(8) DEFAULT 'a;b';\n\n",
			),
		).toEqual([
			"CREATE INDEX `a` ON `t` (`x`)",
			"ALTER TABLE `t` ADD `y` varchar(8) DEFAULT 'a;b'",
		]);
	});
});

describe("reviewMigrations", () => {
	const add = "ALTER TABLE `a` ADD `b` int;";

	test("passes new additive migrations with their journal and snapshot", () => {
		const review = reviewMigrations([
			{
				path: "packages/database/migrations/0075_x.sql",
				status: "A",
				sql: add,
			},
			{
				path: "packages/database/migrations/meta/0075_snapshot.json",
				status: "A",
			},
			{ path: "packages/database/migrations/meta/_journal.json", status: "M" },
		]);
		expect(review.additive).toBe(true);
		expect(review.reasons).toEqual([]);
		expect(review.statements).toHaveLength(1);
	});

	test("fails closed on a changed or deleted migration, a script, or unread SQL", () => {
		const review = reviewMigrations([
			{
				path: "packages/database/migrations/0074_x.sql",
				status: "M",
				sql: add,
			},
			{ path: "packages/database/migrations/0073_x.sql", status: "D" },
			{ path: "packages/database/migrations/new_backfill.ts", status: "A" },
			{ path: "packages/database/migrations/0076_x.sql", status: "A" },
			{ path: "packages/database/migrations/meta/_journal.json", status: "D" },
		]);
		expect(review.additive).toBe(false);
		expect(review.reasons).toHaveLength(5);
	});

	test("lists the statement that is not additive", () => {
		const review = reviewMigrations([
			{
				path: "packages/database/migrations/0075_x.sql",
				status: "A",
				sql: `${add}--> statement-breakpoint\nALTER TABLE \`a\` DROP COLUMN \`c\`;`,
			},
		]);
		expect(review.additive).toBe(false);
		expect(review.reasons[0]).toContain("DROP COLUMN");
	});
});

// Regression against upstream's real history: every migration since 0035 is
// additive; the ones below rename, modify, drop or update data.
describe("upstream migrations", () => {
	const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"));
	const needsHuman = new Set([
		"0001_white_young_avengers.sql",
		"0005_video-org-id-required.sql",
		"0007_public_toxin.sql",
		"0008_fat_ender_wiggin.sql",
		"0008_secondary_index_cleanup.sql",
		"0010_video_uploads_bigint.sql",
		"0013_faithful_marvex.sql",
		"0016_bouncy_hellcat.sql",
		"0029_blushing_pretty_boy.sql",
		"0034_fluffy_falcon.sql",
	]);

	test.each(files)("%s", (file) => {
		const review = reviewMigrations([
			{
				path: `packages/database/migrations/${file}`,
				status: "A",
				sql: readFileSync(join(MIGRATIONS, file), "utf8"),
			},
		]);
		expect(review.additive).toBe(!needsHuman.has(file));
	});
});
