import Elysia from 'elysia';
/** Request-context key where createApp's onError leaves what failed. */
export declare const FAILURE_KEY = "failure";
/**
 * One access line per request. Built for createApp(), which gives each
 * request its own context: there the line carries the request id and the
 * failure createApp's onError left. Used on its own, it still times and
 * logs each request, but failures show only through the status.
 */
export declare const logger: () => Elysia<"", {
    decorator: {};
    store: {};
    derive: {};
    resolve: {};
}, {
    typebox: {};
    error: {};
}, {
    schema: {};
    standaloneSchema: {};
    macro: {};
    macroFn: {};
    parser: {};
    response: {};
}, {}, {
    derive: {};
    resolve: {};
    schema: {};
    standaloneSchema: {};
    response: {};
}, {
    derive: {};
    resolve: {};
    schema: {};
    standaloneSchema: {};
    response: {};
}>;
//# sourceMappingURL=log.middleware.d.ts.map