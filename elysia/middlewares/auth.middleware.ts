import { cxt$req } from '@rniverse/utils/context';
import { t } from '@rniverse/utils/valibot';
import Elysia from 'elysia';
import type { Auth, AuthFailure } from '../../lib/auth';

// Elysia guards over `lib/auth.ts`. Each service passes its own verifier
// (built with `createAuth`, keys from its own config) and its own errors, so
// the response envelope stays the service's.

export type AuthErrors = {
	/** No token. */
	unauthorized: () => Error;
	/** A bad, expired or blocked token. */
	invalid: () => Error;
};

// The header is declared (so it shows in the OpenAPI docs) but not validated
// here: a missing or malformed token is an auth failure (401 through
// `errors`), not a 422 validation error. `verifier.bearer` parses the scheme.
// A loose object: a strict one strips every other header from `headers` on
// a guarded route (idempotency keys, tracing headers...).
export const schema$auth = {
	header: t.looseObject({ authorization: t.optional(t.string()) }),
};

/**
 * `soft`: a token is optional; no token or a bad one gives `user: undefined`,
 * never throws. `base`: a valid token is required. `strict`: `base` plus the
 * verifier's `check` (e.g. a blocklist); it reuses `user` when `base` ran
 * first.
 */
export function auth<P extends { sub: string }>(
	verifier: Auth<P>,
	errors: AuthErrors,
) {
	// Put the verified user id on the request context so it rides along on
	// logs and on outbound service calls (x-user-id). Only set here.
	const bind = (user: P): P => {
		cxt$req.set('userId', user.sub);
		return user;
	};
	const fail = (failure: AuthFailure): never => {
		throw failure === 'missing' ? errors.unauthorized() : errors.invalid();
	};

	const soft = new Elysia({ name: 'auth-guard-soft' })
		.guard({ as: 'scoped', headers: schema$auth.header })
		.resolve({ as: 'scoped' }, async ({ headers }) => {
			const token = verifier.bearer(headers.authorization);
			const result = await verifier.verify({ token });
			return { user: result.ok ? bind(result.data as P) : undefined };
		});

	const base = new Elysia({ name: 'auth-guard-base' })
		.guard({ as: 'scoped', headers: schema$auth.header })
		.resolve({ as: 'scoped' }, async ({ headers }) => {
			const token = verifier.bearer(headers.authorization);
			const result = await verifier.verify({ token });
			return { user: result.ok ? bind(result.data as P) : fail(result.error) };
		});

	// Built only when the verifier can do strict checks; a route that uses
	// `strict` without one is a setup error, caught at startup. `ctx.user` is
	// reused only when `base` verified it (the verifier knows its own
	// payloads); anything else falls back to verifying the token.
	const strict = verifier.strict
		? new Elysia({ name: 'auth-guard-strict' })
				.guard({ as: 'scoped', headers: schema$auth.header })
				.resolve(
					{ as: 'scoped' },
					// ctx.user is set by `base` upstream; its type isn't threaded here
					async (ctx: any) => {
						const result = await verifier.verify({
							user: ctx.user,
							token: verifier.bearer(ctx.headers?.authorization),
							strict: true,
						});
						return {
							user: result.ok ? bind(result.data as P) : fail(result.error),
						};
					},
				)
		: undefined;

	return {
		soft,
		base,
		get strict() {
			if (!strict)
				throw new Error('auth: `strict` needs a verifier with `check`');
			return strict;
		},
	};
}
