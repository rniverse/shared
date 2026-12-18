import { cxt$req } from '@rniverse/utils/context';
import { log } from '@rniverse/utils/logger';
import Elysia, { ElysiaCustomStatusResponse, StatusMap } from 'elysia';

/** Request-context key where createApp's onError leaves what failed. */
export const FAILURE_KEY = 'failure';
const CLIENT_ERROR = 400;
const SERVER_ERROR = 500;

// Path only, no querystring — a route carrying secrets in query params
// (an OAuth callback's code/state, say) must never land in logs.
const pathOf = (url: string) => {
	try {
		return new URL(url).pathname;
	} catch {
		return url;
	}
};

// Start times by request, for when there is no request context to hold
// them (the plugin used outside createApp).
const started = new WeakMap<Request, number>();

/** The status the client got: a returned Response or status() first, then `set.status`. */
const __status = (ctx: {
	set: { status?: unknown };
	responseValue?: unknown;
}): number => {
	const value = ctx.responseValue;
	if (value instanceof Response) return value.status;
	if (value instanceof ElysiaCustomStatusResponse) return Number(value.code);
	const { status } = ctx.set;
	if (typeof status === 'number') return status;
	if (typeof status === 'string' && status in StatusMap) {
		return StatusMap[status as keyof typeof StatusMap];
	}
	return 200;
};

/**
 * One access line per request. Built for createApp(), which gives each
 * request its own context: there the line carries the request id and the
 * failure createApp's onError left. Used on its own, it still times and
 * logs each request, but failures show only through the status.
 */
export const logger = () =>
	new Elysia({ name: 'logger' })
		.onRequest(({ request, set }) => {
			const now = Date.now();
			started.set(request, now);
			cxt$req.set('startedAt', now);

			const requestId = cxt$req.requestId();
			if (requestId) set.headers['x-request-id'] = requestId;

			const { method } = request;
			log.info(`Request started - [${method}] ${pathOf(request.url)}`);
		})
		.onAfterResponse({ as: 'global' }, (ctx) => {
			const { request } = ctx;
			const startedAt =
				(cxt$req.get('startedAt') as number | undefined) ??
				started.get(request);
			const ms = startedAt ? `${Date.now() - startedAt}ms` : 'unknown';
			const status = __status(ctx);
			const line = `Request completed - [${request.method}] ${pathOf(request.url)} - [${status}] — ${ms}`;
			const failure = cxt$req.get(FAILURE_KEY);
			const level = __level(status);
			if (failure === undefined) {
				log[level](line);
				return;
			}
			log[level]({ [level === 'error' ? 'err' : 'reason']: failure }, line);
		});

// One line per request: success info, a client mistake (4xx) warn, our own
// failure (5xx) error. createApp's onError stores what failed under
// FAILURE_KEY instead of logging it, so a failure is never logged twice.
const __level = (status: number): 'info' | 'warn' | 'error' => {
	if (status >= SERVER_ERROR) return 'error';
	if (status >= CLIENT_ERROR) return 'warn';
	return 'info';
};
