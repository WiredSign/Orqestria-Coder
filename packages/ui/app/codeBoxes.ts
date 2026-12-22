/**
 * The boxes an activation code is typed into (perpetual licence design, "The licence window"):
 * `ORQ –` fixed, then three boxes of four characters. Typing moves to the next box by itself,
 * Backspace in an empty box goes back, and a whole code pasted anywhere fills all three. Characters
 * are read the way the runtime reads them (packages/server/src/licence/key.ts normaliseCode): any
 * case, I and L as 1, O as 0, U as V, anything else dropped. A long `ORQ1.` key pasted here is
 * handed over, for the keys issued before codes.
 */
import { h } from '../src/dom';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const LOOKALIKES: Record<string, string> = { I: '1', L: '1', O: '0', U: 'V' };
const BOX = 4;

/** One typed or pasted character as a code character, or null. */
export function codeChar(c: string): string | null {
  const upper = c.toUpperCase();
  const read = LOOKALIKES[upper] ?? upper;
  return read.length === 1 && CROCKFORD.includes(read) ? read : null;
}

const codeChars = (text: string) => [...text].map(codeChar).filter((c): c is string => c !== null).join('');

export class CodeBoxes {
  readonly el: HTMLElement;
  private readonly inputs: HTMLInputElement[];
  private readonly onComplete: (code12: string) => void;
  private readonly onLongKey: (key: string) => void;

  constructor(o: { onComplete?: (code12: string) => void; onLongKey?: (key: string) => void; label: string }) {
    this.onComplete = o.onComplete ?? (() => undefined);
    this.onLongKey = o.onLongKey ?? (() => undefined);
    this.inputs = [1, 2, 3].map((n) => h('input', {
      class: 'cai-code__box',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'one-time-code',
      autocapitalize: 'characters',
      spellcheck: 'false',
      // No maxlength: text inserted at once (dictation, a password manager) is spread over the boxes, not cut.
      'aria-label': `${o.label} ${n}/3`,
    }) as HTMLInputElement);
    this.inputs.forEach((input, i) => {
      input.addEventListener('input', () => this.spread(i, input.value));
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Backspace' && input.value === '' && i > 0) {
          event.preventDefault();
          this.inputs[i - 1]!.focus();
        }
      });
      input.addEventListener('paste', (event) => this.paste(i, event as ClipboardEvent));
    });
    const dash = () => h('span', { class: 'cai-code__dash', 'aria-hidden': 'true' }, '–'); // i18n-ignore: a separator
    this.el = h('div', { class: 'cai-code', role: 'group', 'aria-label': o.label },
      h('span', { class: 'cai-code__prefix', 'aria-hidden': 'true' }, 'ORQ'), // i18n-ignore: the codes' fixed prefix
      dash(), this.inputs[0]!, dash(), this.inputs[1]!, dash(), this.inputs[2]!);
  }

  /** The characters typed so far, up to 12. */
  value(): string {
    return this.inputs.map((input) => input.value).join('');
  }

  clear(): void {
    for (const input of this.inputs) input.value = '';
  }

  focus(): void {
    (this.inputs.find((input) => input.value.length < BOX) ?? this.inputs[2]!).focus();
  }

  /**
   * Lays the code out again from what the boxes hold, with `text` as the new content of box `from`:
   * four characters to a box, the rest moving on. "ORQ" from the email, typed or inserted, reads as
   * "0RQ" and is left out once the code runs past twelve characters.
   */
  private spread(from: number, text: string): void {
    let chars = this.inputs.map((input, i) => (i === from ? codeChars(text) : input.value)).join('');
    if (chars.length > 12 && chars.startsWith('0RQ')) chars = chars.slice(3);
    chars = chars.slice(0, 12);
    this.inputs.forEach((input, i) => {
      input.value = chars.slice(i * BOX, (i + 1) * BOX);
    });
    // The caret goes where the next character belongs.
    this.inputs[Math.min(Math.floor(chars.length / BOX), this.inputs.length - 1)]!.focus();
    this.completeCheck();
  }

  private paste(at: number, event: ClipboardEvent): void {
    const text = event.clipboardData?.getData('text') ?? '';
    event.preventDefault();
    if (text.includes('ORQ1.')) {
      this.onLongKey(text);
      return;
    }
    const chars = codeChars(text);
    // "ORQ" reads as "0RQ": a whole code with its prefix starts over in the first box.
    const code = chars.length === 15 && chars.startsWith('0RQ') ? chars.slice(3) : chars;
    if (code.length === 12) {
      this.clear();
      this.spread(0, code);
    } else {
      this.spread(at, this.inputs[at]!.value + code);
    }
  }

  private completeCheck(): void {
    const value = this.value();
    if (value.length === 12) this.onComplete(value);
  }
}
