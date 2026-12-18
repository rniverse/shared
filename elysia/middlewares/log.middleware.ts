import { cxt$req } from '@rniverse/utils/context';
import { log } from '@rniverse/utils/logger';
import Elysia from 'elysia';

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

export const logger = () =>
	new Elysia({ name: 'logger' })
		.onRequest(({ request, set }) => {
			cxt$req.set('startedAt', Date.now());

			const requestId = cxt$req.requestId();
			if (requestId) set.headers['x-request-id'] = requestId;

			const { method } = request;
			log.info(`Request started - [${method}] ${pathOf(request.url)}`);
		})
		.onAfterResponse({ as: 'global' }, ({ request, set }) => {
			const startedAt = cxt$req.get('startedAt') as number | undefined;
			const ms = startedAt ? Date.now() - startedAt : undefined;
			const status = typeof set.status === 'number' ? set.status : 200;
			const line = `Request completed - [${request.method}] ${pathOf(request.url)} - [${status}] — ${ms}ms`;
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
