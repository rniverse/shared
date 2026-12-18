import {
	afterEach,
	beforeEach,
	describe,
	expect,
	mock,
	spyOn,
	test,
} from 'bun:test';
import { boot, registerShutdown } from '@elysia/bootstrap';
import { __resetShutdown } from '@elysia/shutdown';
import { createRegistry } from '@lib/registry';
import { cxt$req } from '@rniverse/utils/context';
import { log } from '@rniverse/utils/logger';

type Server = ReturnType<typeof Bun.serve>;

/** A promise and the function that settles it. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/** `process.exit` mocked; `exited` resolves with the first code. */
function mockExit() {
	const done = deferred<number>();
	const exit = spyOn(process, 'exit').mockImplementation(((code: number) => {
		done.resolve(code);
	}) as never);
	return { exit, exited: done.promise };
}

/** Resolves once `log.info` writes a line containing `text`. */
function logged(text: string): Promise<void> {
	const seen = deferred();
	const info = log.info.bind(log);
	spyOn(log, 'info').mockImplementation(((...args: unknown[]) => {
		if (args.some((arg) => String(arg).includes(text))) seen.resolve();
		return (info as (...a: unknown[]) => void)(...args);
	}) as never);
	return seen.promise;
}

const restore = () => {
	__resetShutdown();
	(Bun.serve as any).mockRestore?.();
	(process.exit as any).mockRestore?.();
	(log.info as any).mockRestore?.();
};

describe('boot', () => {
	beforeEach(restore);
	afterEach(restore);

	/** Bun.serve mocked; `served` resolves with its config once boot listens. */
	function mockServe() {
		const done = deferred<Parameters<typeof Bun.serve>[0]>();
		const serve = spyOn(Bun, 'serve').mockImplementation(((
			config: Parameters<typeof Bun.serve>[0],
		) => {
			done.resolve(config);
			return { hostname: 'h', port: 1 };
		}) as never);
		return { serve, served: done.promise };
	}

	test('runs init() inside a request context seeded with requestId "SERVER_LOG"', async () => {
		const { served } = mockServe();
		let seenRequestId: string | undefined;

		const init = mock(async () => {
			seenRequestId = cxt$req.requestId();
			return { handle: () => new Response('ok') };
		});

		boot(init, { port: 0, host: 'localhost' }, async () => {});
		await served;

		expect(seenRequestId).toBe('SERVER_LOG');
	});

	test('calls listen() with the app init() resolved and the given server config', async () => {
		const { serve, served } = mockServe();
		const handle = () => new Response('ok');
		const init = mock(async () => ({ handle }));

		boot(init, { port: 5555, host: '0.0.0.0' }, async () => {});
		const config = await served;

		expect(serve).toHaveBeenCalledTimes(1);
		expect(config.port).toBe(5555);
		expect(config.hostname).toBe('0.0.0.0');
		expect(config.fetch).toBe(handle);
	});

	test('a rejected init() runs onShutdown and exits 1', async () => {
		const { exit, exited } = mockExit();
		const onShutdown = mock(async () => {});
		const failure = new Error('startup failed');
		const init = mock(async () => {
			throw failure;
		});

		boot(init, { port: 0, host: 'localhost' }, onShutdown);

		expect(await exited).toBe(1);
		expect(onShutdown).toHaveBeenCalledWith('UNKNOWN_ERROR', {
			error: failure,
		});
		expect(exit).toHaveBeenCalledTimes(1);
	});

	test('a shutdown during init() never starts the server', async () => {
		const { exited } = mockExit();
		const { serve } = mockServe();
		const initRan = deferred();
		const gate = deferred();
		const finished = deferred();
		const init = mock(async () => {
			initRan.resolve();
			await gate.promise;
			queueMicrotask(finished.resolve);
			return { handle: () => new Response('ok') };
		});

		boot(init, { port: 0, host: 'localhost' }, async () => {});
		await initRan.promise;
		await registerShutdown({ onShutdown: async () => {} }).shutdown('SIGTERM');
		gate.resolve();
		await finished.promise;
		await new Promise((resolve) => setImmediate(resolve));

		expect(serve).not.toHaveBeenCalled();
		expect(await exited).toBe(0);
	});

	test('budgets that leave onShutdown no time throw at boot', () => {
		const init = async () => ({ handle: () => new Response('ok') });
		const run = (options: Parameters<typeof boot>[3]) => () =>
			boot(init, { port: 0, host: 'localhost' }, async () => {}, options);

		expect(run({ timeoutMs: 1_000, preStopDelayMs: 1_000 })).toThrow(
			'preStopDelayMs (1000) must be less than timeoutMs (1000)',
		);
		expect(
			run({ timeoutMs: 1_000, preStopDelayMs: 400, drainTimeoutMs: 600 }),
		).toThrow('must be less than timeoutMs (1000)');
		expect(run({ timeoutMs: 0 })).toThrow('timeoutMs must be more than 0');
		expect(run({ timeoutMs: Number.NaN })).toThrow('timeoutMs must be');
		expect(run({ timeoutMs: 2 ** 31 })).toThrow('timeoutMs must be');
		expect(run({ preStopDelayMs: -1 })).toThrow('preStopDelayMs must be');
		expect(run({ drainTimeoutMs: Number.POSITIVE_INFINITY })).toThrow(
			'drainTimeoutMs must be',
		);
	});
});

// A real server on a free port: boot must stop accepting connections, let
// the in-flight request finish, and only then run onShutdown.
describe('boot — draining on shutdown', () => {
	beforeEach(restore);
	afterEach(restore);

	async function start(
		route: (req: Request) => Promise<Response>,
		options: Parameters<typeof boot>[3] = {},
	) {
		const { exit, exited } = mockExit();
		const real = Bun.serve.bind(Bun);
		const listening = deferred<Server>();
		spyOn(Bun, 'serve').mockImplementation(((
			config: Parameters<typeof Bun.serve>[0],
		) => {
			const server = real(config);
			listening.resolve(server);
			return server;
		}) as never);
		const events: string[] = [];
		boot(
			async () => ({ handle: route }),
			{ port: 0, host: '127.0.0.1' },
			async () => {
				events.push('onShutdown');
			},
			options,
		);
		const server = await listening.promise;
		const url = `http://127.0.0.1:${server.port}/`;
		const { shutdown } = registerShutdown({ onShutdown: async () => {} });
		return { exit, exited, events, url, shutdown, server };
	}

	test('an in-flight request finishes before onShutdown runs; new connections are refused', async () => {
		const entered = deferred();
		const release = deferred();
		const { exited, events, url, shutdown } = await start(async () => {
			entered.resolve();
			await release.promise;
			events.push('handled');
			return new Response('done');
		});

		const inflight = fetch(url).then(async (res) => ({
			status: res.status,
			body: await res.text(),
		}));
		await entered.promise;
		const closed = logged('Server closed to new connections');
		const stopping = shutdown('SIGTERM');
		await closed;

		await expect(fetch(url)).rejects.toThrow();
		release.resolve();
		expect(await inflight).toEqual({ status: 200, body: 'done' });
		await stopping;
		expect(events).toEqual(['handled', 'onShutdown']);
		expect(await exited).toBe(0);
	});

	test('a request still running at drainTimeoutMs is cut, then onShutdown runs', async () => {
		const entered = deferred();
		const { exited, events, url, shutdown } = await start(
			async () => {
				entered.resolve();
				await new Promise(() => {}); // never answers
				return new Response('too late');
			},
			{ drainTimeoutMs: 50 },
		);

		const inflight = fetch(url).then(
			() => 'answered',
			() => 'cut',
		);
		await entered.promise;
		await shutdown('SIGTERM');

		expect(events).toEqual(['onShutdown']);
		expect(await inflight).toBe('cut');
		expect(await exited).toBe(0);
	});

	test('preStopDelayMs keeps serving new requests for a while after SIGTERM', async () => {
		const { url, shutdown } = await start(async () => new Response('ok'), {
			preStopDelayMs: 300,
		});

		const waiting = logged('before closing the server');
		const stopping = shutdown('SIGTERM');
		await waiting;
		const res = await fetch(url);
		expect(res.status).toBe(200);
		await stopping;
		await expect(fetch(url)).rejects.toThrow();
	});

	test('readiness answers 503 from the signal on, during the pre-stop delay', async () => {
		const registry = createRegistry({ name: 'svc', connections: [] });
		await registry.connections().init();
		const { url, shutdown } = await start(
			async () => {
				const { code } = await registry.health.ready();
				return new Response(null, { status: code });
			},
			{ preStopDelayMs: 300 },
		);
		expect((await fetch(url)).status).toBe(200);

		const waiting = logged('before closing the server');
		const stopping = shutdown('SIGTERM');
		await waiting;
		expect((await fetch(url)).status).toBe(503);
		expect(registry.connections().status()).toBe('ready');
		await stopping;
	});

	test('by default the drain leaves half of what the pre-stop delay leaves to onShutdown', async () => {
		const entered = deferred();
		const { exited, events, url, shutdown } = await start(
			async () => {
				entered.resolve();
				await new Promise(() => {}); // never answers
				return new Response('too late');
			},
			{ timeoutMs: 600, preStopDelayMs: 300 },
		);

		void fetch(url).catch(() => {});
		await entered.promise;
		const started = Date.now();
		await shutdown('SIGTERM');

		// 300ms delay + 150ms drain, well inside the 600ms deadline.
		expect(Date.now() - started).toBeLessThan(600);
		expect(events).toEqual(['onShutdown']);
		expect(await exited).toBe(0);
	});
});

describe('boot — real process (subprocess)', () => {
	test('a required connection down at startup exits 1', async () => {
		const script = `
			import { boot } from '${import.meta.dir}/../../../elysia/bootstrap.ts';
			boot(
				async () => { throw new Error('ECONNREFUSED 127.0.0.1:5432'); },
				{ port: 0, host: '127.0.0.1' },
				async () => console.log('CLOSED'),
			);
		`;
		const proc = Bun.spawn(['bun', '-e', script], {
			stdout: 'pipe',
			stderr: 'pipe',
			env: { ...process.env, NODE_ENV: 'test' },
		});
		const out = await new Response(proc.stdout).text();
		const code = await proc.exited;

		expect(out).toContain('Startup failed');
		expect(out).toContain('CLOSED');
		expect(out).not.toContain('Clean shutdown completed successfully');
		expect(code).toBe(1);
	});
});
