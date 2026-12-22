/**
 * Agent Hub replies read aloud with the system's own voice (the Web Speech API), as
 * ContentTrail's ai-chat speakMessage() does: a Hungarian voice when the reply is Hungarian and
 * one is installed, and a second click on the reply being read stops it. ContentTrail's autoplay
 * uses its metered server voice; here autoplay queues each finished reply for the same system voice.
 * A reading knows who started it, so the button and the autoplay toggle each follow only their own.
 */

/** The part of an utterance this module sets; SpeechSynthesisUtterance in the browser. */
export interface Utterance {
  text: string;
  lang: string;
  rate: number;
  voice: SpeechSynthesisVoice | null;
  onend: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
}

/** The part of window.speechSynthesis this module uses. */
export interface SpeechEngine {
  speak(utterance: Utterance): void;
  cancel(): void;
  getVoices(): SpeechSynthesisVoice[];
  resume?(): void;
  paused?: boolean;
}

/** What is read now: a reply, and whether autoplay started it or a click did. */
export interface Reading {
  id: string;
  auto: boolean;
}

export interface ReadAloudOptions {
  /** Called whenever the reading changes (null: nothing is read). */
  onChange: (reading: Reading | null) => void;
  engine?: SpeechEngine | null;
  utter?: (text: string) => Utterance;
}

/** Chrome drops long utterances on some voices; a reply is read in sentence-sized parts. */
const MAX_CHUNK = 220;

/** A rendered reply's text as it should be heard: code blocks left out, blocks kept apart. */
export function speechText(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  doc.querySelectorAll('pre').forEach((pre) => pre.remove());
  // The markup's own line breaks are layout; only the blocks below end a line.
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) node.nodeValue = (node.nodeValue ?? '').replace(/\s+/g, ' ');
  doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, tr, br').forEach((el) => el.append('\n'));
  doc.querySelectorAll('td, th').forEach((el) => el.append(', '));
  return (doc.body.textContent ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').replace(/(,\s*)+$/, '').trim())
    .filter(Boolean)
    .join('\n');
}

/** The text in parts no longer than `max`, cut at sentence ends, then at commas, then at spaces. */
export function speechChunks(text: string, max = MAX_CHUNK): string[] {
  const chunks: string[] = [];
  for (const paragraph of text.split(/\n+/).map((p) => p.trim()).filter(Boolean)) {
    let current = '';
    for (const sentence of paragraph.split(/(?<=[.!?…:;])\s+/)) {
      for (const piece of splitLong(sentence, max)) {
        if (current && current.length + 1 + piece.length > max) {
          chunks.push(current);
          current = piece;
        } else current = current ? `${current} ${piece}` : piece;
      }
    }
    if (current) chunks.push(current);
  }
  return chunks;
}

function splitLong(sentence: string, max: number): string[] {
  if (sentence.length <= max) return [sentence];
  const parts: string[] = [];
  let rest = sentence;
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const comma = window.lastIndexOf(', ');
    const space = window.lastIndexOf(' ');
    const cut = comma > max / 2 ? comma + 1 : space > 0 ? space : max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** 'hu-HU' for a Hungarian reply (its ő, ű or frequent accents), otherwise 'en-US'. */
export function speechLang(text: string): string {
  if (/[őű]/i.test(text)) return 'hu-HU';
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const accents = text.match(/[áéíóöúü]/gi)?.length ?? 0;
  return letters && accents / letters > 0.02 ? 'hu-HU' : 'en-US';
}

/** An installed voice for the language: one on this machine first, the system default next. */
export function pickVoice(voices: SpeechSynthesisVoice[], lang: string): SpeechSynthesisVoice | null {
  const prefix = lang.slice(0, 2).toLowerCase();
  const fitting = voices.filter((v) => (v.lang || '').toLowerCase().replace('_', '-').startsWith(prefix));
  const rank = (v: SpeechSynthesisVoice) => (v.localService ? 0 : 2) + (v.default ? 0 : 1);
  return [...fitting].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

const CLAIMED_KEY = 'orqestria.hub.readAloud.claimed';

/**
 * Autoplay in a browser with the hub open in several tabs: the first tab to claim a reply reads
 * it, the others stay quiet. The claim is atomic across tabs under a Web Lock where there is one.
 */
export async function claimReading(id: string): Promise<boolean> {
  const claim = () => {
    try {
      const claimed: unknown = JSON.parse(localStorage.getItem(CLAIMED_KEY) ?? '[]');
      const ids = Array.isArray(claimed) ? claimed.filter((c): c is string => typeof c === 'string') : [];
      if (ids.includes(id)) return false;
      localStorage.setItem(CLAIMED_KEY, JSON.stringify([...ids, id].slice(-50)));
      return true;
    } catch {
      return true;
    }
  };
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return claim();
  try {
    return await locks.request(CLAIMED_KEY, async () => claim());
  } catch {
    return claim();
  }
}

function browserEngine(): SpeechEngine | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return null;
  return window.speechSynthesis as unknown as SpeechEngine;
}

export class ReadAloud {
  private readonly engine: SpeechEngine | null;
  private readonly utter: (text: string) => Utterance;
  private readonly onChange: (reading: Reading | null) => void;
  private queue: Array<Reading & { text: string }> = [];
  private current: Reading | null = null;
  /** Bumped on every stop, so a cancelled utterance's late end does not move the queue on. */
  private run = 0;

  constructor(options: ReadAloudOptions) {
    this.onChange = options.onChange;
    this.engine = options.engine === undefined ? browserEngine() : options.engine;
    this.utter = options.utter ?? ((text) => new SpeechSynthesisUtterance(text) as unknown as Utterance);
    // Chrome loads its voices late: asking once starts the load, so the first reply finds them.
    try {
      this.engine?.getVoices();
    } catch {
      // no voices yet
    }
  }

  get supported(): boolean {
    return this.engine !== null;
  }

  /** What is read now, or null. */
  get reading(): Reading | null {
    return this.current;
  }

  /**
   * The read-aloud button: reads this reply now, from its start, instead of anything else; a
   * second click stops it. A reply autoplay is reading starts again as the button's own.
   */
  toggle(id: string, text: string): void {
    if (this.current?.id === id && !this.current.auto) return this.stop();
    this.stop();
    this.add({ id, text, auto: false });
  }

  /** Autoplay: reads the reply after the ones already waiting. */
  enqueue(id: string, text: string): void {
    this.add({ id, text, auto: true });
  }

  /** Autoplay turned off: stops what it reads and what it queued; a reply read by a click goes on. */
  stopAuto(): void {
    this.queue = this.queue.filter((q) => !q.auto);
    if (!this.current?.auto) return;
    this.run++;
    try {
      this.engine?.cancel();
    } catch {
      // nothing was being read
    }
    this.next();
  }

  private add(item: Reading & { text: string }): void {
    if (!this.engine || !item.text.trim() || this.current?.id === item.id || this.queue.some((q) => q.id === item.id)) return;
    this.queue.push(item);
    if (!this.current) this.next();
  }

  /** Stops the reading and forgets the replies waiting for it. */
  stop(): void {
    this.queue = [];
    this.run++;
    try {
      this.engine?.cancel();
    } catch {
      // nothing was being read
    }
    this.setCurrent(null);
  }

  private next(): void {
    const item = this.queue.shift();
    if (!item || !this.engine) return this.setCurrent(null);
    const chunks = speechChunks(item.text);
    if (!chunks.length) return this.next();
    const run = ++this.run;
    const lang = speechLang(item.text);
    const voice = pickVoice(this.voices(), lang);
    this.setCurrent({ id: item.id, auto: item.auto });
    try {
      if (this.engine.paused) this.engine.resume?.();
      chunks.forEach((chunk, index) => {
        const utterance = this.utter(chunk);
        utterance.lang = voice?.lang || lang;
        utterance.rate = 1;
        if (voice) utterance.voice = voice;
        const last = index === chunks.length - 1;
        utterance.onend = () => {
          if (last && run === this.run) this.next();
        };
        // An error drops the rest of this reply and goes on with the next one.
        utterance.onerror = () => {
          if (run !== this.run) return;
          this.run++;
          this.engine?.cancel();
          this.next();
        };
        this.engine!.speak(utterance);
      });
    } catch (error) {
      console.error('Failed to read the reply aloud:', error);
      this.stop();
    }
  }

  private voices(): SpeechSynthesisVoice[] {
    try {
      return this.engine?.getVoices() ?? [];
    } catch {
      return [];
    }
  }

  private setCurrent(reading: Reading | null): void {
    if (this.current?.id === reading?.id && this.current?.auto === reading?.auto) return;
    this.current = reading;
    this.onChange(reading);
  }
}
