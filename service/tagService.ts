import createError from 'http-errors';
import { TagDetail, TagRef } from '../entity/tag';
import {
    getAllTagNames, getTagByName, countMediaForTag, insertTag, renameTag, deleteTag, moveTagLinks,
    getTagIDsForMedia, linkTag, unlinkTag, TagRow,
} from '../repository/tags';
import { mediaExists, markTagsEdited } from '../repository/media';
import { withTransaction } from '../util/transaction';
import { normalizeTag } from '../util/tags';
import { renameTagInSavedSearches } from './savedSearchService';
import { onTagRenamed, beforeTagMerged, beforeTagDeleted, onMediaTagsChanged } from './rankService';

/* Throws a 400 for a (normalized) name a new tag can't have: a leading "-" would read as negation in tag searches. */
const assertAllowedTagName = (name: string): void => {
    if (name.startsWith('-')) {
        throw createError(400, 'A tag can\'t start with "-"');
    }
}

/* Where a tag can be fetched. Relative, like the routes themselves. */
const tagURL = (name: string): string => `/tags/${encodeURIComponent(name)}`;

const tagRef = (name: string): TagRef => ({ name, url: tagURL(name) });

/* The tag with this (normalized) name, or a 404. */
const findTag = async (db, name: string): Promise<TagRow> => {
    const tag = await getTagByName(db, name);
    if (!tag) {
        throw createError(404, `Tag "${name}" not found`);
    }
    return tag;
}

/* The id of the tag with this (normalized) name, creating the tag if needed. Call inside a transaction. */
const findOrCreateTagID = async (db, name: string): Promise<number> => {
    const tag = await getTagByName(db, name);
    return tag ? tag.id : insertTag(db, name);
}

const listTags = async (db): Promise<string[]> => getAllTagNames(db);

const getTagDetail = async (db, rawName: unknown): Promise<TagDetail> => {
    const tag = await findTag(db, normalizeTag(rawName));
    return { name: tag.name, count: await countMediaForTag(db, tag.id) };
}

/* Adds a tag. An existing tag is left as it is and reported with created: false. */
const createTag = async (db, rawName: unknown): Promise<{ tag: TagRef, created: boolean }> => {
    const name = normalizeTag(rawName);
    assertAllowedTagName(name);
    return withTransaction(db, async () => {
        // checked inside the lock, so two requests for the same tag can't both insert it
        const created = !(await getTagByName(db, name));
        if (created) {
            await insertTag(db, name);
        }
        return { tag: tagRef(name), created };
    });
}

/**
 * Renames a tag. If another tag already has the new name, the two merge: every Media row linked to the old tag
 * is linked to the existing one instead, and the old tag is deleted. Saved searches and ranking exclusions that use the
 * old name follow it, and a merge marks the tag ranking of every user it affects for a rebuild.
 * Returns the tag the links end up on.
 */
const renameOrMergeTag = async (db, rawName: unknown, rawNewName: unknown): Promise<TagRef> => {
    const name = normalizeTag(rawName);
    if (rawNewName === undefined) {
        throw createError(400, 'name is required: { "name": "<new name>" }');
    }
    const newName = normalizeTag(rawNewName);
    assertAllowedTagName(newName);
    return withTransaction(db, async () => {
        const tag = await findTag(db, name);
        if (newName !== tag.name) {
            const existing = await getTagByName(db, newName);
            if (existing) {
                // before the links move: it finds the users whose comparisons involve either tag
                await beforeTagMerged(db, tag.id, tag.name, existing.id, newName);
                await moveTagLinks(db, tag.id, existing.id);
                await deleteTag(db, tag.id);
            } else {
                await renameTag(db, tag.id, newName);
                await onTagRenamed(db, tag.name, newName);
            }
            // in the same transaction, so saved searches never name a tag that the rename or merge removed
            await renameTagInSavedSearches(db, tag.name, newName);
        }
        return tagRef(newName);
    });
}

/* Deletes a tag and unlinks every Media row from it. Users whose tag ranking involved it rebuild on next use. */
const removeTag = async (db, rawName: unknown): Promise<void> => {
    const name = normalizeTag(rawName);
    await withTransaction(db, async () => {
        const tag = await findTag(db, name);
        // before the links go: it finds the users whose comparisons involve the tag
        await beforeTagDeleted(db, tag.id);
        await deleteTag(db, tag.id);
    });
}

/**
 * Makes `names` the Media row's complete set of tags: missing tags are created, links not in `names` are removed.
 * Names are normalized and de-duplicated. A change sets Media.tagsEditedAt. Throws a 404 if there's no such Media row.
 */
const setMediaTags = async (db, mediaID: number, rawNames: unknown[]): Promise<void> => {
    const names = [...new Set(rawNames.map(normalizeTag))];
    // before the transaction, so a bad name can't leave earlier names created
    names.forEach(assertAllowedTagName);
    await withTransaction(db, async () => {
        // an edit to this one item's tags keeps a mirrored row (specs/19-hydrus-mirror). Only here: the sync and the
        // bulk tag routes also change tags, and neither counts
        if (await setMediaTagsInTransaction(db, mediaID, names)) {
            await markTagsEdited(db, mediaID);
        }
    });
}

/**
 * setMediaTags' work, inside the caller's transaction (the Hydrus sync's batch). `names` must already be normalized and
 * allowed. If any link changes, users whose tag-ranking comparisons involve this media rebuild before their next read.
 * Returns whether anything changed. Throws a 404 if there's no such Media row.
 */
const setMediaTagsInTransaction = async (db, mediaID: number, names: string[]): Promise<boolean> => {
    if (!(await mediaExists(db, mediaID))) {
        throw createError(404, `Media ${mediaID} not found`);
    }
    const wanted = new Set<number>();
    for (const name of new Set(names)) {
        wanted.add(await findOrCreateTagID(db, name));
    }
    const current = new Set(await getTagIDsForMedia(db, mediaID));
    let changed = false;
    for (const tagID of current) {
        if (!wanted.has(tagID)) {
            await unlinkTag(db, mediaID, tagID);
            changed = true;
        }
    }
    for (const tagID of wanted) {
        if (!current.has(tagID)) {
            await linkTag(db, mediaID, tagID);
            changed = true;
        }
    }
    if (changed) {
        await onMediaTagsChanged(db, [mediaID]);
    }
    return changed;
}

export { tagURL, listTags, getTagDetail, createTag, renameOrMergeTag, removeTag, setMediaTags, setMediaTagsInTransaction, assertAllowedTagName };
