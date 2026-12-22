import { describe, expect, it, vi } from 'vitest';
import { claimReading, pickVoice, ReadAloud, speechChunks, speechLang, speechText, type Reading, type Utterance } from '../app/readAloud';
import { renderChatMarkdown } from '../app/agentHub';

const voice = (name: string, lang: string, localService = true, isDefault = false) =>
  ({ name, lang, localService, default: isDefault, voiceURI: name }) as SpeechSynthesisVoice;

/** A speech engine that reads nothing: the test ends utterances by hand, cancel errors the rest. */
function fakeEngine(voices: SpeechSynthesisVoice[] = []) {
  const pending: Utterance[] = [];
  const spoken: Utterance[] = [];
  const engine = {
    speak: vi.fn((u: Utterance) => {
      pending.push(u);
      spoken.push(u);
    }),
    cancel: vi.fn(() => {
      for (const u of pending.splice(0)) (u.onerror as (() => void) | null)?.();
    }),
    getVoices: () => voices,
  };
  /** The engine finishes the utterance it is reading. */
  const finish = () => (pending.shift()?.onend as (() => void) | null | undefined)?.();
  const utter = (text: string): Utterance => ({ text, lang: '', rate: 0, voice: null, onend: null, onerror: null });
  return { engine, spoken, pending, finish, utter };
}

describe('speechText', () => {
  it('reads a rendered reply line by line, without its code blocks', () => {
    const html = renderChatMarkdown('# Plan\n\nFirst **fix** the cookie.\n\n- Add `Secure`\n- Test Safari\n\n```ts\nconst x = 1;\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |');
    expect(speechText(html)).toBe('Plan\nFirst fix the cookie.\nAdd Secure\nTest Safari\nA, B\n1, 2');
  });
});

describe('speechChunks', () => {
  it('cuts a long reply at sentence ends, each part short enough, and keeps paragraphs apart', () => {
    const sentence = 'The cookie is SameSite=None without Secure, so Safari drops it.';
    const chunks = speechChunks(`${sentence} ${sentence} ${sentence} ${sentence}\nShort line.`, 140);
    expect(chunks).toEqual([`${sentence} ${sentence}`, `${sentence} ${sentence}`, 'Short line.']);
  });

  it('cuts a sentence too long for one part at a comma or a space', () => {
    const chunks = speechChunks(`${'word '.repeat(30)}end, ${'more '.repeat(30)}done`, 100);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(`${'word '.repeat(30)}end, ${'more '.repeat(30)}done`.replace(/\s+/g, ' '));
  });
});

describe('speechLang and pickVoice', () => {
  it('hears Hungarian by its letters, English otherwise', () => {
    expect(speechLang('Szia! Ez egy rövid válasz a kérdésedre.')).toBe('hu-HU');
    expect(speechLang('Kérdőív')).toBe('hu-HU');
    expect(speechLang('The login fails on Safari.')).toBe('en-US');
  });

  it('prefers a voice on this machine, then the default one', () => {
    const voices = [voice('Google magyar', 'hu-HU', false), voice('Tünde', 'hu_HU'), voice('Samantha', 'en-US', true, true)];
    expect(pickVoice(voices, 'hu-HU')?.name).toBe('Tünde');
    expect(pickVoice(voices, 'en-US')?.name).toBe('Samantha');
    expect(pickVoice(voices, 'de-DE')).toBeNull();
  });
});

describe('ReadAloud', () => {
  it('reads a reply in parts with the Hungarian voice, and a second click stops it', () => {
    const { engine, spoken, finish, utter } = fakeEngine([voice('Samantha', 'en-US'), voice('Tünde', 'hu-HU')]);
    const changes: Array<Reading | null> = [];
    const reader = new ReadAloud({ engine, utter, onChange: (reading) => changes.push(reading) });
    const long = 'Ez egy hosszú mondat, amit érdemes részekben felolvasni a rendszer hangjával. '.repeat(5).trim();

    reader.toggle('r1', long);
    expect((reader.reading?.id ?? null)).toBe('r1');
    expect(spoken.length).toBeGreaterThan(1);
    expect(spoken.every((u) => u.lang === 'hu-HU' && u.voice?.name === 'Tünde' && u.text.length <= 220)).toBe(true);

    reader.toggle('r1', long);
    expect(engine.cancel).toHaveBeenCalled();
    expect((reader.reading?.id ?? null)).toBeNull();
    expect(changes).toEqual([{ id: 'r1', auto: false }, null]);
    // A cancelled part ending late moves nothing on.
    finish();
    expect((reader.reading?.id ?? null)).toBeNull();
  });

  it('queues autoplayed replies, and reading another one by hand replaces the queue', () => {
    const { engine, spoken, finish, utter } = fakeEngine();
    const reader = new ReadAloud({ engine, utter, onChange: () => undefined });
    reader.enqueue('r1', 'First reply.');
    reader.enqueue('r2', 'Second reply.');
    reader.enqueue('r2', 'Second reply.');
    expect((reader.reading?.id ?? null)).toBe('r1');
    expect(spoken.map((u) => u.text)).toEqual(['First reply.']);
    finish();
    expect((reader.reading?.id ?? null)).toBe('r2');
    expect(spoken.map((u) => u.text)).toEqual(['First reply.', 'Second reply.']);
    finish();
    expect((reader.reading?.id ?? null)).toBeNull();

    reader.enqueue('r3', 'Third.');
    reader.enqueue('r4', 'Fourth.');
    reader.toggle('r1', 'First reply.');
    expect((reader.reading?.id ?? null)).toBe('r1');
    finish();
    expect((reader.reading?.id ?? null)).toBeNull();
  });

  it('tells autoplay\'s reading from a click\'s, and turning autoplay off stops only its own', () => {
    const { engine, spoken, finish, utter } = fakeEngine();
    const reader = new ReadAloud({ engine, utter, onChange: () => undefined });
    reader.enqueue('r1', 'Autoplayed.');
    expect(reader.reading).toEqual({ id: 'r1', auto: true });
    // The button on the reply autoplay reads starts it again as its own.
    reader.toggle('r1', 'Autoplayed.');
    expect(reader.reading).toEqual({ id: 'r1', auto: false });
    expect(spoken.map((u) => u.text)).toEqual(['Autoplayed.', 'Autoplayed.']);

    // Autoplay turned off leaves the click's reading alone, and drops what autoplay queued.
    reader.enqueue('r2', 'Queued by autoplay.');
    engine.cancel.mockClear();
    reader.stopAuto();
    expect(engine.cancel).not.toHaveBeenCalled();
    expect(reader.reading).toEqual({ id: 'r1', auto: false });
    finish();
    expect(reader.reading).toBeNull();

    reader.enqueue('r3', 'Autoplayed again.');
    reader.stopAuto();
    expect(engine.cancel).toHaveBeenCalled();
    expect(reader.reading).toBeNull();
  });

  it('goes on with the next reply when one fails to be read', () => {
    const { engine, pending, utter } = fakeEngine();
    const reader = new ReadAloud({ engine, utter, onChange: () => undefined });
    reader.enqueue('r1', 'One. Two.');
    reader.enqueue('r2', 'Next.');
    (pending[0]!.onerror as () => void)();
    expect((reader.reading?.id ?? null)).toBe('r2');
  });

  it('does nothing where the browser has no speech', () => {
    const reader = new ReadAloud({ engine: null, onChange: () => undefined });
    expect(reader.supported).toBe(false);
    reader.enqueue('r1', 'Hello.');
    expect((reader.reading?.id ?? null)).toBeNull();
  });
});

describe('claimReading', () => {
  it('lets one tab of the browser read a reply: the first to claim it', async () => {
    localStorage.clear();
    expect(await claimReading('r1')).toBe(true);
    expect(await claimReading('r1')).toBe(false);
    expect(await claimReading('r2')).toBe(true);
    localStorage.clear();
  });

  it('claims under a Web Lock where the browser has them', async () => {
    localStorage.clear();
    const request = vi.fn(async (_name: string, run: () => Promise<boolean>) => run());
    vi.stubGlobal('navigator', { ...navigator, locks: { request } });
    try {
      expect(await claimReading('r1')).toBe(true);
      expect(await claimReading('r1')).toBe(false);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      localStorage.clear();
    }
  });
});
