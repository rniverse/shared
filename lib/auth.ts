import { jose } from '@rniverse/utils/jose';
import { lazy } from '@rniverse/utils/lazy';
import type { Result } from '@rniverse/utils/result';

// Framework-free access-token verification, shared by every service. Only
// verification lives here: signing (and the private key) stays in the issuer
// (aham). Keys are passed in by each service from its own config — this
// module never reads env.
//
// - The issuer passes its PEM public key: `{ key }`.
// - Every other service passes the issuer's JWKS URL: `{ jwks }`. jose fetches
//   the keys on first use, caches them, and refetches when a token carries an
//   unknown `kid`, so a key rotation needs no change in other services.

export type KeySource =
	/** PEM public key (SPKI). */
	| { key: string }
	/** URL of the issuer's JWKS, e.g. `${AUTH_SERVICE_URL}/.well-known/jwks.json`. */
	| { jwks: string };

export type AuthFailure = 'missing' | 'invalid' | 'blocked';

export type AuthOptions<P> = {
	source: KeySource;
	/** Expected `iss`. */
	issuer: string;
	/**
	 * Expected `aud`. Set it once the issuer stamps an audience per service:
	 * without it, a token minted for any service of the same issuer passes.
	 */
	audience?: string | string[];
	/**
	 * Seconds of clock skew allowed between the issuer and this service on
	 * `exp`, `nbf` and `iat`. Default 30.
	 */
	clockTolerance?: number;
	/**
	 * Oldest accepted token, in seconds since its `iat` (a token without
	 * `iat` is then invalid). Default none: `exp` alone bounds a token's life.
	 */
	maxTokenAge?: number;
	/** Expected `typ` header, e.g. `'at+jwt'`. Default none (not checked). */
	typ?: string;
	/** Strict verification only: resolve `true` when the token is blocked. */
	check?: (payload: P) => Promise<boolean>;
};

const ALGORITHMS = ['RS256'];
const CLOCK_TOLERANCE_SEC = 30;

/**
 * jose checks `exp` only when the token has one; a token without it would
 * never expire. Require it, and `sub`, which every caller reads.
 */
const REQUIRED_CLAIMS = ['exp', 'sub'];

/** RFC 7235: the auth scheme is case-insensitive. */
const BEARER = /^bearer\s+(\S+)\s*$/i;

/**
 * What jose leaves to the caller: `sub` is a non-empty string (it becomes the
 * user id on logs and on `x-user-id`), and `iat`, when present, is not in the
 * future (jose checks that only together with `maxTokenAge`).
 */
function __claimsOk(
	payload: { sub?: unknown; iat?: unknown },
	tolerance: number,
): boolean {
	if (typeof payload.sub !== 'string' || payload.sub.trim() === '')
		return false;
	const { iat } = payload;
	if (iat === undefined) return true;
	if (typeof iat !== 'number' || !Number.isFinite(iat)) return false;
	return iat <= Math.floor(Date.now() / 1000) + tolerance;
}

export function createAuth<P extends { sub: string }>(options: AuthOptions<P>) {
	const {
		source,
		issuer,
		audience,
		check,
		maxTokenAge,
		typ,
		clockTolerance = CLOCK_TOLERANCE_SEC,
	} = options;

	// Payloads this verifier verified itself. `verify({ user })` skips the
	// signature check only for one of these, so a payload built anywhere else,
	// a `ctx.user` some other plugin set, or one another verifier accepted
	// (another audience, issuer or key) is never taken as verified here.
	const VERIFIED = new WeakSet<object>();

	// `algorithms` is pinned so a tampered header can't switch to a weaker alg.
	const rules = {
		algorithms: ALGORITHMS,
		issuer,
		audience,
		requiredClaims: REQUIRED_CLAIMS,
		clockTolerance,
		...(maxTokenAge === undefined ? {} : { maxTokenAge }),
		...(typ === undefined ? {} : { typ }),
	};
	const decode: (token: string) => Promise<{ payload: P }> = (() => {
		if ('key' in source) {
			const key = lazy(() => jose.importSPKI(source.key, 'RS256'));
			return async (token) => jose.jwtVerify<P>(token, await key.get(), rules);
		}
		// Fetches lazily on first use and caches; refetches on an unknown `kid`.
		const keys = jose.createRemoteJWKSet(new URL(source.jwks));
		return (token) => jose.jwtVerify<P>(token, keys, rules);
	})();

	return {
		/** Whether strict verification is possible (a `check` was given). */
		strict: Boolean(check),

		/** `'Bearer x'` (any case) → `'x'`; anything else → `undefined`. */
		bearer(header?: string | null): string | undefined {
			return header?.match(BEARER)?.[1];
		},

		/**
		 * Signature, expiry, issuer and claims — and, when `strict`, the
		 * `check`. Pass `user` (a payload an earlier `verify` of this same
		 * verifier returned) to run only the strict check; any other `user` is
		 * ignored and the `token` is verified instead.
		 */
		async verify(input: {
			token?: string;
			user?: P;
			strict?: boolean;
		}): Promise<Result<P, AuthFailure>> {
			if (input.strict && !check) {
				throw new Error('auth: strict verification needs `check`');
			}
			let payload =
				input.user && VERIFIED.has(input.user) ? input.user : undefined;
			if (!payload) {
				if (!input.token) return { ok: false, error: 'missing' };
				try {
					payload = (await decode(input.token)).payload;
				} catch {
					return { ok: false, error: 'invalid' };
				}
				if (!__claimsOk(payload, clockTolerance)) {
					return { ok: false, error: 'invalid' };
				}
				VERIFIED.add(payload);
			}
			if (input.strict && check && (await check(payload))) {
				return { ok: false, error: 'blocked' };
			}
			return { ok: true, data: payload };
		},
	};
}

export type Auth<P extends { sub: string } = { sub: string }> = ReturnType<
	typeof createAuth<P>
>;
