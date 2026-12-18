import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createApp } from '@elysia/bootstrap';
import { auth } from '@elysia/middlewares/auth.middleware';
import { createAuth } from '@lib/auth';
import { createErrorEnum } from '@lib/error';
import { jose } from '@rniverse/utils/jose';
import Elysia from 'elysia';

type Payload = { sub: string; fid: string };

const ISSUER = 'http://auth.local';
let privateKey: CryptoKey;
let publicPEM: string;
let jwk: Record<string, unknown>;

async function sign(
	payload: Payload,
	options: { issuer?: string; expired?: boolean; kid?: string } = {},
) {
	return new jose.SignJWT(payload)
		.setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'key-1' })
		.setIssuedAt()
		.setIssuer(options.issuer ?? ISSUER)
		.setExpirationTime(
			options.expired ? Math.floor(Date.now() / 1000) - 60 : '5m',
		)
		.sign(privateKey);
}

// A local JWKS endpoint, standing in for aham's /.well-known/jwks.json.
let server: ReturnType<typeof Bun.serve>;
let jwksURL: string;

beforeAll(async () => {
	const pair = await jose.generateKeyPair('RS256', { extractable: true });
	privateKey = pair.privateKey as CryptoKey;
	publicPEM = await jose.exportSPKI(pair.publicKey);
	jwk = {
		...(await jose.exportJWK(pair.publicKey)),
		kid: 'key-1',
		alg: 'RS256',
		use: 'sig',
	};
	server = Bun.serve({
		port: 0,
		fetch: () => Response.json({ keys: [jwk] }),
	});
	jwksURL = `http://localhost:${server.port}/.well-known/jwks.json`;
});

afterAll(() => server.stop(true));

const user: Payload = { sub: 'user-1', fid: 'family-1' };

describe('lib/auth — bearer', () => {
	const { bearer } = createAuth<Payload>({
		source: { key: 'unused' },
		issuer: ISSUER,
	});
	test('strips the Bearer scheme', () => {
		expect(bearer('Bearer abc')).toBe('abc');
	});
	test('anything else is undefined', () => {
		expect(bearer(undefined)).toBeUndefined();
		expect(bearer('Basic abc')).toBeUndefined();
		expect(bearer('Bearer ')).toBeUndefined();
	});
});

describe.each([
	['key', () => ({ key: publicPEM })],
	['jwks', () => ({ jwks: jwksURL })],
] as const)('lib/auth — verify with a %s source', (_, source) => {
	const verifier = () =>
		createAuth<Payload>({ source: source(), issuer: ISSUER });

	test('a good token verifies', async () => {
		const result = await verifier().verify({ token: await sign(user) });
		expect(result).toEqual({ ok: true, data: expect.objectContaining(user) });
	});

	test('no token is missing', async () => {
		expect(await verifier().verify({})).toEqual({
			ok: false,
			error: 'missing',
		});
	});

	test('a wrong issuer, an expired token, garbage are invalid', async () => {
		const v = verifier();
		for (const token of [
			await sign(user, { issuer: 'http://evil.local' }),
			await sign(user, { expired: true }),
			'not.a.jwt',
		]) {
			expect(await v.verify({ token })).toEqual({
				ok: false,
				error: 'invalid',
			});
		}
	});

	test('a token signed by another key is invalid', async () => {
		const other = await jose.generateKeyPair('RS256');
		const token = await new jose.SignJWT(user)
			.setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
			.setIssuer(ISSUER)
			.setExpirationTime('5m')
			.sign(other.privateKey);
		expect(await verifier().verify({ token })).toEqual({
			ok: false,
			error: 'invalid',
		});
	});
});

describe('lib/auth — strict', () => {
	test('the check runs only when strict, and blocks', async () => {
		let checks = 0;
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			check: async (p) => {
				checks++;
				return p.fid === 'family-1';
			},
		});
		const token = await sign(user);
		expect((await v.verify({ token })).ok).toBe(true);
		expect(checks).toBe(0);
		expect(await v.verify({ token, strict: true })).toEqual({
			ok: false,
			error: 'blocked',
		});
	});

	test('strict on a user this verifier verified skips the signature check', async () => {
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			check: async () => false,
		});
		const verified = await v.verify({ token: await sign(user) });
		if (!verified.ok) throw new Error('setup: token should verify');
		expect(await v.verify({ user: verified.data, strict: true })).toEqual({
			ok: true,
			data: verified.data,
		});
	});

	test('a user it did not verify is not trusted: the token decides', async () => {
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			check: async () => false,
		});
		const forged = { sub: 'forged', fid: 'x' };
		expect(await v.verify({ user: forged })).toEqual({
			ok: false,
			error: 'missing',
		});
		expect(await v.verify({ user: forged, strict: true })).toEqual({
			ok: false,
			error: 'missing',
		});
		expect(
			await v.verify({ user: forged, token: 'garbage', strict: true }),
		).toEqual({ ok: false, error: 'invalid' });
	});

	test("a user another verifier verified is not trusted: this one's audience decides", async () => {
		const a = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			audience: 'svc-a',
		});
		const b = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			audience: 'svc-b',
			check: async () => false,
		});
		const token = await new jose.SignJWT(user)
			.setProtectedHeader({ alg: 'RS256' })
			.setIssuedAt()
			.setIssuer(ISSUER)
			.setAudience('svc-a')
			.setExpirationTime('5m')
			.sign(privateKey);
		const byA = await a.verify({ token });
		if (!byA.ok) throw new Error('setup: token should verify for svc-a');

		expect(await b.verify({ user: byA.data, token, strict: true })).toEqual({
			ok: false,
			error: 'invalid',
		});
	});

	test('strict without a check throws', async () => {
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
		});
		expect(v.strict).toBe(false);
		await expect(v.verify({ user, strict: true })).rejects.toThrow(
			'needs `check`',
		);
	});
});

describe('elysia — auth guards', () => {
	class Unauthorized extends Error {}
	class Invalid extends Error {}
	const errors = {
		unauthorized: () => new Unauthorized(),
		invalid: () => new Invalid(),
	};

	function app(check?: (p: Payload) => Promise<boolean>) {
		const guard = auth(
			createAuth<Payload>({
				source: { key: publicPEM },
				issuer: ISSUER,
				check,
			}),
			errors,
		);
		const onError = ({ error, set, code }: any) => {
			set.status =
				code === 'VALIDATION'
					? 422
					: error instanceof Unauthorized
						? 401
						: error instanceof Invalid
							? 403
							: 500;
			return set.status === 500 ? String(error) : '';
		};
		return {
			guard,
			app: new Elysia()
				.onError(onError)
				.use(
					new Elysia()
						.use(guard.soft)
						.get('/soft', ({ user }) => ({ sub: user?.sub ?? null })),
				)
				.use(
					new Elysia()
						.use(guard.base)
						.get('/base', ({ user }) => ({ sub: user.sub })),
				)
				.use(
					check
						? new Elysia()
								.use(guard.base)
								.use(guard.strict)
								.get('/strict', ({ user }: any) => ({ sub: user.sub }))
						: new Elysia(),
				),
		};
	}

	const call = (
		a: Elysia<any, any, any, any, any, any, any>,
		path: string,
		token?: string,
	) =>
		a.handle(
			new Request(`http://local${path}`, {
				headers: token ? { authorization: `Bearer ${token}` } : {},
			}),
		);

	test('soft: no token or a bad one gives no user, never an error', async () => {
		const { app: a } = app();
		expect(await (await call(a, '/soft')).json()).toEqual({ sub: null });
		expect(await (await call(a, '/soft', 'garbage')).json()).toEqual({
			sub: null,
		});
		expect(await (await call(a, '/soft', await sign(user))).json()).toEqual({
			sub: 'user-1',
		});
	});

	test('base: no token is unauthorized, a bad one invalid, a good one passes', async () => {
		const { app: a } = app();
		// No token is an auth failure, not a validation error.
		expect((await a.handle(new Request('http://local/base'))).status).toBe(401);
		expect((await call(a, '/base', 'garbage')).status).toBe(403);
		const res = await call(a, '/base', await sign(user));
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sub: 'user-1' });
	});

	test('strict: a blocked token is invalid', async () => {
		const blocked = app(async () => true);
		expect((await call(blocked.app, '/strict', await sign(user))).status).toBe(
			403,
		);
		const open = app(async () => false);
		expect((await call(open.app, '/strict', await sign(user))).status).toBe(
			200,
		);
	});

	test('strict without a check throws at setup', () => {
		const { guard } = app();
		expect(() => guard.strict).toThrow('needs a verifier with `check`');
	});
});

describe('lib/auth — review fixes', () => {
	test('bearer scheme is case-insensitive', () => {
		const { bearer } = createAuth<Payload>({
			source: { key: 'unused' },
			issuer: 'x',
		});
		expect(bearer('bearer abc')).toBe('abc');
		expect(bearer('BEARER  abc')).toBe('abc');
	});
});

describe('lib/auth — required claims and audience (review fixes)', () => {
	test('a token without exp is invalid', async () => {
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
		});
		const noExp = await new jose.SignJWT(user)
			.setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
			.setIssuer(ISSUER)
			.sign(privateKey);
		expect(await v.verify({ token: noExp })).toEqual({
			ok: false,
			error: 'invalid',
		});
	});

	test('with an audience set, a token for another service is invalid', async () => {
		const v = createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			audience: 'notify',
		});
		const forAham = await new jose.SignJWT(user)
			.setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
			.setIssuer(ISSUER)
			.setAudience('aham')
			.setExpirationTime('5m')
			.sign(privateKey);
		expect((await v.verify({ token: forAham })).ok).toBe(false);
	});
});

describe('lib/auth — claims, clock and algorithms (review fixes)', () => {
	const now = () => Math.floor(Date.now() / 1000);
	const raw = (
		claims: Record<string, unknown>,
		header: Record<string, unknown> = {},
	) =>
		new jose.SignJWT(claims)
			.setProtectedHeader({ alg: 'RS256', kid: 'key-1', ...header })
			.sign(privateKey);
	const verifier = (options: Partial<Parameters<typeof createAuth>[0]> = {}) =>
		createAuth<Payload>({
			source: { key: publicPEM },
			issuer: ISSUER,
			...options,
		});
	const base = () => ({ iss: ISSUER, fid: 'f', exp: now() + 60 });

	test('sub must be a non-empty string', async () => {
		const v = verifier();
		for (const sub of [42, '', '   ', { a: 1 }, null]) {
			const token = await raw({ ...base(), sub });
			expect(await v.verify({ token })).toEqual({
				ok: false,
				error: 'invalid',
			});
		}
		const token = await raw({ ...base() });
		expect((await v.verify({ token })).ok).toBe(false);
	});

	test('nbf a little ahead passes within the default 30s tolerance', async () => {
		const token = await raw({ ...base(), sub: 'u', nbf: now() + 2 });
		expect((await verifier().verify({ token })).ok).toBe(true);
	});

	test('clockTolerance is configurable', async () => {
		const token = await raw({ ...base(), sub: 'u', nbf: now() + 2 });
		expect((await verifier({ clockTolerance: 0 }).verify({ token })).ok).toBe(
			false,
		);
		const justExpired = await raw({ ...base(), sub: 'u', exp: now() - 5 });
		expect((await verifier().verify({ token: justExpired })).ok).toBe(true);
		expect(
			(await verifier({ clockTolerance: 0 }).verify({ token: justExpired })).ok,
		).toBe(false);
	});

	test('an iat in the future beyond the tolerance is invalid', async () => {
		const token = await raw({ ...base(), sub: 'u', iat: now() + 3_600 });
		expect(await verifier().verify({ token })).toEqual({
			ok: false,
			error: 'invalid',
		});
	});

	test('maxTokenAge rejects an old token and one without iat', async () => {
		const v = verifier({ maxTokenAge: 600 });
		const old = await raw({ ...base(), sub: 'u', iat: now() - 3_600 });
		const noIat = await raw({ ...base(), sub: 'u' });
		const fresh = await raw({ ...base(), sub: 'u', iat: now() });
		expect((await v.verify({ token: old })).ok).toBe(false);
		expect((await v.verify({ token: noIat })).ok).toBe(false);
		expect((await v.verify({ token: fresh })).ok).toBe(true);
	});

	test('typ is checked when set', async () => {
		const refresh = await raw({ ...base(), sub: 'u' }, { typ: 'refresh+jwt' });
		expect((await verifier().verify({ token: refresh })).ok).toBe(true);
		expect(
			(await verifier({ typ: 'at+jwt' }).verify({ token: refresh })).ok,
		).toBe(false);
	});

	test('only RS256: alg none and HS256 tokens are invalid', async () => {
		const v = verifier();
		const claims = { ...base(), sub: 'u' };
		const none = new jose.UnsecuredJWT(claims).encode();
		const hs = await new jose.SignJWT(claims)
			.setProtectedHeader({ alg: 'HS256' })
			.sign(new TextEncoder().encode(publicPEM));
		for (const token of [none, hs]) {
			expect(await v.verify({ token })).toEqual({
				ok: false,
				error: 'invalid',
			});
		}
	});
});

// Through createApp, as services mount them: the service's own AppError
// envelope for 401s, other headers untouched on a guarded route.
describe('elysia — auth guards inside createApp', () => {
	const enums = createErrorEnum([
		['NOT_FOUND', 'Not found', 404],
		['VALIDATION_FAILED', 'Validation failed', 422],
		['INTERNAL_ERROR', 'Internal error', 500],
		['UNAUTHORIZED', 'Unauthorized', 401],
		['INVALID_TOKEN', 'Invalid token', 401],
	] as const);
	const errors = {
		AppError: enums.AppError,
		NOT_FOUND: enums.spec('NOT_FOUND'),
		VALIDATION_FAILED: enums.spec('VALIDATION_FAILED'),
		INTERNAL_ERROR: enums.spec('INTERNAL_ERROR'),
	};

	function build() {
		const guard = auth(
			createAuth<Payload>({
				source: { key: publicPEM },
				issuer: ISSUER,
				check: async (p) => p.sub === 'blocked',
			}),
			{
				unauthorized: () => new enums.AppError('UNAUTHORIZED'),
				invalid: () => new enums.AppError('INVALID_TOKEN'),
			},
		);
		const api = new Elysia()
			.use(
				new Elysia({ prefix: '/me' })
					.use(guard.base)
					.get('/', ({ user, headers }) => ({
						sub: user.sub,
						key: headers['idempotency-key'] ?? null,
					})),
			)
			.use(
				new Elysia({ prefix: '/strict' })
					// ctx.user from somewhere other than `base` is not trusted
					.derive({ as: 'scoped' }, () => ({
						user: { sub: 'forged', fid: 'x' },
					}))
					.use(guard.strict)
					.get('/', ({ user }: any) => ({ sub: user.sub })),
			);
		return createApp({ api, errors, openapi: false });
	}

	const get = (path: string, headers: Record<string, string> = {}) =>
		build().handle(new Request(`http://localhost${path}`, { headers }));

	test('no token: 401 in the service envelope', async () => {
		const res = await get('/me/');
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({
			ok: false,
			error: { code: enums.codes.UNAUTHORIZED, message: 'Unauthorized' },
		});
	});

	test('a bad token: 401 INVALID_TOKEN', async () => {
		const res = await get('/me/', { authorization: 'Bearer garbage' });
		expect(res.status).toBe(401);
		const body = (await res.json()) as { error: { code: string } };
		expect(body.error.code).toBe(enums.codes.INVALID_TOKEN);
	});

	test('a good token passes, and other headers reach the handler', async () => {
		const res = await get('/me/', {
			authorization: `Bearer ${await sign(user)}`,
			'idempotency-key': 'k1',
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ sub: 'user-1', key: 'k1' });
	});

	test('strict ignores a ctx.user it did not verify', async () => {
		expect((await get('/strict/')).status).toBe(401);
		const res = await get('/strict/', {
			authorization: `Bearer ${await sign(user)}`,
		});
		expect(await res.json()).toEqual({ sub: 'user-1' });
		const blocked = await get('/strict/', {
			authorization: `Bearer ${await sign({ sub: 'blocked', fid: 'f' })}`,
		});
		expect(blocked.status).toBe(401);
	});
});
