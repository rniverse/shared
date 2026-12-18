import { log } from '@rniverse/utils/logger';
import { __markShuttingDown, isShuttingDown } from '../lib/lifecycle';
import { summarize } from './failure';

export { isShuttingDown };

// One shutdown per process. Every `registerShutdown()` call adds its handler
// to one list; a signal, an uncaught error or a failed boot runs that list
// once, in registration order, under one deadline, then exits: 0 only when
// a signal asked for it and every handler finished; 1 after an uncaught
// error, a failed boot, a handler that threw, or the deadline.

/** Extra facts for a shutdown handler; the first argument stays the signal. */
export type ShutdownInfo = {
	/** What failed, when the shutdown comes from an error, not a signal. */
	error?: unknown;
};

export type ShutdownHandler = (
	signal: string,
	info: ShutdownInfo,
) => Promise<void> | void;

export type RegisterShutdownOptions = {
	/** Called once per real shutdown — close connections, flush, etc. */
	onShutdown: ShutdownHandler;
	/**
	 * Give up and exit(1) if the shutdown hasn't finished after this many
	 * ms, so a hung close can't keep a stopping pod alive. One deadline
	 * covers the whole shutdown: with several registrations the largest
	 * wins. Default 15s; at most 2^31 - 1 (setTimeout's limit).
	 */
	timeoutMs?: number;
};

/** The signal string handlers get for an uncaught error or a failed boot. */
export const UNKNOWN_ERROR = 'UNKNOWN_ERROR';
export const SHUTDOWN_TIMEOUT_MS = 15_000;
/** The largest delay setTimeout honours; a longer one fires at once. */
export const MAX_TIMER_MS = 2_147_483_647;
/**
 * A signal this long after the shutdown started forces exit 1 at once
 * (a second Ctrl+C). Sooner, it is taken as the same signal delivered twice
 * (a terminal's Ctrl+C reaches both `bun run` and the script it forwards to).
 */
export const FORCE_AFTER_MS = 1_000;

/** Throw unless `value` is a usable timer delay: finite, 0 to 2^31 - 1 ms. */
export function checkMs(name: string, value: number): number {
	if (!Number.isFinite(value) || value < 0 || value > MAX_TIMER_MS) {
		throw new RangeError(
			`${name} must be a number of ms from 0 to ${MAX_TIMER_MS}, got ${value}`,
		);
	}
	return value;
}

type State = {
	handlers: { onShutdown: ShutdownHandler; timeoutMs: number }[];
	running?: Promise<void>;
	/** Exit 1 at the end: an error started or joined the shutdown. */
	failed: boolean;
	deadline?: ReturnType<typeof setTimeout>;
	/** When the running shutdown started (Date.now()). */
	startedAt?: number;
	listening: boolean;
	/** The process listeners attached, so tests can detach them. */
	listeners?: [string, (arg: unknown) => void][];
};

// On globalThis, not in a module variable: a second copy of this package in
// node_modules must join the same shutdown, not attach a second set of
// listeners racing this one to process.exit().
const STATE = Symbol.for('@rniverse/shared.shutdown-state');
const __state = (): State => {
	const scope = globalThis as unknown as Record<symbol, State | undefined>;
	scope[STATE] ??= { handlers: [], failed: false, listening: false };
	return scope[STATE];
};

const __run = async (signal: string, error: unknown): Promise<void> => {
	const state = __state();
	log.info(`Received ${signal}, starting clean shutdown...`);
	const timeoutMs =
		Math.max(0, ...state.handlers.map((h) => h.timeoutMs)) ||
		SHUTDOWN_TIMEOUT_MS;
	// Not unref'd: a hung handler is often the only thing left on the event
	// loop, and an unref'd timer would let the process end with code 0
	// before the deadline ever fires.
	state.deadline = setTimeout(() => {
		state.failed = true;
		process.exitCode = 1;
		log.error(`Shutdown did not finish within ${timeoutMs}ms, exiting`);
		process.exit(1);
	}, timeoutMs);

	// Each handler runs even when an earlier one failed: one broken close
	// must not leave the others open.
	for (const { onShutdown } of [...state.handlers]) {
		try {
			await onShutdown(signal, error === undefined ? {} : { error });
		} catch (err) {
			state.failed = true;
			log.error(
				{ err: summarize(err, { stack: true }) },
				'Error during clean shutdown',
			);
		}
	}

	clearTimeout(state.deadline);
	if (state.failed) {
		log.error('Shutdown finished after a failure, exiting with code 1');
		process.exit(1);
	} else {
		log.info('Clean shutdown completed successfully');
		process.exit(0);
	}
};

/**
 * Start the shutdown (or join the one running). With an `error`, or for
 * `UNKNOWN_ERROR`, the process exits 1.
 */
export function shutdown(signal: string, error?: unknown): Promise<void> {
	const state = __state();
	if (error !== undefined || signal === UNKNOWN_ERROR) {
		state.failed = true;
		// Set now, not only at process.exit(): after an unhandled rejection
		// with nothing else on the event loop, Bun can end the process before
		// the shutdown below gets a turn, and must not end it with 0.
		process.exitCode = 1;
	}
	if (!state.running) {
		// Before anything else runs: readiness answers 503 from here on.
		__markShuttingDown(true);
		state.startedAt = Date.now();
		state.running = __run(signal, error);
	}
	return state.running;
}

/**
 * For SIGINT / SIGTERM. The first starts the shutdown; another one at least
 * `FORCE_AFTER_MS` later exits 1 at once, without waiting for the pre-stop
 * delay, the drain or the handlers.
 */
function signalListener(signal: string): void {
	const state = __state();
	if (state.running && state.startedAt !== undefined) {
		if (Date.now() - state.startedAt < FORCE_AFTER_MS) return;
		process.exitCode = 1;
		log.error(`Received ${signal} again, exiting now without a clean shutdown`);
		process.exit(1);
		return;
	}
	void shutdown(signal);
}

/** For `uncaughtException` / `unhandledRejection`: log, then shut down with exit 1. */
export async function unknownErrorListener(error: unknown): Promise<void> {
	log.error(
		{ err: summarize(error, { stack: true }) },
		'Server shutting down due to a critical error',
	);
	await shutdown(UNKNOWN_ERROR, error);
}

export function registerShutdown(options: RegisterShutdownOptions) {
	const { onShutdown, timeoutMs = SHUTDOWN_TIMEOUT_MS } = options;
	checkMs('timeoutMs', timeoutMs);
	const state = __state();
	state.handlers.push({ onShutdown, timeoutMs });

	// Attached once per process. Not gated on
	// `process.listenerCount('SIGINT') === 0`: any other library that listens
	// for SIGINT made that check skip our wiring entirely.
	if (!state.listening) {
		state.listening = true;
		state.listeners = [
			['uncaughtException', unknownErrorListener],
			['unhandledRejection', unknownErrorListener],
			['SIGINT', () => signalListener('SIGINT')],
			['SIGTERM', () => signalListener('SIGTERM')],
		];
		for (const [event, listener] of state.listeners) {
			process.on(event, listener);
		}
	}

	return {
		/** Run the process's shutdown now, e.g. `shutdown('SIGTERM')`. */
		shutdown: (signal: string) => shutdown(signal),
		unknownErrorListener,
	};
}

/**
 * Tests only: forget every handler and any shutdown that ran, and detach the
 * process listeners, so one test file can trigger several shutdowns without
 * leaving listeners on the test runner's process.
 */
export function __resetShutdown(): void {
	const state = __state();
	clearTimeout(state.deadline);
	for (const [event, listener] of state.listeners ?? []) {
		process.off(event, listener);
	}
	state.listeners = undefined;
	state.listening = false;
	state.handlers = [];
	state.running = undefined;
	state.startedAt = undefined;
	state.failed = false;
	state.deadline = undefined;
	__markShuttingDown(false);
	process.exitCode = 0;
}
