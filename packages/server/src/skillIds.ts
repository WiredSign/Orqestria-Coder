import { z } from 'zod';

/** How many skills one work item may request. */
export const MAX_REQUESTED_SKILLS = 20;

/**
 * How a plan chooses the methods of one item (model input). The count stays with the work: a list of everything the
 * team knows dilutes the few that matter, and only the first three arrive with their full text (skills.ts MAX_DYNAMIC).
 */
export const SKILL_CHOICE_RULE = 'local skill IDs of the methods this item\'s result depends on, most important first: usually 2 to 6, and only the first three reach the agents with their full text. Find them with list_available_skills, scope team, by meaning, check who can use them in the intended phase, and copy exact IDs. Go through what the change touches (for example what people see and operate, access and secrets, stored data, outside services, how it is proven) and take the method for each area where a mistake would matter, whoever on the team it belongs to; take none for an area the change leaves alone, and none an agent on the item already has as its own. Say in the description, in half a sentence each, what each method is for here. Omit the field if no relevant skill is known.';

/** Opaque identifiers, never derived from prose or names. */
export const requestedSkillIdsSchema = z.array(z.string().trim().min(1).refine(id => id.length <= 200)).max(MAX_REQUESTED_SKILLS)
  .refine(ids => new Set(ids).size === ids.length);
