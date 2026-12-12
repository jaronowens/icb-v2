import { localFileNode } from "../entity/localFileNode";
import {
    readLocalNodesForDirectory,
    insertLocalNodes,
    updateChangedLocalNodes,
    updateLocalNodeURLs,
    deleteLocalNodes,
} from "../repository/local";
import { hashLocalNodes } from "./hashService";
import { inspectFile } from "./fileCheck";
import { getFileExtension, isValidFile, isVideoType } from "../util/fileTypes";
import { withTransaction } from "../util/transaction";

/* Files inspected at once, so header reads overlap. */
const INSPECT_CONCURRENCY: number = 8;

/* The URL path a file is served at: /<directory name>/<file name>, each part encoded. The host is added per request. */
const filePath = (directoryName: string, fileName: string): string =>
    `/${encodeURIComponent(directoryName)}/${encodeURIComponent(fileName)}`;

/* Constructors */
const initializeLocalNode = (directoryName: string, directoryPath: string, fileName: string, size: number, mtimeMs: number) => {
    const extension: string = getFileExtension(fileName);
    const newMediaNode: localFileNode = {
        name: fileName,
        width: null, // filled in by inspectLocalNodes
        height: null,
        extension,
        isVideo: isVideoType(extension),
        imageURL: filePath(directoryName, fileName),
        imageHash: '', // filled in by hashLocalNodes
        source: `${directoryPath}/${fileName}`,
        directoryPath,
        size,
        mtimeMs,
    }
    return newMediaNode;
}

/* Builds a node for each supported file in the directory, with its size and mtime. Throws if the directory can't be read. */
const scanDirectory = (directoryName: string, directoryPath: string, fs): localFileNode[] => {
    const files: string[] = fs.readdirSync(directoryPath);
    const nodes: localFileNode[] = [];
    for (const file of files) {
        if (!isValidFile(file)) {
            console.log(`Unsupported filetype, skipping ${file}.`);
            continue;
        }
        let stat;
        try {
            stat = fs.statSync(`${directoryPath}/${file}`);
        } catch (err) {
            // the file disappeared between listing and stat
            console.warn(`Could not read ${directoryPath}/${file}, skipping: ${err.message}`);
            continue;
        }
        if (!stat.isFile()) {
            continue;
        }
        nodes.push(initializeLocalNode(directoryName, directoryPath, file, stat.size, Math.floor(stat.mtimeMs)));
    }
    return nodes;
}

/**
 * Checks each node's file (see fileCheck.ts), `INSPECT_CONCURRENCY` at a time, and sets the dimensions of the valid ones.
 * Invalid and unreadable files are logged.
 */
const inspectLocalNodes = async (nodes: localFileNode[]) => {
    const valid: localFileNode[] = [];
    const invalid: localFileNode[] = [];
    const unreadable: localFileNode[] = [];
    for (let i = 0; i < nodes.length; i += INSPECT_CONCURRENCY) {
        const slice = nodes.slice(i, i + INSPECT_CONCURRENCY);
        const checks = await Promise.all(slice.map(node => inspectFile(node.source, node.extension)));
        slice.forEach((node, index) => {
            const check = checks[index];
            if (check.status === 'valid') {
                node.width = check.width;
                node.height = check.height;
                valid.push(node);
            } else if (check.status === 'invalid') {
                console.warn(`Skipping ${node.source}: ${check.reason}`);
                invalid.push(node);
            } else {
                console.warn(`Could not read ${node.source}, will retry next start: ${check.reason}`);
                unreadable.push(node);
            }
        });
    }
    return { valid, invalid, unreadable };
}

/**
 * Brings the Local rows for one directory up to date with the files on disk:
 * new files are checked, hashed and inserted; changed files are checked, re-hashed and unlinked;
 * unchanged files are left alone (apart from URL updates); missing files are deleted.
 *
 * A file whose contents don't match its extension (see fileCheck.ts) gets no row, and a changed file that has become
 * invalid loses its row as if it were deleted. A file that can't be read is skipped and tried again next start; if it
 * already has a row, the row is kept.
 *
 * A directory that can't be read (e.g. a drive that isn't connected) is skipped without touching its rows.
 */
const syncDirectory = async (directoryName: string, directoryPath: string, db, fs) => {
    let scanned: localFileNode[];
    try {
        scanned = scanDirectory(directoryName, directoryPath, fs);
    } catch (err) {
        console.error(`Could not read ${directoryPath}, leaving its rows untouched: ${err.message}`);
        return;
    }

    const existing = new Map<string, any>();
    for (const row of await readLocalNodesForDirectory(db, directoryPath)) {
        existing.set(row.source, row);
    }

    const newNodes: localFileNode[] = [];
    const changedNodes: localFileNode[] = [];
    const urlChangedNodes: localFileNode[] = [];
    let unchangedCount = 0;
    for (const node of scanned) {
        const row = existing.get(node.source);
        existing.delete(node.source);
        if (!row) {
            newNodes.push(node);
        } else if (row.size !== node.size || row.mtimeMs !== node.mtimeMs) {
            changedNodes.push(node);
        } else {
            unchangedCount++;
            if (row.imageURL !== node.imageURL) {
                urlChangedNodes.push(node);
            }
        }
    }
    // anything left in the map is in the database but no longer on disk
    const missingSources: string[] = [...existing.keys()];

    // checked before hashing, so invalid files are never hashed
    const toCheck = [...newNodes, ...changedNodes];
    const { valid, invalid } = await inspectLocalNodes(toCheck);
    const invalidSet = new Set(invalid);
    // a changed file that's no longer valid is treated as gone: its Media row is unmounted by the later startup steps
    const invalidatedSources = changedNodes.filter(node => invalidSet.has(node)).map(node => node.source);

    if (valid.length > 0) {
        console.log(`Hashing ${valid.length} files from ${directoryPath}`);
    }
    // Files that fail to hash are dropped. A changed file that fails keeps its old row,
    // and is tried again next start because its size/mtime still won't match.
    const hashed = new Set(await hashLocalNodes(valid));
    const hashedNew = newNodes.filter(node => hashed.has(node));
    const hashedChanged = changedNodes.filter(node => hashed.has(node));
    const removedSources = [...missingSources, ...invalidatedSources];

    await withTransaction(db, async () => {
        await insertLocalNodes(db, hashedNew);
        await updateChangedLocalNodes(db, hashedChanged);
        await updateLocalNodeURLs(db, urlChangedNodes);
        await deleteLocalNodes(db, removedSources);
    });

    console.log(`${directoryName}: ${hashedNew.length} new, ${hashedChanged.length} changed, ${unchangedCount} unchanged, ${invalid.length} invalid, ${removedSources.length} removed`);
}

export { syncDirectory, initializeLocalNode, inspectLocalNodes };
