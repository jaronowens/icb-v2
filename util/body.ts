import createError from 'http-errors';

/* The body as an object. Throws a 400 for anything else (arrays and null included), or for a key not in `allowed`. */
const parseBody = (raw: unknown, allowed: string[]): Record<string, unknown> => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw createError(400, `The request body must be a JSON object with the fields: ${allowed.join(', ')}`);
    }
    for (const key of Object.keys(raw)) {
        if (!allowed.includes(key)) {
            throw createError(400, `Unknown field "${key}"; allowed fields: ${allowed.join(', ')}`);
        }
    }
    return raw as Record<string, unknown>;
}

export { parseBody };
