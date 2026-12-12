import createError from 'http-errors';

/**
 * The form every tag is stored and looked up in: trimmed, inner whitespace collapsed to one space, lowercased.
 * Throws a 400 for anything that isn't a string, or is empty once normalized.
 * Its own module, with no service imports, so query parsing can use it without importing the tag service.
 */
const normalizeTag = (raw: unknown): string => {
    if (typeof raw !== 'string') {
        throw createError(400, 'A tag must be a string');
    }
    const name = raw.trim().replace(/\s+/g, ' ').toLowerCase();
    if (name === '') {
        throw createError(400, 'A tag can\'t be empty');
    }
    return name;
}

export { normalizeTag };
