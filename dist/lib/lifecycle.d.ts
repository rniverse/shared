/**
 * Whether a shutdown has started in this process. Check it before starting
 * new work (a retry job, a consumer loop) that would outlive the shutdown.
 */
export declare function isShuttingDown(): boolean;
/** Set by the shutdown when it starts; `false` only to reset it in tests. */
export declare function __markShuttingDown(on: boolean): void;
//# sourceMappingURL=lifecycle.d.ts.map