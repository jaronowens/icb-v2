import { createHash } from 'node:crypto';
import {
    HydrusClient, HydrusClientFactory, HydrusClientSettings, HydrusService, HydrusFileMetadata, TagActions,
    HydrusUnreachableError, HydrusAuthError, HydrusRequestError,
} from '../../service/hydrusClient';

/* Service keys shaped like the user's real Hydrus (specs/16-hydrus-integration). `my tags` and `my files` are fixed in every Hydrus. */
const KEYS = {
    myTags: '6c6f63616c2074616773',
    downloaderTags: '646f776e6c6f616465722074616773',
    myFiles: '6c6f63616c2066696c6573',
    repository: 'repository-domain',
    trash: '7472617368',
    allLocalFiles: '616c6c206c6f63616c2066696c6573',
    combinedLocal: '616c6c206c6f63616c206d65646961',
    score: 'score-service',
    favorites: '6661766f757269746573',
    came: 'came-service',
} as const;

const DEFAULT_SERVICES: HydrusService[] = [
    { key: KEYS.myTags, name: 'my tags', type: 5, typePretty: 'local tag domain' },
    { key: KEYS.downloaderTags, name: 'downloader tags', type: 5, typePretty: 'local tag domain' },
    { key: KEYS.myFiles, name: 'my files', type: 2, typePretty: 'local file domain' },
    { key: KEYS.repository, name: 'repository', type: 2, typePretty: 'local file domain' },
    { key: KEYS.trash, name: 'trash', type: 14, typePretty: 'local trash file domain' },
    { key: KEYS.allLocalFiles, name: 'hydrus local file storage', type: 15, typePretty: 'virtual combined local file domain' },
    { key: KEYS.combinedLocal, name: 'combined local file domains', type: 21, typePretty: 'virtual combined local media domain' },
    { key: KEYS.score, name: 'score', type: 6, typePretty: 'local numerical rating service', minStars: 0, maxStars: 5, allowsZero: true },
    { key: KEYS.favorites, name: 'favorites', type: 7, typePretty: 'local like/dislike rating service' },
    { key: KEYS.came, name: 'came', type: 22, typePretty: 'local inc/dec rating service' },
];

type FakeFile = {
    domains: Set<string>; // may include the trash
    mime: string;
    width: number | null;
    height: number | null;
    bytes: Buffer;
    importOrder: number;
    importedAt: number; // seconds, the time_imported every current domain reports
    deleteReason?: string;
    tags: Map<string, Set<string>>; // storage tags by service
    parents: Map<string, string[]>; // extra display-only tags by service, standing in for parents
    ratings: Record<string, number | boolean | null>;
};

type FileSpec = {
    domains?: string[];
    mime?: string;
    width?: number | null;
    height?: number | null;
    bytes?: Buffer; // the file's contents; a few bytes made from the hash by default (they don't hash to it)
    importedAt?: number; // seconds; by default a little later for each file added, so import order follows addFile order
    tags?: Record<string, string[]>;
    parents?: Record<string, string[]>;
    ratings?: Record<string, number | boolean | null>;
};

type Call = { method: string, args: unknown[] };

/* The fake's default import times count up from here, in seconds. */
const FAKE_IMPORT_EPOCH: number = 1_700_000_000;

/* Hydrus lowercases and trims tags when it stores them; the fake does the same, so tests can see the record follow it. */
const clean = (tag: string): string => tag.trim().toLowerCase();

/**
 * An in-memory Hydrus behind the same interface as service/hydrusClient.ts. Tests set up files with `addFile`, read
 * them back with `tagsOf` and `ratingOf`, and can make the next call fail or block.
 */
class FakeHydrus {
    services: HydrusService[] = DEFAULT_SERVICES.map(service => ({ ...service }));
    files = new Map<string, FakeFile>();
    permissions: number[] = [1, 2, 3, 9];
    permitsEverything = false;
    unreachable = false;
    unauthorized = false;
    calls: Call[] = [];
    settings: HydrusClientSettings[] = [];
    private failures = new Map<string, Error>();

    constructor({ unreachable = false } = {}) {
        this.unreachable = unreachable;
    }
    private gates = new Map<string, Promise<void>>();

    private imports = 0;

    addFile(hash: string, { domains = [KEYS.myFiles], tags = {}, parents = {}, ratings = {}, mime = 'image/png', width = 640, height = 480, bytes, importedAt }: FileSpec = {}): void {
        const importOrder = ++this.imports;
        this.files.set(hash, {
            domains: new Set(domains),
            mime,
            width,
            height,
            bytes: bytes ?? Buffer.from(`fake file ${hash}`),
            importOrder,
            importedAt: importedAt ?? FAKE_IMPORT_EPOCH + importOrder,
            tags: new Map(Object.entries(tags).map(([key, list]) => [key, new Set(list.map(clean))])),
            parents: new Map(Object.entries(parents)),
            ratings: { [KEYS.score]: null, [KEYS.favorites]: null, [KEYS.came]: 0, ...ratings },
        });
    }

    /* Adds a file whose hash really is the sha256 of `bytes`, and returns that hash. */
    addFileFromBytes(bytes: Buffer, spec: Omit<FileSpec, 'bytes'> = {}): string {
        const hash = createHash('sha256').update(bytes).digest('hex');
        this.addFile(hash, { ...spec, bytes });
        return hash;
    }

    /* The keys of the local file domains (type 2). */
    localDomains(): Set<string> {
        return new Set(this.services.filter(service => service.type === 2).map(service => service.key));
    }

    domainsOf(hash: string): string[] {
        return [...(this.files.get(hash)?.domains ?? [])].sort();
    }

    tagsOf(hash: string, service: string = KEYS.myTags): string[] {
        return [...(this.files.get(hash)?.tags.get(service) ?? [])].sort();
    }

    ratingOf(hash: string, service: string = KEYS.score): number | boolean | null {
        return this.files.get(hash)?.ratings[service] ?? null;
    }

    /* The next call to `method` throws `error` (a request error by default). */
    failNext(method: keyof HydrusClient, error: Error = new HydrusRequestError(500, `fake ${method} failure`)): void {
        this.failures.set(method, error);
    }

    /* The next call to `method` waits until the returned function is called. */
    blockNext(method: keyof HydrusClient): () => void {
        let release: () => void;
        this.gates.set(method, new Promise<void>(resolve => { release = resolve; }));
        return () => release();
    }

    callsTo(method: keyof HydrusClient): Call[] {
        return this.calls.filter(call => call.method === method);
    }

    private async enter(method: keyof HydrusClient, args: unknown[]): Promise<void> {
        this.calls.push({ method, args });
        const gate = this.gates.get(method);
        if (gate) {
            this.gates.delete(method);
            await gate;
        }
        if (this.unreachable) {
            throw new HydrusUnreachableError('fake Hydrus is unreachable');
        }
        if (this.unauthorized) {
            throw new HydrusAuthError(403, 'fake Hydrus refused the access key');
        }
        const failure = this.failures.get(method);
        if (failure) {
            this.failures.delete(method);
            throw failure;
        }
    }

    private metadataFor(hash: string): HydrusFileMetadata {
        const file = this.files.get(hash);
        if (!file) {
            return { hash, known: false, currentFileServices: [], importTimes: {}, storageTags: new Map(), displayTags: new Map(), ratings: {},
                mime: null, size: null, width: null, height: null };
        }
        const tagServices = this.services.filter(service => service.type === 5).map(service => service.key);
        const storageTags = new Map(tagServices.map(key => [key, [...(file.tags.get(key) ?? [])].sort()]));
        const displayTags = new Map(tagServices.map(key => [key, [...new Set([...(storageTags.get(key) ?? []), ...(file.parents.get(key) ?? [])])].sort()]));
        const importTimes = Object.fromEntries([...file.domains].map(key => [key, file.importedAt]));
        return { hash, known: true, currentFileServices: [...file.domains], importTimes, storageTags, displayTags, ratings: { ...file.ratings },
            mime: file.mime, size: file.bytes.length, width: file.width, height: file.height };
    }

    /* Whether a file matches one search term. Plain tags match any tag service's storage tags; a leading - negates. */
    private matches(file: FakeFile, term: string): boolean {
        if (term === 'system:everything') {
            return true;
        }
        if (term.startsWith('system:filetype')) {
            // stands in for Hydrus's filter: the fake only knows the supported types' mimes
            return ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm'].includes(file.mime);
        }
        if (term.startsWith('system:')) {
            return true;
        }
        const negated = term.startsWith('-');
        const tag = clean(negated ? term.slice(1) : term);
        const has = [...file.tags.values()].some(tags => tags.has(tag));
        return negated ? !has : has;
    }

    /* Removes a file from domains, as Hydrus's delete_files does: with no local domain left, it goes to the trash. */
    private removeFromDomains(file: FakeFile, keys: string[], reason: string): void {
        keys.forEach(key => file.domains.delete(key));
        const local = this.localDomains();
        if (![...file.domains].some(key => local.has(key))) {
            file.domains.add(KEYS.trash);
            file.deleteReason = reason;
        }
    }

    client(): HydrusClient {
        return {
            verifyAccessKey: async (options?) => {
                await this.enter('verifyAccessKey', [options]);
                return { name: 'fake', permitsEverything: this.permitsEverything, permissions: [...this.permissions], apiVersion: 96, hydrusVersion: 693 };
            },
            getServices: async () => {
                await this.enter('getServices', []);
                return this.services.map(service => ({ ...service }));
            },
            getMetadata: async (hashes: string[]) => {
                await this.enter('getMetadata', [hashes]);
                return hashes.map(hash => this.metadataFor(hash));
            },
            addTags: async (hash: string, actions: Record<string, TagActions>) => {
                await this.enter('addTags', [hash, actions]);
                const file = this.files.get(hash);
                if (!file) {
                    throw new HydrusRequestError(404, `fake Hydrus has no file ${hash}`);
                }
                for (const [key, { add = [], delete: remove = [] }] of Object.entries(actions)) {
                    const tags = file.tags.get(key) ?? new Set<string>();
                    add.forEach(tag => tags.add(clean(tag)));
                    remove.forEach(tag => tags.delete(clean(tag)));
                    file.tags.set(key, tags);
                }
            },
            searchFiles: async ({ tags, fileServiceKey, sort }) => {
                await this.enter('searchFiles', [{ tags, fileServiceKey, sort }]);
                if (tags.length === 0) {
                    return []; // as Hydrus: an empty search finds nothing
                }
                const local = this.localDomains();
                const inDomain = (file: FakeFile) => fileServiceKey === undefined || fileServiceKey === KEYS.combinedLocal
                    ? [...file.domains].some(key => local.has(key))
                    : file.domains.has(fileServiceKey);
                const found = [...this.files.entries()]
                    .filter(([, file]) => inDomain(file) && tags.every(term => this.matches(file, term)))
                    .sort(([, a], [, b]) => b.importedAt - a.importedAt || b.importOrder - a.importOrder)
                    .map(([hash]) => hash);
                if (sort === 'random') {
                    found.reverse(); // a different order, and still predictable in tests
                }
                return found;
            },
            getFile: async (hash: string, { range }: { range?: string, signal?: AbortSignal, timeoutMs?: number } = {}) => {
                await this.enter('getFile', [hash, range]);
                const file = this.files.get(hash);
                if (!file) {
                    throw new HydrusRequestError(404, 'Hydrus answered 404 to /get_files/file: The client does not have this file!');
                }
                const total = file.bytes.length;
                const match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
                if (match) {
                    const start = Number(match[1]);
                    const end = match[2] === '' ? total - 1 : Math.min(Number(match[2]), total - 1);
                    if (start >= total || start > end) {
                        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
                    }
                    return new Response(new Uint8Array(file.bytes.subarray(start, end + 1)), {
                        status: 206,
                        headers: { 'Content-Type': file.mime, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Accept-Ranges': 'bytes',
                            'Content-Length': String(end - start + 1) },
                    });
                }
                return new Response(new Uint8Array(file.bytes), {
                    status: 200,
                    headers: { 'Content-Type': file.mime, 'Content-Length': String(total), 'Accept-Ranges': 'bytes' },
                });
            },
            migrateFiles: async (hashes: string[], fileServiceKey: string) => {
                await this.enter('migrateFiles', [hashes, fileServiceKey]);
                for (const hash of hashes) {
                    const file = this.files.get(hash);
                    if (!file) {
                        throw new HydrusRequestError(404, `fake Hydrus has no file ${hash}`);
                    }
                    file.domains.add(fileServiceKey);
                    file.domains.delete(KEYS.trash);
                }
            },
            deleteFiles: async (hashes: string[], fileServiceKey: string | null, reason: string) => {
                await this.enter('deleteFiles', [hashes, fileServiceKey, reason]);
                for (const hash of hashes) {
                    const file = this.files.get(hash);
                    if (!file) {
                        continue; // Hydrus ignores files it doesn't have
                    }
                    const keys = fileServiceKey === null || fileServiceKey === KEYS.combinedLocal ? [...this.localDomains()] : [fileServiceKey];
                    this.removeFromDomains(file, keys, reason);
                }
            },
            setRating: async (hashes: string[], serviceKey: string, value: number | boolean | null) => {
                await this.enter('setRating', [hashes, serviceKey, value]);
                for (const hash of hashes) {
                    const file = this.files.get(hash);
                    if (!file) {
                        throw new HydrusRequestError(404, `fake Hydrus has no file ${hash}`);
                    }
                    file.ratings[serviceKey] = value;
                }
            },
        };
    }

    /* A factory for createApp's hydrusClientFactory: every client shares this fake, and the settings used are kept. */
    factory(): HydrusClientFactory {
        return (settings: HydrusClientSettings) => {
            this.settings.push(settings);
            return this.client();
        };
    }
}

export { FakeHydrus, KEYS as HYDRUS_KEYS, DEFAULT_SERVICES as HYDRUS_DEFAULT_SERVICES, FAKE_IMPORT_EPOCH };
