import { openapi } from '@elysiajs/openapi';
import { cxt$req, runWithContext } from '@rniverse/utils/context';
import { environment } from '@rniverse/utils/env';
import { log } from '@rniverse/utils/logger';
import { trace$ } from '@rniverse/utils/request';
import { toJsonSchema } from '@valibot/to-json-schema';
import Elysia, { ElysiaCustomStatusResponse } from 'elysia';
import { type ErrorSpec, httpStatus } from '../lib/error';
import { summarize, validationIssues } from './failure';
import { FAILURE_KEY, logger } from './middlewares/log.middleware';
import {
	checkMs,
	isShuttingDown,
	registerShutdown,
	SHUTDOWN_TIMEOUT_MS,
	type ShutdownHandler,
	shutdown,
	UNKNOWN_ERROR,
} from './shutdown';

export {
	isShuttingDown,
	type RegisterShutdownOptions,
	registerShutdown,
	type ShutdownHandler,
	type ShutdownInfo,
} from './shutdown';

// Generalizes the Elysia app shell every service was hand-rolling
// identically: onError envelope, openapi docs, and the per-request
// AsyncLocalStorage wrap. Deliberately split into three pieces
// (createApp / listen / registerShutdown) rather than one `init()` —
// a caller that needs an extra step before listening (e.g. notify's
// Kafka consumer subscribe) just sequences it between the two calls,
// no special hook needed here.

export type CreateAppOptions = {
	// `any` on purpose — each repo's `createAPI()` returns an Elysia instance
	// typed with its own route/schema generics; forcing that through a bare
	// `Elysia` parameter here trips Elysia's invariant plugin-composition
	// types at the function boundary. The app is used structurally below
	// (.error/.onError/.use), never for route-level type inference.
	api: any;
	/**
	 * One bundle, not two — `AppError` lives alongside the three required
	 * specs because both come from the same `createErrorEnum()` call and
	 * are always passed together. See errors.enum.ts's `BOOTSTRAP_ERRORS`.
	 */
	errors: {
		/** The repo's own AppError class (from createErrorEnum) — checked via instanceof. */
		AppError: new (
			...args: any[]
		) => { status_code: number; code: string; message: string };
		NOT_FOUND: ErrorSpec;
		VALIDATION_FAILED: ErrorSpec;
		INTERNAL_ERROR: ErrorSpec;
	};
	/**
	 * Serve the OpenAPI docs at `/openapi` (and `/openapi/json`). Default:
	 * on, except when `NODE_ENV=production`; the `OPENAPI_ENABLED` env var
	 * (`true` / `false`) overrides that default, and this option overrides both.
	 */
	openapi?: boolean;
};

/** Whether createApp mounts `/openapi`: option, then env, then NODE_ENV. */
function __docsEnabled(option: boolean | undefined): boolean {
	if (option !== undefined) return option;
	const env = environment.get('OPENAPI_ENABLED')?.toLowerCase();
	if (env === 'true') return true;
	if (env === 'false') return false;
	return environment.get('NODE_ENV') !== 'production';
}

export function createApp(options: CreateAppOptions) {
	const { api, errors } = options;
	const { AppError } = errors;

	const app = new Elysia({ strictPath: true })
		.use(logger())
		.error({ AppError })
		.onError(({ error, code, set }) => {
			// `throw status(403, ...)`, Elysia's own idiom: its status and body
			// pass through as they are.
			if (error instanceof ElysiaCustomStatusResponse) {
				set.status = httpStatus(Number(error.code)) ?? 500;
				cxt$req.set(FAILURE_KEY, summarize(error));
				return error.response;
			}
			const spec = __classify(error, code, errors);
			set.status = spec.status;
			// Not logged here: the access log writes one line per request and
			// attaches this failure to it (warn for 4xx, error + stack for 5xx).
			cxt$req.set(
				FAILURE_KEY,
				spec.status >= 500
					? summarize(error, { stack: true })
					: __detail(error, code),
			);
			return {
				ok: false,
				error: { code: spec.code, message: spec.message },
			};
		});

	if (__docsEnabled(options.openapi)) {
		app.use(
			openapi({
				mapJsonSchema: {
					// `errorMode: 'ignore'` — transforms have no JSON Schema
					// equivalent; skip them silently in the docs schema instead of
					// logging a warning per request. Runtime validation is unaffected.
					valibot: (schema: Parameters<typeof toJsonSchema>[0]) =>
						toJsonSchema(schema, { errorMode: 'ignore' }),
				},
			}),
		);
	}
	app.use(api);

	// Every request runs inside its own AsyncLocalStorage store (via `run()`,
	// not `enterWith`), no matter whether it arrives through Bun.serve or a
	// direct `app.handle()` call in tests.
	const handle = app.handle.bind(app);
	app.handle = cxt$req.bindFetch(handle, trace$.seed) as typeof app.handle;

	return app;
}

export function listen(
	app: { handle: unknown },
	config: { port: number; host: string },
) {
	const server = Bun.serve({
		port: config.port,
		hostname: config.host,
		fetch: app.handle as any, // already context-wrapped by createApp()
	});
	log.info(`Elysia is running at ${server.hostname}:${server.port}`);
	return server;
}

export type BootOptions = {
	/**
	 * The whole shutdown (pre-stop delay, drain and `onShutdown`) must finish
	 * within this many ms, or the process exits 1. Default 15s.
	 */
	timeoutMs?: number;
	/**
	 * ms in-flight requests get to finish once the server stops accepting
	 * connections; the ones still running then are cut. Default half of what
	 * `preStopDelayMs` leaves of `timeoutMs`, so `onShutdown` gets the other
	 * half. `preStopDelayMs + drainTimeoutMs` must stay below `timeoutMs`.
	 */
	drainTimeoutMs?: number;
	/**
	 * On SIGTERM / SIGINT, keep serving this many ms before the server stops
	 * accepting connections, so a load balancer has time to take this
	 * instance out of rotation (readiness answers 503 from the signal on).
	 * Default 0. Not applied after an error.
	 */
	preStopDelayMs?: number;
};

/**
 * The three budgets, checked: each a usable timer delay, and the pre-stop
 * delay and the drain together leave time for `onShutdown`.
 */
function __budget(options: BootOptions) {
	const timeoutMs = checkMs(
		'timeoutMs',
		options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS,
	);
	if (timeoutMs === 0) throw new RangeError('timeoutMs must be more than 0');
	const preStopDelayMs = checkMs('preStopDelayMs', options.preStopDelayMs ?? 0);
	if (preStopDelayMs >= timeoutMs) {
		throw new RangeError(
			`preStopDelayMs (${preStopDelayMs}) must be less than timeoutMs (${timeoutMs})`,
		);
	}
	const drainTimeoutMs = checkMs(
		'drainTimeoutMs',
		options.drainTimeoutMs ?? Math.floor((timeoutMs - preStopDelayMs) / 2),
	);
	if (preStopDelayMs + drainTimeoutMs >= timeoutMs) {
		throw new RangeError(
			`preStopDelayMs + drainTimeoutMs (${preStopDelayMs} + ${drainTimeoutMs}) must be less than timeoutMs (${timeoutMs}), leaving time for onShutdown`,
		);
	}
	return { timeoutMs, preStopDelayMs, drainTimeoutMs };
}

type Server = ReturnType<typeof listen>;

/** Stop accepting connections, then wait for in-flight requests (bounded). */
async function __drain(
	server: Server,
	options: { signal: string; preStopDelayMs: number; drainTimeoutMs: number },
): Promise<void> {
	const { signal, preStopDelayMs, drainTimeoutMs } = options;
	if (preStopDelayMs > 0 && signal !== UNKNOWN_ERROR) {
		log.info(`Waiting ${preStopDelayMs}ms before closing the server`);
		await Bun.sleep(preStopDelayMs);
	}
	log.info(
		`Server closed to new connections, draining ${server.pendingRequests} in-flight request(s)`,
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const drained = await Promise.race([
		server.stop().then(() => true),
		new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), drainTimeoutMs);
		}),
	]);
	clearTimeout(timer);
	if (!drained) {
		log.warn(
			`${server.pendingRequests} request(s) still running after ${drainTimeoutMs}ms, closing them`,
		);
		await server.stop(true);
	}
	// Let the last responses' after-response hooks (the access log) run.
	await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The `if (import.meta.main) { ... }` body every repo had byte-identical —
 * wire the shutdown listeners, then run `init().then(listen)` inside its own
 * request context so early startup logs still carry a requestId. The
 * `import.meta.main` guard itself has to stay in the caller: `import.meta`
 * is per-module, checking it in here would only ever reflect this shared
 * module, never the repo that called it.
 *
 * On shutdown the server stops accepting connections and in-flight requests
 * finish (up to `drainTimeoutMs`) before `onShutdown` runs, so connections
 * close only once nothing uses them. A failed `init()` exits 1. Throws at
 * once when the budgets in `options` don't add up.
 */
export function boot<App extends { handle: unknown }>(
	init: () => Promise<App>,
	serverConfig: { port: number; host: string },
	onShutdown: ShutdownHandler,
	options: BootOptions = {},
): void {
	const { timeoutMs, preStopDelayMs, drainTimeoutMs } = __budget(options);
	let server: Server | undefined;

	registerShutdown({
		timeoutMs,
		onShutdown: async (signal, info) => {
			const running = server;
			server = undefined;
			if (running) {
				await __drain(running, { signal, preStopDelayMs, drainTimeoutMs });
			}
			await onShutdown(signal, info);
		},
	});

	runWithContext(
		async () => {
			const app = await init();
			// A signal during init(): shutting down already, don't start serving.
			if (isShuttingDown()) {
				log.warn('Shutdown started during startup, not listening');
				return;
			}
			server = listen(app, serverConfig);
		},
		{ requestId: 'SERVER_LOG' },
	).catch((error: unknown) => {
		if (isShuttingDown()) {
			// e.g. close() interrupted init(): the running shutdown decides.
			log.warn({ err: summarize(error) }, 'Startup stopped by the shutdown');
			return;
		}
		log.error({ err: summarize(error, { stack: true }) }, 'Startup failed');
		return shutdown(UNKNOWN_ERROR, error);
	});
}

type ErrorBody = { status: number; code: string; message: string };

/**
 * Map a thrown error to the response it gets. A malformed body (`PARSE`) is
 * the client's mistake like any other invalid input, so it shares
 * VALIDATION_FAILED instead of falling through to a 500.
 */
function __classify(
	error: unknown,
	code: unknown,
	errors: CreateAppOptions['errors'],
): ErrorBody {
	if (error instanceof errors.AppError) {
		return {
			status: httpStatus(error.status_code) ?? errors.INTERNAL_ERROR.status,
			code: error.code,
			message: error.message,
		};
	}
	if (code === 'VALIDATION' || code === 'PARSE')
		return errors.VALIDATION_FAILED;
	if (code === 'NOT_FOUND') return errors.NOT_FOUND;
	return errors.INTERNAL_ERROR;
}

/**
 * What to log for a rejected request: for invalid input, where and which rule
 * failed, never the input itself (a parse error's cause quotes the body);
 * else a summary (never an AppError's `details`).
 */
function __detail(error: unknown, code: unknown): unknown {
	if (code === 'VALIDATION') return validationIssues(error);
	if (code === 'PARSE') {
		return { type: error instanceof Error ? error.name : typeof error, code };
	}
	return summarize(error);
}
