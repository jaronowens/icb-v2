/* Most ids to bind in one `IN (...)`: well under SQLite's limit on parameters per statement. */
const IN_CHUNK_SIZE = 500;

/* Splits `items` into arrays of at most `size`, for lookups that have to stay under that limit. */
const chunk = <T>(items: T[], size: number = IN_CHUNK_SIZE): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

export { IN_CHUNK_SIZE, chunk };
