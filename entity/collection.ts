import { MediaNode } from './mediaNode';

/* Who a collection belongs to, so a client showing someone else's public collection can say whose it is. */
type CollectionOwner = { username: string, displayName: string };

/* What every collection response has. coverImage is the cover's previewURL, null if there's no cover or it's unmounted. */
interface CollectionBase {
    id: number;
    name: string;
    description: string | null;
    coverMediaID: number | null;
    coverImage: string | null;
    tags: string[];
    isPublic: boolean;
    owner: CollectionOwner;
    createdAt: number; // ms since epoch
    updatedAt: number;
    mediaCount: number;
    thumbnails?: string[]; // up to 3 URLs, only with ?thumbnails=true
}

/* GET /collection: media as IDs, so a long list of big collections stays small. */
interface CollectionSummary extends CollectionBase {
    mediaIDs: number[];
}

/* GET /collection/:id, and the POST and PUT responses: media as full nodes, in collection order. */
interface CollectionDetail extends CollectionBase {
    media: MediaNode[];
}

export { CollectionOwner, CollectionBase, CollectionSummary, CollectionDetail };
