export const LEVELS = ["L0", "L1", "L2", "L3", "L4"] as const;
export type Level = (typeof LEVELS)[number];

export function levelIndex(level: Level): number {
  return LEVELS.indexOf(level);
}

export function levelFromIndex(index: number): Level {
  const clamped = Math.min(Math.max(index, 0), LEVELS.length - 1);
  return LEVELS[clamped] as Level;
}

export function maxLevel(first: Level, ...rest: Level[]): Level {
  return rest.reduce<Level>((acc, l) => (levelIndex(l) > levelIndex(acc) ? l : acc), first);
}

export function compareLevel(a: Level, b: Level): number {
  return levelIndex(a) - levelIndex(b);
}

export function shiftLevel(level: Level, delta: number): Level {
  return levelFromIndex(levelIndex(level) + delta);
}

export function isLevel(value: unknown): value is Level {
  return typeof value === "string" && (LEVELS as readonly string[]).includes(value);
}
