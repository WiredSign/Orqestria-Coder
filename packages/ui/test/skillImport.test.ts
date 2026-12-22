import { afterEach, describe, expect, it, vi } from 'vitest';
import { nameFromFileName, openSkillImport, skillPreview } from '../app/skillImport';
import { ApiError, type OrqestriaClient } from '../src/client/api';

const tick = () => new Promise((r) => setTimeout(r, 0));
const dialog = () => document.querySelector('dialog.skill-import') as HTMLDialogElement;
const submit = () => dialog().querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
const submitButton = () => dialog().querySelector('button[type="submit"]') as HTMLButtonElement;
const tab = (mode: string) => dialog().querySelector(`#skill-import-tab-${mode}`) as HTMLButtonElement;
const error = () => dialog().querySelector('.cai-error')!.textContent;

async function pick(files: File[]): Promise<void> {
  const input = dialog().querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change'));
  await tick();
  await tick();
}

const named = '---\nname: api-design\ndescription: "REST endpoint naming"\n---\n# API design';

afterEach(() => document.querySelectorAll('dialog').forEach((d) => d.remove()));

describe('Skill import dialog', () => {
  it('reads the front matter name and description, and names a file without one after itself', () => {
    expect(skillPreview(named)).toEqual({ name: 'api-design', description: 'REST endpoint naming' });
    expect(skillPreview('---\nname: x\ndescription: |\n  Long\n---\nBody')).toEqual({ name: 'x', description: '' });
    expect(skillPreview('# No front matter')).toEqual({ name: '', description: '' });
    expect(nameFromFileName('release-notes.md')).toBe('release-notes');
    expect(nameFromFileName('SKILL.md')).toBe('');
  });

  it('offers upload, paste and link as tabs, upload first, and moves between them with the arrow keys', () => {
    openSkillImport({} as OrqestriaClient, () => undefined);
    const tabs = [...dialog().querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(['Upload file', 'Paste', 'From a link']);
    expect(tab('file').getAttribute('aria-selected')).toBe('true');
    expect((dialog().querySelector('#skill-import-panel-paste') as HTMLElement).hidden).toBe(true);
    tab('file').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(tab('paste').getAttribute('aria-selected')).toBe('true');
    expect((dialog().querySelector('#skill-import-panel-paste') as HTMLElement).hidden).toBe(false);
    tab('url').click();
    expect((dialog().querySelector('#skill-import-panel-url') as HTMLElement).hidden).toBe(false);
  });

  it('imports several picked files: front matter names, a file name for the rest, and skips what is not Markdown', async () => {
    const importSkill = vi.fn(async () => ({}));
    const onImported = vi.fn();
    openSkillImport({ importSkill } as unknown as OrqestriaClient, onImported);
    await pick([
      new File([named], 'SKILL.md', { type: 'text/markdown' }),
      new File(['# Release notes\n\nSummarize.'], 'release-notes.md', { type: '' }),
      new File(['png'], 'logo.png', { type: 'image/png' }),
    ]);
    const rows = [...dialog().querySelectorAll('.skill-import__row')];
    expect(rows).toHaveLength(3);
    expect(rows[0]!.querySelector('.skill-import__name')!.textContent).toBe('api-design');
    expect(rows[0]!.querySelector('.skill-import__desc')!.textContent).toBe('REST endpoint naming');
    expect((rows[1]!.querySelector('.skill-import__rename input') as HTMLInputElement).value).toBe('release-notes');
    expect(rows[2]!.classList.contains('has-problem')).toBe(true);
    expect(rows[2]!.textContent).toContain('Not a Markdown file');
    expect(tab('file').querySelector('.td-tab__badge')!.textContent).toBe('3');
    expect(submitButton().textContent).toBe('Import 2 skills');
    submit();
    await tick();
    await tick();
    expect(importSkill).toHaveBeenNthCalledWith(1, named, undefined, undefined);
    expect(importSkill).toHaveBeenNthCalledWith(2, '# Release notes\n\nSummarize.', 'release-notes', undefined);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
  });

  it('keeps a file that failed in the list with the reason, and refreshes the page for the ones imported', async () => {
    const importSkill = vi.fn(async (content: string) => {
      if (content.includes('dup')) throw new ApiError(409, 'conflict', 'A skill named dup exists', undefined);
      return {};
    });
    const onImported = vi.fn();
    openSkillImport({ importSkill } as unknown as OrqestriaClient, onImported);
    await pick([new File([named], 'a.md'), new File(['---\nname: dup\n---\nx'], 'dup.md')]);
    submit();
    await tick();
    await tick();
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(dialog()).not.toBeNull();
    expect([...dialog().querySelectorAll('.skill-import__row')].map((r) => r.querySelector('.skill-import__file')!.textContent)).toEqual(['dup.md']);
    expect(error()).toBe('1 imported. dup.md: A skill named dup exists');
  });

  it('switches to the upload tab when files are dropped on the dialog', async () => {
    openSkillImport({} as OrqestriaClient, () => undefined);
    tab('url').click();
    const files = [new File([named], 'SKILL.md')];
    const drop = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files } });
    dialog().dispatchEvent(drop);
    await tick();
    await tick();
    expect(tab('file').getAttribute('aria-selected')).toBe('true');
    expect(dialog().querySelectorAll('.skill-import__row')).toHaveLength(1);
  });

  it('imports a pasted SKILL.md, asking for a name only when its front matter has none', async () => {
    const importSkill = vi.fn(async () => ({}));
    const onImported = vi.fn();
    openSkillImport({ importSkill } as unknown as OrqestriaClient, onImported);
    tab('paste').click();
    const area = dialog().querySelector('textarea')!;
    const nameField = dialog().querySelector('#skill-import-panel-paste .cai-field:last-child') as HTMLElement;
    area.value = named;
    area.dispatchEvent(new Event('input'));
    expect(nameField.hidden).toBe(true);
    expect(dialog().querySelector('.skill-import__summary')!.textContent).toBe('Imports as api-design');
    area.value = '# Untitled\n\nSteps.';
    area.dispatchEvent(new Event('input'));
    expect(nameField.hidden).toBe(false);
    submit();
    await tick();
    expect(error()).toBe('Give the skill a name.');
    expect(importSkill).not.toHaveBeenCalled();
    (nameField.querySelector('input') as HTMLInputElement).value = 'steps';
    submit();
    await tick();
    expect(importSkill).toHaveBeenCalledWith('# Untitled\n\nSteps.', 'steps', undefined);
    expect(onImported).toHaveBeenCalled();
  });

  it('imports from a link and shows why the runtime could not fetch it', async () => {
    const importSkillFromUrl = vi.fn(async () => {
      throw new ApiError(400, 'validation_error', 'The link opens a web page, not a SKILL.md. Use the link of the raw file.', undefined);
    });
    openSkillImport({ importSkillFromUrl } as unknown as OrqestriaClient, () => undefined);
    tab('url').click();
    submit();
    await tick();
    expect(error()).toBe('Enter the link of a SKILL.md.');
    (dialog().querySelector('input[type="url"]') as HTMLInputElement).value = ' https://github.com/acme/skills/tree/main/pdf ';
    submit();
    await tick();
    await tick();
    expect(importSkillFromUrl).toHaveBeenCalledWith('https://github.com/acme/skills/tree/main/pdf', undefined);
    expect(error()).toBe('The link opens a web page, not a SKILL.md. Use the link of the raw file.');
    expect(submitButton().disabled).toBe(false);
  });
});
