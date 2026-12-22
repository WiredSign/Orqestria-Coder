/**
 * ContentTrail's inline picture upload (task-board/index.blade.php uploadAndInsertImage and the
 * comment box's paste handler) for a plain text box: a pasted or dropped picture puts
 * "[Uploading image…]" at the caret, uploads, and the placeholder becomes ![name](attachment:ID).
 * The rich editor does the same in its visual view with a placeholder blot.
 */
import { m } from '@orqestria/i18n';
import { attachmentImageMarkdown } from './markdown';

/** The pictures the browser can show inline (the attachments' image kind). */
export const INLINE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export interface InlineImage {
  id: string;
  name: string;
}

/** Uploads one picture and gives the attachment it became. */
export type UploadImage = (file: File) => Promise<InlineImage>;

/** The pictures among pasted or dropped files. */
export function imageFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  const items = Array.from(data.items ?? []);
  const files = items.length
    ? items.filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => Boolean(file))
    : Array.from(data.files ?? []);
  return files.filter((file) => INLINE_IMAGE_TYPES.includes(file.type));
}

export function uploadErrorText(error: unknown): string {
  return m.hub_image_upload_failed({ reason: error instanceof Error ? error.message : String(error) });
}

/** "[Uploading image…]", numbered when one is already waiting in the text. */
function placeholderFor(text: string): string {
  let n = 1;
  const name = () => (n === 1 ? m.hub_image_uploading() : m.hub_image_uploading_numbered({ n }));
  while (text.includes(name())) n++;
  return name();
}

function changed(text: HTMLTextAreaElement): void {
  text.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Puts each picture at the caret of a text box, on a line of its own, and uploads it. Resolves
 * once every upload has finished; a failed one takes its placeholder out and reports why.
 */
export function insertImageUploads(text: HTMLTextAreaElement, files: File[], upload: UploadImage, onError: (message: string) => void): Promise<void> {
  return Promise.all(files.map((file) => {
    const placeholder = placeholderFor(text.value);
    const before = text.value.slice(0, text.selectionStart);
    const after = text.value.slice(text.selectionEnd);
    const inserted = `${before && !before.endsWith('\n') ? '\n' : ''}${placeholder}${after && !after.startsWith('\n') ? '\n' : ''}`;
    text.value = before + inserted + after;
    const caret = before.length + inserted.length;
    text.setSelectionRange(caret, caret);
    changed(text);
    const replace = (find: string, by: string) => {
      const at = text.value.indexOf(find);
      // The person deleted the placeholder meanwhile: the file stays attached, the text is theirs.
      if (at < 0) return false;
      const [start, end] = [text.selectionStart, text.selectionEnd];
      const shift = (pos: number) => (pos >= at + find.length ? pos + by.length - find.length : pos);
      text.value = text.value.slice(0, at) + by + text.value.slice(at + find.length);
      text.setSelectionRange(shift(start), shift(end));
      changed(text);
      return true;
    };
    return upload(file).then(
      (image) => {
        replace(placeholder, attachmentImageMarkdown(image.id, image.name));
      },
      (error: unknown) => {
        if (!replace(inserted, '')) replace(placeholder, '');
        onError(uploadErrorText(error));
      });
  })).then(() => undefined);
}
