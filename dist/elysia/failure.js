import { ElysiaCustomStatusResponse } from 'elysia';
const MAX_CAUSES = 3;
/** A field of an error that its type doesn't declare (`code`, `key`...). */
const __own = (error, key) => error[key];
/** A thrown value as a few safe fields; `stack` only when asked (5xx). */
export function summarize(error, options = {}, depth = 0) {
    if (error instanceof ElysiaCustomStatusResponse) {
        return {
            type: 'ElysiaCustomStatusResponse',
            message: typeof error.response === 'string'
                ? error.response
                : String(error.code),
            status: Number(error.code),
        };
    }
    if (!(error instanceof Error)) {
        return { type: typeof error, message: String(error) };
    }
    const summary = { type: error.name, message: error.message };
    const code = __own(error, 'code');
    if (typeof code === 'string' || typeof code === 'number')
        summary.code = code;
    const key = __own(error, 'key');
    if (typeof key === 'string')
        summary.key = key;
    const status = __own(error, 'status_code');
    if (typeof status === 'number')
        summary.status = status;
    if (options.stack && error.stack)
        summary.stack = error.stack;
    if (error.cause !== undefined && depth < MAX_CAUSES) {
        summary.cause = summarize(error.cause, options, depth + 1);
    }
    return summary;
}
const MAX_ISSUES = 10;
const __record = (value) => typeof value === 'object' && value !== null ? value : undefined;
const __text = (value) => typeof value === 'string' || typeof value === 'number' ? value : undefined;
/**
 * One step down a schema (valibot: `entries` / `item` / `items`, through
 * `wrapped`; TypeBox: `properties` / `items`). `known` only when the schema
 * itself names `key`: a record's or map's keys are the client's own data.
 */
function __step(schema, key) {
    let s = schema;
    for (let i = 0; i < 8 && __record(s?.wrapped); i++)
        s = __record(s?.wrapped);
    if (!s)
        return { known: false };
    const named = __record(s.entries) ?? __record(s.properties);
    if (typeof key === 'string' && named && Object.hasOwn(named, key)) {
        return { known: true, next: __record(named[key]) };
    }
    const index = typeof key === 'number' ? key : /^\d+$/.test(key) ? +key : -1;
    if (index >= 0 && (s.item !== undefined || s.items !== undefined)) {
        const items = s.items;
        const next = Array.isArray(items) ? items[index] : (s.item ?? items);
        return { known: true, next: __record(next) };
    }
    return { known: false };
}
/**
 * An issue's path as `a.b.0` (Standard Schema `[{ key }]`) or `/a/b/0`
 * (TypeBox): keys the schema names and array indexes as they are, any other
 * key (one the client made up, e.g. in a record) as `*`.
 */
function __path(path, root) {
    const pointer = typeof path === 'string';
    const keys = pointer
        ? path
            .split('/')
            .slice(1)
            .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'))
        : Array.isArray(path)
            ? path.map((segment) => __record(segment)?.key ?? segment)
            : [];
    if (keys.length === 0)
        return 'root';
    let schema = root;
    const shown = keys.map((key) => {
        const k = __text(key);
        const { known, next } = k === undefined ? { known: false } : __step(schema, k);
        schema = next;
        return known ? String(k) : '*';
    });
    return pointer ? `/${shown.join('/')}` : shown.join('.');
}
/**
 * What to log for a request Elysia rejected with a VALIDATION error: where
 * each rule failed and which rule, never the submitted value. The messages
 * are left out on purpose: valibot's ("Invalid email: Received
 * \"alice@corp\"") and Elysia's own `message` (which carries the whole
 * input) repeat what the client sent, a password included.
 */
export function validationIssues(error) {
    const fields = __record(error) ?? {};
    const on = typeof fields.type === 'string' ? fields.type : undefined;
    const summary = {
        type: 'ValidationError',
        ...(on ? { on } : {}),
        issues: [],
    };
    const validator = __record(fields.validator);
    // The schema the issues' paths are walked against: valibot's own object,
    // or TypeBox's behind its compiled checker.
    const root = validator?.['~standard']
        ? validator
        : __record(validator?.schema);
    const standard = __record(validator?.['~standard'] ?? __record(validator?.schema)?.['~standard']);
    try {
        if (standard && typeof standard.validate === 'function') {
            // Standard Schema (valibot...): validate again, as Elysia's own
            // `all` does, and keep each issue's path, type and expected.
            const result = __record(standard.validate(fields.value));
            if (typeof result?.then === 'function') {
                // An async schema: no issues to show without awaiting it here.
                Promise.resolve(result).catch(() => { });
                return summary;
            }
            const issues = Array.isArray(result?.issues) ? result.issues : [];
            summary.issues = issues.slice(0, MAX_ISSUES).map((raw) => {
                const issue = __record(raw) ?? {};
                const type = __text(issue.type);
                const expected = __text(issue.expected);
                return {
                    path: __path(issue.path, root),
                    ...(type === undefined ? {} : { type }),
                    ...(expected === undefined ? {} : { expected: String(expected) }),
                };
            });
            return summary;
        }
        // TypeBox: Elysia's `all` gives each error's path, type number and
        // schema; its message and value are left behind.
        const all = fields.all;
        if (Array.isArray(all)) {
            summary.issues = all.slice(0, MAX_ISSUES).map((raw) => {
                const issue = __record(raw) ?? {};
                const schema = __record(issue.schema);
                const type = __text(issue.type);
                const expected = __text(schema?.format ?? schema?.type);
                return {
                    path: __path(issue.path, root),
                    ...(type === undefined ? {} : { type }),
                    ...(expected === undefined ? {} : { expected: String(expected) }),
                };
            });
        }
    }
    catch {
        // A schema that throws on a second run: log where, not why.
    }
    return summary;
}
//# sourceMappingURL=failure.js.map