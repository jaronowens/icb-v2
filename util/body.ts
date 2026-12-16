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

const MAX_REPORTED_BAD_IDS: number = 20;

/*
 * A list of media IDs from a body field: 1 to `max` positive integers. Returns them without duplicates, in the order
 * given. Throws a 400 for anything else, naming `field`.
 */
const parseMediaIDList = (value: unknown, max: number, field: string = 'media'): number[] => {
    if (!Array.isArray(value) || value.length === 0) {
        throw createError(400, `${field} must be a non-empty array of media IDs`);
    }
    if (value.length > max) {
        throw createError(400, `${field} can list at most ${max} IDs; got ${value.length}`);
    }
    const bad = value.filter(id => typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1);
    if (bad.length > 0) {
        const shown = bad.slice(0, MAX_REPORTED_BAD_IDS).map(id => JSON.stringify(id)).join(', ');
        throw createError(400, `${field} IDs must be positive integers; got ${shown}${bad.length > MAX_REPORTED_BAD_IDS ? ', ...' : ''}`);
    }
    return [...new Set(value as number[])];
}

export { parseBody, parseMediaIDList };
