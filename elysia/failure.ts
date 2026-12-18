import { ElysiaCustomStatusResponse } from 'elysia';

// What goes into a log line for something that failed. Never the whole
// object: an error's enumerable props can carry request bodies, headers or
// an AppError's `details` (an email, a password...), and pino's redaction
// only reaches a few levels down. A whitelist of plain fields instead.

export type FailureSummary = {
	type: string;
	message: string;
	/** An error's own `code` (AppError, a driver's error code...). */
	code?: string | number;
	/** An AppError's key. */
	key?: string;
	/** The HTTP status it maps to, when it carries one. */
	status?: number;
	stack?: string;
	cause?: FailureSummary;
};

const MAX_CAUSES = 3;

/** A field of an error that its type doesn't declare (`code`, `key`...). */
const __own = (error: Error, key: string): unknown =>
	(error as unknown as Record<string, unknown>)[key];

/** A thrown value as a few safe fields; `stack` only when asked (5xx). */
export function summarize(
	error: unknown,
	options: { stack?: boolean } = {},
	depth = 0,
): FailureSummary {
	if (error instanceof ElysiaCustomStatusResponse) {
		return {
			type: 'ElysiaCustomStatusResponse',
			message:
				typeof error.response === 'string'
					? error.response
					: String(error.code),
			status: Number(error.code),
		};
	}
	if (!(error instanceof Error)) {
		return { type: typeof error, message: String(error) };
	}
	const summary: FailureSummary = { type: error.name, message: error.message };
	const code = __own(error, 'code');
	if (typeof code === 'string' || typeof code === 'number') summary.code = code;
	const key = __own(error, 'key');
	if (typeof key === 'string') summary.key = key;
	const status = __own(error, 'status_code');
	if (typeof status === 'number') summary.status = status;
	if (options.stack && error.stack) summary.stack = error.stack;
	if (error.cause !== undefined && depth < MAX_CAUSES) {
		summary.cause = summarize(error.cause, options, depth + 1);
	}
	return summary;
}

/** One failed rule of a rejected request: where, and which rule. */
export type ValidationIssue = {
	/** e.g. `user.email`, or `/user/email` for a TypeBox schema. */
	path: string;
	/** The rule: valibot's issue type (`email`, `regex`...) or TypeBox's error number. */
	type?: string | number;
	/** What the schema expected (`number`, a regex...): from the schema, not the input. */
	expected?: string;
};

export type ValidationSummary = {
	type: 'ValidationError';
	/** `body`, `query`, `params`, `headers`... */
	on?: string;
	issues: ValidationIssue[];
};

const MAX_ISSUES = 10;

type Fields = Record<string, unknown>;
const __record = (value: unknown): Fields | undefined =>
	typeof value === 'object' && value !== null ? (value as Fields) : undefined;
const __text = (value: unknown): string | number | undefined =>
	typeof value === 'string' || typeof value === 'number' ? value : undefined;

/**
 * One step down a schema (valibot: `entries` / `item` / `items`, through
 * `wrapped`; TypeBox: `properties` / `items`). `known` only when the schema
 * itself names `key`: a record's or map's keys are the client's own data.
 */
function __step(
	schema: Fields | undefined,
	key: string | number,
): { known: boolean; next?: Fields } {
	let s = schema;
	for (let i = 0; i < 8 && __record(s?.wrapped); i++) s = __record(s?.wrapped);
	if (!s) return { known: false };
	const named = __record(s.entries) ?? __record(s.properties);
	if (typeof key === 'string' && named && Object.hasOwn(named, key)) {
		return { known: true, next: __record(named[key]) };
	}
	const index = typeof key === 'number' ? key : /^\d+$/.test(key) ? +key : -1;
	if (index >= 0 && (s.item !== undefined || s.items !== undefined)) {
		const items = s.items;
		const next = Array.isArray(items) ? items[index] : (s.item ?? items);
		return { known: true, next: __record(next) };
	}
	return { known: false };
}

/**
 * An issue's path as `a.b.0` (Standard Schema `[{ key }]`) or `/a/b/0`
 * (TypeBox): keys the schema names and array indexes as they are, any other
 * key (one the client made up, e.g. in a record) as `*`.
 */
function __path(path: unknown, root: Fields | undefined): string {
	const pointer = typeof path === 'string';
	const keys: unknown[] = pointer
		? path
				.split('/')
				.slice(1)
				.map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'))
		: Array.isArray(path)
			? path.map((segment) => __record(segment)?.key ?? segment)
			: [];
	if (keys.length === 0) return 'root';
	let schema = root;
	const shown = keys.map((key) => {
		const k = __text(key);
		const { known, next } =
			k === undefined ? { known: false } : __step(schema, k);
		schema = next;
		return known ? String(k) : '*';
	});
	return pointer ? `/${shown.join('/')}` : shown.join('.');
}

/**
 * What to log for a request Elysia rejected with a VALIDATION error: where
 * each rule failed and which rule, never the submitted value. The messages
 * are left out on purpose: valibot's ("Invalid email: Received
 * \"alice@corp\"") and Elysia's own `message` (which carries the whole
 * input) repeat what the client sent, a password included.
 */
export function validationIssues(error: unknown): ValidationSummary {
	const fields = __record(error) ?? {};
	const on = typeof fields.type === 'string' ? fields.type : undefined;
	const summary: ValidationSummary = {
		type: 'ValidationError',
		...(on ? { on } : {}),
		issues: [],
	};
	const validator = __record(fields.validator);
	// The schema the issues' paths are walked against: valibot's own object,
	// or TypeBox's behind its compiled checker.
	const root = validator?.['~standard']
		? validator
		: __record(validator?.schema);
	const standard = __record(
		validator?.['~standard'] ?? __record(validator?.schema)?.['~standard'],
	);
	try {
		if (standard && typeof standard.validate === 'function') {
			// Standard Schema (valibot...): validate again, as Elysia's own
			// `all` does, and keep each issue's path, type and expected.
			const result = __record(standard.validate(fields.value));
			if (typeof result?.then === 'function') {
				// An async schema: no issues to show without awaiting it here.
				Promise.resolve(result).catch(() => {});
				return summary;
			}
			const issues = Array.isArray(result?.issues) ? result.issues : [];
			summary.issues = issues.slice(0, MAX_ISSUES).map((raw) => {
				const issue = __record(raw) ?? {};
				const type = __text(issue.type);
				const expected = __text(issue.expected);
				return {
					path: __path(issue.path, root),
					...(type === undefined ? {} : { type }),
					...(expected === undefined ? {} : { expected: String(expected) }),
				};
			});
			return summary;
		}
		// TypeBox: Elysia's `all` gives each error's path, type number and
		// schema; its message and value are left behind.
		const all = fields.all;
		if (Array.isArray(all)) {
			summary.issues = all.slice(0, MAX_ISSUES).map((raw) => {
				const issue = __record(raw) ?? {};
				const schema = __record(issue.schema);
				const type = __text(issue.type);
				const expected = __text(schema?.format ?? schema?.type);
				return {
					path: __path(issue.path, root),
					...(type === undefined ? {} : { type }),
					...(expected === undefined ? {} : { expected: String(expected) }),
				};
			});
		}
	} catch {
		// A schema that throws on a second run: log where, not why.
	}
	return summary;
}
