// JSON-file persistence for stream mappings, settings and extra team aliases.
import fs from 'node:fs';
import path from 'node:path';
import type { StreamRef } from '../shared/types';
import type { AliasMap } from '../shared/teams';

export interface Settings {
  redzone: {
    minDwellSec: number;
    switchThreshold: number;
    hotThreshold: number;
    halfLifeSec: number;
    goalFreshSec: number;
  };
}

export const DEFAULT_SETTINGS: Settings = {
  redzone: { minDwellSec: 45, switchThreshold: 25, hotThreshold: 30, halfLifeSec: 75, goalFreshSec: 60 },
};

class JsonFile<T> {
  private value: T;
  constructor(
    private readonly file: string,
    private readonly fallback: T,
  ) {
    this.value = this.read();
  }
  private read(): T {
    try {
      return { ...structuredClone(this.fallback), ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[store] could not read ${this.file}:`, (e as Error).message);
      return structuredClone(this.fallback);
    }
  }
  get(): T {
    return this.value;
  }
  set(v: T) {
    this.value = v;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(v, null, 2));
    fs.renameSync(tmp, this.file); // atomic replace
  }
}

export class DataStore {
  private streams: JsonFile<Record<string, StreamRef[]>>;
  private settings: JsonFile<Settings>;
  private aliases: JsonFile<AliasMap>;
  private listeners = new Set<() => void>();

  constructor(dir: string) {
    this.streams = new JsonFile(path.join(dir, 'streams.json'), {});
    this.settings = new JsonFile(path.join(dir, 'settings.json'), DEFAULT_SETTINGS);
    this.aliases = new JsonFile(path.join(dir, 'aliases.json'), {});
  }

  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private changed() {
    for (const fn of this.listeners) fn();
  }

  allStreams() {
    return this.streams.get();
  }
  streamsFor(matchId: string): StreamRef[] {
    return this.streams.get()[matchId] ?? [];
  }
  setStreams(matchId: string, list: StreamRef[]) {
    const all = { ...this.streams.get() };
    if (list.length) all[matchId] = list;
    else delete all[matchId];
    this.streams.set(all);
    this.changed();
  }

  getSettings(): Settings {
    const s = this.settings.get();
    return { redzone: { ...DEFAULT_SETTINGS.redzone, ...(s.redzone ?? {}) } };
  }
  setSettings(s: Settings) {
    this.settings.set(s);
    this.changed();
  }

  getAliases(): AliasMap {
    return this.aliases.get();
  }
  addAlias(canonical: string, variant: string) {
    const all = { ...this.aliases.get() };
    const list = new Set(all[canonical] ?? []);
    list.add(variant);
    all[canonical] = [...list];
    this.aliases.set(all);
    this.changed();
  }
}
