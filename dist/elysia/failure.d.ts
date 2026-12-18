export type FailureSummary = {
    type: string;
    message: string;
    /** An error's own `code` (AppError, a driver's error code...). */
    code?: string | number;
    /** An AppError's key. */
    key?: string;
    /** The HTTP status it maps to, when it carries one. */
    status?: number;
    stack?: string;
    cause?: FailureSummary;
};
/** A thrown value as a few safe fields; `stack` only when asked (5xx). */
export declare function summarize(error: unknown, options?: {
    stack?: boolean;
}, depth?: number): FailureSummary;
/** One failed rule of a rejected request: where, and which rule. */
export type ValidationIssue = {
    /** e.g. `user.email`, or `/user/email` for a TypeBox schema. */
    path: string;
    /** The rule: valibot's issue type (`email`, `regex`...) or TypeBox's error number. */
    type?: string | number;
    /** What the schema expected (`number`, a regex...): from the schema, not the input. */
    expected?: string;
};
export type ValidationSummary = {
    type: 'ValidationError';
    /** `body`, `query`, `params`, `headers`... */
    on?: string;
    issues: ValidationIssue[];
};
/**
 * What to log for a request Elysia rejected with a VALIDATION error: where
 * each rule failed and which rule, never the submitted value. The messages
 * are left out on purpose: valibot's ("Invalid email: Received
 * \"alice@corp\"") and Elysia's own `message` (which carries the whole
 * input) repeat what the client sent, a password included.
 */
export declare function validationIssues(error: unknown): ValidationSummary;
//# sourceMappingURL=failure.d.ts.map