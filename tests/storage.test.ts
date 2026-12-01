import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRoomUrl,
  createSessionProfile,
  generateRoomCode,
  normalizeRoomId,
  parseRoomFromUrl,
  saveSessionProfile,
} from '../src/storage';

describe('storage & URL routing module', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as any).sessionStorage;
    delete (globalThis as any).localStorage;
  });

  it('normalizes room IDs safely and generates prefix-free 6-char room codes', () => {
    expect(generateRoomCode()).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(normalizeRoomId('  hello world! ')).toBe('HELLO-WORLD');
    expect(normalizeRoomId('')).toBe('LOBBY');
    expect(normalizeRoomId('---')).toBe('LOBBY');
  });

  it('builds URL with #room hash fragment and reads hash-only routes', () => {
    const url = buildRoomUrl('https://iisly.github.io/revchat/', 'room-777');
    expect(url).toBe('https://iisly.github.io/revchat/#room=ROOM-777');
    expect(parseRoomFromUrl(url)).toBe('ROOM-777');
  });

  it('parses bare hashes and defaults query-only or root URLs to LOBBY', () => {
    expect(parseRoomFromUrl('https://iisly.github.io/revchat/#dev-room')).toBe('DEV-ROOM');
    expect(parseRoomFromUrl('https://iisly.github.io/revchat/#room=TEST&k=oldkey')).toBe('TEST');
    expect(parseRoomFromUrl('https://iisly.github.io/revchat/?room=devchat')).toBe('LOBBY');
    expect(parseRoomFromUrl('https://iisly.github.io/revchat/')).toBe('LOBBY');
  });

  it('issues a fresh clientId on every load while preserving preferences and never touching localStorage', () => {
    const sMap = new Map<string, string>();
    const lMap = new Map<string, string>([['stale', 'value']]);
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => sMap.get(k) ?? null,
      setItem: (k: string, v: string) => sMap.set(k, v),
      removeItem: (k: string) => sMap.delete(k),
      clear: () => sMap.clear(),
    };
    (globalThis as any).localStorage = {
      clear: () => lMap.clear(),
    };

    const p1 = createSessionProfile();
    expect(lMap.size).toBe(1);
    expect(p1.nickname).toBe(p1.clientId.toUpperCase());
    expect(p1.nickname).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(p1.fontSize).toBe(16);

    // Next load with auto-generated nickname issues new clientId and matching new auto-nick
    const p2 = createSessionProfile();
    expect(p2.clientId).not.toBe(p1.clientId);
    expect(p2.nickname).toBe(p2.clientId.toUpperCase());

    // Custom nickname and preferences persist across loads while clientId stays fresh
    p2.nickname = 'CustomNick';
    p2.soundMuted = true;
    saveSessionProfile(p2);

    const p3 = createSessionProfile();
    expect(p3.clientId).not.toBe(p2.clientId);
    expect(p3.nickname).toBe('CustomNick');
    expect(p3.soundMuted).toBe(true);

    // Out-of-range fontSize clamps cleanly to MAX_FONT_SIZE (22px)
    const storedKey = Array.from(sMap.keys())[0];
    const modified = JSON.parse(sMap.get(storedKey)!);
    modified.fontSize = 99;
    sMap.set(storedKey, JSON.stringify(modified));
    const clamped = createSessionProfile();
    expect(clamped.clientId).not.toBe(p3.clientId);
    expect(clamped.fontSize).toBe(22);
  });
});
