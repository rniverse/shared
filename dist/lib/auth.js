import { jose } from '@rniverse/utils/jose';
import { lazy } from '@rniverse/utils/lazy';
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
function __claimsOk(payload, tolerance) {
    if (typeof payload.sub !== 'string' || payload.sub.trim() === '')
        return false;
    const { iat } = payload;
    if (iat === undefined)
        return true;
    if (typeof iat !== 'number' || !Number.isFinite(iat))
        return false;
    return iat <= Math.floor(Date.now() / 1000) + tolerance;
}
export function createAuth(options) {
    const { source, issuer, audience, check, maxTokenAge, typ, clockTolerance = CLOCK_TOLERANCE_SEC, } = options;
    // Payloads this verifier verified itself. `verify({ user })` skips the
    // signature check only for one of these, so a payload built anywhere else,
    // a `ctx.user` some other plugin set, or one another verifier accepted
    // (another audience, issuer or key) is never taken as verified here.
    const VERIFIED = new WeakSet();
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
    const decode = (() => {
        if ('key' in source) {
            const key = lazy(() => jose.importSPKI(source.key, 'RS256'));
            return async (token) => jose.jwtVerify(token, await key.get(), rules);
        }
        // Fetches lazily on first use and caches; refetches on an unknown `kid`.
        const keys = jose.createRemoteJWKSet(new URL(source.jwks));
        return (token) => jose.jwtVerify(token, keys, rules);
    })();
    return {
        /** Whether strict verification is possible (a `check` was given). */
        strict: Boolean(check),
        /** `'Bearer x'` (any case) → `'x'`; anything else → `undefined`. */
        bearer(header) {
            return header?.match(BEARER)?.[1];
        },
        /**
         * Signature, expiry, issuer and claims — and, when `strict`, the
         * `check`. Pass `user` (a payload an earlier `verify` of this same
         * verifier returned) to run only the strict check; any other `user` is
         * ignored and the `token` is verified instead.
         */
        async verify(input) {
            if (input.strict && !check) {
                throw new Error('auth: strict verification needs `check`');
            }
            let payload = input.user && VERIFIED.has(input.user) ? input.user : undefined;
            if (!payload) {
                if (!input.token)
                    return { ok: false, error: 'missing' };
                try {
                    payload = (await decode(input.token)).payload;
                }
                catch {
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
//# sourceMappingURL=auth.js.map