import { describe, expect, it } from "vitest";
import { clampVolume, createAudioController } from "./audio-controller";

class FakeAudio {
  crossOrigin: string | null = null;
  src = "";
  preload = "";
  muted = false;
  currentTime = 0;
  duration = Number.NaN;
  loop = false;
  readyState = 0;
  #volume = 1;
  readOnlyVolume = false;
  playResult: () => Promise<void> = () => Promise.resolve();
  played: string[] = [];
  paused = 0;
  loads = 0;
  listeners: Record<string, (() => void)[]> = {};
  get volume() { return this.#volume; }
  set volume(v: number) { if (!this.readOnlyVolume) this.#volume = v; }
  play() { this.played.push(this.src); return this.playResult(); }
  pause() { this.paused++; }
  load() { this.loads++; }
  removeAttribute(name: string) { if (name === "src") this.src = ""; }
  addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn); }
  fire(type: string) { for (const fn of this.listeners[type] ?? []) fn(); }
}

function memoryStorage(init: Record<string, string> = {}) {
  const data = { ...init };
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => void (data[k] = v) };
}

function setup(opts: { readOnlyVolume?: boolean; storage?: ReturnType<typeof memoryStorage>; connectGraph?: (el: never) => { setGain(v: number): void; resume(): void } } = {}) {
  const el = new FakeAudio();
  el.readOnlyVolume = opts.readOnlyVolume ?? false;
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  let t = 1000;
  const storage = opts.storage ?? memoryStorage();
  const ctrl = createAudioController({
    streamUrl: "https://api.example.com/stream",
    createAudio: () => el as never,
    storage,
    now: () => t++,
    setTimer: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (h) => { (h as { cleared: boolean }).cleared = true; },
    connectGraph: opts.connectGraph as never,
  });
  return { el, ctrl, timers, storage };
}

const fakeGraph = () => {
  const g = { gains: [] as number[], resumes: 0, connectedTo: null as unknown, setGain(v: number) { g.gains.push(v); }, resume() { g.resumes++; } };
  return g;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("clampVolume", () => {
  it("clamps to 0..1 and handles NaN", () => {
    expect([-1, 0, 0.4, 1, 2, Number.NaN].map(clampVolume)).toEqual([0, 0, 0.4, 1, 1, 1]);
  });
});

describe("audio controller", () => {
  it("joins the live edge with a fresh URL on every play", () => {
    const { el, ctrl } = setup();
    ctrl.play();
    expect(ctrl.getState().status).toBe("loading");
    expect(el.preload).toBe("none");
    el.fire("playing");
    expect(ctrl.getState().status).toBe("playing");
    ctrl.pause();
    ctrl.play();
    expect(el.played).toHaveLength(2);
    expect(el.played[0]).not.toBe(el.played[1]);
    expect(el.played[0]).toMatch(/^https:\/\/api\.example\.com\/stream\?t=\d+$/);
  });

  it("pause drops the connection instead of buffering", () => {
    const { el, ctrl } = setup();
    ctrl.play();
    el.fire("playing");
    ctrl.pause();
    expect(ctrl.getState().status).toBe("stopped");
    expect(el.src).toBe("");
    expect(el.loads).toBe(1);
  });

  it("retries with backoff when the stream fails, then gives up", () => {
    const { el, ctrl, timers } = setup();
    ctrl.play();
    el.fire("playing");
    for (let i = 0; i < 8; i++) {
      el.fire("error");
      expect(ctrl.getState().status).toBe("loading");
      timers.at(-1)!.fn();
    }
    expect(el.played).toHaveLength(9);
    el.fire("error");
    expect(ctrl.getState().status).toBe("error");
    expect(el.src).toBe("");
  });

  it("a successful reconnect resets the retry budget", () => {
    const { el, ctrl, timers } = setup();
    ctrl.play();
    el.fire("ended");
    timers[0]!.fn();
    el.fire("playing");
    el.fire("error");
    expect(timers[1]!.ms).toBeLessThanOrEqual(1250);
  });

  it("does not retry after the listener paused", () => {
    const { el, ctrl, timers } = setup();
    ctrl.play();
    ctrl.pause();
    el.fire("error");
    expect(timers).toHaveLength(0);
    expect(ctrl.getState().status).toBe("stopped");
  });

  it("treats a blocked autoplay as stopped, not an error", async () => {
    const { el, ctrl } = setup();
    el.playResult = () => Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
    ctrl.play();
    await flush();
    expect(ctrl.getState().status).toBe("stopped");
  });

  it("remembers volume and mute", () => {
    const storage = memoryStorage();
    const a = setup({ storage });
    a.ctrl.setVolume(0.3);
    a.ctrl.toggleMute();
    const b = setup({ storage });
    expect(b.ctrl.getState()).toMatchObject({ volume: 0.3, muted: true });
    b.ctrl.play();
    expect(b.el.volume).toBeCloseTo(0.3);
    expect(b.el.muted).toBe(true);
  });

  it("raising the volume unmutes", () => {
    const { el, ctrl } = setup();
    ctrl.play();
    ctrl.toggleMute();
    ctrl.setVolume(0.6);
    expect(ctrl.getState().muted).toBe(false);
    expect(el.muted).toBe(false);
  });

  it("detects read-only volume (iOS)", () => {
    const { ctrl } = setup({ readOnlyVolume: true });
    ctrl.play();
    expect(ctrl.getState().volumeSupported).toBe(false);
  });

  it("survives broken storage", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    const { ctrl } = setup({ storage: broken as never });
    expect(ctrl.getState().volume).toBe(0.8);
    expect(() => ctrl.setVolume(0.5)).not.toThrow();
  });

  describe("with a Web Audio graph", () => {
    it("connects on first play, sets CORS before src, and routes volume to the gain node", () => {
      const g = fakeGraph();
      let srcAtConnect: string | null = null;
      const { el, ctrl } = setup({ connectGraph: ((audio: FakeAudio) => { g.connectedTo = audio; srcAtConnect = audio.src; return g; }) as never });
      ctrl.setVolume(0.4);
      expect(g.connectedTo).toBeNull(); // nothing built before a user gesture
      ctrl.play();
      expect(g.connectedTo).toBe(el);
      expect(el.crossOrigin).toBe("anonymous");
      expect(srcAtConnect).toBe("");
      expect(g.resumes).toBe(1);
      expect(el.volume).toBe(1); // element stays at full level, the gain does the work
      expect(g.gains.at(-1)).toBeCloseTo(0.4);
      ctrl.toggleMute();
      expect(g.gains.at(-1)).toBe(0);
      ctrl.setVolume(0.9);
      expect(g.gains.at(-1)).toBeCloseTo(0.9);
    });

    it("offers volume even where element volume is read-only (iOS)", () => {
      const { ctrl } = setup({ readOnlyVolume: true, connectGraph: (() => fakeGraph()) as never });
      ctrl.play();
      expect(ctrl.getState().volumeSupported).toBe(true);
    });

    it("falls back to element volume when the graph cannot be built", () => {
      const { el, ctrl } = setup({ connectGraph: (() => { throw new Error("no web audio"); }) as never });
      ctrl.setVolume(0.3);
      ctrl.play();
      expect(el.volume).toBeCloseTo(0.3);
      ctrl.toggleMute();
      expect(el.muted).toBe(true);
    });
  });
});

const loopSrc = (at = 125) => ({ url: "https://api.example.com/loop/7.mp3", startAt: () => at });
const loaded = (el: FakeAudio, duration = 600) => {
  el.duration = duration;
  el.readyState = 1;
  el.fire("loadedmetadata");
};

describe("loop file mode", () => {
  it("plays the file from where the radio is, looping", () => {
    const { el, ctrl } = setup();
    ctrl.useLoop(loopSrc(125));
    ctrl.play();
    expect(el.src).toBe("https://api.example.com/loop/7.mp3");
    expect(el.loop).toBe(true);
    loaded(el);
    expect(el.currentTime).toBe(125);
    el.fire("playing");
    expect(ctrl.getState().status).toBe("playing");
    expect(ctrl.position()).toEqual({ current: 125, duration: 600 });
  });

  it("pause keeps the place; play carries on from it", () => {
    const { el, ctrl } = setup();
    ctrl.useLoop(loopSrc());
    ctrl.play();
    loaded(el);
    el.currentTime = 300;
    ctrl.pause();
    expect(ctrl.getState().status).toBe("stopped");
    expect(el.src).toBe("https://api.example.com/loop/7.mp3");
    expect(ctrl.position()?.current).toBe(300);
    ctrl.play();
    expect(el.played).toEqual(["https://api.example.com/loop/7.mp3", "https://api.example.com/loop/7.mp3"]);
    expect(el.currentTime).toBe(300);
  });

  describe("autoplay (no user gesture yet)", () => {
    const blocked = () => Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));

    it("starts the loop where the radio is when the browser allows it", async () => {
      const { el, ctrl } = setup();
      ctrl.useLoop(loopSrc(125));
      const started = ctrl.autoplay();
      expect(el.src).toBe("https://api.example.com/loop/7.mp3");
      expect(await started).toBe(true);
    });

    it("when blocked: stopped, nothing held, and the next play starts where the radio is then", async () => {
      let at = 125;
      const { el, ctrl } = setup();
      ctrl.useLoop({ url: "https://api.example.com/loop/7.mp3", startAt: () => at });
      el.playResult = blocked;
      expect(await ctrl.autoplay()).toBe(false);
      expect(ctrl.getState().status).toBe("stopped");
      expect(el.src).toBe("");
      expect(ctrl.position()).toBeNull();
      at = 190;
      el.playResult = () => Promise.resolve();
      ctrl.play();
      loaded(el);
      expect(el.currentTime).toBe(190);
    });

    it("counts as blocked when Web Audio stays suspended (it would play silently)", async () => {
      const g = Object.assign(fakeGraph(), { state: "suspended", running: () => g.state === "running" });
      const { el, ctrl } = setup({ connectGraph: (() => g) as never });
      ctrl.useLoop(loopSrc());
      expect(await ctrl.autoplay()).toBe(false);
      expect(ctrl.getState().status).toBe("stopped");
      expect(el.src).toBe("");
      // a gesture later resumes the graph inside play()
      g.state = "running";
      ctrl.play();
      expect(g.resumes).toBe(2);
    });

    it("a second call while one is pending gets the same answer", async () => {
      const { el, ctrl } = setup();
      ctrl.useLoop(loopSrc());
      el.playResult = blocked;
      const [a, b] = await Promise.all([ctrl.autoplay(), ctrl.autoplay()]);
      expect([a, b]).toEqual([false, false]);
      expect(el.played).toHaveLength(1);
    });

    it("a pause before the browser answers wins", async () => {
      const { ctrl } = setup();
      ctrl.useLoop(loopSrc());
      const started = ctrl.autoplay();
      ctrl.pause();
      expect(await started).toBe(false);
      expect(ctrl.getState().status).toBe("stopped");
    });
  });

  it("seek jumps, and starts playing when stopped", () => {
    const { el, ctrl } = setup();
    ctrl.useLoop(loopSrc());
    ctrl.seek(42);
    expect(ctrl.getState().status).toBe("loading");
    loaded(el);
    expect(el.currentTime).toBe(42);
    ctrl.seek(500);
    expect(el.currentTime).toBe(500);
  });

  it("seek does nothing on the stream", () => {
    const { el, ctrl } = setup();
    ctrl.seek(42);
    expect(ctrl.getState().status).toBe("stopped");
    expect(el.played).toEqual([]);
    expect(ctrl.position()).toBeNull();
  });

  it("a live show switches a playing listener to the stream, and back to the file after", () => {
    const { el, ctrl } = setup();
    ctrl.useLoop(loopSrc());
    ctrl.play();
    loaded(el);
    ctrl.useLoop(null);
    expect(el.src).toMatch(/^https:\/\/api\.example\.com\/stream\?t=\d+$/);
    expect(el.loop).toBe(false);
    expect(ctrl.position()).toBeNull();
    ctrl.useLoop({ url: "https://api.example.com/loop/8.mp3", startAt: () => 3 });
    expect(el.src).toBe("https://api.example.com/loop/8.mp3");
  });

  it("the same loop again (new startAt) doesn't interrupt playback", () => {
    const { el, ctrl } = setup();
    ctrl.useLoop(loopSrc());
    ctrl.play();
    loaded(el);
    el.currentTime = 200;
    ctrl.useLoop(loopSrc(10));
    expect(el.played).toHaveLength(1);
    expect(el.currentTime).toBe(200);
  });
});

