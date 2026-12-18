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
