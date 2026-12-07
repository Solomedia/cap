// Decides whether the migrations a sync brings can merge without a human.
// Fail-closed: only statements that add schema (new tables, indexes, columns,
// constraints) pass. Anything else, or anything we can't parse, needs a human.

const MIGRATIONS_DIR = "packages/database/migrations/";
const SQL_FILE = /^packages\/database\/migrations\/\d{4}_[^/]+\.sql$/;
const META_FILE = /^packages\/database\/migrations\/meta\/[^/]+\.json$/;

export type MigrationChange = {
	path: string;
	// First letter of `git diff --name-status`: A, M, D, R, C, T…
	status: string;
	sql?: string;
};

export type MigrationReview = {
	additive: boolean;
	// Why a human is needed; empty when `additive`.
	reasons: string[];
	// Statements that passed, as "<file>: <first line>", for the PR body.
	statements: string[];
};

// Removes comments and replaces quoted text with placeholders, so keywords
// inside strings or identifiers (`drop` as a column name) don't count.
function mask(sql: string): string {
	let out = "";
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1];
		if (ch === "-" && next === "-") {
			const end = sql.indexOf("\n", i);
			i = end === -1 ? sql.length : end;
			continue;
		}
		if (ch === "#") {
			const end = sql.indexOf("\n", i);
			i = end === -1 ? sql.length : end;
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = sql.indexOf("*/", i + 2);
			i = end === -1 ? sql.length : end + 2;
			out += " ";
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			let j = i + 1;
			while (j < sql.length) {
				if (sql[j] === "\\" && ch !== "`") {
					j += 2;
					continue;
				}
				if (sql[j] === ch) {
					if (sql[j + 1] === ch) {
						j += 2;
						continue;
					}
					break;
				}
				j++;
			}
			out += ch === "`" ? "`id`" : "'str'";
			i = j + 1;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

// Splits on a separator only outside parentheses (masked text has no quotes).
function splitTopLevel(text: string, separator: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = "";
	for (const ch of text) {
		if (ch === "(") depth++;
		if (ch === ")") depth = Math.max(0, depth - 1);
		if (ch === separator && depth === 0) {
			parts.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	parts.push(current);
	return parts.map((p) => p.trim()).filter(Boolean);
}

const normalize = (s: string) => s.replace(/\s+/g, " ").trim().toUpperCase();

// Keywords that are never additive, wherever they appear in a statement.
const DESTRUCTIVE =
	/\b(DROP|TRUNCATE|RENAME|MODIFY|CHANGE|DELETE\s+FROM|UPDATE|INSERT|REPLACE|GRANT|REVOKE)\b/;

const CREATE_TABLE = /^CREATE TABLE (IF NOT EXISTS )?`ID` ?\(/;
const CREATE_INDEX =
	/^CREATE (UNIQUE |FULLTEXT |SPATIAL )?INDEX `ID` ON `ID` ?\(/;
const ALTER_TABLE = /^ALTER TABLE `ID` (.+)$/;
// Drizzle writes `ADD \`col\` …` without the COLUMN keyword.
const ADD_CLAUSE =
	/^ADD (COLUMN )?(`ID` |CONSTRAINT |(UNIQUE )?(INDEX|KEY) |FULLTEXT (INDEX |KEY )?)/;

// `ON DELETE CASCADE` / `ON UPDATE CURRENT_TIMESTAMP` are column and key
// options, not data changes: drop them before the destructive check.
const stripReferentialActions = (s: string) =>
	s.replace(
		/\bON (DELETE|UPDATE) (CASCADE|RESTRICT|SET NULL|SET DEFAULT|NO ACTION|CURRENT_TIMESTAMP( ?\(\d*\))?)/g,
		"",
	);

export function isAdditiveStatement(statement: string): boolean {
	const s = normalize(mask(statement));
	if (!s) return true;
	if (DESTRUCTIVE.test(stripReferentialActions(s))) return false;
	if (CREATE_TABLE.test(s) || CREATE_INDEX.test(s)) return true;
	const alter = s.match(ALTER_TABLE);
	if (!alter) return false;
	const clauses = splitTopLevel(alter[1], ",");
	return clauses.length > 0 && clauses.every((c) => ADD_CLAUSE.test(c));
}

export function splitStatements(sql: string): string[] {
	return sql
		.split("--> statement-breakpoint")
		.flatMap(splitOnSemicolons)
		.map((s) => s.trim())
		.filter((s) => normalize(mask(s)) !== "");
}

// Splits raw SQL on `;` outside quotes, keeping the original text.
function splitOnSemicolons(sql: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quote: string | null = null;
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		if (quote) {
			current += ch;
			if (ch === "\\" && quote !== "`") {
				current += sql[i + 1] ?? "";
				i++;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") quote = ch;
		if (ch === ";") {
			parts.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	parts.push(current);
	return parts;
}

const firstLine = (s: string) => s.split("\n")[0].trim();

export function reviewMigrations(changes: MigrationChange[]): MigrationReview {
	const reasons: string[] = [];
	const statements: string[] = [];
	for (const change of changes) {
		if (!change.path.startsWith(MIGRATIONS_DIR)) continue;
		const status = change.status.charAt(0);
		if (META_FILE.test(change.path)) {
			if (status !== "A" && status !== "M") {
				reasons.push(
					`\`${change.path}\`: status ${status}, expected added or modified`,
				);
			}
			continue;
		}
		if (!SQL_FILE.test(change.path)) {
			reasons.push(`\`${change.path}\`: not a numbered SQL migration`);
			continue;
		}
		if (status !== "A") {
			reasons.push(
				`\`${change.path}\`: an existing migration was changed (status ${status})`,
			);
			continue;
		}
		if (change.sql === undefined) {
			reasons.push(`\`${change.path}\`: SQL could not be read`);
			continue;
		}
		const parsed = splitStatements(change.sql);
		if (parsed.length === 0) {
			reasons.push(`\`${change.path}\`: no statements found`);
			continue;
		}
		for (const statement of parsed) {
			// Double backticks: the SQL itself quotes identifiers with backticks.
			const label = `\`${change.path}\`: \`\` ${firstLine(statement)} \`\``;
			if (isAdditiveStatement(statement)) statements.push(label);
			else reasons.push(`${label} is not on the additive allowlist`);
		}
	}
	return { additive: reasons.length === 0, reasons, statements };
}
