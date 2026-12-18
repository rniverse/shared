import { openapi } from '@elysiajs/openapi';
import { cxt$req, runWithContext } from '@rniverse/utils/context';
import { log } from '@rniverse/utils/logger';
import { trace$ } from '@rniverse/utils/request';
import { toJsonSchema } from '@valibot/to-json-schema';
import Elysia from 'elysia';
import type { ErrorSpec } from '../lib/error';
import { FAILURE_KEY, logger } from './middlewares/log.middleware';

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
};

export function createApp(options: CreateAppOptions) {
	const { api, errors } = options;
	const { AppError } = errors;

	const app = new Elysia({ strictPath: true })
		.use(logger())
		.error({ AppError })
		.onError(({ error, code, set }) => {
			const spec = __classify(error, code, errors);
			set.status = spec.status;
			// Not logged here: the access log writes one line per request and
			// attaches this failure to it (warn for 4xx, error + stack for 5xx).
			cxt$req.set(
				FAILURE_KEY,
				spec.status >= 500 ? error : __detail(error, code),
			);
			return {
				ok: false,
				error: { code: spec.code, message: spec.message },
			};
		})
		.use(
			openapi({
				mapJsonSchema: {
					// `errorMode: 'ignore'` — transforms have no JSON Schema
					// equivalent; skip them silently in the docs schema instead of
					// logging a warning per request. Runtime validation is unaffected.
					valibot: (schema: Parameters<typeof toJsonSchema>[0]) =>
						toJsonSchema(schema, { errorMode: 'ignore' }),
				},
			}),
		)
		.use(api);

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

export type RegisterShutdownOptions = {
	/** Called once per real shutdown — close connections, flush, etc. */
	onShutdown: (signal: string) => Promise<void>;
	/**
	 * Give up and exit(1) if `onShutdown` hasn't settled after this many ms,
	 * so a hung close can't keep a stopping pod alive. Default 15s.
	 */
	timeoutMs?: number;
};

const SHUTDOWN_TIMEOUT_MS = 15_000;
const LISTENERS_ATTACHED = Symbol.for('@rniverse/shared.shutdown-listeners');

export function registerShutdown(options: RegisterShutdownOptions) {
	const { onShutdown, timeoutMs = SHUTDOWN_TIMEOUT_MS } = options;

	// Both listeners below can legitimately fire more than once for one real
	// shutdown (e.g. a shell wrapping `bun run` can double-forward a signal)
	// — this flag makes the shutdown body run at most once per process,
	// regardless of how many times or from where it's invoked.
	let isShuttingDown = false;

	const shutdown = async (signal: string) => {
		if (isShuttingDown) return;
		isShuttingDown = true;
		log.info(`Received ${signal}, starting clean shutdown...`);
		const deadline = setTimeout(() => {
			log.error(`Shutdown did not finish within ${timeoutMs}ms, exiting`);
			process.exit(1);
		}, timeoutMs);
		deadline.unref();
		try {
			await onShutdown(signal);
			log.info('Clean shutdown completed successfully');
			process.exit(0);
		} catch (err) {
			log.error(err, 'Error during clean shutdown');
			process.exit(1);
		}
	};

	const unknownErrorListener = async (e: Error) => {
		log.error(e, 'Server shutting down due to a critical error');
		await shutdown('UNKNOWN_ERROR');
	};

	// Attach the process listeners once per process. A flag on globalThis,
	// not `process.listenerCount('SIGINT') === 0`: any other library that
	// listens for SIGINT made that check skip our wiring entirely, and a
	// second copy of this package in node_modules would not see a module flag.
	const flags = globalThis as { [LISTENERS_ATTACHED]?: true };
	if (!flags[LISTENERS_ATTACHED]) {
		flags[LISTENERS_ATTACHED] = true;
		process.on('uncaughtException', unknownErrorListener);
		process.on('unhandledRejection', unknownErrorListener);
		process.on('SIGINT', () => shutdown('SIGINT'));
		process.on('SIGTERM', () => shutdown('SIGTERM'));
	}

	return { shutdown, unknownErrorListener };
}

/**
 * The `if (import.meta.main) { ... }` body every repo had byte-identical —
 * wire the shutdown listeners, then run `init().then(listen)` inside its own
 * request context so early startup logs still carry a requestId. The
 * `import.meta.main` guard itself has to stay in the caller: `import.meta`
 * is per-module, checking it in here would only ever reflect this shared
 * module, never the repo that called it.
 */
export function boot<App extends { handle: unknown }>(
	init: () => Promise<App>,
	serverConfig: { port: number; host: string },
	onShutdown: (signal: string) => Promise<void>,
): void {
	const { unknownErrorListener } = registerShutdown({ onShutdown });
	runWithContext(async () => init().then((app) => listen(app, serverConfig)), {
		requestId: 'SERVER_LOG',
	}).catch(unknownErrorListener);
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
			status: error.status_code,
			code: error.code,
			message: error.message,
		};
	}
	if (code === 'VALIDATION' || code === 'PARSE')
		return errors.VALIDATION_FAILED;
	if (code === 'NOT_FOUND') return errors.NOT_FOUND;
	return errors.INTERNAL_ERROR;
}

/** What to log for a rejected request: the validation messages when there are some. */
function __detail(error: unknown, code: unknown): unknown {
	if (code !== 'VALIDATION') return error;
	return (error as { all?: { message: string }[] }).all?.map((e) => e.message);
}
