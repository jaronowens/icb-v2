import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { localFileNode } from '../entity/localFileNode';

/* Every file's identity hash is the lowercase hex sha256 of its bytes. Perceptual hashes are separate: see perceptualHashService.ts. */
const PROGRESS_INTERVAL: number = 100;

/* The lowercase hex sha256 of a file's bytes. */
const computeFileHash = (filePath: string): Promise<string> => {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        createReadStream(filePath)
            .on('data', chunk => hash.update(chunk))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject);
    });
}

/**
 * Sets imageHash on each node, hashing `concurrency` files at a time so file reads overlap.
 * Returns only the nodes that were hashed successfully.
 */
const hashLocalNodes = async (nodes: localFileNode[], concurrency: number = 8): Promise<localFileNode[]> => {
    for (let i = 0; i < nodes.length; i += concurrency) {
        const slice = nodes.slice(i, i + concurrency);
        await Promise.all(slice.map(async node => {
            try {
                node.imageHash = await computeFileHash(node.source);
            } catch (err) {
                console.error(`Could not hash ${node.source}, skipping: ${err.message}`);
            }
        }));
        const done = Math.min(i + concurrency, nodes.length);
        if (done % PROGRESS_INTERVAL < concurrency || done === nodes.length) {
            console.log(`Hashed ${done}/${nodes.length} files`);
        }
    }
    // filter rather than push as hashes finish, so the original file order is preserved
    return nodes.filter(node => node.imageHash);
}

export { computeFileHash, hashLocalNodes };
