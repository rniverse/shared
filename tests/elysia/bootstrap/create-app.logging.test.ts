import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createApp } from '@elysia/bootstrap';
import { createErrorEnum } from '@lib/error';
import { log } from '@rniverse/utils/logger';
import Elysia, { status, t } from 'elysia';
import * as v from 'valibot';

const enums = createErrorEnum([
	['NOT_FOUND', 'Not found', 404],
	['VALIDATION_FAILED', 'Validation failed', 422],
	['INTERNAL_ERROR', 'Internal error', 500],
	['CUSTOM_ERROR', 'Custom error', 409],
] as const);

const errors = {
	AppError: enums.AppError,
	NOT_FOUND: enums.spec('NOT_FOUND'),
	VALIDATION_FAILED: enums.spec('VALIDATION_FAILED'),
	INTERNAL_ERROR: enums.spec('INTERNAL_ERROR'),
};

const api = new Elysia()
	.get('/conflict', () => {
		throw new enums.AppError('CUSTOM_ERROR');
	})
	.get('/crash', () => {
		throw new Error('unexpected');
	})
	.get('/conflict-with-details', () => {
		throw new enums.AppError('CUSTOM_ERROR', {
			email: 'a@b.com',
			body: { password: 'hunter2' },
		});
	})
	.get('/crash-with-config', () => {
		throw Object.assign(new Error('upstream failed'), {
			code: 'ECONNRESET',
			config: { headers: { authorization: 'Bearer SECRET' } },
		});
	})
	.get('/raw-404', () => new Response('gone', { status: 404 }))
	.get('/throw-status', () => {
		throw status(403, 'nope');
	})
	.post('/signup', ({ body }) => body, {
		body: v.object({
			email: v.pipe(v.string(), v.email()),
			password: v.pipe(v.string(), v.regex(/^\S+$/)),
			profile: v.object({ age: v.number() }),
			tags: v.optional(v.record(v.string(), v.number())),
		}),
	})
	.post('/signup-typebox', ({ body }) => body, {
		body: t.Object({
			email: t.String({ format: 'email' }),
			age: t.Number(),
			tags: t.Optional(t.Record(t.String(), t.Number())),
		}),
	});

const __post = (path: string, body: string) =>
	new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body,
	});

// onAfterResponse runs after handle() resolves; wait for the access line.
const __settle = async (spy: { mock: { calls: unknown[][] } }) => {
	const deadline = Date.now() + 2_000;
	while (!__completed(spy).length && Date.now() < deadline) {
		await Bun.sleep(5);
	}
};

const __completed = (spy: { mock: { calls: unknown[][] } }) =>
	spy.mock.calls.filter((call) =>
		call.some((arg) => String(arg).includes('Request completed')),
	);

describe('createApp — one log line per failed request', () => {
	afterEach(() => {
		(log.warn as any).mockRestore?.();
		(log.error as any).mockRestore?.();
	});

	test('a 4xx is one warn line carrying the reason, nothing at error', async () => {
		const warn = spyOn(log, 'warn');
		const error = spyOn(log, 'error');
		const app = createApp({ api, errors });

		const res = await app.handle(new Request('http://localhost/conflict'));
		await __settle(warn);

		expect(res.status).toBe(409);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(__completed(warn)).toHaveLength(1);
		expect(warn.mock.calls.at(0)?.at(0)).toEqual({
			reason: {
				type: 'AppError',
				message: 'Custom error',
				code: enums.codes.CUSTOM_ERROR,
				key: 'CUSTOM_ERROR',
				status: 409,
			},
		});
		expect(error).not.toHaveBeenCalled();
	});

	test("an AppError's details never reach the log", async () => {
		const warn = spyOn(log, 'warn');
		const app = createApp({ api, errors });

		await app.handle(new Request('http://localhost/conflict-with-details'));
		await __settle(warn);

		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).toContain('Custom error');
		expect(logged).not.toContain('a@b.com');
		expect(logged).not.toContain('hunter2');
	});

	test("a 5xx logs the error's message, code and stack, not its other fields", async () => {
		const error = spyOn(log, 'error');
		const app = createApp({ api, errors });

		await app.handle(new Request('http://localhost/crash-with-config'));
		await __settle(error);

		const [fields] = error.mock.calls[0] as [
			{ err: { message: string; code: string; stack: string } },
		];
		expect(fields.err.message).toBe('upstream failed');
		expect(fields.err.code).toBe('ECONNRESET');
		expect(fields.err.stack).toContain('upstream failed');
		expect(JSON.stringify(error.mock.calls)).not.toContain('SECRET');
	});

	test('a Response returned with a 404 is logged as 404, at warn', async () => {
		const warn = spyOn(log, 'warn');
		const app = createApp({ api, errors });

		const res = await app.handle(new Request('http://localhost/raw-404'));
		await __settle(warn);

		expect(res.status).toBe(404);
		expect(String(__completed(warn)[0])).toContain('[404]');
	});

	test('a thrown status(403) keeps its status and body, logged at warn', async () => {
		const warn = spyOn(log, 'warn');
		const error = spyOn(log, 'error');
		const app = createApp({ api, errors });

		const res = await app.handle(new Request('http://localhost/throw-status'));
		await __settle(warn);

		expect(res.status).toBe(403);
		expect(await res.text()).toBe('nope');
		expect(String(__completed(warn)[0])).toContain('[403]');
		expect(error).not.toHaveBeenCalled();
	});

	test('a 5xx is one error line carrying the error and its stack', async () => {
		const warn = spyOn(log, 'warn');
		const error = spyOn(log, 'error');
		const app = createApp({ api, errors });

		const res = await app.handle(new Request('http://localhost/crash'));
		await __settle(error);

		expect(res.status).toBe(500);
		expect(error).toHaveBeenCalledTimes(1);
		const [fields] = error.mock.calls[0] as [{ err: Error }];
		expect(fields.err.message).toBe('unexpected');
		expect(warn).not.toHaveBeenCalled();
	});

	test('a 422 logs where and which rule failed, never the submitted values', async () => {
		const warn = spyOn(log, 'warn');
		const app = createApp({ api, errors });

		const res = await app.handle(
			__post(
				'/signup',
				JSON.stringify({
					email: 'alice.secret@corp',
					password: 'hunter 2',
					profile: { age: 'forty-two' },
					tags: { 'bob.private@corp': 'x' },
				}),
			),
		);
		await __settle(warn);

		expect(res.status).toBe(422);
		expect(warn.mock.calls.at(0)?.at(0)).toEqual({
			reason: {
				type: 'ValidationError',
				on: 'body',
				issues: [
					{ path: 'email', type: 'email' },
					{ path: 'password', type: 'regex', expected: '/^\\S+$/' },
					{ path: 'profile.age', type: 'number', expected: 'number' },
					{ path: 'tags.*', type: 'number', expected: 'number' },
				],
			},
		});
		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).not.toContain('alice.secret');
		expect(logged).not.toContain('hunter 2');
		expect(logged).not.toContain('forty-two');
		expect(logged).not.toContain('bob.private');
	});

	test('a 422 from a TypeBox schema logs paths and rules, never the values', async () => {
		const warn = spyOn(log, 'warn');
		const app = createApp({ api, errors });

		const res = await app.handle(
			__post(
				'/signup-typebox',
				JSON.stringify({
					email: 'alice.secret@corp',
					age: 'forty-two',
					tags: { 'bob.private@corp': 'x' },
				}),
			),
		);
		await __settle(warn);

		expect(res.status).toBe(422);
		const [fields] = warn.mock.calls[0] as [
			{ reason: { on: string; issues: { path: string }[] } },
		];
		expect(fields.reason.on).toBe('body');
		expect(fields.reason.issues.map((i) => i.path)).toContain('/email');
		expect(fields.reason.issues.map((i) => i.path)).toContain('/age');
		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).not.toContain('alice.secret');
		expect(logged).not.toContain('forty-two');
		expect(logged).not.toContain('bob.private');
	});

	test('a malformed body logs no part of it', async () => {
		const warn = spyOn(log, 'warn');
		const app = createApp({ api, errors });

		const res = await app.handle(
			__post('/signup', '{"password": hunter2secret}'),
		);
		await __settle(warn);

		expect(res.status).toBe(422);
		expect(__completed(warn)).toHaveLength(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain('hunter2secret');
	});
});
