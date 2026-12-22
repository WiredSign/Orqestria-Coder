import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILL_DIR, loadSkillCatalog, parseSkillFile } from '../src/skills.ts';

const DOMAIN_SKILLS = [
  'lms-domain-modeling',
  'learning-content-production',
  'lms-commerce-enrolment',
  'learning-progress-assessment',
  'learning-interoperability',
  'ats-domain-modeling',
  'recruitment-workflow-integrations',
  'recruitment-data-lifecycle',
];

describe('shipped learning and recruitment skills', () => {
  it.each(DOMAIN_SKILLS)('makes %s available by default only to assigned agents', (name) => {
    const catalog = loadSkillCatalog(BUILTIN_SKILL_DIR);
    expect(catalog.defaults.filter((entry) => entry === name)).toEqual([name]);
    expect(catalog.assignedOnly?.filter((entry) => entry === name)).toEqual([name]);
    // Ship specialist capabilities without changing the skill recommendations
    // of existing project templates.
    expect(catalog.templates.flatMap((template) => template.skills).filter((skill) => skill.name === name)).toEqual([]);
  });

  it.each(DOMAIN_SKILLS)('loads the matching instruction file for %s', (name) => {
    const file = readFileSync(join(BUILTIN_SKILL_DIR, name, 'SKILL.md'), 'utf8');
    const { frontmatter, body } = parseSkillFile(file);
    expect(frontmatter.name).toBe(name);
    expect(frontmatter.description).toEqual(expect.stringMatching(/^Use when .+/));
    expect(body.trim()).not.toBe('');
  });
});
