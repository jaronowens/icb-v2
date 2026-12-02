/* Key/value settings (specs/11-user-profiles). Neither function opens a transaction. */

const getSetting = async (db, key: string): Promise<string | undefined> => {
    const row = await db.get('SELECT value FROM Settings WHERE key = ?', [key]);
    return row?.value;
}

/* Adds the setting, or replaces its value. */
const setSetting = async (db, key: string, value: string): Promise<void> => {
    await db.run(
        'INSERT INTO Settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        [key, value]
    );
}

export { getSetting, setSetting };
