/* Response types for the /tags routes. */

/* GET /tags/:tagName: a tag and how many media items (mounted or not) have it. */
export interface TagDetail {
    name: string;
    count: number;
}

/* POST and PUT /tags/:tagName: the tag's name and where to GET it. */
export interface TagRef {
    name: string;
    url: string;
}
