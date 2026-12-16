/* Response types for the /collection routes. */
import type { MediaNode } from './media';

/* Who a collection belongs to. */
export interface CollectionOwner {
    username: string;
    displayName: string;
}

/* What every collection response has. */
export interface CollectionBase {
    id: number;
    name: string;
    description: string | null;
    coverMediaID: number | null;
    coverImage: string | null; // the cover's previewURL; null with no cover, or an unmounted one
    tags: string[];
    isPublic: boolean;
    owner: CollectionOwner;
    createdAt: number; // ms since epoch
    updatedAt: number;
    mediaCount: number;
    thumbnails?: string[]; // up to 3 URLs, only with ?thumbnails=true
}

/* GET /collection: media as IDs. */
export interface CollectionSummary extends CollectionBase {
    mediaIDs: number[];
}

/* GET /collection/:id, POST /collection and PUT /collection/:id: media as full nodes, in collection order. */
export interface CollectionDetail extends CollectionBase {
    media: MediaNode[];
}
