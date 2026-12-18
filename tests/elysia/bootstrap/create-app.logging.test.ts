import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createApp } from '@elysia/bootstrap';
import { createErrorEnum } from '@lib/error';
import { log } from '@rniverse/utils/logger';
import Elysia from 'elysia';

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
	});

// onAfterResponse runs after handle() resolves; wait for the access line.
const __settle = async (spy: { mock: { calls: unknown[][] } }) => {
	const deadline = Date.now() + 200;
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
		expect(warn.mock.calls.at(0)?.at(0)).toHaveProperty('reason');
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
});
