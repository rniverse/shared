import type { Result } from '@rniverse/utils/result';
export type KeySource = 
/** PEM public key (SPKI). */
{
    key: string;
}
/** URL of the issuer's JWKS, e.g. `${AUTH_SERVICE_URL}/.well-known/jwks.json`. */
 | {
    jwks: string;
};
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
export declare function createAuth<P extends {
    sub: string;
}>(options: AuthOptions<P>): {
    /** Whether strict verification is possible (a `check` was given). */
    strict: boolean;
    /** `'Bearer x'` (any case) → `'x'`; anything else → `undefined`. */
    bearer(header?: string | null): string | undefined;
    /**
     * Signature, expiry, issuer and claims — and, when `strict`, the
     * `check`. Pass `user` (a payload an earlier `verify` of this same
     * verifier returned) to run only the strict check; any other `user` is
     * ignored and the `token` is verified instead.
     */
    verify(input: {
        token?: string;
        user?: P;
        strict?: boolean;
    }): Promise<Result<P, AuthFailure>>;
};
export type Auth<P extends {
    sub: string;
} = {
    sub: string;
}> = ReturnType<typeof createAuth<P>>;
//# sourceMappingURL=auth.d.ts.map