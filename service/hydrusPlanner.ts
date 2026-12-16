/*
 * The sync rules for one linked media item (specs/16-hydrus-integration, "Sync"). Pure: no database, no Hydrus.
 *
 * Tags compare in Mimi's normalized form. Hydrus's own strings are kept for deletes and for the record.
 */
import { normalizeTag } from '../util/tags';
import { Reaction } from '../repository/hydrus';
import { TagActions } from './hydrusClient';

type FieldInput<T> = {
    mimi: T | null;
    hydrus: T | null;
    recorded?: { value: T | null }; // left out when there's no record that matches the current settings
};

type PlanInput = {
    mimiTags: string[]; // normalized
    hydrusTags: Map<string, string[]>; // current storage tags of every synced tag service, as Hydrus stores them
    record: { tagServices: string[], tags: Map<string, string[]> } | null;
    pushTagService: string;
    rating?: FieldInput<number>; // left out when ratings don't sync
    reaction?: FieldInput<Reaction>;
};

type FieldPlan<T> = {
    mimi?: { value: T | null }; // set when Mimi takes a new value
    hydrus?: { value: T | null }; // set when Hydrus takes a new value
    final: T | null; // both sides' value after the sync: the new record
    conflict: boolean;
};

type SkippedTag = { serviceKey: string, tag: string };

type Plan = {
    mimiTags: string[]; // Mimi's final tags, sorted
    mimiTagsAdded: string[];
    mimiTagsRemoved: string[];
    hydrusActions: Record<string, TagActions>; // only services with something to do
    hydrusTagsAfter: Map<string, string[]>; // what each synced service should hold afterwards, as Hydrus strings
    tagConflicts: string[]; // removed in Mimi while Hydrus added them to a service: the delete won
    skippedTags: SkippedTag[];
    rating?: FieldPlan<number>;
    reaction?: FieldPlan<Reaction>;
};

/* Mimi's form of a Hydrus tag, or null for one Mimi can't hold (normalizeTag rejects it, or it starts with "-"). */
const mimiForm = (raw: string): string | null => {
    try {
        const name = normalizeTag(raw);
        return name.startsWith('-') ? null : name;
    } catch {
        return null;
    }
}

/* Hydrus strings grouped by Mimi form, and the strings Mimi can't hold. */
const index = (raws: string[]): { byName: Map<string, string[]>, invalid: string[] } => {
    const byName = new Map<string, string[]>();
    const invalid: string[] = [];
    for (const raw of raws) {
        const name = mimiForm(raw);
        if (name === null) {
            invalid.push(raw);
            continue;
        }
        byName.set(name, [...(byName.get(name) ?? []), raw]);
    }
    return { byName, invalid };
}

const planField = <T>({ mimi, hydrus, recorded }: FieldInput<T>): FieldPlan<T> => {
    if (mimi === hydrus) {
        return { final: mimi, conflict: false };
    }
    if (!recorded) {
        // first sync: copy what only one side has; if both have different values, Mimi wins
        if (mimi === null) {
            return { mimi: { value: hydrus }, final: hydrus, conflict: false };
        }
        return { hydrus: { value: mimi }, final: mimi, conflict: hydrus !== null };
    }
    const mimiChanged = mimi !== recorded.value;
    const hydrusChanged = hydrus !== recorded.value;
    if (hydrusChanged && !mimiChanged) {
        return { mimi: { value: hydrus }, final: hydrus, conflict: false };
    }
    // only Mimi changed, or both changed to different values (Mimi wins)
    return { hydrus: { value: mimi }, final: mimi, conflict: mimiChanged && hydrusChanged };
}

const planItem = (input: PlanInput): Plan => {
    const services = [...input.hydrusTags.keys()];
    const recordedServices = new Set((input.record?.tagServices ?? []).filter(key => input.hydrusTags.has(key)));
    const skippedTags: SkippedTag[] = [];

    const current = new Map<string, Map<string, string[]>>(); // Hₛ by name
    for (const [key, raws] of input.hydrusTags) {
        const { byName, invalid } = index(raws);
        current.set(key, byName);
        invalid.forEach(tag => skippedTags.push({ serviceKey: key, tag }));
    }
    const recorded = new Map<string, Set<string>>(); // Rₛ by name, for recorded services only
    for (const key of recordedServices) {
        recorded.set(key, new Set(index(input.record?.tags.get(key) ?? []).byName.keys()));
    }

    const mimi = new Set(input.mimiTags);
    const recordUnion = new Set([...recorded.values()].flatMap(set => [...set]));
    const hydrusUnion = new Set([...current.values()].flatMap(map => [...map.keys()]));

    const mimiAdded = [...mimi].filter(tag => !recordUnion.has(tag) && !hydrusUnion.has(tag));
    const mimiRemoved = new Set([...recordUnion].filter(tag => !mimi.has(tag)));
    const hydrusAdded = new Set<string>();
    for (const [key, byName] of current) {
        for (const tag of byName.keys()) {
            // recorded has an entry for every recorded service
            const isNew = recordedServices.has(key) ? !recorded.get(key)!.has(tag) : !mimi.has(tag);
            if (isNew) {
                hydrusAdded.add(tag);
            }
        }
    }

    // Hydrus's side: Mimi's additions go to the push service; Mimi's removals leave every service that has them
    const actions: Record<string, { add: string[], delete: string[] }> = {};
    const action = (key: string) => (actions[key] ??= { add: [], delete: [] });
    const after = new Map<string, Map<string, string[]>>([...current].map(([key, byName]) => [key, new Map(byName)]));
    for (const tag of mimiAdded) {
        action(input.pushTagService).add.push(tag);
        after.get(input.pushTagService)?.set(tag, [tag]);
    }
    const tagConflicts: string[] = [];
    for (const tag of mimiRemoved) {
        for (const key of services) {
            // current and after have an entry for every service
            const raws = current.get(key)!.get(tag);
            if (raws) {
                action(key).delete.push(...raws);
                after.get(key)!.delete(tag);
            }
        }
        if (hydrusAdded.has(tag)) {
            tagConflicts.push(tag);
        }
    }

    // Mimi's side: Hydrus's additions arrive, and a recorded tag no service holds any more leaves
    const afterUnion = new Set([...after.values()].flatMap(map => [...map.keys()]));
    const final = new Set([...mimi, ...[...hydrusAdded].filter(tag => !mimiRemoved.has(tag))]);
    for (const tag of [...final]) {
        if (recordUnion.has(tag) && !afterUnion.has(tag)) {
            final.delete(tag);
        }
    }

    const hydrusActions: Record<string, TagActions> = {};
    for (const [key, { add, delete: remove }] of Object.entries(actions)) {
        if (add.length > 0 || remove.length > 0) {
            hydrusActions[key] = { ...(add.length > 0 ? { add: add.sort() } : {}), ...(remove.length > 0 ? { delete: remove.sort() } : {}) };
        }
    }
    const plan: Plan = {
        mimiTags: [...final].sort(),
        mimiTagsAdded: [...final].filter(tag => !mimi.has(tag)).sort(),
        mimiTagsRemoved: [...mimi].filter(tag => !final.has(tag)).sort(),
        hydrusActions,
        hydrusTagsAfter: new Map([...after].map(([key, byName]) => [key, [...byName.values()].flat().sort()])),
        tagConflicts: tagConflicts.sort(),
        skippedTags,
    };
    if (input.rating) {
        plan.rating = planField(input.rating);
    }
    if (input.reaction) {
        plan.reaction = planField(input.reaction);
    }
    return plan;
}

/* A Hydrus numerical rating as Mimi's 0-5 rating, or undefined if it isn't one. */
const ratingFromHydrus = (value: unknown): number | null | undefined => {
    if (value === null || value === undefined) {
        return null;
    }
    return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 5 ? value as number : undefined;
}

/* A Hydrus like/dislike value as a Mimi reaction, or undefined if it isn't one. */
const reactionFromHydrus = (value: unknown): Reaction | null | undefined => {
    if (value === null || value === undefined) {
        return null;
    }
    if (value === true) {
        return 'like';
    }
    return value === false ? 'dislike' : undefined;
}

const reactionToHydrus = (reaction: Reaction | null): boolean | null => reaction === null ? null : reaction === 'like';

export { planItem, mimiForm, ratingFromHydrus, reactionFromHydrus, reactionToHydrus, Plan, PlanInput, FieldPlan, FieldInput, SkippedTag };
