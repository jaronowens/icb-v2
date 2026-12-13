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
    { key: KEYS.score, name: 'score', type: 6, typePretty: 'local numerical rating service', minStars: 0, maxStars: 5, allowsZero: true },
    { key: KEYS.favorites, name: 'favorites', type: 7, typePretty: 'local like/dislike rating service' },
    { key: KEYS.came, name: 'came', type: 22, typePretty: 'local inc/dec rating service' },
];

type FakeFile = {
    domains: Set<string>;
    tags: Map<string, Set<string>>; // storage tags by service
    parents: Map<string, string[]>; // extra display-only tags by service, standing in for parents
    ratings: Record<string, number | boolean | null>;
};

type FileSpec = {
    domains?: string[];
    tags?: Record<string, string[]>;
    parents?: Record<string, string[]>;
    ratings?: Record<string, number | boolean | null>;
};

type Call = { method: string, args: unknown[] };

/* Hydrus lowercases and trims tags when it stores them; the fake does the same, so tests can see the record follow it. */
const clean = (tag: string): string => tag.trim().toLowerCase();

/**
 * An in-memory Hydrus behind the same interface as service/hydrusClient.ts. Tests set up files with `addFile`, read
 * them back with `tagsOf` and `ratingOf`, and can make the next call fail or block.
 */
class FakeHydrus {
    services: HydrusService[] = DEFAULT_SERVICES.map(service => ({ ...service }));
    files = new Map<string, FakeFile>();
    permissions: number[] = [2, 3, 9];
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

    addFile(hash: string, { domains = [KEYS.myFiles], tags = {}, parents = {}, ratings = {} }: FileSpec = {}): void {
        this.files.set(hash, {
            domains: new Set(domains),
            tags: new Map(Object.entries(tags).map(([key, list]) => [key, new Set(list.map(clean))])),
            parents: new Map(Object.entries(parents)),
            ratings: { [KEYS.score]: null, [KEYS.favorites]: null, [KEYS.came]: 0, ...ratings },
        });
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
            return { hash, known: false, currentFileServices: [], storageTags: new Map(), displayTags: new Map(), ratings: {} };
        }
        const tagServices = this.services.filter(service => service.type === 5).map(service => service.key);
        const storageTags = new Map(tagServices.map(key => [key, [...(file.tags.get(key) ?? [])].sort()]));
        const displayTags = new Map(tagServices.map(key => [key, [...new Set([...(storageTags.get(key) ?? []), ...(file.parents.get(key) ?? [])])].sort()]));
        return { hash, known: true, currentFileServices: [...file.domains], storageTags, displayTags, ratings: { ...file.ratings } };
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

export { FakeHydrus, KEYS as HYDRUS_KEYS, DEFAULT_SERVICES as HYDRUS_DEFAULT_SERVICES };
