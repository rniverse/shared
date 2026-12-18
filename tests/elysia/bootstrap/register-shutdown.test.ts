import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import { isShuttingDown, registerShutdown } from '@elysia/bootstrap';
import { __resetShutdown } from '@elysia/shutdown';
import { isShuttingDown as fromRoot } from '../../../index';

const BOOTSTRAP = `${import.meta.dir}/../../../elysia/bootstrap.ts`;

/** Run `script` in a fresh bun; resolve its exit code and output. */
async function spawn(
	script: string,
	options: { signalOn?: string; signal?: NodeJS.Signals; twice?: boolean } = {},
) {
	const proc = Bun.spawn(['bun', '-e', script], {
		stdout: 'pipe',
		stderr: 'pipe',
		env: { ...process.env, NODE_ENV: 'test' },
	});
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let out = '';
	if (options.signalOn) {
		while (!out.includes(options.signalOn)) {
			const { value, done } = await reader.read();
			if (done) break;
			out += decoder.decode(value);
		}
		proc.kill(options.signal ?? 'SIGINT');
		if (options.twice) {
			// Again once the shutdown is under way, as a terminal's Ctrl+C
			// does when it reaches both a wrapper and the script.
			while (!out.includes('starting clean shutdown')) {
				const { value, done } = await reader.read();
				if (done) break;
				out += decoder.decode(value);
			}
			proc.kill(options.signal ?? 'SIGINT');
		}
	}
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		out += decoder.decode(value);
	}
	const code = await proc.exited;
	return { code, out: out + (await new Response(proc.stderr).text()) };
}

describe('registerShutdown', () => {
	beforeEach(() => __resetShutdown());
	afterEach(() => {
		__resetShutdown();
		(process.exit as any).mockRestore?.();
	});

	test('an uncaught error runs onShutdown, then exits 1 even when it succeeds', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const onShutdown = mock(async () => {});

		const { unknownErrorListener } = registerShutdown({ onShutdown });
		const boom = new Error('boom');
		await unknownErrorListener(boom);

		expect(onShutdown).toHaveBeenCalledTimes(1);
		expect(onShutdown).toHaveBeenCalledWith('UNKNOWN_ERROR', { error: boom });
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('a signal runs onShutdown(signal) and exits 0 when it succeeds', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const onShutdown = mock(async () => {});

		const { shutdown } = registerShutdown({ onShutdown });
		await shutdown('SIGTERM');

		expect(onShutdown).toHaveBeenCalledWith('SIGTERM', {});
		expect(exit).toHaveBeenCalledWith(0);
	});

	test('exits 1 when onShutdown itself throws', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const onShutdown = mock(async () => {
			throw new Error('close failed');
		});

		const { shutdown } = registerShutdown({ onShutdown });
		await shutdown('SIGTERM');

		expect(exit).toHaveBeenCalledWith(1);
	});

	test('runs the shutdown body at most once even if triggered twice', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const onShutdown = mock(async () => {});

		const { shutdown, unknownErrorListener } = registerShutdown({ onShutdown });
		await Promise.all([
			unknownErrorListener(new Error('first')),
			unknownErrorListener(new Error('second')),
			shutdown('SIGTERM'),
		]);

		expect(onShutdown).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('every registration runs, in order, even after one fails', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const order: string[] = [];
		registerShutdown({
			onShutdown: async () => {
				order.push('first');
				throw new Error('first failed');
			},
		});
		const { shutdown } = registerShutdown({
			onShutdown: async () => {
				order.push('second');
			},
		});

		await shutdown('SIGTERM');

		expect(order).toEqual(['first', 'second']);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('isShuttingDown() turns true as the shutdown starts, before any handler', async () => {
		spyOn(process, 'exit').mockImplementation((() => {}) as any);
		let seen: boolean | undefined;
		const { shutdown } = registerShutdown({
			onShutdown: async () => {
				seen = fromRoot();
			},
		});

		expect(isShuttingDown()).toBe(false);
		const running = shutdown('SIGTERM');
		expect(isShuttingDown()).toBe(true);
		await running;
		expect(seen).toBe(true);
		expect(fromRoot).toBe(isShuttingDown);
	});

	test('a timeoutMs no timer can hold throws at registration', () => {
		const onShutdown = async () => {};
		for (const timeoutMs of [Number.NaN, -1, 2 ** 31, Infinity]) {
			expect(() => registerShutdown({ onShutdown, timeoutMs })).toThrow(
				'timeoutMs must be',
			);
		}
	});

	test('the process listeners are attached once, and detached by the test reset', () => {
		const before = process.listenerCount('SIGTERM');
		registerShutdown({ onShutdown: async () => {} });
		registerShutdown({ onShutdown: async () => {} });
		expect(process.listenerCount('SIGTERM')).toBe(before + 1);
		expect(process.listenerCount('uncaughtException')).toBeGreaterThan(0);

		__resetShutdown();
		expect(process.listenerCount('SIGTERM')).toBe(before);
	});

	test('a hung onShutdown exits 1 at the deadline', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const { shutdown } = registerShutdown({
			timeoutMs: 30,
			onShutdown: () => new Promise<void>(() => {}),
		});

		void shutdown('SIGTERM');
		await Bun.sleep(80);

		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
	});
});

// The once-per-process listener guard and the actual
// SIGINT/SIGTERM -> shutdown() -> process.exit() wiring only mean something
// end-to-end, in a process this test file doesn't itself pollute — run it in
// a real, disposable child process instead of the shared bun:test process.
describe('registerShutdown — real process (subprocess)', () => {
	test('SIGINT triggers onShutdown and a clean process.exit(0)', async () => {
		const { code, out } = await spawn(
			`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({
				onShutdown: async (signal) => {
					console.log('SHUTDOWN:' + signal);
				},
			});
			setInterval(() => {}, 1000); // wait for the signal, like a server
			console.log('READY');
			`,
			{ signalOn: 'READY' },
		);

		expect(out).toContain('SHUTDOWN:SIGINT');
		expect(code).toBe(0);
	});

	test('still wires shutdown when a library listened for SIGINT first', async () => {
		const { code, out } = await spawn(
			`
			process.on('SIGINT', () => {});
			import('${BOOTSTRAP}').then(({ registerShutdown }) => {
				registerShutdown({ onShutdown: async () => console.log('SHUTDOWN') });
				setInterval(() => {}, 1000);
				console.log('READY');
			});
			`,
			{ signalOn: 'READY' },
		);

		expect(out).toContain('SHUTDOWN');
		expect(code).toBe(0);
	});

	test('a signal runs every registration, not only the first', async () => {
		const { code, out } = await spawn(
			`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({ onShutdown: async () => console.log('FIRST') });
			registerShutdown({ onShutdown: async () => console.log('SECOND') });
			setInterval(() => {}, 1000);
			console.log('READY');
			`,
			{ signalOn: 'READY', signal: 'SIGTERM' },
		);

		expect(out).toContain('FIRST');
		expect(out).toContain('SECOND');
		expect(code).toBe(0);
	});

	test('a second signal during the pre-stop delay exits 1 at once', async () => {
		const proc = Bun.spawn(
			[
				'bun',
				'-e',
				`
				import { boot } from '${BOOTSTRAP}';
				boot(
					async () => ({ handle: () => new Response('ok') }),
					{ port: 0, host: '127.0.0.1' },
					async () => console.log('CLOSED'),
					{ timeoutMs: 20_000, preStopDelayMs: 10_000 },
				);
				`,
			],
			{
				stdout: 'pipe',
				stderr: 'pipe',
				env: { ...process.env, NODE_ENV: 'test' },
			},
		);
		const reader = proc.stdout.getReader();
		const decoder = new TextDecoder();
		let out = '';
		const until = async (text: string) => {
			while (!out.includes(text)) {
				const { value, done } = await reader.read();
				if (done) break;
				out += decoder.decode(value);
			}
		};
		await until('Elysia is running');
		proc.kill('SIGTERM');
		await until('before closing the server');
		await Bun.sleep(1_100); // past FORCE_AFTER_MS: a second, deliberate signal
		const sent = Date.now();
		proc.kill('SIGTERM');
		const code = await proc.exited;
		await until('\u0000'); // drain the rest

		expect(code).toBe(1);
		expect(Date.now() - sent).toBeLessThan(2_000);
		expect(out).toContain('again, exiting now');
		expect(out).not.toContain('CLOSED');
	});

	test('the same signal delivered twice within a moment still shuts down cleanly', async () => {
		const { code, out } = await spawn(
			`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({
				onShutdown: async () => {
					await new Promise((r) => setTimeout(r, 300));
					console.log('CLOSED');
				},
			});
			setInterval(() => {}, 1000);
			console.log('READY');
			`,
			{ signalOn: 'READY', signal: 'SIGINT', twice: true },
		);

		expect(out).toContain('CLOSED');
		expect(code).toBe(0);
	});

	test('a hung onShutdown with nothing else on the loop exits 1 at the deadline', async () => {
		const { code, out } = await spawn(`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({ timeoutMs: 300, onShutdown: () => new Promise(() => {}) });
			setTimeout(() => process.kill(process.pid, 'SIGTERM'), 20);
			setTimeout(() => {}, 100); // the last thing on the loop besides the deadline
		`);

		expect(out).toContain('did not finish within 300ms');
		expect(code).toBe(1);
	});

	test('an uncaught exception exits 1', async () => {
		const { code, out } = await spawn(`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({ onShutdown: async () => console.log('CLOSED') });
			setTimeout(() => { throw new Error('crash in handler'); }, 20);
		`);

		expect(out).toContain('CLOSED');
		expect(code).toBe(1);
	});

	test('an unhandled rejection exits 1', async () => {
		const { code } = await spawn(`
			import { registerShutdown } from '${BOOTSTRAP}';
			registerShutdown({ onShutdown: async () => {} });
			setTimeout(() => { Promise.reject(new Error('nobody caught me')); }, 20);
		`);

		expect(code).toBe(1);
	});
});
