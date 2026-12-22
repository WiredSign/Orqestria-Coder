/**
 * The three boxes an activation code is typed into (perpetual licence design, "The licence window"):
 * `ORQ –` fixed, then three boxes of four characters that move on by themselves.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodeBoxes, codeChar } from '../app/codeBoxes';

afterEach(() => document.body.replaceChildren());

function make() {
  const onComplete = vi.fn();
  const onLongKey = vi.fn();
  const boxes = new CodeBoxes({ onComplete, onLongKey, label: 'Activation code' });
  document.body.append(boxes.el);
  const inputs = [...boxes.el.querySelectorAll('input')] as HTMLInputElement[];
  return { boxes, inputs, onComplete, onLongKey };
}

/** Types `text` into a box as a person would: the value grows and an input event fires. */
function type(input: HTMLInputElement, text: string): void {
  input.focus();
  input.value += text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function paste(input: HTMLInputElement, text: string): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
  input.dispatchEvent(event);
  return event;
}

describe('code boxes', () => {
  it('shows ORQ and three labelled boxes of four', () => {
    const { boxes, inputs } = make();
    expect(boxes.el.textContent).toContain('ORQ');
    expect(inputs).toHaveLength(3);
    // No maxlength: text inserted at once (dictation, a password manager, autofill) is spread, not cut.
    expect(inputs.every((i) => !i.hasAttribute('maxlength') && i.getAttribute('autocomplete') === 'one-time-code')).toBe(true);
    expect(inputs.map((i) => i.getAttribute('aria-label'))).toEqual(['Activation code 1/3', 'Activation code 2/3', 'Activation code 3/3']);
  });

  it('fills box by box and moves on by itself', () => {
    const { boxes, inputs } = make();
    type(inputs[0]!, '9M2T');
    expect(document.activeElement).toBe(inputs[1]);
    type(inputs[1]!, '3972AB');
    expect(inputs.map((i) => i.value)).toEqual(['9M2T', '3972', 'AB']);
    expect(document.activeElement).toBe(inputs[2]);
    expect(boxes.value()).toBe('9M2T3972AB');
  });

  it('reads lowercase, O, I, L and U as code characters, and drops the rest', () => {
    const { inputs } = make();
    type(inputs[0]!, 'o-i l');
    expect(inputs[0]!.value).toBe('011');
    expect([codeChar('u'), codeChar('-'), codeChar('é')]).toEqual(['V', null, null]);
  });

  it('goes back on Backspace in an empty box', () => {
    const { inputs } = make();
    type(inputs[0]!, '9M2T');
    expect(document.activeElement).toBe(inputs[1]);
    inputs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    expect(document.activeElement).toBe(inputs[0]);
  });

  it('fills all three when a whole code is pasted into any box', () => {
    const { boxes, inputs, onComplete } = make();
    const event = paste(inputs[1]!, 'orq-9m2t-3972-abcd');
    expect(event.defaultPrevented).toBe(true);
    expect(inputs.map((i) => i.value)).toEqual(['9M2T', '3972', 'ABCD']);
    expect(boxes.value()).toBe('9M2T3972ABCD');
    expect(onComplete).toHaveBeenCalledWith('9M2T3972ABCD');
  });

  it('hands a pasted long key over instead of filling the boxes', () => {
    const { inputs, onLongKey } = make();
    paste(inputs[0]!, '  ORQ1.eyJhbGciOiJFZERTQSJ9.e30.sig  ');
    expect(onLongKey).toHaveBeenCalledWith('  ORQ1.eyJhbGciOiJFZERTQSJ9.e30.sig  ');
    expect(inputs[0]!.value).toBe('');
  });

  it('calls onComplete once the twelfth character is typed, and clears', () => {
    const { boxes, inputs, onComplete } = make();
    type(inputs[0]!, '9M2T3972ABC');
    expect(onComplete).not.toHaveBeenCalled();
    type(inputs[2]!, 'D');
    expect(onComplete).toHaveBeenCalledWith('9M2T3972ABCD');
    boxes.clear();
    expect(boxes.value()).toBe('');
  });

  it('spreads twelve characters inserted into the first box at once', () => {
    const { boxes, inputs, onComplete } = make();
    type(inputs[0]!, 'abcdefghjkmn');
    expect(inputs.map((i) => i.value)).toEqual(['ABCD', 'EFGH', 'JKMN']);
    expect(boxes.value()).toBe('ABCDEFGHJKMN');
    expect(onComplete).toHaveBeenCalledWith('ABCDEFGHJKMN');
  });

  it('leaves out the ORQ prefix when it is inserted or typed into the boxes', () => {
    const inserted = make();
    type(inserted.inputs[0]!, 'ORQ-9M2T-3972-ABCD');
    expect(inserted.inputs.map((i) => i.value)).toEqual(['9M2T', '3972', 'ABCD']);
    document.body.replaceChildren();
    const typed = make();
    typed.inputs[0]!.focus();
    for (const c of 'orq9m2t3972abcd') type(document.activeElement as HTMLInputElement, c);
    expect(typed.boxes.value()).toBe('9M2T3972ABCD');
  });
});
