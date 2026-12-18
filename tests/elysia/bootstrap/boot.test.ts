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
import { cxt$req } from '@rniverse/utils/context';

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('boot', () => {
	beforeEach(() => __resetShutdown());
	afterEach(() => {
		__resetShutdown();
		(Bun.serve as any).mockRestore?.();
		(process.exit as any).mockRestore?.();
	});

	test('runs init() inside a request context seeded with requestId "SERVER_LOG"', async () => {
		spyOn(Bun, 'serve').mockReturnValue({} as any);
		let seenRequestId: string | undefined;

		const init = mock(async () => {
			seenRequestId = cxt$req.requestId();
			return { handle: () => new Response('ok') };
		});

		boot(init, { port: 0, host: 'localhost' }, async () => {});
		// boot() is fire-and-forget (no returned promise) — wait for the
		// microtask chain (init -> listen) to actually run.
		await settle();

		expect(seenRequestId).toBe('SERVER_LOG');
	});

	test('calls listen() with the app init() resolved and the given server config', async () => {
		const serve = spyOn(Bun, 'serve').mockReturnValue({} as any);
		const handle = () => new Response('ok');
		const init = mock(async () => ({ handle }));

		boot(init, { port: 5555, host: '0.0.0.0' }, async () => {});
		await settle();

		expect(serve).toHaveBeenCalledTimes(1);
		const [config] = serve.mock.calls[0]!;
		expect(config.port).toBe(5555);
		expect(config.hostname).toBe('0.0.0.0');
		expect(config.fetch).toBe(handle);
	});

	test('a rejected init() runs onShutdown and exits 1', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const onShutdown = mock(async () => {});
		const failure = new Error('startup failed');
		const init = mock(async () => {
			throw failure;
		});

		boot(init, { port: 0, host: 'localhost' }, onShutdown);
		await settle();

		expect(onShutdown).toHaveBeenCalledWith('UNKNOWN_ERROR', {
			error: failure,
		});
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test('a shutdown during init() never starts the server', async () => {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const serve = spyOn(Bun, 'serve').mockReturnValue({} as any);
		const init = mock(async () => {
			await Bun.sleep(30);
			return { handle: () => new Response('ok') };
		});

		boot(init, { port: 0, host: 'localhost' }, async () => {});
		await registerShutdown({ onShutdown: async () => {} }).shutdown('SIGTERM');
		await Bun.sleep(60);

		expect(serve).not.toHaveBeenCalled();
		expect(exit).toHaveBeenCalledWith(0);
	});
});

// A real server on a free port: boot must stop accepting connections, let
// the in-flight request finish, and only then run onShutdown.
describe('boot — draining on shutdown', () => {
	beforeEach(() => __resetShutdown());
	afterEach(() => {
		__resetShutdown();
		(Bun.serve as any).mockRestore?.();
		(process.exit as any).mockRestore?.();
	});

	async function start(
		route: (req: Request) => Promise<Response>,
		options: Parameters<typeof boot>[3] = {},
	) {
		const exit = spyOn(process, 'exit').mockImplementation((() => {}) as any);
		const serve = spyOn(Bun, 'serve'); // calls through to the real one
		const events: string[] = [];
		boot(
			async () => ({ handle: route }),
			{ port: 0, host: '127.0.0.1' },
			async () => {
				events.push('onShutdown');
			},
			options,
		);
		await settle();
		const server = serve.mock.results[0]?.value as ReturnType<typeof Bun.serve>;
		const url = `http://127.0.0.1:${server.port}/`;
		const { shutdown } = registerShutdown({ onShutdown: async () => {} });
		return { exit, events, url, shutdown, server };
	}

	test('an in-flight request finishes before onShutdown runs; new connections are refused', async () => {
		const { exit, events, url, shutdown } = await start(async () => {
			await Bun.sleep(150);
			events.push('handled');
			return new Response('done');
		});

		const inflight = fetch(url).then(async (res) => ({
			status: res.status,
			body: await res.text(),
		}));
		await Bun.sleep(30);
		const stopping = shutdown('SIGTERM');
		await Bun.sleep(10);

		await expect(fetch(url)).rejects.toThrow();
		expect(await inflight).toEqual({ status: 200, body: 'done' });
		await stopping;
		expect(events).toEqual(['handled', 'onShutdown']);
		expect(exit).toHaveBeenCalledWith(0);
	});

	test('a request still running at drainTimeoutMs is cut, then onShutdown runs', async () => {
		const { exit, events, url, shutdown } = await start(
			async () => {
				await Bun.sleep(2_000);
				return new Response('too late');
			},
			{ drainTimeoutMs: 50 },
		);

		const inflight = fetch(url).then(
			() => 'answered',
			() => 'cut',
		);
		await Bun.sleep(30);
		const started = Date.now();
		await shutdown('SIGTERM');

		expect(Date.now() - started).toBeLessThan(1_000);
		expect(events).toEqual(['onShutdown']);
		expect(await inflight).toBe('cut');
		expect(exit).toHaveBeenCalledWith(0);
	});

	test('preStopDelayMs keeps serving new requests for a while after SIGTERM', async () => {
		const { url, shutdown } = await start(async () => new Response('ok'), {
			preStopDelayMs: 100,
		});

		const stopping = shutdown('SIGTERM');
		await Bun.sleep(30);
		const res = await fetch(url);
		expect(res.status).toBe(200);
		await stopping;
		await expect(fetch(url)).rejects.toThrow();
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
