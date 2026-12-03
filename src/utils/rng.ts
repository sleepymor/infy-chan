/**
 * Small deterministic PRNG so randomized personality content is testable.
 * Same seed -> same sequence. Never used for security purposes.
 */

export interface Rng {
  next(): number; // [0,1)
  int(maxExclusive: number): number;
  pick<T>(items: readonly T[]): T | undefined;
  /** Pick `count` distinct items, order shuffled. */
  sample<T>(items: readonly T[], count: number): T[];
}

/** mulberry32: tiny, fast, good enough for flavour text. */
export class SeededRng implements Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  int(maxExclusive: number): number {
    if (maxExclusive <= 0) return 0;
    return Math.floor(this.next() * maxExclusive);
  }

  pick<T>(items: readonly T[]): T | undefined {
    if (items.length === 0) return undefined;
    return items[this.int(items.length)];
  }

  sample<T>(items: readonly T[], count: number): T[] {
    const copy = [...items];
    const out: T[] = [];
    const n = Math.min(count, copy.length);
    for (let i = 0; i < n; i += 1) {
      const idx = this.int(copy.length);
      const [item] = copy.splice(idx, 1);
      if (item !== undefined) out.push(item);
    }
    return out;
  }
}

export const systemRng: Rng = {
  next: () => Math.random(),
  int: (maxExclusive: number) => Math.floor(Math.random() * maxExclusive),
  pick: <T,>(items: readonly T[]): T | undefined => items[Math.floor(Math.random() * items.length)],
  sample: <T,>(items: readonly T[], count: number): T[] => {
    const rng = new SeededRng(Date.now() ^ items.length);
    return rng.sample(items, count);
  },
};

/** FNV-1a string hash, used for stable seeds derived from user/content ids. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
