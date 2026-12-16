/*
 * Where a Media row's file comes from (specs/18-hydrus-loaned-media, "Core model"): a local file if the row has one,
 * otherwise Hydrus if Hydrus has the file and a connection exists, otherwise nothing. Every place that builds a media
 * node or a preview goes through resolveFile, so the rule lives in one place.
 */
import { absoluteURL } from '../util/requestURL';
import { previewURL } from './thumbnailSettings';
import { getHydrusConnection } from '../repository/hydrus';

type FileSource = 'local' | 'hydrus' | null;

/*
 * The columns resolveFile reads. The plain ones are the representative Local file's (NULL with none). The hf* ones are
 * the HydrusFiles row's, from HYDRUS_FILE_COLUMNS in repository/hydrusFiles.ts (NULL with none).
 */
type FileRow = {
    imageHash: string;
    isMounted: number | boolean;
    name?: string | null;
    extension?: string | null;
    isVideo?: number | boolean | null;
    width?: number | null;
    height?: number | null;
    imageURL?: string | null;
    source?: string | null;
    hfExtension?: string | null;
    hfIsVideo?: number | null;
    hfWidth?: number | null;
    hfHeight?: number | null;
    hfInHydrus?: number | null;
};

type ResolvedFile = {
    fileSource: FileSource;
    name: string | null;
    width: number | null;
    height: number | null;
    extension: string | null;
    isVideo: boolean | null;
    source: string | null;
    imageURL: string | null; // absolute
    previewURL: string | null; // absolute
};

/* The URL path Mimi serves a loaned file at. */
const hydrusFilePath = (imageHash: string): string => `/hydrus/files/${imageHash}`;

const NO_FILE: ResolvedFile = {
    fileSource: null, name: null, width: null, height: null, extension: null, isVideo: null, source: null, imageURL: null, previewURL: null,
};

/* Applies the rule to one row. `hydrusActive` says whether a Hydrus connection exists (see isHydrusActive). */
const resolveFile = (row: FileRow, hydrusActive: boolean): ResolvedFile => {
    if (row.isMounted) {
        return {
            fileSource: 'local',
            name: row.name ?? null,
            width: row.width ?? null,
            height: row.height ?? null,
            extension: row.extension ?? null,
            // SQLite stores booleans as 1/0; the API answers with a real boolean
            isVideo: !!row.isVideo,
            source: row.source ?? null,
            imageURL: absoluteURL(row.imageURL ?? null),
            previewURL: previewURL(row.imageURL ?? null, row.imageHash, row.extension ?? null),
        };
    }
    if (hydrusActive && row.hfInHydrus === 1 && row.hfExtension) {
        const path = hydrusFilePath(row.imageHash);
        return {
            fileSource: 'hydrus',
            // Hydrus keeps no file name
            name: `${row.imageHash}.${row.hfExtension}`,
            width: row.hfWidth ?? null,
            height: row.hfHeight ?? null,
            extension: row.hfExtension,
            isVideo: !!row.hfIsVideo,
            source: null,
            imageURL: absoluteURL(path),
            previewURL: previewURL(path, row.imageHash, row.hfExtension),
        };
    }
    return { ...NO_FILE };
}

/* Whether a Hydrus connection exists: one Settings read, done once per request. */
const isHydrusActive = async (db): Promise<boolean> => (await getHydrusConnection(db)) !== null;

export { FileSource, FileRow, ResolvedFile, hydrusFilePath, resolveFile, isHydrusActive };
