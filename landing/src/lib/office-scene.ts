// The office. A Three.js room built from primitives and procedural canvas
// textures (no model downloads), lit like a real place, and wired so a
// visitor can click around: fly to any station, read the terminals, stamp
// a work order through the gate from the phone on the coffee table.
// Every station maps to a row of site.json §office; the scroll tour visits
// them in order and clicking does the same thing by hand.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export type StationKey = 'wide' | 'apollo' | 'employees' | 'desks' | 'board' | 'gate' | 'inspection' | 'record' | 'laptop';
export type FocusKind = 'terminal' | 'phone' | 'gate' | 'laptop' | 'card' | 'free' | 'whiteboard' | 'poker' | 'apollo';

export interface Stats { queued: number; running: number; shipped: number }

export interface HoverInfo { label: string; hint: string; x: number; y: number }

export interface SceneHandlers {
  onHover(info: HoverInfo | null): void;
  onTap(info: HoverInfo): void;                 // touch has no hover; surface a brief label after activation
  onStation(index: number): void;            // click asked to walk to a tour station
  onFocus(kind: FocusKind | null, note?: { title: string; body: string }): void; // entered / left a close-up, with what you're seeing
  onPin(x: number, y: number, visible: boolean): void; // where the phone is on screen
}

export interface OfficeScene {
  setProgress(p: number): void;
  setStats(s: Partial<Stats>): void;
  leaveFocus(): void;
  focused(): FocusKind | null;
  setFree(on: boolean): void;                // walk the room yourself: WASD, drag to look
  pickTest(cx: number, cy: number): string | null; // test hook: what a click at these client coords would hit
  spin(r: number): void;                     // test hook: set the turnstile arm angle
  setMove(direction: 'forward' | 'back' | 'left' | 'right', on: boolean): void;
  debug(): { held: string[]; freeMode: boolean; cam: number[]; panX?: number; panTarget?: number };
  look(kind: FocusKind): void;               // test hook: jump into a close-up
  ready: Promise<void>;                      // resolves once shaders are compiled and the first frame has drawn
  stills(): void;                            // poster frames on every screen instead of video
  cam(px: number, py: number, pz: number, lx: number, ly: number, lz: number): void; // test hook: place the camera
  resize(): void;
  snapshot(w?: number, h?: number, type?: string, quality?: number): string;
  dispose(): void;
}

/* Glide fraction per segment: how much of a segment's scroll actually moves
   the camera (1 = never holds). A reviewer called the tour either too slow or
   chaotically fast, which is one complaint rather than two: at 0.4 the camera
   stood still for 60% of a segment and then covered the ground at 3.75x the
   average rate, so one wheel notch could swallow most of a move. Widening the
   window flattens both ends. Measured across the nine segments: static scroll
   fell from 45% to 30%, worst peak rate from 3.75x to 2.50x. The stops still
   dwell, they just no longer stall. */
const GLIDE: number[] = [0.62, 0.6, 0.6, 1.0, 0.6, 0.6, 0.7, 0.66, 0.9];
// segments whose straight line would pass through furniture or swing across a wall bend through a waypoint instead
const WAYPOINTS: Record<number, [THREE.Vector3, THREE.Vector3]> = {
  5: [v(5.0, 1.95, -1.6), v(7.4, 1.3, -0.9)], // inspection -> gate: turn toward the door early, then walk the lane
};
export const TOUR: StationKey[] = ['wide', 'apollo', 'board', 'employees', 'desks', 'inspection', 'gate', 'record', 'laptop', 'wide'];

// ── palette: tokens.css, warmed for a lit room ────────────────────────────
const C = {
  plaster: '#5A4A3C',
  oak: '#8F6740', oakDeep: '#5E4128', walnut: 0x3A2819,
  floor: '#6B4A32', floorDeep: '#3E2A1B',
  brass: 0xC9A24E, cork: '#C79B67', paper: '#FFFCF4',
  green: 0x3A8758, red: 0xB4432F, amber: 0xE8A94A,
  badges: [0xA65A2C, 0x3A8758, 0x2E5DA8, 0x2A2117, 0x3E5BB7, 0x7C4A8E],
};
const VENDORS = ['claude', 'codex', 'gemini', 'grok', 'deepseek', 'kimi'];

// Room: x left→right, z back→front (camera side is open), y up.
const W = 18, D = 9, H = 3.1;

function v(x: number, y: number, z: number) { return new THREE.Vector3(x, y, z); }
const VIEWS: Record<StationKey, [THREE.Vector3, THREE.Vector3]> = {
  wide:       [v(-5.6, 2.05, 9.6),  v(1.4, 1.05, -1.4)],
  apollo:     [v(-4.9, 1.95, 4.5),  v(-8.6, 1.15, 3.05)],
  employees:  [v(-7.3, 1.75, 0.8),  v(-6.1, 1.42, -1.9)],
  desks:      [v(3.3, 1.75, 0.8),   v(4.4, 1.42, -1.9)],
  board:      [v(-5.0, 1.9, 1.2),  v(-9.0, 1.85, -1.2)],
  gate:       [v(6.2, 1.8, -1.35), v(7.65, 1.14, -0.70)],
  inspection: [v(6.4, 2.05, -2.2),  v(6.4, 2.05, -4.34)],
  record:     [v(6.60, 2.05, 1.9),  v(9.0, 2.05, 1.9)],
  laptop:     [v(-0.55, 1.2, 3.0),  v(-0.75, 0.58, 1.5)],
};

// Portrait needs the same compositions with more breathing room horizontally.
// Pulling back along each shot's sightline preserves its subject and intent.
const portraitView = (key: StationKey, pull: number, lift = 0.18): [THREE.Vector3, THREE.Vector3] => {
  const [position, look] = VIEWS[key];
  const away = position.clone().sub(look).normalize();
  return [position.clone().addScaledVector(away, pull).add(v(0, lift, 0)), look.clone().add(v(0, 0.08, 0))];
};
/* Pulling back preserves each shot's composition on a narrow screen, but it also
   shrinks the thing the stop is about. On a 375px phone a 2.7 pull left the desk
   monitor around 150px wide and its screenshot unreadable, which is the whole
   point of that stop. These are pulled in far enough to read a screen; the wide
   establishing shot keeps its full pull because it is about the room. */
const PORTRAIT_VIEWS: Record<StationKey, [THREE.Vector3, THREE.Vector3]> = {
  wide: portraitView('wide', 5.0, 0.35),
  apollo: portraitView('apollo', 0.5, 0.2),
  employees: portraitView('employees', 0.4, 0.22),
  desks: portraitView('desks', 0.4, 0.22),
  board: portraitView('board', 1.0, 0.24),
  gate: portraitView('gate', 0.5, 0.2),
  inspection: portraitView('inspection', 0.9, 0.2),
  record: portraitView('record', -0.35, 0.18), /* negative: the ledger is a wall panel 1.52 tall, and at the base 2.4m it filled only half the frame height, so the shot read as wall rather than ledger */
  laptop: portraitView('laptop', 0.25, 0.2),
};

let liteTextures = false;
const textureAnisotropy = (desktop: number) => liteTextures ? Math.min(2, desktop) : desktop;

// ── procedural textures ───────────────────────────────────────────────────
type Draw = (g: CanvasRenderingContext2D, w: number, h: number) => void;
function tex(w: number, h: number, draw: Draw, repeat: [number, number] = [1, 1]) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d')!; draw(g, w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat[0], repeat[1]); t.anisotropy = textureAnisotropy(8);
  return t;
}
// A normal map from a texture's own luminance, so grain catches light instead of being painted on.
function normalFrom(src: THREE.CanvasTexture, strength = 2.2) {
  const c = src.image as HTMLCanvasElement; const w = c.width, h = c.height;
  const d = c.getContext('2d')!.getImageData(0, 0, w, h).data;
  const out = document.createElement('canvas'); out.width = w; out.height = h; const og = out.getContext('2d')!; const o = og.createImageData(w, h);
  const lum = (x: number, y: number) => { x = (x + w) % w; y = (y + h) % h; const i = (y * w + x) * 4; return (d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) / 255; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = (lum(x + 1, y) - lum(x - 1, y)) * strength, dy = (lum(x, y + 1) - lum(x, y - 1)) * strength;
    const l = Math.hypot(dx, dy, 1); const i = (y * w + x) * 4;
    o.data[i] = (-dx / l * 0.5 + 0.5) * 255; o.data[i + 1] = (-dy / l * 0.5 + 0.5) * 255; o.data[i + 2] = (1 / l * 0.5 + 0.5) * 255; o.data[i + 3] = 255;
  }
  og.putImageData(o, 0, 0);
  const t = new THREE.CanvasTexture(out); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.copy(src.repeat); t.anisotropy = textureAnisotropy(8); return t;
}
// A roughness map from the same luminance: dark grain is glossier, light grain is matte.
function roughFrom(src: THREE.CanvasTexture, base: number, spread: number) {
  const c = src.image as HTMLCanvasElement; const w = c.width, h = c.height;
  const d = c.getContext('2d')!.getImageData(0, 0, w, h).data;
  const out = document.createElement('canvas'); out.width = w; out.height = h; const og = out.getContext('2d')!; const o = og.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { const l = (d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11) / 255; const r = Math.max(0, Math.min(1, base + (l - 0.5) * spread)) * 255; o.data[i * 4] = r; o.data[i * 4 + 1] = r; o.data[i * 4 + 2] = r; o.data[i * 4 + 3] = 255; }
  og.putImageData(o, 0, 0);
  const t = new THREE.CanvasTexture(out); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.copy(src.repeat); return t;
}
const rnd = (seed: number) => { let s = seed; return () => (s = (s * 16807) % 2147483647) / 2147483647; };

function woodTex(base: string, deep: string, planks: number, seed: number, rep: [number, number]) {
  return tex(512, 512, (g, w, h) => {
    const r = rnd(seed);
    g.fillStyle = base; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 900; i++) {
      const y = r() * h, len = 40 + r() * 300;
      g.strokeStyle = `rgba(60,35,15,${0.05 + r() * 0.12})`; g.lineWidth = 0.6 + r() * 1.4;
      g.beginPath(); g.moveTo(r() * w, y); g.bezierCurveTo(r() * w, y + (r() - 0.5) * 6, r() * w, y + (r() - 0.5) * 6, r() * w + len, y); g.stroke();
    }
    const ph = h / planks;
    for (let p = 0; p <= planks; p++) { g.fillStyle = deep; g.globalAlpha = 0.55; g.fillRect(0, p * ph - 1.5, w, 3); g.globalAlpha = 1; }
  }, rep);
}
function plasterTex() {
  return tex(512, 512, (g, w, h) => {
    const r = rnd(21);
    g.fillStyle = C.plaster; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 9000; i++) { g.fillStyle = `rgba(20,12,6,${r() * 0.12})`; g.fillRect(r() * w, r() * h, 1 + r() * 2, 1 + r() * 2); }
    const grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, 'rgba(0,0,0,0.25)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
  }, [3, 1]);
}
function corkTex() {
  return tex(512, 512, (g, w, h) => {
    const r = rnd(5); g.fillStyle = C.cork; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 4000; i++) { g.fillStyle = `rgba(${r() > 0.5 ? '90,55,25' : '230,200,150'},${0.15 + r() * 0.3})`; g.beginPath(); g.arc(r() * w, r() * h, 1 + r() * 3, 0, 7); g.fill(); }
  });
}
function cardTex(lines: string[], num: number) {
  return tex(256, 160, (g, w, h) => {
    g.fillStyle = '#FBF5E6'; g.fillRect(0, 0, w, h);
    const r = rnd(num); for (let i = 0; i < 1400; i++) { g.fillStyle = `rgba(120,90,50,${r() * 0.09})`; g.fillRect(r() * w, r() * h, 2, 2); }
    g.fillStyle = '#A65A2C'; g.fillRect(0, 0, w, 6);
    g.fillStyle = '#2A2117'; g.font = 'bold 15px ui-monospace, monospace'; g.fillText(`#${num}`, 14, 30);
    g.font = '13px ui-sans-serif, system-ui'; lines.forEach((l, i) => g.fillText(l, 14, 56 + i * 20));
    g.fillStyle = '#6B5E48'; g.font = '11px ui-monospace, monospace'; g.fillText('queued', 14, h - 14);
  });
}
function rugTex() {
  return tex(512, 256, (g, w, h) => {
    g.fillStyle = '#A65A2C'; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#7B4F1E'; g.lineWidth = 6; g.strokeRect(14, 14, w - 28, h - 28);
    g.strokeStyle = '#E9C89A'; g.lineWidth = 2; g.strokeRect(28, 28, w - 56, h - 56);
    const r = rnd(9); for (let i = 0; i < 6000; i++) { g.fillStyle = `rgba(0,0,0,${r() * 0.08})`; g.fillRect(r() * w, r() * h, 2, 2); }
  });
}
function posterTex(title: string, sub: string) {
  return tex(256, 352, (g, w, h) => {
    g.fillStyle = '#F5F0E8'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#2A2117'; g.fillRect(16, 16, w - 32, 6);
    g.font = 'bold 34px ui-sans-serif, system-ui';
    title.split('\n').forEach((t, i) => g.fillText(t, 18, 80 + i * 40));
    g.fillStyle = '#A65A2C'; g.font = '14px ui-monospace, monospace'; g.fillText(sub, 18, h - 40);
    g.beginPath(); g.arc(w - 44, h - 46, 18, 0, 7); g.strokeStyle = '#A65A2C'; g.lineWidth = 3; g.stroke();
  });
}
function ledgerTex(shipped: number) {
  return tex(512, 384, (g, w, h) => {
    g.fillStyle = '#FBF6EA'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#2A2117'; g.font = 'bold 18px ui-monospace, monospace'; g.fillText('COMPLETION LEDGER', 24, 36);
    g.fillStyle = '#6B5E48'; g.font = '12px ui-monospace, monospace'; g.fillText('verified against git', 24, 56);
    for (let i = 0; i < 12; i++) {
      const y = 84 + i * 24;
      g.fillStyle = i % 2 ? '#F3ECDD' : '#FBF6EA'; g.fillRect(16, y - 16, w - 32, 24);
      g.fillStyle = '#2A2117'; g.font = '13px ui-monospace, monospace'; g.fillText(`#${7066 - i}`, 24, y + 2);
      g.fillStyle = '#4A3F30'; g.fillRect(96, y - 5, 180 + ((i * 37) % 120), 8);
      g.font = 'bold 14px ui-sans-serif';
      if (i < shipped) { g.fillStyle = '#3A8758'; g.fillText('✓ shipped', w - 120, y + 3); }
      else { g.fillStyle = '#B4432F'; g.fillText('· pending', w - 120, y + 3); }
    }
  });
}

// ── live canvases (terminals + phone) ─────────────────────────────────────
class Terminal {
  tex: THREE.CanvasTexture; private g: CanvasRenderingContext2D; private c: HTMLCanvasElement;
  private lines: string[] = []; private li = 0; private ch = 0; private t = 0; private cursor = true;
  constructor(public vendor: string, private script: string[], private col = '#8EE3B0') {
    this.c = document.createElement('canvas'); this.c.width = 512; this.c.height = 320;
    this.g = this.c.getContext('2d')!;
    this.tex = new THREE.CanvasTexture(this.c); this.tex.colorSpace = THREE.SRGBColorSpace;
    // screens are never blank: start mid-session
    const pre = Math.min(3, script.length - 1); this.lines = script.slice(0, pre); this.li = pre;
    this.draw();
  }
  // the board handed this desk a job: start on it from the top
  assign(num: number, title: string) {
    const sha = ((num * 2654435761) >>> 0).toString(16).slice(0, 7);
    this.script = [`$ orbit pull #${num}`, `  ${title}`, `  worktree run-q${num} ready`, '  reading memtrace graph, 37 repos', '  writing the change', '✓ tests passed', `$ orbit report --commit ${sha}`, '✓ gate: pending inspection'];
    this.lines = []; this.li = 0; this.ch = 0; this.draw();
  }
  tick(dt: number, active: boolean) {
    this.t += dt; if (this.t < (active ? 0.03 : 0.09)) return; this.t = 0;
    const line = this.script[this.li % this.script.length];
    if (this.ch < line.length) { this.ch += 1 + (Math.random() < 0.3 ? 1 : 0); }
    else { this.lines.push(line); this.li++; this.ch = 0; if (this.lines.length > 10) this.lines.shift(); }
    this.cursor = Math.floor(performance.now() / 500) % 2 === 0;
    this.draw();
  }
  private draw() {
    const g = this.g, w = this.c.width, h = this.c.height;
    g.fillStyle = '#0F1412'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#1B241F'; g.fillRect(0, 0, w, 26);
    g.fillStyle = '#8A9A90'; g.font = '13px ui-monospace, monospace'; g.fillText(`${this.vendor}@orbit — run-q11364`, 12, 18);
    g.fillStyle = '#A65A2C'; g.fillRect(w - 36, 8, 10, 10);
    g.font = '15px ui-monospace, monospace';
    const all = [...this.lines, this.script[this.li % this.script.length].slice(0, this.ch) + (this.cursor ? '▌' : ' ')];
    all.forEach((l, i) => { g.fillStyle = l.startsWith('$') ? '#F5F0E8' : l.startsWith('✓') ? '#8EE3B0' : l.startsWith('!') ? '#F0A28E' : this.col; g.fillText(l, 12, 52 + i * 24); });
    g.fillStyle = 'rgba(0,0,0,0.12)'; for (let y = 0; y < h; y += 4) g.fillRect(0, y, w, 1);
    this.tex.needsUpdate = true;
  }
}
const SCRIPTS: Record<string, string[]> = {
  claude:   ['$ orbit pull #7066', '  reading landing/src/pages/index.astro', '  writing OfficeHero.astro', '✓ build passed · 12.1s', '$ git commit -m "[Orbit] Prompt #7066"', '✓ gate: approved · verified against git'],
  codex:    ['$ orbit pull #7061', '  scanning src/vault/*.js for scoped leaks', '  patching redact()', '! 2 tests failed', '  fixing fixture', '✓ 48 tests passed', '$ orbit report --commit a8a2edf'],
  gemini:   ['$ orbit pull #7058', '  reviewing apollo-decision.js', '  proposing early return', '✓ diff: +31 −12', '$ orbit handoff'],
  grok:     ['$ orbit pull #7052', '  parsing mobile-pipeline.js', '  wiring push-to-approve', '✓ ios · android', '$ orbit report'],
  deepseek: ['$ orbit pull #7049', '  indexing 37 repos with memtrace', '  building call graph', '✓ 158k lines mapped', '$ orbit report'],
  kimi:     ['$ orbit pull #7044', '  drafting changelog', '  linking prompts to commits', '✓ 20 entries', '$ orbit report'],
};

// Your phone: the notification that starts the whole loop. Tap approve and
// the order clears the gate on the far side of the room.
class Phone {
  tex: THREE.CanvasTexture; private c: HTMLCanvasElement; private g: CanvasRenderingContext2D;
  private state: 'pending' | 'approving' | 'done' = 'pending'; private t = 0; private clock = '6:47';
  constructor() {
    this.c = document.createElement('canvas'); this.c.width = 360; this.c.height = 760;
    this.g = this.c.getContext('2d')!; this.g.scale(2, 2);
    this.tex = new THREE.CanvasTexture(this.c); this.tex.colorSpace = THREE.SRGBColorSpace; this.tex.anisotropy = textureAnisotropy(8);
    this.draw();
  }
  approve() { if (this.state === 'pending') { this.state = 'approving'; this.t = 0; } }
  tick(dt: number) { this.t += dt; if (this.state === 'approving' && this.t > 1.3) { this.state = 'done'; this.t = 0; } if (this.state === 'done' && this.t > 6) { this.state = 'pending'; this.t = 0; } if (Math.floor(this.t * 4) % 2 === 0) this.draw(); }
  private draw() {
    const g = this.g, w = this.c.width / 2, h = this.c.height / 2;
    g.fillStyle = '#141110'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#F5F0E8'; g.font = 'bold 11px ui-sans-serif, system-ui'; g.fillText(this.clock, 12, 18); g.fillText('●●●', w - 32, 18);
    g.fillStyle = '#231D19'; g.fillRect(10, 32, w - 20, 118); g.strokeStyle = '#4A3B2F'; g.strokeRect(10.5, 32.5, w - 21, 117);
    g.fillStyle = '#A65A2C'; g.fillRect(10, 32, w - 20, 5);
    g.fillStyle = '#A8998A'; g.font = '9px ui-monospace, monospace'; g.fillText('ORBIT · now', 18, 52);
    g.fillStyle = '#FBF6EA'; g.font = 'bold 12px ui-sans-serif, system-ui'; g.fillText('#7066 ready for review', 18, 70);
    g.font = '10px ui-sans-serif, system-ui'; g.fillStyle = '#D9C9A6'; g.fillText('Office hero · claude', 18, 86); g.fillText('+654 −261 · build passed', 18, 100);
    g.fillStyle = '#3A8758'; g.fillText('✓ diff verified against git', 18, 114);
    if (this.state === 'pending') {
      g.fillStyle = '#F2B26B'; g.fillRect(18, 124, 68, 18); g.fillStyle = '#1B1613'; g.font = 'bold 10px ui-sans-serif'; g.fillText('Approve', 32, 137);
      g.fillStyle = '#3A2F27'; g.fillRect(94, 124, 60, 18); g.fillStyle = '#F5F0E8'; g.fillText('Hold', 112, 137);
    } else if (this.state === 'approving') {
      g.fillStyle = '#E8A94A'; g.fillRect(18, 124, 136, 18); g.fillStyle = '#2A2117'; g.font = 'bold 10px ui-sans-serif'; g.fillText('Clearing the gate…', 40, 137);
    } else {
      g.fillStyle = '#3A8758'; g.fillRect(18, 124, 136, 18); g.fillStyle = '#F5F0E8'; g.font = 'bold 10px ui-sans-serif'; g.fillText('Approved · shipped', 40, 137);
    }
    // the rest of the day, below
    const rows = [['#7061', 'shipped', '#3A8758'], ['#7060', 'shipped', '#3A8758'], ['#7058', 'in review', '#A65A2C'], ['#7052', 'queued', '#6B5E48']];
    rows.forEach(([n, st, col], i) => { const y = 176 + i * 30; g.fillStyle = '#1E1916'; g.fillRect(10, y - 14, w - 20, 24); g.fillStyle = '#F5F0E8'; g.font = 'bold 10px ui-monospace, monospace'; g.fillText(n, 18, y + 2); g.fillStyle = col; g.font = '9px ui-sans-serif'; g.fillText(st, 70, y + 2); g.fillStyle = col; g.fillRect(w - 26, y - 6, 8, 8); });
    g.fillStyle = '#A8998A'; g.font = '9px ui-monospace, monospace'; g.fillText('run the whole office from here', 18, h - 40);
    g.fillStyle = '#F5F0E8'; g.fillRect(w / 2 - 24, h - 12, 48, 3);
    this.tex.needsUpdate = true;
  }
}

// A screen recording as a screen. Muted, looping, only decoded while the room is live.
function videoTex(src: string, onReady: (t: THREE.VideoTexture) => void, startAt = 0) {
  const v = document.createElement('video'); v.src = src; v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous';
  // in the document (invisible) so the browser actually decodes it
  v.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.02;pointer-events:none;z-index:0;'; v.setAttribute('aria-hidden', 'true'); v.dataset.officeClip = src; document.body.appendChild(v);
  // play is asked for after the seek lands, and a watchdog re-asks whenever a clip stalls (autoplay policy, tab throttling, a seek that swallowed the play)
  const kick = () => { if (v.paused && !v.ended && document.visibilityState === 'visible') v.play().catch(() => {}); };
  v.addEventListener('loadeddata', () => { const t = new THREE.VideoTexture(v); t.colorSpace = THREE.SRGBColorSpace; t.minFilter = THREE.LinearFilter; t.generateMipmaps = false; onReady(t); if (startAt) { v.currentTime = startAt; } else kick(); }, { once: true });
  v.addEventListener('seeked', kick); v.addEventListener('canplay', kick); document.addEventListener('visibilitychange', kick);
  const timer = window.setInterval(kick, 2500); v.addEventListener('emptied', () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', kick); }, { once: true });
  v.addEventListener('error', () => {}, { once: true });
  return v;
}
// which screens have footage: desk index -> clip
const SCREEN_CLIPS: Record<number, string> = { 0: '/video/queue.mp4', 1: '/video/agent.mp4', 4: '/video/planetarium.mp4' }; // desk 3 holds a still until the Apollo clip lands
const SCREEN_POSTERS: Record<number, string> = { 0: '/images/screens/queue-still.webp', 1: '/images/screens/agent-still.webp', 3: '/images/screens/benchmark-still.webp', 4: '/images/screens/planetarium-still.webp' };
// how hard each clip glows: light UI is dimmed, dark UI can shine
const SCREEN_GLOW: Record<number, [number, number]> = { 0: [0.5, 0x000000], 1: [0.5, 0x000000], 3: [0.5, 0x000000], 4: [1.15, 0x000000] };
// stills on screens that don't move
const SCREEN_SHOTS: Record<number, [string, number, number]> = { 2: ['/images/screens/memtrace.webp', 1.05, 0x000000] };
const SCREEN_NOTES: Record<number, { title: string; body: string }> = {
  0: { title: 'The queue', body: 'Real footage. Prompts stacked across projects on the Pipeline, one of them approved and dropping into Running. This is the job board as the app shows it.' },
  1: { title: 'Codex at its desk', body: "Real footage. An agent working a prompt in Orbit's CLI tab, with the run's diagnostics beside it: model, session, cursor, transport. Nothing here is a mockup." },
  3: { title: 'Benchmark mode', body: 'A real screen. Six models were handed the same prompt on the same project, and this is the scoreboard: what each one shipped, how long it took, what it cost, and whether the verification passed. Find out which model is best at any task in your workflow, not in a leaderboard.' },
  2: { title: 'Memtrace', body: 'A real screen. The code memory Orbit hands every agent: 3,936 lookups answered with 96% less context than reading the source, $6,354 of input tokens never sent. The project remembers so the model does not have to read.' },
  4: { title: 'The Planetarium', body: 'Real footage. Every project as a planet around Mission Control: the active ones on the inner rings, the paused ones drifting out. A little silly. Also the fastest way to see what the whole company is doing.' },
};
const APOLLO_NOTE = { title: 'Ask Apollo', body: "You say what's wrong in plain words. Apollo drafts the prompt with the right shape, complexity, and checks, and when you say queue it, the work order prints and goes up on the board. Planning is a conversation, not a form." };
// what the tour says about the screens it frames, without anyone clicking
export const STATION_NOTES: Partial<Record<StationKey, { title: string; body: string }>> = {
  employees: { title: 'Desks 1 and 2: the queue, and Codex at work', body: 'Left screen: real footage of the Pipeline, prompts stacked across projects with one dropping into Running. Right screen: Codex working a prompt in the CLI tab, with the run’s diagnostics beside it. Click either monitor to read it up close.' },
  desks: { title: 'Desks 3 to 5: Memtrace, Benchmark, the Planetarium', body: 'Memtrace is the code memory every agent gets handed, with the tokens it saves on the screen. Benchmark is six models given the same prompt, scored. The Planetarium is every project as a planet around Mission Control. Click a monitor for the full story.' },
};
const DEFAULT_NOTE = { title: 'A desk on the night shift', body: 'One of six desks, always on call. Whoever sits here works in a private copy of the code and reports back to the queue when the job is done.' };
const GATE_NOTE = { title: 'The work order', body: 'Nothing leaves without clearing this. The reader shows what the inspector checked: the commit on the branch, the diff, the tests. Red is pending, amber is under inspection, green means it cleared. The agent\'s own summary is not on the list.' };
const WHITEBOARD_NOTE = { title: 'The whiteboard', body: 'Behind the desks, where nobody on the tour goes. The whole office on one board, drawn the night it was decided: queue, desk, inspection, gate, ledger. The tally is honest.' };
const POKER_NOTE = { title: 'Dogs playing poker', body: 'Leaning against the back of a desk, facing the wall, where only someone who walks back here will ever see it. Nobody remembers who brought it in. Whoever it was left the dealer’s word in the glossary.' };
const LAPTOP_NOTE = { title: 'The daily summary', body: 'Real capture. What the office did today, written for you, not for the agents: what shipped, what got sent back, what is still at a desk. It lands in the evening so you never have to read a log.' };
const claimNote = (num: number, title: string) => ({ title: `#${num} claimed`, body: `"${title}" just came off the board and is stuck to this monitor. The lamp comes on and the agent pulls it, working in a private copy of the code. When it reports, the work order goes to the inspector, then the gate.` });
const PHONE_NOTE = { title: 'Your phone', body: 'Real footage from the Orbit app on a Fold: the Pipeline, an approval, and Apollo answering. This is the whole office from the couch.' };

// A screenshot of the real product on a screen. Dimmed: Orbit's UI is light.
function shotTex(src: string) { const t = new THREE.TextureLoader().load(src); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = textureAnisotropy(16); t.minFilter = THREE.LinearMipmapLinearFilter; return t; }
const shotMat = (src: string, glow = 0.7) => { const t = shotTex(src); return std({ map: t, emissive: 0xFFFFFF, emissiveMap: t, emissiveIntensity: glow, color: 0x000000, roughness: 0.85 }); };

// ── helpers ───────────────────────────────────────────────────────────────
const std = (p: THREE.MeshStandardMaterialParameters) => new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0, ...p });
function box(w: number, h: number, d: number, m: THREE.Material, x = 0, y = 0, z = 0, r = 0) {
  const geo = r > 0 ? new RoundedBoxGeometry(w, h, d, 3, r) : new THREE.BoxGeometry(w, h, d);
  const mesh = new THREE.Mesh(geo, m); mesh.position.set(x, y, z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
// generated props: real-world height in metres and the yaw that turns the scan's front toward -z
const CHAIR_H = 1.0, CHAIR_YAW = 0, LAMP_H = 0.5, LAMP_YAW = Math.PI, MUG_YAW = 0, KB_YAW = Math.PI / 2, KB_PITCH = Math.PI / 2;
// tag a primitive so it can step aside when its scanned model arrives
const sw = <T extends THREE.Object3D>(o: T, tag: string): T => { o.userData.swap = tag; return o; };

/* The scanned props are 60k-360k triangles each and there are six of most of them.
   Walking their triangles costs ~640ms a ray, which is enough to lock the main
   thread while a finger is down. They are small objects, so a bounding-box hit is
   accurate enough for both picking and occlusion. */
const _rayBox = new THREE.Box3(), _rayHit = new THREE.Vector3();
function boxRaycast(this: THREE.Mesh, raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) {
  const geo = this.geometry;
  if (!geo.boundingBox) geo.computeBoundingBox();
  _rayBox.copy(geo.boundingBox!).applyMatrix4(this.matrixWorld);
  if (!raycaster.ray.intersectBox(_rayBox, _rayHit)) return;
  const distance = raycaster.ray.origin.distanceTo(_rayHit);
  if (distance < raycaster.near || distance > raycaster.far) return;
  intersects.push({ distance, point: _rayHit.clone(), object: this });
}
/* Only the scanned props cross this: chairs, desk bots, lamps, mugs, keyboards,
   mice, bins and the cat run 12k-60k triangles each and there are six of most.
   The desks stay exact at ~3.5k so they keep occluding on their real silhouette. */
const HEAVY_TRIS = 20000;
const cheapRays = (root: THREE.Object3D) => {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m.raycast === boxRaycast) return;
    const g = m.geometry;
    const tris = g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
    if (tris > HEAVY_TRIS) m.raycast = boxRaycast;
  });
  return root;
};
interface Pickable { root: THREE.Object3D; label: string; hint: string; act: () => void }

export function createOfficeScene(canvas: HTMLCanvasElement, reducedMotion: boolean, handlers: SceneHandlers): OfficeScene {
  const lite = matchMedia('(max-width: 768px), (pointer: coarse)').matches;
  liteTextures = lite;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: !lite, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, lite ? 1.5 : 2));
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.0;
  renderer.setClearColor(0x16110E, 1);

  const scene = new THREE.Scene();
  const videos: HTMLVideoElement[] = [];
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.12;
  scene.fog = new THREE.FogExp2(0x16110E, 0.028);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 60);
  // multisampled target: the post chain would otherwise throw away the canvas antialiasing and every screen edge crawls
  const composer = lite
    ? new EffectComposer(renderer)
    : new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 }));
  composer.addPass(new RenderPass(scene, camera));
  let gtao: GTAOPass | null = null;
  let grain: ShaderPass | null = null;
  if (!lite) {
    gtao = new GTAOPass(scene, camera, 1, 1);
    gtao.output = GTAOPass.OUTPUT.Default; gtao.blendIntensity = 0.7;
    gtao.updateGtaoMaterial({ radius: 0.32, distanceExponent: 1.4, thickness: 1.0, scale: 1.2, samples: 12, distanceFallOff: 1.0, screenSpaceRadius: false });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, radiusExponent: 1, rings: 2, samples: 8 });
    composer.addPass(gtao);
    const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.5, 0.6, 0.72);
    composer.addPass(bloom);
  }
  composer.addPass(new OutputPass());
  if (!lite) grain = new ShaderPass({
    uniforms: { tDiffuse: { value: null }, time: { value: 0 }, amount: { value: 0.035 }, vig: { value: 0.6 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform sampler2D tDiffuse; uniform float time; uniform float amount; uniform float vig; varying vec2 vUv;
      float hash(vec2 p){ p = floor(p) + vec2(fract(time * 0.731) * 1931.0, fract(time * 0.377) * 1193.0); return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void main(){ vec4 c = texture2D(tDiffuse, vUv); float g = (hash(gl_FragCoord.xy) - 0.5) * amount; vec2 d = vUv - 0.5; float v = 1.0 - vig * dot(d, d) * 1.7; gl_FragColor = vec4((c.rgb + g) * v, c.a); }`,
  });
  if (grain) composer.addPass(grain);

  // ── light: late-morning sun through the window, warm lamps, soft fill ──
  const hemi = new THREE.HemisphereLight(0x2B3550, 0x3A2A1C, 0.34); scene.add(hemi);
  // moonlight through the window: cool, low, the only broad shadow-caster
  const sun = new THREE.DirectionalLight(0x8FA6D6, 0.55);
  sun.position.set(1.6, 6.5, -6.5); sun.target.position.set(-0.5, 0, 3); scene.add(sun.target);
  sun.castShadow = true; sun.shadow.mapSize.set(lite ? 1024 : 2048, lite ? 1024 : 2048);
  sun.shadow.camera.left = -11; sun.shadow.camera.right = 11; sun.shadow.camera.top = 8; sun.shadow.camera.bottom = -8; sun.shadow.camera.near = 1; sun.shadow.camera.far = 24;
  sun.shadow.bias = -0.0006; sun.shadow.normalBias = 0.02; sun.shadow.radius = 5;
  scene.add(sun);

  // ── shell ─────────────────────────────────────────────────────────────
  const plasterMap = plasterTex();
  const plaster = std({ map: plasterMap, normalMap: normalFrom(plasterMap, 1.2), normalScale: new THREE.Vector2(0.35, 0.35), roughness: 0.95 });
  const oakMap = woodTex(C.oak, C.oakDeep, 1, 11, [1, 1]);
  const oakMat = std({ map: oakMap, normalMap: normalFrom(oakMap, 2.0), normalScale: new THREE.Vector2(0.45, 0.45), roughnessMap: roughFrom(oakMap, 0.42, 0.5), roughness: 1, metalness: 0.03 });
  const walnut = std({ color: C.walnut, roughness: 0.5, metalness: 0.03 });
  const floorMap = woodTex(C.floor, C.floorDeep, 8, 3, [6, 3]);
  const floorMat = std({ map: floorMap, normalMap: normalFrom(floorMap, 2.4), normalScale: new THREE.Vector2(0.5, 0.5), roughnessMap: roughFrom(floorMap, 0.28, 0.45), roughness: 1, metalness: 0.08 });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(W, D), floorMat); floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; scene.add(floor);
  // the room keeps going behind the camera so the wide shot never looks past its own edges
  const EXT = 8; const floor2 = new THREE.Mesh(new THREE.PlaneGeometry(W, EXT), floorMat); floor2.rotation.x = -Math.PI / 2; floor2.position.z = D / 2 + EXT / 2; floor2.receiveShadow = true; scene.add(floor2);
  const wall = (w: number, h: number, d: number, x: number, y: number, z: number) => { const m = box(w, h, d, plaster, x, y, z); m.castShadow = false; scene.add(m); };
  wall(W, H, 0.3, 0, H / 2, -D / 2 - 0.15);                       // back
  wall(0.3, H, D + EXT, -W / 2 - 0.15, H / 2, EXT / 2);           // left
  wall(0.3, H, 2.75, W / 2 + 0.15, H / 2, -3.125);                // right, back part (z -4.5..-1.75)
  wall(0.3, H, 4.25 + EXT, W / 2 + 0.15, H / 2, 2.375 + EXT / 2); // right, front part (z 0.25..)
  wall(W, H, 0.3, 0, H / 2, D / 2 + EXT + 0.15);                  // rear, behind the camera
  wall(0.3, H - 2.4, 2.0, W / 2 + 0.15, 2.4 + (H - 2.4) / 2, -0.75); // over the door
  const ceilMap = tex(512, 256, (g, w, h) => { g.fillStyle = '#4A3E34'; g.fillRect(0, 0, w, h); const r = rnd(11); for (let i = 0; i < 6000; i++) { g.fillStyle = r() < 0.5 ? '#463A30' : '#4E4238'; g.fillRect(r() * w, r() * h, 1.5, 1.5); } g.strokeStyle = '#2E251E'; g.lineWidth = 2; for (let x = 0; x <= w; x += w / 15) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); } for (let y = 0; y <= h; y += h / 7.5) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); } }, [2, 1]);
  const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(W, D), std({ map: ceilMap, roughness: 1 })); ceiling.rotation.x = Math.PI / 2; ceiling.position.y = H; scene.add(ceiling);
  const ceiling2 = ceiling.clone(); ceiling2.geometry = new THREE.PlaneGeometry(W, EXT); ceiling2.position.z = D / 2 + EXT / 2; scene.add(ceiling2);
  const wainscot = std({ color: 0x3E3128, roughness: 0.85 }); const railM = std({ color: 0x6B4A2E, roughness: 0.5 });
  const band = (w: number, d: number, x: number, z: number) => { const b = new THREE.Mesh(new THREE.BoxGeometry(w, 1.0, d), wainscot); b.position.set(x, 0.5, z); b.receiveShadow = true; scene.add(b); scene.add(box(w + 0.02, 0.06, d + 0.04, railM, x, 1.02, z)); };
  band(W, 0.06, 0, -D / 2 + 0.03); band(0.06, D + EXT, -W / 2 + 0.03, EXT / 2); band(0.06, 2.75, W / 2 - 0.03, -3.125); band(0.06, 4.25 + EXT, W / 2 - 0.03, 2.375 + EXT / 2); band(W, 0.06, 0, D / 2 + EXT - 0.03);
  const skirt = std({ color: 0x4A3B2F });
  scene.add(box(W, 0.14, 0.05, skirt, 0, 0.07, -D / 2 + 0.025)); scene.add(box(0.05, 0.14, D, skirt, -W / 2 + 0.025, 0.07, 0));
  // door frame + a warm hallway beyond
  const frame = std({ color: 0x8A6239 });
  scene.add(box(0.12, 2.4, 0.1, frame, W / 2, 1.2, -1.75)); scene.add(box(0.12, 2.4, 0.1, frame, W / 2, 1.2, 0.25)); scene.add(box(0.12, 0.1, 2.1, frame, W / 2, 2.4, -0.75));
  const hallTex = tex(64, 256, (g, w, h) => { const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, '#F3D9AE'); gr.addColorStop(0.55, '#E7C58F'); gr.addColorStop(1, '#B98B5E'); g.fillStyle = gr; g.fillRect(0, 0, w, h); });
  const hallWall = new THREE.Mesh(new THREE.PlaneGeometry(1.9, 2.3), std({ map: hallTex, color: 0x9A7A58, roughness: 1 })); hallWall.rotation.y = -Math.PI / 2; hallWall.position.set(W / 2 + 0.9, 1.15, -0.75); scene.add(hallWall);
  const hallFloor = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 1.9), floorMat); hallFloor.rotation.x = -Math.PI / 2; hallFloor.position.set(W / 2 + 0.45, 0.001, -0.75); scene.add(hallFloor);
  const hall = new THREE.PointLight(0xFFC98A, 1.8, 5, 2); hall.position.set(W / 2 + 0.4, 2.2, -0.75); scene.add(hall);

  // window on the back wall, right of centre
  const skyTex = tex(256, 256, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, '#0B1020'); gr.addColorStop(0.55, '#16213D'); gr.addColorStop(1, '#2A2233'); g.fillStyle = gr; g.fillRect(0, 0, w, h);
    const r = rnd(77); for (let i = 0; i < 60; i++) { g.fillStyle = `rgba(255,255,255,${0.3 + r() * 0.6})`; g.fillRect(r() * w, r() * h * 0.5, 1, 1); }
    g.fillStyle = '#F2E6C8'; g.beginPath(); g.arc(196, 44, 14, 0, 7); g.fill(); g.fillStyle = '#0B1020'; g.beginPath(); g.arc(203, 40, 12, 0, 7); g.fill();
    // towers with lit windows
    for (let t = 0; t < 9; t++) { const bx = t * 30 - 6 + (r() * 8), bw = 22 + r() * 12, bh = 70 + r() * 110; g.fillStyle = '#0E1322'; g.fillRect(bx, h - bh, bw, bh); for (let y = h - bh + 6; y < h - 4; y += 9) for (let x = bx + 3; x < bx + bw - 4; x += 7) if (r() < 0.55) { g.fillStyle = r() < 0.7 ? '#F6D08A' : '#BFD4F0'; g.fillRect(x, y, 4, 5); } }
  });
  // the same skyline by day, for the light switch
  const dayTex = tex(256, 256, (g, w, h) => {
    const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, '#7FB2E6'); gr.addColorStop(0.6, '#BFD9F0'); gr.addColorStop(1, '#E6EEF2'); g.fillStyle = gr; g.fillRect(0, 0, w, h);
    const r = rnd(77); g.fillStyle = '#FFF6DC'; g.beginPath(); g.arc(60, 48, 16, 0, 7); g.fill();
    for (let t = 0; t < 9; t++) { const bx = t * 30 - 6 + (r() * 8), bw = 22 + r() * 12, bh = 70 + r() * 110; g.fillStyle = '#7A8797'; g.fillRect(bx, h - bh, bw, bh); for (let y = h - bh + 6; y < h - 4; y += 9) for (let x = bx + 3; x < bx + bw - 4; x += 7) { g.fillStyle = r() < 0.5 ? '#9FB0C2' : '#5F6C7B'; g.fillRect(x, y, 4, 5); } }
  });
  const glass = std({ map: skyTex, emissive: 0xFFFFFF, emissiveMap: skyTex, emissiveIntensity: 0.9, roughness: 0.1, metalness: 0.1 });
  const winX = 1.6, winY = 1.85, winW = 2.8, winH = 1.7;
  scene.add(box(winW, winH, 0.06, glass, winX, winY, -D / 2 + 0.03));
  const sash = std({ color: 0x4A3B2F });
  scene.add(box(winW + 0.2, 0.1, 0.16, sash, winX, winY + winH / 2 + 0.05, -D / 2 + 0.08)); scene.add(box(winW + 0.2, 0.12, 0.22, sash, winX, winY - winH / 2 - 0.06, -D / 2 + 0.1));
  scene.add(box(0.1, winH, 0.16, sash, winX - winW / 2 - 0.05, winY, -D / 2 + 0.08)); scene.add(box(0.1, winH, 0.16, sash, winX + winW / 2 + 0.05, winY, -D / 2 + 0.08)); scene.add(box(0.06, winH, 0.12, sash, winX, winY, -D / 2 + 0.07));
  // pendant lamps
  const pendants: THREE.PointLight[] = [];
  [-4.6, 0.2, 5.0].forEach((x) => {
    const cord = box(0.02, 0.5, 0.02, std({ color: 0x2A2117 }), x, H - 0.25, -0.6); cord.castShadow = false; scene.add(cord);
    const shade = new THREE.Mesh(new THREE.ConeGeometry(0.34, 0.3, 24, 1, true), new THREE.MeshStandardMaterial({ color: 0x2A2117, side: THREE.DoubleSide, roughness: 0.6 }));
    shade.position.set(x, H - 0.6, -0.6); shade.castShadow = false; scene.add(shade);
    const inner = new THREE.Mesh(new THREE.ConeGeometry(0.325, 0.29, 24, 1, true), new THREE.MeshStandardMaterial({ color: 0xFFD9A0, emissive: 0xFFC77A, emissiveIntensity: 0.9, side: THREE.BackSide, roughness: 0.8 }));
    inner.position.copy(shade.position); scene.add(inner);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 10), std({ color: 0xFFF1D0, emissive: 0xFFE2A8, emissiveIntensity: 1.4 })); bulb.position.set(x, H - 0.7, -0.6); scene.add(bulb);
    const pl = new THREE.PointLight(0xFFB86A, 7, 7, 2); pl.position.set(x, H - 0.85, -0.6); scene.add(pl); pendants.push(pl);
  });
  // rug
  const rug = new THREE.Mesh(new THREE.PlaneGeometry(9.5, 3.4), std({ map: rugTex(), roughness: 1 })); rug.rotation.x = -Math.PI / 2; rug.position.set(-0.6, 0.012, 1.5); rug.receiveShadow = true; scene.add(rug);

  // contact shadow: a radial alpha gradient laid flat under anything that sits on the floor
  const aoTex = tex(128, 128, (g, w, h) => { const gr = g.createRadialGradient(w / 2, h / 2, 6, w / 2, h / 2, w / 2); gr.addColorStop(0, 'rgba(40,25,10,0.55)'); gr.addColorStop(1, 'rgba(40,25,10,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h); });
  const aoMat = new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, opacity: 0.9 });
  const ao = (x: number, z: number, w: number, d: number) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), aoMat); m.rotation.x = -Math.PI / 2; m.position.set(x, 0.006, z); m.renderOrder = 1; scene.add(m); };
  const seamTex = tex(4, 64, (g, w, h) => { const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, 'rgba(40,25,10,0.32)'); gr.addColorStop(1, 'rgba(40,25,10,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h); });
  const seamMat = new THREE.MeshBasicMaterial({ map: seamTex, transparent: true, depthWrite: false });
  const seam = (w: number, d: number, x: number, z: number, rot: number) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), seamMat); m.rotation.x = -Math.PI / 2; m.rotation.z = rot; m.position.set(x, 0.005, z); scene.add(m); };
  seam(W, 0.7, 0, -D / 2 + 0.35, Math.PI); seam(0.7, D, -W / 2 + 0.35, 0, Math.PI / 2); seam(0.7, D, W / 2 - 0.35, 0, -Math.PI / 2);

  // ── the rug's coffee table: laptop, books, a mug, the thing in the foreground
  const table = new THREE.Group();
  const tableBody = sw(new THREE.Group(), 'table'); table.add(tableBody);
  tableBody.add(box(1.2, 0.06, 0.6, walnut, 0, 0.36, 0, 0.015)); // 1.2 x 0.6 top at 0.39, matching the scanned table, so the props sit on either
  [[-0.52, -0.22], [0.52, -0.22], [-0.52, 0.22], [0.52, 0.22]].forEach(([x, z]) => { const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.02, 0.33, 8), walnut); leg.position.set(x, 0.165, z); leg.castShadow = true; tableBody.add(leg); });
  const lapTex = tex(256, 160, (g, w, h) => { g.fillStyle = '#F5F0E8'; g.fillRect(0, 0, w, h); g.fillStyle = '#A65A2C'; g.fillRect(0, 0, w, 22); g.fillStyle = '#2A2117'; g.font = 'bold 12px ui-sans-serif'; g.fillText('orbit · mission control', 10, 15); for (let i = 0; i < 5; i++) { g.fillStyle = i % 2 ? '#EDE5D2' : '#FFFFFF'; g.fillRect(10, 34 + i * 24, w - 20, 20); g.fillStyle = '#3A8758'; g.fillRect(16, 40 + i * 24, 8, 8); g.fillStyle = '#4A3F30'; g.fillRect(32, 40 + i * 24, 90 + (i * 31) % 80, 8); } });
  const laptop = new THREE.Group(); table.add(laptop);
  const lapBase = box(0.5, 0.02, 0.34, std({ color: 0xC9C3B7, metalness: 0.35, roughness: 0.62 }), -0.30, 0.40, -0.02, 0.005); laptop.add(lapBase);
  // the deck: keys and a trackpad, so it reads as a laptop and not a tray
  const deckTex = tex(512, 352, (g, w, h) => { g.fillStyle = '#C9C3B7'; g.fillRect(0, 0, w, h); g.fillStyle = '#2A2A2E'; g.fillRect(28, 22, w - 56, 150); for (let r = 0; r < 5; r++) for (let c = 0; c < 15; c++) { if (r === 4 && c > 3 && c < 11) continue; g.fillStyle = '#3A3A40'; g.fillRect(36 + c * 30, 30 + r * 28, 24, 22); } g.fillStyle = '#3A3A40'; g.fillRect(36 + 4 * 30, 30 + 4 * 28, 7 * 30 - 6, 22); g.fillStyle = '#B9B3A7'; g.fillRect(w / 2 - 70, 196, 140, 120); });
  const deck = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.316), std({ map: deckTex, metalness: 0.2, roughness: 0.7 })); deck.rotation.x = -Math.PI / 2; deck.position.set(-0.30, 0.411, -0.01); laptop.add(deck);
  const lapLid = box(0.5, 0.32, 0.015, std({ color: 0xC9C3B7, metalness: 0.35, roughness: 0.62 }), -0.30, 0.56, -0.19, 0.005); lapLid.rotation.x = -0.25; laptop.add(lapLid);
  const lapScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.2875), shotMat('/images/screens/daily.webp', 0.6)); lapScreen.position.set(-0.30, 0.56, -0.18); lapScreen.rotation.x = -0.25; laptop.add(lapScreen);
  /* smaller than they were, and pushed to the right edge, to leave the front of the table clear for the cradle */
  [0xA65A2C, 0x2E5DA8, 0x3A8758].forEach((col, i) => table.add(box(0.27, 0.03, 0.20, std({ color: col, roughness: 0.8 }), 0.40, 0.405 + i * 0.032, -0.06 + (i % 2) * 0.025, 0.005)));
  const tmug = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.045, 0.1, 16), std({ color: 0xF5F0E8, roughness: 0.5 })); tmug.position.set(0.05, 0.44, 0.15); tmug.castShadow = true; table.add(sw(tmug, 'mug'));
  /* Newton's cradle on the coffee table. Table-local, so it rides with the
     table; sits at x 0.34 in front of the books and clear of the laptop's
     close-up, which looks straight down x -0.75. */
  const cradle = new THREE.Group(); cradle.position.set(0.34, 0.39, 0.20); table.add(cradle);
  const cradleSteel = std({ color: 0xB9C0C8, roughness: 0.28, metalness: 0.8 });
  const cradleBall = std({ color: 0xC8CDD4, roughness: 0.16, metalness: 0.92 });
  const rod = (r: number, h: number, mat: THREE.Material) => new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, 12), mat);
  cradle.add(box(0.20, 0.010, 0.11, walnut, 0, 0.005, 0, 0.004));
  [-0.088, 0.088].forEach((x) => [-0.045, 0.045].forEach((z) => { const post = rod(0.004, 0.134, cradleSteel); post.position.set(x, 0.077, z); cradle.add(post); }));
  [-0.045, 0.045].forEach((z) => { const rail = rod(0.003, 0.176, cradleSteel); rail.rotation.z = Math.PI / 2; rail.position.set(0, 0.144, z); cradle.add(rail); });
  /* five balls just touching at 0.03 centres; the two ends swing, the middle three never move */
  const swing: THREE.Group[] = [];
  [-0.06, -0.03, 0, 0.03, 0.06].forEach((x, i) => {
    const pivot = new THREE.Group(); pivot.position.set(x, 0.144, 0); cradle.add(pivot);
    [-0.0225, 0.0225].forEach((zMid) => { const w = rod(0.0012, 0.0953, cradleSteel); w.position.set(0, -0.042, zMid); w.rotation.x = zMid > 0 ? -0.492 : 0.492; pivot.add(w); });
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.0146, 18, 14), cradleBall); ball.position.y = -0.084; pivot.add(ball);
    if (i === 0 || i === 4) swing.push(pivot);
  });
  cradle.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
  let cradleT = 0, cradleEnergy = 0;
  const phone = new Phone();
  const phoneG = new THREE.Group();
  phoneG.add(box(0.40, 0.016, 0.42, std({ color: 0x1B1A1F, roughness: 0.35, metalness: 0.3 }), 0, 0.008, 0, 0.006));
  const phoneMat = std({ map: phone.tex, emissive: 0xFFFFFF, emissiveMap: phone.tex, emissiveIntensity: 1.0, roughness: 0.9 });
  const phoneScreen = new THREE.Mesh(new THREE.PlaneGeometry(0.37, 0.384), phoneMat); phoneScreen.rotation.x = -Math.PI / 2; phoneScreen.position.y = 0.017;
  videos.push(videoTex('/video/phone.mp4', (t) => { phoneMat.map = t; phoneMat.emissiveMap = t; phoneMat.emissiveIntensity = 0.55; phoneMat.color.setHex(0x000000); phoneMat.needsUpdate = true; })); phoneG.add(phoneScreen);
  const stool = new THREE.Group();
  stool.add(new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.05, 28), walnut)); stool.children[0].position.y = 0.62;
  stool.add(new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.6, 12), std({ color: 0x2A2117 }))); stool.children[1].position.y = 0.31;
  stool.add(new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.3, 0.03, 28), std({ color: 0x2A2117 }))); stool.children[2].position.y = 0.015;
  stool.position.set(-3.2, 0, 5.3); scene.add(stool);
  phoneG.scale.setScalar(1.35); phoneG.position.set(-3.2, 0.655, 5.3); phoneG.rotation.y = -0.55; scene.add(phoneG);
  const phoneGlow = new THREE.PointLight(0xFFE6C0, 0.5, 1.8, 2); phoneGlow.position.set(-3.2, 0.9, 5.6); scene.add(phoneGlow);
  table.position.set(-0.4, 0, 1.6); scene.add(table);

  // ── clutter that makes it a place ─────────────────────────────────────
  const shelf = new THREE.Group();
  shelf.add(box(2.2, 2.4, 0.36, oakMat, 0, 1.2, 0));
  for (let s = 0; s < 4; s++) {
    let bx = -0.95; const r = rnd(40 + s);
    while (bx < 0.9) { const bw = 0.08 + r() * 0.12, bh = 0.3 + r() * 0.18; shelf.add(box(bw, bh, 0.26, std({ color: C.badges[Math.floor(r() * 6)] }), bx + bw / 2, 0.3 + s * 0.55 + bh / 2, 0.02)); bx += bw + 0.015; }
    shelf.add(box(2.1, 0.03, 0.34, walnut, 0, 0.28 + s * 0.55, 0));
  }
  shelf.position.set(-6.9, 0, -D / 2 + 0.2); scene.add(shelf);
  const poster = (x: number, title: string, sub: string) => { const p = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 1.24), std({ map: posterTex(title, sub), roughness: 0.9 })); p.position.set(x, 2.15, -D / 2 + 0.01); scene.add(p); };
  poster(-3.15, 'QUEUE.\nGATE.\nLEDGER.', 'orbit · the shop floor'); poster(4.4, 'SELF\nREPORTS\nDON\'T\nCLEAR', 'the inspection · 04');
  /* What lives on the corner shelving. Heights read off the model's own mesh:
     the drawer chest tops out at 1.131, the two boards at 1.452 and 1.757, and
     the frame's top rail is 1.881 — so only flat things fit on the top board. */
  const shelfProps = new THREE.Group();
  const shelfPaper = std({ color: 0xE8DFCC, roughness: 0.9 });
  C.badges.forEach((col, i) => {
    const h = 0.21 + (i % 3) * 0.02;
    const binder = box(0.20, h, 0.055, std({ color: col, roughness: 0.75 }), 8.72, 1.131 + h / 2, -4.02 + i * 0.072, 0.004);
    if (i === 5) binder.rotation.x = 0.14;
    shelfProps.add(binder);
  });
  const shelfMug = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.036, 0.09, 14), std({ color: 0xF5F0E8, roughness: 0.5 }));
  shelfMug.position.set(8.70, 1.176, -3.32); shelfProps.add(shelfMug);
  [0, 1, 2].forEach((i) => shelfProps.add(box(0.24, 0.028, 0.30, i === 1 ? shelfPaper : walnut, 8.71, 1.466 + i * 0.03, -3.85, 0.004)));
  shelfProps.add(box(0.19, 0.10, 0.15, std({ color: 0x8A6239, roughness: 0.8 }), 8.72, 1.502, -3.38, 0.006));
  [0, 1].forEach((i) => shelfProps.add(box(0.22, 0.026, 0.34, i ? walnut : shelfPaper, 8.70, 1.770 + i * 0.028, -3.72, 0.004)));
  shelfProps.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
  scene.add(shelfProps);

  /* A model of Orbit's own mark, standing on the shelf: green body, cream
     porthole, three fins. The group's origin is its base, so it sits on a
     surface by putting the group at that surface's height. */
  const rocketToy = new THREE.Group();
  const hullMat = std({ color: 0x1F6B4B, roughness: 0.45, metalness: 0.1 });
  const finMat = std({ color: 0x18543B, roughness: 0.5 });
  const hull = new THREE.Mesh(new THREE.CylinderGeometry(0.038, 0.034, 0.13, 18), hullMat);
  hull.position.y = 0.065; rocketToy.add(hull);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.038, 0.075, 18), hullMat);
  nose.position.y = 0.1675; rocketToy.add(nose);
  const port = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.01, 14), std({ color: 0xF3E6CF, roughness: 0.35 }));
  port.rotation.z = Math.PI / 2; port.position.set(-0.034, 0.092, 0); rocketToy.add(port);
  [0, 1, 2].forEach((i) => {
    const a = (i / 3) * Math.PI * 2 + 0.4;
    const fin = box(0.052, 0.062, 0.012, finMat, Math.cos(a) * 0.048, 0.031, Math.sin(a) * 0.048, 0.004);
    fin.rotation.y = -a; rocketToy.add(fin);
  });
  const flameMat = new THREE.MeshBasicMaterial({ color: 0xFFB25A, transparent: true, opacity: 0, depthWrite: false });
  const flame = new THREE.Mesh(new THREE.ConeGeometry(0.028, 0.11, 12), flameMat);
  flame.rotation.x = Math.PI; flame.position.y = -0.055; rocketToy.add(flame);
  const flameLight = new THREE.PointLight(0xFFB25A, 0, 2.2, 2); flameLight.position.y = -0.02; rocketToy.add(flameLight);
  rocketToy.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && m !== flame) { m.castShadow = true; m.receiveShadow = true; } });
  const TOY_SHELF = new THREE.Vector3(8.71, 1.131, -3.48);
  /* it comes down on the rug, in the light, and clear of the sleeping cat */
  const TOY_FLOOR = new THREE.Vector3(0.3, 0.05, 1.45);
  rocketToy.position.copy(TOY_SHELF); scene.add(rocketToy);
  let toyT = -1, toyOnFloor = false;
  /* The pose at an absolute time since launch, so the loop and the test hook
     drive exactly the same path. Returns true once the flight is over. */
  const stepToy = (t: number) => {
    const from = toyOnFloor ? TOY_FLOOR : TOY_SHELF, to = toyOnFloor ? TOY_SHELF : TOY_FLOOR;
    const tipFrom = toyOnFloor ? Math.PI / 2 : 0, tipTo = toyOnFloor ? 0 : Math.PI / 2;
    if (t < 0.55) {
      const k = t / 0.55;
      rocketToy.position.set(from.x + Math.sin(t * 92) * 0.007 * k, from.y, from.z + Math.cos(t * 77) * 0.007 * k);
      rocketToy.rotation.set(tipFrom, rocketToy.rotation.y, 0);
      flameMat.opacity = k * 0.85; flame.scale.set(1, 0.5 + k, 1); flameLight.intensity = k * 2.4;
      return false;
    }
    const p = Math.min(1, (t - 0.55) / 3.9);
    const e = p * p * (3 - 2 * p);
    const ang = p * Math.PI * 4.5;
    const swirl = Math.sin(p * Math.PI) * 1.05;
    rocketToy.position.set(
      from.x + (to.x - from.x) * e + Math.cos(ang) * swirl,
      from.y + (to.y - from.y) * e + Math.sin(p * Math.PI) * 1.5,
      from.z + (to.z - from.z) * e + Math.sin(ang) * swirl,
    );
    const burn = Math.max(0, 1 - p / 0.6);
    flameMat.opacity = 0.85 * burn; flame.scale.set(1, 0.5 + burn, 1);
    flameLight.intensity = burn * (2.4 + Math.sin(t * 40) * 0.5);
    rocketToy.rotation.y = ang * 1.6;
    const tumble = p < 0.62 ? 0 : (p - 0.62) / 0.38;
    rocketToy.rotation.x = tipFrom + (tipTo - tipFrom) * (tumble * tumble * (3 - 2 * tumble)) + (1 - p) * 0.22 * Math.sin(ang * 2);
    return p >= 1;
  };
  const wbTex = tex(1024, 640, (g, w, h) => {
    g.fillStyle = '#F4F2EC'; g.fillRect(0, 0, w, h); const r = rnd(31); for (let i = 0; i < 400; i++) { g.fillStyle = 'rgba(120,110,100,0.06)'; g.fillRect(r() * w, r() * h, 3, 1); }
    const hand = '"Segoe Print", "Comic Sans MS", cursive'; const ink = '#1F3A8A'; g.strokeStyle = ink; g.fillStyle = ink; g.lineWidth = 5; g.lineJoin = 'round'; g.font = 'bold 54px ' + hand; g.fillText('THE PLAN', 40, 80);
    ['plan', 'queue', 'run', 'verify', 'ledger'].forEach((t, i) => { const x = 60 + i * 185, y = 150; g.strokeRect(x, y, 140, 80); g.font = 'bold 34px ' + hand; g.fillText(t, x + 16, y + 52); if (i < 4) { g.beginPath(); g.moveTo(x + 142, y + 40); g.lineTo(x + 182, y + 40); g.lineTo(x + 168, y + 28); g.moveTo(x + 182, y + 40); g.lineTo(x + 168, y + 52); g.stroke(); } });
    g.strokeStyle = '#B4432F'; g.fillStyle = '#B4432F'; g.lineWidth = 6; g.font = 'bold 36px ' + hand; g.fillText('self-reports do NOT clear', 300, 300); g.beginPath(); g.ellipse(560, 288, 300, 42, 0, 0, Math.PI * 2); g.stroke();
    g.fillStyle = ink; g.font = 'bold 34px ' + hand; g.fillText('days since an agent argued with the inspector:', 40, 400); g.strokeStyle = ink; g.lineWidth = 5; g.strokeRect(840, 360, 90, 60); g.font = 'bold 48px ' + hand; g.fillText('0', 868, 407);
    g.font = 'bold 30px ' + hand; g.fillStyle = '#3A8758'; g.fillText('ship it', 720, 520); g.strokeStyle = '#3A8758'; g.lineWidth = 4; g.beginPath(); g.ellipse(780, 508, 110, 48, 0, 0, Math.PI * 2); g.stroke();
    g.fillStyle = ink; g.font = '30px ' + hand; g.fillText('feed the cat', 60, 560); g.strokeStyle = ink; g.beginPath(); g.moveTo(60, 585); g.lineTo(260, 585); g.stroke();
  });
  const whiteboard = new THREE.Group();
  whiteboard.add(box(1.7, 1.08, 0.04, std({ color: 0xB8B2A6, roughness: 0.5, metalness: 0.4 }), 0, 0, -0.01, 0.006));
  const wbFace = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.0), std({ map: wbTex, roughness: 0.35 })); wbFace.position.z = 0.012; whiteboard.add(wbFace);
  whiteboard.add(box(0.5, 0.03, 0.06, std({ color: 0xB8B2A6, roughness: 0.5, metalness: 0.4 }), 0, -0.55, 0.03));
  whiteboard.position.set(-4.9, 1.62, -D / 2 + 0.03); scene.add(whiteboard);
  const catBed = new THREE.Group(); const fleece = std({ color: 0x8C8578, roughness: 1 });
  const bedRim = new THREE.Mesh(new THREE.TorusGeometry(0.27, 0.09, 12, 32), fleece); bedRim.rotation.x = Math.PI / 2; bedRim.position.y = 0.09; bedRim.castShadow = true; catBed.add(bedRim);
  const bedPad = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.27, 0.05, 32), std({ color: 0x6E5A48, roughness: 1 })); bedPad.position.y = 0.025; catBed.add(bedPad);
  catBed.position.set(1.6, 0, -3.7); scene.add(catBed);
  const pokerTex = new THREE.TextureLoader().load('/images/props/poker-dogs.webp'); pokerTex.colorSpace = THREE.SRGBColorSpace; pokerTex.anisotropy = 8;
  const poker = new THREE.Group();
  poker.add(box(0.8, 0.56, 0.035, std({ color: 0x4A3320, roughness: 0.6 }), 0, 0, -0.01, 0.006));
  const pokerFace = new THREE.Mesh(new THREE.PlaneGeometry(0.72, 0.48), std({ map: pokerTex, emissive: 0xFFFFFF, emissiveMap: pokerTex, emissiveIntensity: 0.28, roughness: 0.55 })); pokerFace.position.z = 0.01; poker.add(pokerFace);
  poker.position.set(-0.8, 0.27, -2.24); poker.rotation.set(0.32, Math.PI, 0); scene.add(poker); // base on the floor, top resting on the back of the desk; leans against the back of the middle desk, facing the wall: you only find it from behind
  const plant = (x: number, z: number, s = 1) => {
    const g = new THREE.Group();
    g.add(new THREE.Mesh(new THREE.CylinderGeometry(0.22 * s, 0.17 * s, 0.42 * s, 16), std({ color: 0xB5714A, roughness: 0.9 })));
    const leaf = std({ color: 0x4E7A47, roughness: 0.8 }); const r = rnd(3);
    for (let i = 0; i < 9; i++) { const l = new THREE.Mesh(new THREE.SphereGeometry(0.16 * s + r() * 0.1, 10, 8), leaf); l.position.set((r() - 0.5) * 0.5 * s, 0.35 * s + r() * 0.5 * s, (r() - 0.5) * 0.5 * s); l.castShadow = true; g.add(l); }
    g.position.set(x, 0.21 * s, z); scene.add(sw(g, 'plant'));
  };
  plant(-8.2, -3.6, 1.3);

  // ── 03 the job board (left wall) ──────────────────────────────────────
  const boardG = new THREE.Group();
  boardG.add(box(0.1, 2.7, 3.8, walnut, 0, 0, 0, 0.02));
  const corkMap = corkTex();
  boardG.add(box(0.06, 2.5, 3.6, std({ map: corkMap, normalMap: normalFrom(corkMap, 2.5), normalScale: new THREE.Vector2(0.6, 0.6), roughness: 1 }), 0.05, 0, 0));
  const plateTex = tex(256, 52, (g, w, h) => { g.fillStyle = '#C9A24E'; g.fillRect(0, 0, w, h); g.fillStyle = '#3A2A10'; g.font = 'bold 26px ui-sans-serif, system-ui'; g.fillText('JOB BOARD', 46, 36); });
  const plateM = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 0.2), std({ map: plateTex, metalness: 0.6, roughness: 0.35 })); plateM.rotation.y = Math.PI / 2; plateM.position.set(0.1, 1.1, 0); boardG.add(plateM);
  const cards: THREE.Mesh[] = [];
  const CARD_LINES = [['Re-thread queue toasts', 'through the new SSE'], ['Rotate Stripe prod key', 're-sign webhooks'], ['Ghost shipment row', 'in completions'], ['Vault rotation', 'panel copy'], ['Mobile: approve from', 'lock screen'], ['Apollo: immediate', 'review decisions'], ['Memtrace parent mode', 'for 37 repos'], ['Usage meter for', 'Claude Fable'], ['Alpha invite', 'pipeline'], ['Landing: office', 'hero (this one)'], ['Sandbox promote /', 'discard'], ['Changelog links', 'to commits'], ['Retry fence', 'is terminal'], ['Push gate cites', 'prompt tag'], ['Night-shift state', 'for the room'], ['Live stats on', 'the job board']];
  for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
    const i = r * 4 + c;
    const card = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.4, 0.64), std({ map: cardTex(CARD_LINES[i], 2596 + i * 7), roughness: 0.8 }));
    card.position.set(0.1, 0.72 - r * 0.5, -1.25 + c * 0.83); card.rotation.x = (rnd(i + 1)() - 0.5) * 0.08; card.rotation.z = (rnd(i + 7)() - 0.5) * 0.04; card.castShadow = true;
    const pin = new THREE.Mesh(new THREE.SphereGeometry(0.025, 8, 8), std({ color: C.badges[i % 6] })); pin.position.set(0.12, 0.72 - r * 0.5 + 0.17, -1.25 + c * 0.83);
    if (i === 9) { card.rotation.x = 0.16; card.position.x = 0.14; card.position.y -= 0.05; }
    boardG.add(card, pin); cards.push(card);
  }
  const boardLamp = new THREE.PointLight(0xFFC98A, 3.5, 4.5, 2); boardLamp.position.set(-W / 2 + 1.2, 2.9, -1.2); scene.add(boardLamp);
  boardG.position.set(-W / 2 + 0.05, 1.85, -1.2); scene.add(boardG);

  // ── 01/02 the employees at their desks ────────────────────────────────
  const terminals: Terminal[] = []; const screenMats: THREE.MeshStandardMaterial[] = []; const posterMats: Record<number, [THREE.MeshStandardMaterial, THREE.Texture]> = {}; let stillsOnly = false; /* screens always play; stills() is the snapshot harness */ const lampLights: THREE.PointLight[] = []; const lampBulbs: THREE.MeshStandardMaterial[] = [];
  const monitors: THREE.Group[] = []; const badgeMats: THREE.MeshStandardMaterial[] = [];
  const DESK_X = [-6.2, -3.6, -1.0, 1.6, 4.2];
  const inkMat = std({ color: 0x2A2117 }); const brassMat = std({ color: C.brass, metalness: 0.7, roughness: 0.3 });
  DESK_X.forEach((x, i) => {
    const g = new THREE.Group();
    const deskBody = sw(new THREE.Group(), 'desk');
    deskBody.add(box(2.1, 0.07, 1.05, oakMat, 0, 0.78, 0, 0.015));
    deskBody.add(box(0.5, 0.74, 0.95, walnut, -0.72, 0.37, 0, 0.01));
    for (let d = 0; d < 3; d++) deskBody.add(box(0.36, 0.02, 0.02, brassMat, -0.72, 0.16 + d * 0.22, 0.48));
    deskBody.add(box(0.05, 0.74, 0.05, inkMat, 0.95, 0.37, 0.45)); deskBody.add(box(0.05, 0.74, 0.05, inkMat, 0.95, 0.37, -0.45));
    g.add(deskBody);
    const mon = new THREE.Group();
    mon.add(box(0.44, 0.03, 0.26, std({ color: 0x2A2117, roughness: 0.4 }), 0, 0.83, -0.22));
    mon.add(box(0.05, 0.3, 0.04, inkMat, 0, 0.98, -0.28));
    mon.add(box(1.08, 0.66, 0.05, std({ color: 0x1B1A1F, roughness: 0.35 }), 0, 1.44, -0.3, 0.01));
    const term = new Terminal(VENDORS[i % VENDORS.length], SCRIPTS[VENDORS[i % VENDORS.length]]);
    const screenMat = new THREE.MeshStandardMaterial({ map: term.tex, emissive: 0xFFFFFF, emissiveMap: term.tex, emissiveIntensity: 1.15, roughness: 0.9, color: 0x000000 });
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.0, 0.6), screenMat); screenMats.push(screenMat);
    if (SCREEN_SHOTS[i]) { const [src, gl, tint] = SCREEN_SHOTS[i]; const t = shotTex(src); screenMat.map = t; screenMat.emissiveMap = t; screenMat.emissiveIntensity = gl; screenMat.color.setHex(tint); screenMat.needsUpdate = true; }
    if (SCREEN_POSTERS[i]) { const t = shotTex(SCREEN_POSTERS[i]); screenMat.map = t; screenMat.emissiveMap = t; const [gl, tint] = SCREEN_GLOW[i] ?? [0.5, 0x000000]; screenMat.emissiveIntensity = gl; screenMat.color.setHex(tint); screenMat.needsUpdate = true; posterMats[i] = [screenMat, t]; }
    if (SCREEN_CLIPS[i] && !stillsOnly) videos.push(videoTex(SCREEN_CLIPS[i], (t) => { if (stillsOnly) return; screenMat.map = t; screenMat.emissiveMap = t; const [gl, tint] = SCREEN_GLOW[i] ?? [0.5, 0x000000]; screenMat.emissiveIntensity = gl; screenMat.color.setHex(tint); screenMat.needsUpdate = true; }, i * 4));
    screen.position.set(0, 1.44, -0.27); mon.add(screen);
    const badgeM = std({ color: C.badges[i % 6], emissive: C.badges[i % 6], emissiveIntensity: 0, roughness: 0.5 }); badgeMats.push(badgeM);
    // a nameplate on the desk says who sits here; its stripe is the badge that glows while the agent works
    const plateTex = tex(256, 64, (g2, w, h) => { g2.fillStyle = '#1B1A1F'; g2.fillRect(0, 0, w, h); g2.fillStyle = '#F5F0E8'; g2.font = 'bold 30px ui-monospace, Menlo, monospace'; g2.textBaseline = 'middle'; g2.fillText(VENDORS[i % VENDORS.length], 18, h / 2 + 2); });
    const plate = new THREE.Group(); plate.add(box(0.24, 0.055, 0.07, std({ color: 0x1B1A1F, roughness: 0.5, metalness: 0.2 }), 0, 0.028, 0, 0.006));
    const face = new THREE.Mesh(new THREE.PlaneGeometry(0.22, 0.045), std({ map: plateTex, roughness: 0.6 })); face.position.set(0, 0.03, 0.036); face.rotation.x = -0.12; plate.add(face);
    plate.add(box(0.22, 0.008, 0.004, badgeM, 0, 0.059, 0.035));
    plate.position.set(0.74 + ((i % 3) - 1) * 0.05, 0.788, 0.06 + (i % 2) * 0.1); plate.rotation.y = -0.3 + (i % 2 ? 0.18 : -0.08); g.add(plate);
    mon.position.x = 0.15; g.add(mon); monitors.push(mon); terminals.push(term);
    const lamp = new THREE.Group();
    const lampMetal = std({ color: 0x2A2117, roughness: 0.4, metalness: 0.6 });
    lamp.add(new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.025, 20), lampMetal));
    const lower = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.42, 8), lampMetal); lower.position.set(0.04, 0.21, 0); lower.rotation.z = -0.2; lamp.add(lower);
    const elbow = new THREE.Mesh(new THREE.SphereGeometry(0.024, 10, 8), lampMetal); elbow.position.set(0.082, 0.41, 0); lamp.add(elbow);
    const upper = new THREE.Mesh(new THREE.CylinderGeometry(0.011, 0.011, 0.36, 8), lampMetal); upper.position.set(0.22, 0.5, 0); upper.rotation.z = -1.15; lamp.add(upper);
    const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.12, 0.15, 24, 1, true), new THREE.MeshStandardMaterial({ color: 0x8A4A28, side: THREE.DoubleSide, roughness: 0.5, metalness: 0.3 })); shade.position.set(0.36, 0.5, 0); shade.rotation.z = 0.75; lamp.add(shade);
    const bulbM = std({ color: 0xFFE9BF, emissive: 0xFFD08A, emissiveIntensity: 0 }); const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.03, 10, 8), bulbM); bulb.position.set(0.38, 0.46, 0); lamp.add(bulb); lampBulbs.push(bulbM);
    const pl = new THREE.PointLight(0xFFC98A, 0, 3.2, 2); pl.position.set(0.4, 0.42, 0); lamp.add(pl); lampLights.push(pl);
    lamp.position.set(0.82, 0.815, -0.25); g.add(sw(lamp, 'lamp'));
    g.add(sw(box(0.66, 0.025, 0.22, std({ color: 0xEDE5D2, roughness: 0.6 }), 0.1, 0.83, 0.2, 0.008), 'keyboard'));
    const mug = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.05, 0.11, 16), std({ color: C.badges[(i + 2) % 6] })); mug.position.set(-0.75, 0.87, 0.4); mug.castShadow = true; g.add(sw(mug, 'mug'));
    g.add(sw(box(0.28, 0.01, 0.36, std({ color: 0xFFFCF4 }), -0.5, 0.82, -0.15), 'paper'));
    const chair = new THREE.Group();
    const leather = std({ color: 0x3B2D24, roughness: 0.55, metalness: 0.02 }); const chrome = std({ color: 0x9A948A, roughness: 0.3, metalness: 0.85 });
    const seat = box(0.54, 0.09, 0.52, leather, 0, 0.5, 0, 0.04); chair.add(seat);
    const back = box(0.5, 0.58, 0.09, leather, 0, 0.86, -0.25, 0.04); back.rotation.x = 0.12; chair.add(back);
    const lumbar = box(0.44, 0.16, 0.05, std({ color: 0x2A2117, roughness: 0.7 }), 0, 0.68, -0.27, 0.02); lumbar.rotation.x = 0.12; chair.add(lumbar);
    [-0.29, 0.29].forEach((ax) => { const arm = box(0.05, 0.03, 0.34, std({ color: 0x2A2117, roughness: 0.6 }), ax, 0.72, -0.02, 0.01); chair.add(arm); const post = box(0.04, 0.2, 0.04, inkMat, ax, 0.6, 0.05); chair.add(post); });
    const lift = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.035, 0.36, 10), chrome); lift.position.y = 0.28; chair.add(lift);
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.06, 0.05, 12), inkMat); hub.position.y = 0.09; chair.add(hub);
    for (let k = 0; k < 5; k++) { const leg = box(0.05, 0.035, 0.32, inkMat, 0, 0.07, 0.16, 0.01); leg.rotation.y = (k / 5) * Math.PI * 2; chair.add(leg); const wheel = new THREE.Mesh(new THREE.SphereGeometry(0.03, 8, 8), inkMat); wheel.position.set(Math.sin((k / 5) * Math.PI * 2) * 0.3, 0.03, Math.cos((k / 5) * Math.PI * 2) * 0.3); chair.add(wheel); }
    chair.position.set(0.15, 0, 0.95); chair.rotation.y = (i % 2 ? -1 : 1) * 0.3; g.add(sw(chair, 'chair'));
    g.position.set(x, 0, -1.6); scene.add(g);
  });

  // coat rack of vendor tags by the door
  const rack = new THREE.Group();
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 1.9, 10), walnut); pole.position.y = 0.95; rack.add(pole);
  rack.add(new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.28, 0.04, 20), walnut));
  C.badges.forEach((col, i) => { const a = (i / 6) * Math.PI * 2; const hook = box(0.22, 0.02, 0.02, brassMat, Math.cos(a) * 0.11, 1.72, Math.sin(a) * 0.11); hook.rotation.y = -a; rack.add(hook);
    const tag = box(0.14, 0.2, 0.02, std({ color: col }), Math.cos(a) * 0.22, 1.6 - (i % 2) * 0.1, Math.sin(a) * 0.22, 0.01); tag.rotation.y = -a + Math.PI / 2; rack.add(tag); });
  // (the coat rack used to stand here; the lounge took the wall)

  // ── 01 the lounge: a couch in front of a TV on the left wall, where you talk to Apollo ───
  const lounge = new THREE.Group();
  const fabric = std({ color: 0x4A4640, roughness: 0.95 }); const fabricDark = std({ color: 0x3A3631, roughness: 0.95 });
  const couch = new THREE.Group();
  couch.add(box(0.9, 0.16, 2.0, walnut, 0, 0.16, 0, 0.02));                                    // base
  couch.add(box(0.86, 0.2, 1.9, fabric, 0.02, 0.34, 0, 0.06));                                   // seat
  [-0.62, 0, 0.62].forEach((z) => { couch.add(box(0.8, 0.14, 0.6, fabric, 0.02, 0.5, z, 0.06)); couch.add(box(0.16, 0.5, 0.6, fabricDark, 0.42, 0.72, z, 0.06)); }); // cushions and back
  couch.add(box(0.9, 0.3, 0.12, fabricDark, 0, 0.58, -1.0, 0.04)); couch.add(box(0.9, 0.3, 0.12, fabricDark, 0, 0.58, 1.0, 0.04)); // arms
  [[-0.38, -0.9], [0.38, -0.9], [-0.38, 0.9], [0.38, 0.9]].forEach(([x, z]) => couch.add(box(0.06, 0.1, 0.06, walnut, x, 0.05, z)));
  couch.position.set(-7.3, 0, 6.0); lounge.add(couch);                                          // back to the room, facing the wall
  // the TV: a big dark panel like the git board, on a slim mount
  const tvFrame = box(0.06, 1.0, 1.72, std({ color: 0x141416, roughness: 0.4, metalness: 0.3 }), 0, 0, 0, 0.01);
  const tvC = document.createElement('canvas'); tvC.width = 1024; tvC.height = 576; const tvG = tvC.getContext('2d')!;
  const tvTex = new THREE.CanvasTexture(tvC); tvTex.colorSpace = THREE.SRGBColorSpace; tvTex.anisotropy = textureAnisotropy(8);
  const rr = (g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, col: string) => { g.fillStyle = col; g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); g.fill(); };
  const drawApollo = (queued: boolean) => {
    const g = tvG, w = tvC.width, h = tvC.height;
    g.fillStyle = '#1B1A18'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#26241F'; g.fillRect(0, 0, w, 64); g.fillStyle = '#F2B26B'; g.font = 'bold 26px ui-sans-serif, system-ui'; g.fillText('Apollo', 34, 42); g.fillStyle = '#8A8378'; g.font = '20px ui-sans-serif, system-ui'; g.fillText('Orbit · every project, every tool', 130, 42);
    rr(g, 430, 96, 560, 66, 18, '#3B3630'); g.fillStyle = '#F5F0E8'; g.font = '24px ui-sans-serif, system-ui'; g.fillText('the login page flashes white on reload', 456, 138);
    rr(g, 34, 190, 700, 62, 18, '#26241F'); g.fillStyle = '#F5F0E8'; g.fillText('Got it. That is the theme paint racing hydration. Drafting it:', 58, 230);
    rr(g, 34, 272, 700, 236, 14, '#F5F0E8');
    g.fillStyle = '#A65A2C'; g.fillRect(34, 272, 700, 40); g.fillStyle = '#FBF6EA'; g.font = 'bold 20px ui-monospace, monospace'; g.fillText('[Orbit] Prompt #7191 · Stop the login flash on reload', 52, 300);
    g.fillStyle = '#2A2117'; g.font = '19px ui-monospace, monospace';
    ['complexity: low', '', '## Task', 'Set the theme class before first paint; read it from', 'localStorage in a blocking inline script in <head>.', '', '## Verification', 'Reload /login 10x on a dark profile: no white frame.'].forEach((l, i) => g.fillText(l, 52, 340 + i * 21));
    rr(g, 770, 440, 200, 56, 28, queued ? '#3A8758' : '#F2B26B');
    g.fillStyle = queued ? '#FBF6EA' : '#2A2117'; g.font = 'bold 22px ui-sans-serif, system-ui'; g.fillText(queued ? 'Queued · #7191' : 'Queue it', queued ? 800 : 826, 476);
    tvTex.needsUpdate = true;
  };
  drawApollo(false);
  const tvMat = std({ map: tvTex, emissive: 0xFFFFFF, emissiveMap: tvTex, emissiveIntensity: 0.62, color: 0x000000, roughness: 0.9 });
  const tv = new THREE.Group(); tv.add(tvFrame); const tvScreen = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.9), tvMat); tvScreen.rotation.y = Math.PI / 2; tvScreen.position.x = 0.035; tv.add(tvScreen);
  tv.add(box(0.06, 0.3, 0.3, std({ color: 0x1B1A1F }), -0.05, 0, 0)); tv.position.set(-W / 2 + 0.06, 1.62, 6.0); lounge.add(tv);
  const tvLight = new THREE.PointLight(0xC9D6FF, 2.6, 4.5, 2); tvLight.position.set(-W / 2 + 0.9, 1.7, 6.0); lounge.add(tvLight);
  // side table with the printer the work orders come out of
  const sideTable = new THREE.Group(); sideTable.add(box(0.5, 0.04, 0.5, walnut, 0, 0.8, 0, 0.01)); [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]].forEach(([x, z]) => sideTable.add(box(0.04, 0.8, 0.04, walnut, x, 0.4, z))); // tall enough to clear the couch arm
  const printerLight = new THREE.PointLight(0xFFD9A8, 0.4, 2.4, 2); printerLight.position.set(0.15, 1.9, 0.25); sideTable.add(printerLight);
  const printer = new THREE.Group(); const pBody = std({ color: 0xD9D4CA, roughness: 0.6 }), pDark = std({ color: 0x2A2A2E, roughness: 0.5 }), paper = std({ color: 0xF7F3EA, roughness: 0.9 });
  printer.add(box(0.4, 0.13, 0.32, pBody, 0, 0.065, 0, 0.02));                                   // body
  printer.add(box(0.34, 0.02, 0.2, std({ color: 0x6E6A63, roughness: 0.5 }), 0.0, 0.14, -0.02, 0.01));        // lid
  const tray = box(0.28, 0.01, 0.1, pDark, 0.0, 0.17, -0.15); tray.rotation.x = -0.55; printer.add(tray);         // short angled feed tray at the back
  const stack = box(0.22, 0.014, 0.09, paper, 0.0, 0.178, -0.148); stack.rotation.x = -0.55; printer.add(stack);  // a few sheets in it
  printer.add(box(0.3, 0.02, 0.02, pDark, 0, 0.11, 0.155));                                       // front slot
  printer.add(box(0.26, 0.004, 0.14, paper, 0.0, 0.11, 0.23));                                    // a sheet coming out
  printer.add(box(0.06, 0.012, 0.06, pDark, 0.14, 0.135, 0.11, 0.004));                            // control pad
  const printerLed = new THREE.Mesh(new THREE.SphereGeometry(0.008, 8, 8), std({ color: C.green, emissive: C.green, emissiveIntensity: 1.2 })); printerLed.position.set(0.17, 0.145, 0.13); printer.add(printerLed);
  printer.position.y = 0.82; sideTable.add(printer); sideTable.position.set(-7.3, 0, 4.85); lounge.add(sideTable);
  const loungeLamp = new THREE.PointLight(0xFFC98A, 5.5, 5.5, 2); loungeLamp.position.set(-6.8, 2.75, 5.7); lounge.add(loungeLamp);
  const loungePendant = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.14, 24, 1, true), std({ color: 0x2A2117, roughness: 0.6, side: THREE.DoubleSide })); loungePendant.position.set(-6.8, 2.78, 5.7); lounge.add(loungePendant);
  const loungeCord = new THREE.Mesh(new THREE.CylinderGeometry(0.006, 0.006, H - 2.85, 6), std({ color: 0x1B1A1F })); loungeCord.position.set(-6.8, 2.85 + (H - 2.85) / 2, 5.7); lounge.add(loungeCord);
  lounge.position.z = -2.8; scene.add(lounge); // the whole lounge sits just past the board, not out in the extension
  // the work order prints and flies up to the board; the TV flips to Queued as it leaves
  type Print = { card: THREE.Mesh; from: THREE.Vector3; to: THREE.Vector3; slot: THREE.Vector3; t: number; num: number; title: string };
  const prints: Print[] = []; let printed = false; let printAt = -1; let ordersPrinted = 0;
  // A printed order that has reached the board is a board card now: it can be
  // claimed to a desk, and clicking it must stop sending you back to the printer.
  function onBoard(p: Print) {
    const q = pick.find((e) => e.root === p.card);
    if (q) { q.hint = 'click to claim it for a desk'; q.act = () => claimCard(p.card, p.num, p.title); }
  }
  const printOrder = () => {
    const num = 7191 + ordersPrinted; const lines = ordersPrinted === 0 ? ['Stop the login flash', 'on reload'] : ['Follow-up from Apollo', '#' + num];
    const card = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.4, 0.64), std({ map: cardTex(lines, num), roughness: 0.8 })); card.castShadow = true;
    const from = new THREE.Vector3(); printer.getWorldPosition(from); from.z += 0.3; from.y += 0.12;
    card.position.copy(from); card.rotation.set(Math.PI / 2, 0, Math.PI / 2); card.scale.setScalar(0.5); scene.add(card); // flat, as it leaves the slot
    const slot = new THREE.Vector3(0.16, 0.5 - Math.min(ordersPrinted, 3) * 0.18, -0.44 + (ordersPrinted % 2) * 0.9); const to = boardG.localToWorld(slot.clone());
    pick.push({ root: card, label: 'Work order #' + num, hint: 'fresh off the printer', act: () => enterFocus('apollo') });
    prints.push({ card, from, to, slot, t: 0, num, title: lines.join(' ') }); ordersPrinted++; drawApollo(true);
    if (reducedMotion) { const p = prints.pop()!; boardG.attach(p.card); p.card.position.copy(p.slot); p.card.rotation.set(0, 0, 0.1); p.card.scale.setScalar(1); onBoard(p); stats.queued++; applyStats(); }
  };

  // ── 05 the inspection bench (back right) ──────────────────────────────
  const bench = new THREE.Group();
  bench.add(box(2.4, 0.08, 0.9, oakMat, 0, 0.92, 0, 0.015)); bench.add(box(2.2, 0.84, 0.7, walnut, 0, 0.46, 0, 0.01));
  const diffTerm = new Terminal('inspector', ['$ git diff --stat HEAD~1', ' landing/src/components/OfficeHero.astro | 236 +', ' landing/src/lib/office-scene.ts         | 341 +', '$ orbit verify #7066', '  commit 86002058e cites prompt tag', '  diff matches report · no self-report used', '✓ verdict: SHIPPED'], '#C9D3CC');
  terminals.push(diffTerm);
  bench.add(box(2.8, 1.66, 0.06, std({ color: 0x1B1A1F, roughness: 0.35 }), 0, 2.05, -0.62, 0.01));
  const diffScreen = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 1.534), shotMat('/images/screens/git.webp', 0.62)); diffScreen.position.set(0, 2.05, -0.585); bench.add(diffScreen);

  const stamp = new THREE.Group();
  const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.16, 12), walnut); handle.position.y = 0.16; stamp.add(handle);
  const knob = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 10), brassMat); knob.position.y = 0.26; stamp.add(knob);
  stamp.add(box(0.22, 0.06, 0.16, std({ color: C.red, roughness: 0.6 }), 0, 0.03, 0, 0.01));
  stamp.position.set(0.7, 0.96, 0.1); bench.add(stamp);
  bench.add(box(0.28, 0.01, 0.38, std({ color: 0xFFFCF4 }), 0.72, 0.965, 0.12));
  for (let k = 0; k < 6; k++) bench.add(box(0.3, 0.012, 0.4, std({ color: k % 2 ? 0xF3ECDD : 0xFFFCF4 }), -1.0 + (k % 3) * 0.01, 0.97 + k * 0.012, 0.15));
  const pen = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.12, 12), std({ color: 0x2A2117 })); pen.position.set(0.35, 1.02, 0.25); bench.add(pen);
  const markMat = std({ color: C.red, transparent: true, opacity: 0 });
  const approvedMark = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.1), markMat); approvedMark.rotation.x = -Math.PI / 2; approvedMark.position.set(0.72, 0.975, 0.12); bench.add(approvedMark);
  bench.position.set(6.4, 0, -D / 2 + 0.75); scene.add(bench);

  // ── 04 the work order: a turnstile at the door with a status stack ───
  const gate = new THREE.Group(); gate.rotation.y = -Math.PI / 2; // the passage runs toward the door
  const steel = std({ color: 0x8F887A, metalness: 0.8, roughness: 0.38 });
  // housing, beside the passage, with a pocket cut into its lane side so the tripod can turn inside it
  gate.add(box(0.5, 0.42, 1.1, walnut, 0.55, 0.21, -0.3, 0.02));          // base, full width
  gate.add(box(0.25, 0.58, 1.1, walnut, 0.675, 0.71, -0.3, 0.02));        // upper back, behind the pocket
  gate.add(box(0.25, 0.58, 0.15, walnut, 0.425, 0.71, 0.175, 0.02));      // upper front end
  gate.add(box(0.25, 0.58, 0.15, walnut, 0.425, 0.71, -0.775, 0.02));     // upper rear end
  { // pocket lining: five thin brushed-metal plates, hollow inside. x 0.30..0.55, y 0.42..1.0, z -0.7..0.1
    const lining = std({ color: 0x5A5650, roughness: 0.6, metalness: 0.3 });
    gate.add(box(0.02, 0.58, 0.8, lining, 0.545, 0.71, -0.3));   // back wall
    gate.add(box(0.26, 0.02, 0.8, lining, 0.425, 0.99, -0.3));   // ceiling
    gate.add(box(0.26, 0.02, 0.8, lining, 0.425, 0.43, -0.3));   // floor
    gate.add(box(0.26, 0.58, 0.02, lining, 0.425, 0.71, 0.09));  // front end
    gate.add(box(0.26, 0.58, 0.02, lining, 0.425, 0.71, -0.69)); // rear end
  }
  const pocketLight = new THREE.PointLight(0xFFD9A8, 0.35, 1.2, 2); pocketLight.position.set(0.36, 0.95, -0.3); gate.add(pocketLight); // a little light in the recess so the depth reads
  gate.add(box(0.46, 0.04, 1.06, brassMat, 0.55, 1.02, -0.3, 0.01));
  gate.add(box(0.06, 0.02, 0.2, std({ color: 0x1B1A1F }), 0.55, 1.04, 0.12));             // card slot
  // a fat dark collar comes out of the housing face; the hub sits on its end, and the arms fan off the hub
  const bossPlate = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.03, 24), std({ color: 0x1B1A1F, roughness: 0.5, metalness: 0.3 })); bossPlate.rotation.z = Math.PI / 2; bossPlate.position.set(0.54, 0.74, -0.3); gate.add(bossPlate);
  const axle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.54, 14), steel); axle.rotation.z = Math.PI / 2; axle.position.set(0.28, 0.74, -0.3); axle.castShadow = true; gate.add(axle);
  const drum = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.13, 0.09, 28), std({ color: 0x2A2A2E, metalness: 0.7, roughness: 0.35 })); drum.rotation.x = Math.PI / 2 - 0.85; drum.position.set(0.02, 0.74, -0.3); drum.castShadow = true; gate.add(drum); // the hub disc, wider than anything behind it
  const arms = new THREE.Group();
  for (let k = 0; k < 3; k++) { const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.02, 0.36, 12), steel); arm.position.y = 0.13 + 0.18; /* rim to tip: 0.13..0.49 from the hub, short of the pocket's back wall at every angle */ arm.castShadow = true; const pivot = new THREE.Group(); pivot.add(arm); pivot.rotation.z = Math.PI / 2 + (k * Math.PI * 2) / 3; arms.add(pivot); } // one arm across the path, the others swung away
  let spinLeft = 0; const pushTurnstile = () => { spinLeft += (Math.PI * 2) / 3; };
  const armsTilt = new THREE.Group(); armsTilt.position.set(0.02, 0.74, -0.3); armsTilt.rotation.x = -0.85; armsTilt.add(arms); gate.add(armsTilt);
  // the lane: a slimmer pedestal on the far side, so the bar has somewhere to land
  gate.add(box(0.22, 1.0, 1.1, walnut, -0.55, 0.5, -0.3, 0.02)); gate.add(box(0.2, 0.04, 1.06, brassMat, -0.55, 1.02, -0.3, 0.01));
  const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.5, 10), steel); rail.rotation.z = Math.PI / 2; rail.position.set(-0.55, 0.86, -0.3); rail.visible = false; rail.castShadow = true; gate.add(rail);
  
  gate.add(box(0.05, 0.9, 0.05, walnut, 0.55, 1.5, -0.75));
  gate.add(box(0.16, 0.5, 0.16, std({ color: 0x1B1A1F, roughness: 0.5 }), 0.55, 2.1, -0.75, 0.02));
  const mkLamp = (y: number, col: number, on: number) => { const m = std({ color: col, emissive: col, emissiveIntensity: on }); const l = new THREE.Mesh(new THREE.SphereGeometry(0.055, 14, 12), m); l.position.set(0.55, y, -0.66); gate.add(l); return m; };
  const lampRed = mkLamp(2.25, C.red, 0.12), lampAmber = mkLamp(2.1, C.amber, 0.12), lampMat = mkLamp(1.95, C.green, 1.6);
  // the reader on the housing: the work order and what was checked against it
  const orderC = document.createElement('canvas'); orderC.width = 512; orderC.height = 320; const orderG = orderC.getContext('2d')!;
  const orderTex = new THREE.CanvasTexture(orderC); orderTex.colorSpace = THREE.SRGBColorSpace; orderTex.anisotropy = textureAnisotropy(8);
  const drawOrder = (phase: -1 | 0 | 1 | 2) => {
    const g = orderG, w = orderC.width, h = orderC.height;
    g.fillStyle = '#F5F0E8'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#A65A2C'; g.fillRect(0, 0, w, 40);
    g.fillStyle = '#FBF6EA'; g.font = 'bold 20px ui-monospace, monospace'; g.fillText('WORK ORDER  #7066', 18, 27);
    g.fillStyle = '#2A2117'; g.font = 'bold 22px ui-sans-serif, system-ui'; g.fillText('Office hero on orbitdev.app', 18, 74);
    g.fillStyle = '#8A7A66'; g.font = 'bold 15px ui-monospace, monospace'; g.fillText('GIT SAYS', 18, 108);
    g.fillStyle = '#2A2117'; g.font = 'bold 34px ui-sans-serif, system-ui'; g.fillText('4 files · +212 −38 · 48/48 tests', 18, 146);
    g.font = '16px ui-monospace, monospace';
    const rows = [['branch', 'landing/office-hero'], ['commit', 'a8a2edf · on the branch'], ['self-report', 'ignored']];
    rows.forEach(([k, v], i) => { g.fillStyle = '#8A7A66'; g.fillText(k.toUpperCase(), 18, 186 + i * 27); g.fillStyle = '#2A2117'; g.fillText(v, 150, 186 + i * 27); });
    const label = phase === 2 ? 'CLEARED' : phase === 1 ? 'INSPECTING' : phase === 0 ? 'HELD' : 'PENDING';
    const col = phase === 2 ? '#3A8758' : phase === 1 ? '#C98A2E' : '#B4432F';
    g.fillStyle = col; g.fillRect(18, 272, 476, 34); g.fillStyle = '#FBF6EA'; g.font = 'bold 20px ui-monospace, monospace'; g.fillText(label + (phase === 2 ? '  ·  verified against git' : phase === -1 ? '  ·  waiting for inspection' : ''), 30, 296);
    orderTex.needsUpdate = true;
  };
  drawOrder(2);
  const reader = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.2625), std({ map: orderTex, emissive: 0xFFFFFF, emissiveMap: orderTex, emissiveIntensity: 0.55, color: 0x000000, roughness: 0.9 }));
  reader.position.set(0.55, 1.19, -0.05); reader.rotation.x = -0.55; gate.add(reader);
  gate.add(box(0.46, 0.03, 0.3, std({ color: 0x1B1A1F, roughness: 0.5 }), 0.55, 1.06, -0.07, 0.005));
  const gLight = new THREE.PointLight(0x7FE0A8, 3.2, 4.5, 2); gLight.position.set(0.55, 2.35, -1.1); gate.add(gLight);
  gate.position.set(7.6, 0, -1.25); scene.add(gate); // at the door, which now sits mid-wall

  /* 06 the record: the ledger sits on the right wall forward of the door, so
     what clears the door is written up beside it. The sheet spans z 0.55..3.25
     and the opening ends at 0.25: nothing may overhang the empty doorway. */
  const ledger = new THREE.Group();
  ledger.add(box(0.1, 2.3, 2.4, walnut, 0, 0, 0, 0.02));
  const ledgerMat = shotMat('/images/screens/completions.webp', 0.58);
  // the ledger shot is pre-cropped to the sheet's aspect, so no UV crop here
  const sheet = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 1.52), ledgerMat); sheet.rotation.y = -Math.PI / 2; sheet.position.x = -0.06; ledger.add(sheet);
  const ledgerLamp = new THREE.PointLight(0xFFC98A, 3.0, 4.0, 2); ledgerLamp.position.set(W / 2 - 1.2, 2.9, 1.9); scene.add(ledgerLamp);
  ledger.position.set(W / 2 - 0.06, 2.05, 1.9); scene.add(ledger);
  /* Filing cabinets under the ledger. Shallow (0.42) and low (1.05) so they hug
     the wall and leave clear air under the screen, and dark rather than oak so
     they sit back instead of competing with it. The handles used to sit at local
     x -0.31 against a front face at -0.30: exactly coplanar, which z-fought and
     read as jagged edges. They now overlap the face instead of touching it. */
  const fileMat = std({ color: 0x4A3B2F, roughness: 0.82 });
  for (let k = 0; k < 2; k++) {
    const cabinet = box(0.42, 1.05, 0.9, fileMat, W / 2 - 0.23, 0.525, 1.45 + k * 0.95, 0.01);
    for (let d = 0; d < 3; d++) cabinet.add(box(0.02, 0.03, 0.4, brassMat, -0.215, 0.30 - d * 0.32, 0));
    scene.add(cabinet);
  }

  // ── the lobby sign: matte letters on a dark plate with a soft halo behind,
  // the kind of sign a real reception wall has, not a bar
  const signTex = tex(1024, 320, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.font = '700 150px ui-sans-serif, system-ui'; g.fillStyle = '#F3E6CF'; g.fillText('orbit', 60, 210);
    g.fillStyle = '#F2B26B'; g.beginPath(); g.arc(520, 196, 18, 0, 7); g.fill();
    g.font = '500 30px ui-monospace, monospace'; g.fillStyle = '#B9A88F'; g.fillText('the office your agents go to work at', 62, 262);
  });
  const signPlate = box(0.06, 0.82, 2.1, std({ color: 0x24201C, roughness: 0.6, metalness: 0.2 }), 0, 0, 0, 0.02);
  const signFace = new THREE.Mesh(new THREE.PlaneGeometry(1.94, 0.61), std({ map: signTex, transparent: true, emissive: 0xFFFFFF, emissiveMap: signTex, emissiveIntensity: 0.35, roughness: 0.8 }));
  signFace.rotation.y = -Math.PI / 2; signFace.position.x = -0.04;
  const lobbySign = new THREE.Group(); lobbySign.add(signPlate, signFace); lobbySign.position.set(W / 2 - 0.05, 2.45, -3.35); scene.add(lobbySign);
  const signHalo = new THREE.PointLight(0xFFD9A8, 2.2, 3.2, 2); signHalo.position.set(W / 2 - 0.35, 2.45, -3.35); scene.add(signHalo);

  // ── the brand mark: Orbit's own icon as a framed sign over the desks ──
  const rocket = new THREE.Group();
  const brandTex = new THREE.TextureLoader().load('/assets/orbit-icon-512.png'); brandTex.colorSpace = THREE.SRGBColorSpace; brandTex.anisotropy = textureAnisotropy(8);
  rocket.add(box(1.36, 1.36, 0.05, walnut, 0, 0, 0, 0.015));
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.2, 1.2), std({ map: brandTex, alphaTest: 0.5, roughness: 0.75 })); sign.position.z = 0.03; rocket.add(sign);
  rocket.position.set(-1.2, 2.2, -D / 2 + 0.03); scene.add(rocket);

  DESK_X.forEach((x) => ao(x + 0.1, -1.4, 3.2, 2.4)); ao(6.4, -3.6, 3.4, 1.8); ao(-0.4, 1.6, 2.4, 1.6); ao(-3.2, 5.6, 1.4, 1.4); ao(-6.9, -4.0, 3.0, 1.2); ao(-8.2, -3.6, 1.4, 1.4); ao(-8.2, 3.7, 1.4, 1.4); ao(7.0, 2.0, 2.4, 2.6);

  // ── scanned props (Poly Haven, CC0). Loaded after first paint; each hides the primitive it replaces.
  const hideSwapped = (tag: string) => scene.traverse((o) => { if (o.userData.swap === tag) o.traverse((m) => { if ((m as THREE.Mesh).isMesh) m.visible = false; }); });
  const prep = (root: THREE.Object3D) => { root.traverse((m) => { const mesh = m as THREE.Mesh; if (mesh.isMesh) { mesh.castShadow = true; mesh.receiveShadow = true; const mat = mesh.material as THREE.MeshStandardMaterial; if (mat && mat.map) { mat.map.anisotropy = textureAnisotropy(8); } } }); return root; };
  const loader = new GLTFLoader(); loader.setMeshoptDecoder(MeshoptDecoder);
  /* A loaded prop used to compile its shaders and upload its textures on the first
     frame it appeared in, which showed up as four 550-800ms hitches after the models
     landed. compileAsync uses KHR_parallel_shader_compile where the GPU offers it, so
     the work happens off the main thread before the prop is placed; each prop's
     textures then upload in their own task instead of all inside one frame. */
  const TEX_KEYS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const;
  const warm = <T extends THREE.Object3D>(o: T): Promise<T> => renderer.compileAsync(o, camera, scene).then(() => {
    o.traverse((m) => { const mat = (m as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined; if (!mat) return; for (const k of TEX_KEYS) { const t = mat[k]; if (t) renderer.initTexture(t); } });
    return o;
  }, () => o);
  const model = (id: string) => loader.loadAsync(`/models/${id}/${id}.gltf`).then((g) => prep(g.scene)).then(warm);
  type Fit = { h?: number; w?: number; yaw?: number; pitch?: number };
  const generated = (id: string, fit: Fit) => loader.loadAsync(`/models/${id}/${id}.glb`).then((g) => {
    const root = prep(g.scene); root.rotation.set(fit.pitch ?? 0, fit.yaw ?? 0, 0); root.updateMatrixWorld(true);
    const b = new THREE.Box3().setFromObject(root); const size = b.getSize(new THREE.Vector3()); const sc = fit.w ? fit.w / size.x : (fit.h ?? 1) / size.y;
    const wrap = new THREE.Group(); wrap.add(root); root.scale.setScalar(sc); root.updateMatrixWorld(true);
    const b2 = new THREE.Box3().setFromObject(root); const c = b2.getCenter(new THREE.Vector3()); root.position.set(-c.x, -b2.min.y, -c.z);
    return wrap;
  }).then(warm);
  // a file that bundles variants side by side: keep one and sit it on the origin
  const pickChild = (root: THREE.Object3D, index: number) => { const kids = root.children.filter((c) => (c as THREE.Mesh).isMesh || c.children.length); const k = kids[Math.min(index, kids.length - 1)]; const wrap = new THREE.Group(); wrap.add(k); const b = new THREE.Box3().setFromObject(wrap); const c = b.getCenter(new THREE.Vector3()); k.position.sub(new THREE.Vector3(c.x, b.min.y, c.z)); return wrap; };
  const place = (o: THREE.Object3D, x: number, y: number, z: number, ry = 0, sc = 1) => { o.position.set(x, y, z); o.rotation.y = ry; o.scale.setScalar(sc); scene.add(o); return o; };
  const loadModels = async () => {
    const jobs: Promise<unknown>[] = [];
    jobs.push(model('metal_office_desk').then((m) => { DESK_X.forEach((x) => place(m.clone(), x, 0, -1.6)); hideSwapped('desk'); }));
    jobs.push(generated('task_chair', { h: CHAIR_H, yaw: CHAIR_YAW }).then((m) => { DESK_X.forEach((x, i) => place(m.clone(), x + 0.15, 0, -0.62, (i % 2 ? -1 : 1) * 0.28)); hideSwapped('chair'); }));
    jobs.push(generated('cat', { w: 0.46, yaw: 0 }).then((m) => { cat.add(m); }));
    jobs.push(generated('desk_bot', { h: 0.15, yaw: 0.35 }).then((m) => { DESK_X.forEach((x, i) => { const b = m.clone(); b.traverse((o) => { const mesh = o as THREE.Mesh; if (mesh.isMesh) { const mat = (mesh.material as THREE.MeshStandardMaterial).clone(); mat.color.setHex(C.badges[i % 6]).lerp(new THREE.Color(0xFFFFFF), 0.08); mesh.material = mat; } }); place(b, x - 0.62, 0.788, -1.95, 0.35 + (i % 2) * 0.3); bots.push(b); pick.push({ root: b, label: VENDORS[i % VENDORS.length] + "'s desk toy", hint: 'poke it', act: () => { botWobble[i] = 1; } }); }); }));
    // the props that change what a scene reads as load everywhere; only the heavy plants and the notepads wait for a desktop
      jobs.push(generated('desk_lamp', { h: LAMP_H, yaw: LAMP_YAW }).then((m) => { DESK_X.forEach((x, i) => place(m.clone(), x + 0.86, 0.788, -1.86, 0.55 - (i % 2) * 0.4)); hideSwapped('lamp'); }));
      jobs.push(generated('mug', { h: 0.1, yaw: MUG_YAW }).then((m) => { DESK_X.forEach((x, i) => { const mg = place(m.clone(), x - 0.75, 0.788, -1.36, 0.6 + i * 1.1); /* the desk's front edge is z -1.122; -1.2 put every mug on the lip */ pick.push({ root: mg, label: 'Coffee', hint: 'still warm', act: () => { steam(new THREE.Vector3(x - 0.75, 0.9, -1.2)); badgeBase[i] = badgeMats[i].emissiveIntensity; mugPulse[i] = 1; } }); }); place(m, -0.4 + 0.05, 0.39, 1.6 + 0.15, 2.4); hideSwapped('mug'); /* the gap between the laptop and the books, clear of both */ }));
      jobs.push(generated('keyboard', { w: 0.34, yaw: KB_YAW, pitch: KB_PITCH }).then((m) => { DESK_X.forEach((x) => place(m.clone(), x + 0.1, 0.788, -1.4)); hideSwapped('keyboard'); }));
      jobs.push(generated('mouse', { w: 0.066, yaw: Math.PI / 2 }).then((m) => { DESK_X.forEach((x, i) => place(m.clone(), x + 0.46, 0.788, -1.4 + (i % 2) * 0.04, (i % 2 ? 0.25 : -0.15))); }));
      jobs.push(model('drawer_cabinet').then((m) => { place(m, W / 2 - 0.26, 0, -3.6, -Math.PI / 2); }));
      jobs.push(model('modern_coffee_table_01').then((m) => { place(m, -0.4, 0, 1.6, Math.PI / 2); hideSwapped('table'); }));
      jobs.push(generated('bin', { h: 0.3, yaw: 0.3 }).then((m) => { place(m, DESK_X[0] - 1.08, 0, -1.5); place(m.clone(), DESK_X[3] + 1.1, 0, -1.45, 1.1); })); // tucked against the desk ends, not out on the floor
    if (!lite) {
      jobs.push(model('potted_plant_01').then((m) => { place(m, -8.2, 0, -3.6, 0.4, 1.25); hideSwapped('plant'); }));
      jobs.push(model('potted_plant_04').then((m) => { place(m, DESK_X[2] - 0.75, 0.788, -1.95, 0.3, 1.1); }));
      jobs.push(model('office_notepads').then((m) => { place(m, DESK_X[3] - 0.45, 0.788, -1.5, 0.15, 0.45); hideSwapped('paper'); }));
    }
    await Promise.allSettled(jobs);
    /* clones do not carry an overridden raycast, so swap it in over the finished scene */
    cheapRays(scene);
  };
  setTimeout(() => { loadModels().catch(() => {}); }, 600);

  // ── state ─────────────────────────────────────────────────────────────
  const stats: Stats = { queued: 12, running: 4, shipped: 12 };
  const claimed = new Set<number>();
  let nightMix = 1; // 1 = night shift, 0 = daylight
  const applyStats = () => {
    cards.forEach((c, i) => { if (!claimed.has(i)) c.visible = i < Math.min(16, stats.queued + claimed.size); }); // a claimed card lives on its desk now
    lampLights.forEach((l, i) => (l.intensity = (i < stats.running ? 2.4 : 0.5) * nightMix)); lampBulbs.forEach((m, i) => (m.emissiveIntensity = (i < stats.running ? 3.2 : 0.4) * nightMix));

  };
  applyStats();

  let portrait = canvas.clientWidth > 0 && canvas.clientHeight > 0 && canvas.clientWidth / canvas.clientHeight < 1;
  const initialViews = portrait ? PORTRAIT_VIEWS : VIEWS;
  const camPos = initialViews.wide[0].clone(), camLook = initialViews.wide[1].clone();
  // ── walk the room yourself: press W (or the button), WASD to move, drag to look, Esc to rejoin the tour
  /* Held movement keys. This used to expire a key 650ms after its last keydown,
     leaning on the OS key repeat to keep it alive. The OS only repeats the most
     recently pressed key, so pressing A while holding W stopped W repeating and
     W died half a second later: changing direction locked up the first key. Keyup
     is authoritative now, and the blur and visibilitychange handlers below clear
     everything if the window loses focus with keys down. */
  let freeMode = false; const heldAt = new Map<string, number>();
  const touchHeld = new Set<'w' | 'a' | 's' | 'd'>();
  const held = { add: (k: string) => heldAt.set(k, performance.now()), delete: (k: string) => heldAt.delete(k), clear: () => heldAt.clear(), has: (k: string) => heldAt.has(k) }; let yaw = 0, pitch = 0; let dragging = false, dragMoved = 0, lx = 0, ly = 0;
  const setFree = (on: boolean) => {
    if (on === freeMode) return;
    if (on) {
      if (focus) { focus = null; focusDesk = -1; }
      freeMode = true; const d = new THREE.Vector3().subVectors(camLook, camPos).normalize(); yaw = Math.atan2(d.x, -d.z); pitch = Math.asin(Math.max(-1, Math.min(1, d.y)));
      handlers.onFocus('free');
    } else { freeMode = false; held.clear(); touchHeld.clear(); dragging = false; tourTarget(progress); handlers.onFocus(null); }
    hovered = null; canvas.style.cursor = 'default'; handlers.onHover(null);
  };
  const clampN = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
  const walk = (dt: number) => {
    const sp = (held.has('shift') ? 4.2 : 2.2) * dt;
    const fw = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    const flat = new THREE.Vector3(Math.sin(yaw), 0, -Math.cos(yaw)), right = new THREE.Vector3(Math.cos(yaw), 0, Math.sin(yaw));
    if (held.has('w') || held.has('arrowup') || touchHeld.has('w')) camPos.addScaledVector(flat, sp); if (held.has('s') || held.has('arrowdown') || touchHeld.has('s')) camPos.addScaledVector(flat, -sp);
    if (held.has('d') || held.has('arrowright') || touchHeld.has('d')) camPos.addScaledVector(right, sp); if (held.has('a') || held.has('arrowleft') || touchHeld.has('a')) camPos.addScaledVector(right, -sp);
    if (held.has('e') || held.has(' ')) camPos.y += sp; if (held.has('q') || held.has('c')) camPos.y -= sp;
    camPos.x = clampN(camPos.x, -W / 2 + 0.4, W / 2 - 0.4); camPos.y = clampN(camPos.y, 0.5, H - 0.3); camPos.z = clampN(camPos.z, -D / 2 + 0.4, D / 2 + EXT - 0.5);
    camLook.copy(camPos).add(fw); targetPos.copy(camPos); targetLook.copy(camLook);
  };
  const targetPos = camPos.clone(), targetLook = camLook.clone();
  let focus: FocusKind | null = null; let focusDesk = -1; let progress = 0;
  const parallax = new THREE.Vector2();

  const tourTarget = (p: number) => {
    const seg = p * (TOUR.length - 1); const i = Math.min(TOUR.length - 2, Math.floor(seg)); const t = seg - i;
    // hold at each end of a segment and glide through the middle; the desk row is one long slow glide
    const g = GLIDE[i] ?? 0.4; const u = Math.max(0, Math.min(1, (t - (1 - g) / 2) / g)); const e = g >= 1 ? u : u * u * (3 - 2 * u);
    const views = portrait ? PORTRAIT_VIEWS : VIEWS;
    const [p0, l0] = views[TOUR[i]], [p1, l1] = views[TOUR[i + 1]]; const wp = WAYPOINTS[i];
    if (wp) { // quadratic bend through the waypoint
      const q = (a: THREE.Vector3, m: THREE.Vector3, b: THREE.Vector3, out: THREE.Vector3) => { const k = 1 - e; out.set(k * k * a.x + 2 * k * e * m.x + e * e * b.x, k * k * a.y + 2 * k * e * m.y + e * e * b.y, k * k * a.z + 2 * k * e * m.z + e * e * b.z); };
      q(p0, wp[0], p1, targetPos); q(l0, wp[1], l1, targetLook);
    } else { targetPos.lerpVectors(p0, p1, e); targetLook.lerpVectors(l0, l1, e); }
  };
  const setProgress = (p: number) => { progress = Math.max(0, Math.min(1, p));
    const stop = Math.round(progress * (TOUR.length - 1)); if (stop !== panStop) { panStop = stop; panTarget = 0; } /* each stop starts centred */ if (!gateShown && progress > 6 / 9 - 0.03 && progress < 6 / 9 + 0.08) { gateShown = true; approve(); } if (!printed && progress > 1 / 9 - 0.03 && progress < 1 / 9 + 0.1) { printed = true; printAt = clockT + 1.6; } if (!focus && !freeMode) { tourTarget(progress); if (reducedMotion) { camPos.copy(targetPos); camLook.copy(targetLook); } } };

  let pendingNote = DEFAULT_NOTE; const claimNotes: Record<number, { title: string; body: string }> = {};
  const enterFocus = (kind: FocusKind, desk = -1) => {
    focus = kind; focusDesk = desk;
    if (kind === 'terminal') { const x = DESK_X[desk] + 0.15; targetPos.set(x, 1.47, -0.72); targetLook.set(x, 1.44, -1.9); }
    if (kind === 'phone') { targetPos.set(-3.05, 1.55, 5.85); targetLook.set(-3.2, 0.66, 5.28); }
    if (kind === 'gate') { targetPos.set(5.85, 1.9, 2.1); targetLook.set(7.05, 1.12, 2.55); }
    if (kind === 'laptop') { targetPos.set(-0.75, 1.05, 2.45); targetLook.set(-0.75, 0.56, 1.5); }
    if (kind === 'whiteboard') { targetPos.set(-4.9, 1.65, -2.55); targetLook.set(-4.9, 1.62, -4.5); }
    if (kind === 'poker') { targetPos.set(-0.8, 1.05, -3.3); targetLook.set(-0.8, 0.3, -2.25); }
    if (kind === 'apollo') { targetPos.set(-6.6, 1.55, 3.25); targetLook.set(-8.95, 1.5, 3.2); }
    /* A portrait close-up used to back off 0.85 (0.65 elsewhere) so the whole
       screen fit a narrow frame, which is exactly what made screens unreadable
       on a phone. It now sits close enough to read and you drag sideways for
       the rest; the small remaining offset just keeps the near plane clear. */
    if (portrait && kind !== 'free') targetPos.addScaledVector(targetPos.clone().sub(targetLook).normalize(), kind === 'terminal' ? 0.1 : 0.2).add(v(0, 0.06, 0));
    panX = 0; panTarget = 0;
    hovered = null; canvas.style.cursor = 'default'; handlers.onHover(null);
    handlers.onFocus(kind, kind === 'phone' ? PHONE_NOTE : kind === 'gate' ? GATE_NOTE : kind === 'laptop' ? LAPTOP_NOTE : kind === 'whiteboard' ? WHITEBOARD_NOTE : kind === 'poker' ? POKER_NOTE : kind === 'apollo' ? APOLLO_NOTE : kind === 'card' ? pendingNote : (SCREEN_NOTES[desk] ?? claimNotes[desk] ?? DEFAULT_NOTE));
  };
  const leaveFocus = () => { if (freeMode) { setFree(false); return; } if (!focus) return; panX = 0; panTarget = 0; focus = null; focusDesk = -1; pendingNote = DEFAULT_NOTE; tourTarget(progress); handlers.onFocus(null); };

  let approveT = -1; let rocketKick = 0; let orderPhase: -1 | 0 | 1 | 2 = 2; let gateShown = false;
  // a claimed card leaves the board and lands on the first dark desk, which lights up
  const flights: { card: THREE.Mesh; from: THREE.Vector3; to: THREE.Vector3; t: number; desk: number; num: number; title: string; settle: () => void }[] = [];
  /* Any card can be claimed, not just the sixteen that start on the board: a
     work order printed in the lounge lands on the board too and must behave
     the same way once it is up there. The desk rotation counts every claim. */
  let claimCount = 0;
  const claimedCards = new WeakSet<THREE.Object3D>();
  const claimCard = (card: THREE.Mesh, num: number, title: string) => {
    if (claimedCards.has(card) || !card.visible) return;
    claimedCards.add(card);
    const order = [2, 4, 3, 1, 0]; const desk = order[claimCount % order.length]; const nth = Math.floor(claimCount / order.length); claimCount++; // the sixth card goes back to the first desk, one notch higher
    const from = new THREE.Vector3(); card.getWorldPosition(from);
    scene.attach(card); stats.queued = Math.max(0, stats.queued - 1);
    const pk = pick.find((q) => q.root === card); if (pk) { pk.hint = 'claimed · on its way to a desk'; pk.act = () => {}; } // the board count changes once, now, so no spare card pops in during the flight
    const settle = () => { const q = pick.find((e) => e.root === card); if (q) { q.hint = 'claimed · ' + VENDORS[desk % VENDORS.length] + ' has it'; q.act = () => enterFocus('terminal', desk); } };
    flights.push({ card, from, to: new THREE.Vector3(DESK_X[desk] - 0.5 + (nth % 2) * 0.04, 1.23 + Math.min(nth, 4) * 0.13, -1.84 + nth * 0.006), t: 0, desk, settle, num, title });
    claimNotes[desk] = claimNote(num, title); // the claimed card explains itself; the monitor keeps its own note
    if (reducedMotion) { const fl = flights.pop()!; fl.card.rotation.set(0, Math.PI / 2, 0.08 - (fl.num % 5) * 0.05); fl.card.scale.setScalar(0.5); fl.card.position.copy(fl.to); fl.settle(); stats.running = Math.min(DESK_X.length, Math.max(stats.running, desk + 1)); applyStats(); return; }
  };
  const claim = (i: number) => {
    if (claimed.has(i) || !cards[i].visible) return;
    claimed.add(i);
    claimCard(cards[i], 2596 + i * 7, CARD_LINES[i].join(' '));
  };
  const showTerminal = (desk: number) => { const m = screenMats[desk], t = terminals[desk].tex; m.map = t; m.emissiveMap = t; m.emissiveIntensity = 1.15; m.color.setHex(0x000000); m.needsUpdate = true; };
  const approve = () => { if (approveT < 0) approveT = 0; };

  // ── pickables ─────────────────────────────────────────────────────────
  // ── the light switch by the door
  const switchG = new THREE.Group();
  switchG.add(box(0.02, 0.12, 0.08, std({ color: 0xE9E2D4, roughness: 0.6 }), 0, 0, 0, 0.004));
  const rocker = box(0.014, 0.05, 0.036, std({ color: 0xF5F0E8, roughness: 0.5 }), -0.014, -0.01, 0, 0.003); switchG.add(rocker);
  switchG.position.set(W / 2 - 0.02, 1.25, -2.03); scene.add(switchG);
  let day = false;
  const setDay = (on: boolean) => {
    day = on; nightMix = on ? 0.12 : 1; rocker.position.y = on ? 0.01 : -0.01;
    sun.intensity = on ? 2.6 : 0.55; sun.color.setHex(on ? 0xFFE9C9 : 0x8FA6D6);
    hemi.intensity = on ? 1.25 : 0.34; hemi.color.setHex(on ? 0xCFE0F5 : 0x2B3550); hemi.groundColor.setHex(on ? 0x8A7A66 : 0x3A2A1C);
    glass.map = on ? dayTex : skyTex; glass.emissiveMap = glass.map; glass.emissiveIntensity = on ? 1.4 : 0.9; glass.needsUpdate = true;
    boardLamp.intensity = 3.5 * nightMix; ledgerLamp.intensity = 3.0 * nightMix; signHalo.intensity = 2.2 * nightMix;
    applyStats();
  };

  // ── the office cat: asleep somewhere, somewhere else when you look again
  const CAT_SPOTS: [number, number, number, number][] = [[1.15, 0, 2.55, 0.6], [1.6, 0.06, -3.7, 0.9], [DESK_X[1] - 0.35, 0, -1.15, 2.4], [-7.4, 0, 3.3, -0.8], [DESK_X[3] + 0.9, 0, -0.6, 1.3]];
  const cat = new THREE.Group(); let catSpot = 0; let catMove = -1;
  const putCat = (i: number) => { const [x, y, z, ry] = CAT_SPOTS[i]; cat.position.set(x, y, z); cat.rotation.y = ry; };
  putCat(0); scene.add(cat);
  const moveCat = () => { if (catMove < 0) catMove = 0; };
  const frustum = new THREE.Frustum(); const frustumM = new THREE.Matrix4(); const catEye = new THREE.Vector3(); let catUnseen = 0; let catSeen = false;
  let catNudge = 0;

  // ── steam off a mug, and the desk perks up
  const steamTex = tex(64, 64, (g, w, h) => { const gr = g.createRadialGradient(w / 2, h / 2, 2, w / 2, h / 2, w / 2); gr.addColorStop(0, 'rgba(255,255,255,0.9)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h); });
  const puffs: { s: THREE.Sprite; t: number; drift: number }[] = [];
  const steam = (p: THREE.Vector3) => { for (let k = 0; k < 4; k++) { const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: steamTex, transparent: true, opacity: 0.3, depthWrite: false })); s.position.copy(p).add(new THREE.Vector3((Math.random() - 0.5) * 0.03, 0.05 + k * 0.02, (Math.random() - 0.5) * 0.03)); s.scale.setScalar(0.05); scene.add(s); puffs.push({ s, t: -k * 0.18, drift: (Math.random() - 0.5) * 0.12 }); } };
  const botWobble: number[] = DESK_X.map(() => 0); const bots: THREE.Object3D[] = [];
  const mugPulse: number[] = DESK_X.map(() => 0); const badgeBase: number[] = DESK_X.map(() => 0);
  const pick: Pickable[] = [
    { root: switchG, label: 'The lights', hint: 'day shift / night shift', act: () => setDay(!day) },
    { root: whiteboard, label: 'The whiteboard', hint: 'click to read it', act: () => enterFocus('whiteboard') },
    { root: poker, label: 'Dogs playing poker', hint: 'nobody remembers who brought it', act: () => enterFocus('poker') },
    { root: cat, label: 'The office cat', hint: 'asleep, allegedly', act: () => { catNudge = 1; } },
    { root: cradle, label: "Newton's cradle", hint: 'give it a knock', act: () => { if (cradleEnergy <= 0) cradleT = 0; cradleEnergy = Math.min(1, cradleEnergy + 0.8); } },
    { root: stamp, label: 'Approve', hint: 'stamp the work order', act: approve },
    ...cards.map((c, i) => ({ root: c, label: `#${2596 + i * 7} · ${CARD_LINES[i][0]}`, hint: 'click to claim it for a desk', act: () => claim(i) })),
    { root: boardG, label: 'The job board', hint: 'click to walk over', act: () => handlers.onStation(2) },
    { root: tv, label: 'Apollo', hint: 'click to sit down with it', act: () => enterFocus('apollo') },
    { root: printer, label: 'The printer', hint: 'click to print a work order', act: printOrder },
    { root: couch, label: 'The couch', hint: 'where planning happens', act: () => enterFocus('apollo') },
    { root: armsTilt, label: 'The turnstile', hint: 'click to push through', act: pushTurnstile },
    { root: gate, label: 'The work order', hint: 'click to read what the gate checks', act: () => enterFocus('gate') },
    { root: laptop, label: 'The daily summary', hint: 'click to read it', act: () => enterFocus('laptop') },
    { root: bench, label: 'The inspection', hint: 'click the stamp to approve', act: () => handlers.onStation(5) },
    { root: ledger, label: 'The record', hint: 'the completion ledger', act: () => handlers.onStation(7) },
    { root: phoneG, label: 'Your phone', hint: 'click to pick it up', act: () => enterFocus('phone') },
    { root: rocket, label: 'Orbit', hint: 'the mark on the wall', act: () => { rocketKick = 1; } },
    { root: rocketToy, label: 'The rocket', hint: 'not rated for indoor use', act: () => { if (toyT < 0) toyT = 0; } },
    ...monitors.map((m, i) => ({ root: m, label: `${VENDORS[i % 6]} · desk ${i + 1}`, hint: 'click to read the terminal', act: () => enterFocus('terminal', i) })),
  ];
  const ray = new THREE.Raycaster(); const ndc = new THREE.Vector2(); let hovered: Pickable | null = null;
  const pickAt = (cx: number, cy: number) => {
    const r = canvas.getBoundingClientRect(); ndc.set(((cx - r.left) / r.width) * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    // the whole room occludes: a click on a desk must not fall through to the painting leaning behind it
    const hits = ray.intersectObjects(scene.children, true).filter((h) => h.object.visible && !(h.object as THREE.Sprite).isSprite);
    if (!hits.length) return null;
    let o: THREE.Object3D | null = hits[0].object;
    while (o) { const p = pick.find((q) => q.root === o); if (p) return p; o = o.parent; }
    return null;
  };
  /* Sideways look on a touch screen. The canvas is touch-action: pan-y, so the
     browser keeps vertical for the page and hands us horizontal — a finger can
     pan across a screen without ever disturbing the tour's scroll. Never capture
     the pointer here: that would take the vertical gesture away from the page. */
  let panX = 0, panTarget = 0, panStop = -1;
  let panId = -1, panFromX = 0, panFromY = 0, panLastX = 0, panAxis: '' | 'x' | 'y' = '';
  const panRight = new THREE.Vector3(), panLook = new THREE.Vector3();
  const PAN_LIMIT = 1.25;
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'touch' && !freeMode) { panId = e.pointerId; panFromX = panLastX = e.clientX; panFromY = e.clientY; panAxis = ''; }
    if (!freeMode) return; dragging = true; dragMoved = 0; lx = e.clientX; ly = e.clientY; canvas.setPointerCapture?.(e.pointerId);
  };
  const onPanEnd = (e: PointerEvent) => { if (e.pointerId === panId) { panId = -1; panAxis = ''; } };
  const onUp = (e: PointerEvent) => { dragging = false; onPanEnd(e); };
  const onMove = (e: PointerEvent) => {
    if (dragging) { const dx = e.clientX - lx, dy = e.clientY - ly; lx = e.clientX; ly = e.clientY; dragMoved += Math.abs(dx) + Math.abs(dy); yaw = clampN(yaw + dx * 0.0045, -1.75, 1.75); pitch = clampN(pitch - dy * 0.0045, -1.1, 1.1); return; }
    if (e.pointerType === 'touch') {
      if (e.pointerId === panId) {
        const dx = e.clientX - panFromX, dy = e.clientY - panFromY;
        // decide once which way the finger is going; a vertical swipe belongs to the page
        if (!panAxis && Math.abs(dx) + Math.abs(dy) > 8) panAxis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
        if (panAxis === 'x') panTarget = clampN(panTarget - (e.clientX - panLastX) * 0.004, -PAN_LIMIT, PAN_LIMIT);
        panLastX = e.clientX;
      }
      /* a finger has no hover, and picking here would only block the scroll */
      return;
    }
    const r = canvas.getBoundingClientRect();
    parallax.set((e.clientX - r.left) / r.width - 0.5, (e.clientY - r.top) / r.height - 0.5);
    if (focus) return;
    const p = pickAt(e.clientX, e.clientY);
    if (p !== hovered) { hovered = p; canvas.style.cursor = p ? 'pointer' : 'default'; badgeMats.forEach((m, i) => (m.emissiveIntensity = p && p.root === monitors[i] ? 0.9 : 0)); }
    handlers.onHover(p ? { label: p.label, hint: p.hint, x: e.clientX - r.left, y: e.clientY - r.top } : null);
  };
  const onLeave = () => { hovered = null; parallax.set(0, 0); canvas.style.cursor = 'default'; handlers.onHover(null); };
  const bornAt = performance.now();
  const onClick = (e: PointerEvent) => {
    if (performance.now() - bornAt < 900) return; // ignore clicks replayed during load
    if (freeMode && dragMoved > 6) { dragMoved = 0; return; } // that was a look, not a click
    if (focus === 'gate') { const p = pickAt(e.clientX, e.clientY); if (p && p.root === armsTilt) { pushTurnstile(); return; } }
    if (focus === 'terminal' || focus === 'gate' || focus === 'laptop' || focus === 'card' || focus === 'whiteboard' || focus === 'poker' || focus === 'apollo') { leaveFocus(); return; }
    if (focus === 'phone') { const p = pickAt(e.clientX, e.clientY); if (p && p.root === phoneG) { phone.approve(); approve(); } else leaveFocus(); return; }
    const p = pickAt(e.clientX, e.clientY);
    if (p) {
      p.act();
      if (e.pointerType === 'touch' || lite) { const r = canvas.getBoundingClientRect(); handlers.onTap({ label: p.label, hint: p.hint, x: e.clientX - r.left, y: e.clientY - r.top }); }
    }
  };
  const onWheel = (e: WheelEvent) => { if (!freeMode) return; e.preventDefault(); const flat = new THREE.Vector3(Math.sin(yaw), 0, -Math.cos(yaw)); camPos.addScaledVector(flat, -e.deltaY * 0.0025); };
  canvas.addEventListener('pointermove', onMove); canvas.addEventListener('pointercancel', onPanEnd); canvas.addEventListener('pointerleave', onLeave); canvas.addEventListener('click', onClick); canvas.addEventListener('pointerdown', onDown); window.addEventListener('pointerup', onUp); canvas.addEventListener('wheel', onWheel, { passive: false });
  let typed = '';
  const runShip = () => {
    const i = cards.findIndex((c, k) => c.visible && !claimed.has(k)); if (i >= 0) claim(i);
    window.setTimeout(() => { phone.approve(); approve(); }, reducedMotion ? 150 : 1500);
  };
  const onKey = (e: KeyboardEvent) => {
    const tgt = e.target as HTMLElement | null; const typing = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable);
    if (e.type === 'keydown' && !typing && e.key.length === 1) { typed = (typed + e.key.toLowerCase()).slice(-4); if (typed === 'ship') { typed = ''; runShip(); } }
    const key = e.key.toLowerCase();
    if (key === 'shift') { if (e.type === 'keydown') held.add('shift'); else held.delete('shift'); }
    const moveKey = ['w', 'a', 's', 'd', 'q', 'e', 'c', ' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(key);
    if (!typing && moveKey) {
      if (e.type === 'keydown') { if (!freeMode && (key === 'w' || key.startsWith('arrow'))) setFree(true); if (freeMode) { held.add(key); e.preventDefault(); } }
      else held.delete(key);
    }
    if (freeMode) { if (key === 'escape' && e.type === 'keydown') setFree(false); return; }
    if (!focus) return;
    if (e.code === 'Escape' && e.type === 'keydown') { leaveFocus(); return; }
    if (focus === 'phone' && e.code === 'Enter' && e.type === 'keydown') { phone.approve(); approve(); }
  };
  const onBlur = () => { held.clear(); dragging = false; };
  window.addEventListener('keydown', onKey); window.addEventListener('keyup', onKey); window.addEventListener('blur', onBlur); document.addEventListener('visibilitychange', onBlur);

  const resize = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return;
    const wasPortrait = portrait; portrait = w / h < 1;
    renderer.setSize(w, h, false); composer.setSize(w, h); camera.aspect = w / h; camera.fov = portrait ? 64 : w / h < 1.5 ? 50 : 42; camera.updateProjectionMatrix();
    // occlusion is the expensive pass: skip it on very large or high-density panes
    if (gtao) gtao.enabled = w * h * renderer.getPixelRatio() < 2.6e6;
    if (!(renderer as unknown as { __diagLogged?: boolean }).__diagLogged) { (renderer as unknown as { __diagLogged?: boolean }).__diagLogged = true; const gl = renderer.getContext(); const dbg = gl.getExtension('WEBGL_debug_renderer_info'); console.info('[office] render: ' + (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'gpu?') + ' · ' + w + 'x' + h + ' @' + renderer.getPixelRatio() + ' · gtao ' + (gtao ? (gtao.enabled ? 'on' : 'off') : 'none') + ' · env ' + (scene.environment ? 'ok' : 'MISSING') + ' · halfFloat ' + (renderer.capabilities.isWebGL2 ? 'webgl2' : 'webgl1') + ' · samples ' + renderer.capabilities.maxSamples + ' · tone ' + renderer.toneMapping + '/' + renderer.toneMappingExposure); }
    if (wasPortrait !== portrait) { if (focus) enterFocus(focus, focusDesk); else if (!freeMode) tourTarget(progress); }
  };

  // ── frame loop ────────────────────────────────────────────────────────
  let raf = 0, last = performance.now(), clockT = 0, stampT = 0, sampledFrames = 0, sampledMs = 0, sampledFps = 0; const pinV = new THREE.Vector3();
  const tick = (now: number) => {
    const elapsedMs = now - last; const dt = Math.min(0.05, elapsedMs / 1000); last = now; clockT += dt;
    if (lite && sampledFrames < 120) { sampledFrames++; sampledMs += elapsedMs; if (sampledFrames === 120) { sampledFps = Math.round(120000 / sampledMs); console.info(`[office] mobile lite frame sample: ${sampledFps} fps over 120 frames`); } }
    const k = reducedMotion ? 1 : 1 - Math.pow(0.08, dt);
    if (freeMode) walk(dt); else { camPos.lerp(targetPos, k); camLook.lerp(targetLook, k); }
    if (grain) grain.uniforms.time.value = (clockT % 10);
    if (spinLeft > 0) { const step = reducedMotion ? spinLeft : Math.min(spinLeft, dt * (2.5 + spinLeft * 3)); arms.rotation.z -= step; spinLeft -= step; } // a push turns the gate a third; instant under reduced motion
    if (!reducedMotion) {
      pendants.forEach((p, i) => (p.intensity = (7 + 0.4 * Math.sin(clockT * 1.3 + i)) * nightMix));
      if (approveT < 0) { lampMat.emissiveIntensity = 1.3 + 0.4 * Math.sin(clockT * 2.0); gLight.intensity = 3.0 + 0.8 * Math.sin(clockT * 2.0); gLight.color.setHex(0x7FE0A8); lampRed.emissiveIntensity = 0.12; lampAmber.emissiveIntensity = 0.12; }
      stampT += dt; if (stampT > 11) stampT = 0; if (stampT < 0.9 && approveT < 0) arms.rotation.z -= dt * 2.3;
    }
    { // content and responses to clicks run in every motion mode
      if (toyT >= 0) {
        toyT += dt;
        if (stepToy(toyT)) {
          toyT = -1; toyOnFloor = !toyOnFloor;
          rocketToy.position.copy(toyOnFloor ? TOY_FLOOR : TOY_SHELF);
          rocketToy.rotation.set(toyOnFloor ? Math.PI / 2 : 0, toyOnFloor ? 0.7 : 0, 0);
          flameMat.opacity = 0; flameLight.intensity = 0;
        }
      }
      if (printAt > 0 && clockT >= printAt) { printAt = -1; printOrder(); }
      for (let k = prints.length - 1; k >= 0; k--) {
        const p = prints[k]; p.t = Math.min(1, p.t + dt / 1.4);
        if (p.t < 0.18) { p.card.position.copy(p.from).setZ(p.from.z + (p.t / 0.18) * 0.25); } // slides out of the slot first
        else { const u = (p.t - 0.18) / 0.82; const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2; p.card.position.lerpVectors(p.from.clone().setZ(p.from.z + 0.25), p.to, e); p.card.position.y += Math.sin(u * Math.PI) * 1.4; p.card.rotation.set((Math.PI / 2) * (1 - u), 0, (Math.PI / 2) * (1 - u) + 0.1 * u); p.card.scale.setScalar(0.5 + 0.5 * u); }
        if (p.t >= 1) { boardG.attach(p.card); p.card.position.copy(p.slot); p.card.rotation.set(0, 0, 0.1); p.card.scale.setScalar(1); onBoard(p); prints.splice(k, 1); stats.queued++; applyStats(); }
      }
      /* hangs dead still until it is knocked. A real cradle's period does not
         depend on how hard you hit it, so the speed is fixed and only the
         amplitude decays. Measured: a full knock peaks at 19 degrees and is back
         at rest 7.3s later, alternating on a 2.6s period.
         One end is out while the other rests, so the knock alternates. */
      if (cradleEnergy > 0) {
        cradleT += dt * 2.4;
        cradleEnergy = Math.max(0, cradleEnergy - dt * 0.11);
        const a = Math.sin(cradleT), amp = 0.46 * cradleEnergy;
        swing[0].rotation.z = a < 0 ? a * amp : 0;
        swing[1].rotation.z = a > 0 ? a * amp : 0;
      }
      if (rocketKick > 0) { rocketKick = Math.max(0, rocketKick - dt * 1.4); rocket.position.y = 2.2 + Math.sin((1 - rocketKick) * Math.PI) * 0.18; rocket.rotation.z = Math.sin((1 - rocketKick) * Math.PI * 2) * 0.08; }
      terminals.forEach((t, i) => t.tick(dt, focus === 'terminal' && focusDesk === i));
      phone.tick(dt);
      for (let k = puffs.length - 1; k >= 0; k--) { const q = puffs[k]; q.t += dt; if (q.t < 0) continue; const m = q.s.material as THREE.SpriteMaterial; q.s.position.y += dt * 0.22; q.s.position.x += Math.sin(q.t * 5) * dt * 0.04 + q.drift * dt; q.s.scale.setScalar(0.05 + q.t * 0.09); m.opacity = 0.3 * Math.max(0, 1 - q.t / 1.9); if (q.t > 1.9) { scene.remove(q.s); m.dispose(); puffs.splice(k, 1); } }
      botWobble.forEach((v, i) => { if (v > 0 && bots[i]) { botWobble[i] = Math.max(0, v - dt * 0.9); const w = botWobble[i]; bots[i].rotation.z = Math.sin((1 - w) * 22) * 0.28 * w; bots[i].rotation.x = Math.cos((1 - w) * 17) * 0.12 * w; } });
      mugPulse.forEach((v, i) => { if (v > 0) { mugPulse[i] = Math.max(0, v - dt * 0.7); badgeMats[i].emissiveIntensity = Math.max(badgeBase[i], mugPulse[i] * 2.6); } });
      frustumM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); frustum.setFromProjectionMatrix(frustumM); catEye.copy(cat.position).setY(0.2);
      if (frustum.containsPoint(catEye)) { catSeen = true; catUnseen = 0; } else if (catSeen) { catUnseen += dt; if (catUnseen > 3 && catMove < 0) { catUnseen = 0; catSeen = false; catSpot = (catSpot + 1) % CAT_SPOTS.length; putCat(catSpot); } }
      if (catNudge > 0) { catNudge = Math.max(0, catNudge - dt * 2.5); const b = Math.sin((1 - catNudge) * Math.PI); cat.scale.set(1 + b * 0.05, 1 - b * 0.06, 1 + b * 0.05); }
      if (catMove >= 0) { catMove += dt * 2.2; const half = catMove < 1 ? 1 - catMove : catMove - 1; cat.scale.setScalar(Math.max(0.001, half)); if (catMove >= 1 && cat.userData.moved !== catSpot) { cat.userData.moved = catSpot; catSpot = (catSpot + 1) % CAT_SPOTS.length; putCat(catSpot); } if (catMove >= 2) { catMove = -1; cat.scale.setScalar(1); cat.userData.moved = undefined; } }
      for (let f = flights.length - 1; f >= 0; f--) {
        const fl = flights[f]; fl.t = Math.min(1, fl.t + dt / 1.1); const e = fl.t < 0.5 ? 2 * fl.t * fl.t : 1 - Math.pow(-2 * fl.t + 2, 2) / 2;
        fl.card.position.lerpVectors(fl.from, fl.to, e); fl.card.position.y += Math.sin(e * Math.PI) * 1.2;
        fl.card.rotation.set(e * Math.PI / 2 * 0.98, e * Math.PI / 2, 0);
        if (fl.t >= 1) { fl.card.rotation.set(0, Math.PI / 2, 0.08 - (fl.num % 5) * 0.05); fl.card.scale.setScalar(0.5); fl.card.position.copy(fl.to); fl.settle(); flights.splice(f, 1); stats.running = Math.min(DESK_X.length, Math.max(stats.running, fl.desk + 1)); applyStats(); }
      }
      if (approveT >= 0) {
        approveT += dt; const t = approveT;
        stamp.position.y = t < 0.3 ? 0.96 - 0.06 * Math.sin((t / 0.3) * Math.PI) : 0.96;
        if (t > 0.15) markMat.opacity = Math.min(1, (t - 0.15) * 4);
        if (t > 0.9 && t < 1.8) arms.rotation.z -= dt * 2.4;
        const phase = t < 0.4 ? 0 : t < 0.9 ? 1 : 2; // red -> amber -> green as the order clears
        if (phase !== orderPhase) { orderPhase = phase; drawOrder(phase); }
        lampRed.emissiveIntensity = phase === 0 ? 2.2 : 0.12; lampAmber.emissiveIntensity = phase === 1 ? 2.2 : 0.12; lampMat.emissiveIntensity = phase === 2 ? 3.0 : 0.2;
        gLight.color.setHex(phase === 0 ? 0xFF8A70 : phase === 1 ? 0xFFC66A : 0x7FE0A8); gLight.intensity = phase === 2 ? 8 : 4;
        if (t > 1.2 && t < 1.2 + dt) { stats.shipped++; applyStats(); }
        if (t > 2.4) { approveT = -1; markMat.opacity = 0; }
      }
    }
    camera.position.copy(camPos);
    if (!focus && !freeMode && !reducedMotion) { camera.position.x += parallax.x * 0.18; camera.position.y -= parallax.y * 0.1; }
    if (freeMode) panTarget = 0;
    panX += (panTarget - panX) * Math.min(1, dt * 9);
    if (Math.abs(panX) > 0.0005) {
      panRight.subVectors(camLook, camPos).cross(camera.up).normalize();
      camera.position.addScaledVector(panRight, panX);
      camera.lookAt(panLook.copy(camLook).addScaledVector(panRight, panX));
    } else camera.lookAt(camLook);
    if (!focus && progress < 0.12) { pinV.set(-3.2, 0.9, 5.6).project(camera); const w = canvas.clientWidth, h = canvas.clientHeight; handlers.onPin((pinV.x + 1) / 2 * w, (1 - pinV.y) / 2 * h, pinV.z < 1); } else handlers.onPin(0, 0, false);
    composer.render();
    raf = requestAnimationFrame(tick);
  };
  let compiled = false;
  const io = new IntersectionObserver(([e]) => { if (e.isIntersecting && !raf && compiled) { last = performance.now(); raf = requestAnimationFrame(tick); } if (!e.isIntersecting && raf) { cancelAnimationFrame(raf); raf = 0; } }, { threshold: 0.01 });
  io.observe(canvas);

  resize(); setProgress(0); camPos.copy(targetPos); camLook.copy(targetLook);
  /* Compile the room's shaders before the first frame, blocking, behind the loading
     pill while scrolling is held, and compile them for the buffer they are drawn into.
     The composer's RenderPass renders the scene into an offscreen target, and three
     builds a different program variant for a render target than for the canvas (no
     tone mapping or output conversion). Compiling against the canvas made variants
     nothing ever used, and the first frame then compiled the real ones inside the
     render, which is where the time went.
     Measured cold (every shader chunk made unique so the GPU cache could not help),
     RTX 5070 Ti, ANGLE/D3D11, split inside the first frame:
     - canvas compile first: textures 192ms, scene+shadows 137ms, effects frame
       10,062ms creating 30 programs;
     - compiled against composer.renderTarget1: that compile 1,040-1,999ms for the 16
       room programs, then the effects frame 551ms creating only the 14 post programs
       (303ms without GTAO, so the effects are not worth cutting);
     - renderer.compileAsync for the same work took 6.6-7.5s of wall time here.
     Chris's console before this change: shaders and first frame 6,151ms. */
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  setTimeout(() => {
    try {
      renderer.setRenderTarget((composer as unknown as { renderTarget1: THREE.WebGLRenderTarget }).renderTarget1);
      renderer.compile(scene, camera);
      const gl = renderer.getContext();
      for (const info of renderer.info.programs ?? []) gl.getProgramParameter((info as unknown as { program: WebGLProgram }).program, gl.LINK_STATUS);
    } catch { /* a failed compile still gets its first frame, which reports the real error */ }
    finally { renderer.setRenderTarget(null); }
    compiled = true;
    if (!canvas.isConnected) { markReady(); return; }
    last = performance.now();
    raf = requestAnimationFrame((now) => { tick(now); markReady(); });
  }, 0);

  return {
    ready,
    setProgress,
    setStats(s) { Object.assign(stats, s); applyStats(); },
    leaveFocus, focused: () => (freeMode ? 'free' : focus), setFree,
    setMove(direction, on) { const key = ({ forward: 'w', back: 's', left: 'a', right: 'd' } as const)[direction]; if (on) touchHeld.add(key); else touchHeld.delete(key); },
    look: (kind: FocusKind) => enterFocus(kind), pickTest: (cx: number, cy: number) => pickAt(cx, cy)?.label ?? null, spin: (r: number) => { arms.rotation.z = r; }, stills: () => { stillsOnly = true; Object.values(posterMats).forEach(([m, t]) => { m.map = t; m.emissiveMap = t; m.needsUpdate = true; }); }, cam: (px: number, py: number, pz: number, lx: number, ly: number, lz: number) => { focus = 'poker'; targetPos.set(px, py, pz); targetLook.set(lx, ly, lz); camPos.copy(targetPos); camLook.copy(targetLook); }, debug: () => { const mats: string[] = []; bots[0]?.traverse((o) => { const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial; if (m) mats.push(m.type + ':' + (m.color ? m.color.getHexString() : '-') + (m.map ? '+map' : '')); }); return { held: [...heldAt.keys()].filter((k) => held.has(k)), freeMode, cam: camPos.toArray(), bots: bots.length, mats, sampledFps, gateArms: arms.rotation.z, spinLeft, panX, panTarget, cradle: { energy: cradleEnergy, a: swing[0].rotation.z, b: swing[1].rotation.z } }; },
    resize,
    snapshot(w = 1600, h = 900, type = 'image/png', quality = 0.9) {
      const pr = renderer.getPixelRatio();
      renderer.setPixelRatio(1); renderer.setSize(w, h, false); composer.setSize(w, h);
      camera.aspect = w / h; camera.fov = 42; camera.updateProjectionMatrix();
      camera.position.copy(targetPos); camera.lookAt(targetLook);
      composer.render();
      const url = canvas.toDataURL(type, quality);
      renderer.setPixelRatio(pr); resize();
      return url;
    },
    dispose() {
      io.disconnect(); cancelAnimationFrame(raf);
      canvas.removeEventListener('pointermove', onMove); canvas.removeEventListener('pointerleave', onLeave); canvas.removeEventListener('click', onClick); canvas.removeEventListener('pointerdown', onDown); window.removeEventListener('pointerup', onUp); canvas.removeEventListener('wheel', onWheel);
      window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKey); window.removeEventListener('blur', onBlur); document.removeEventListener('visibilitychange', onBlur);
      scene.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose?.(); const mm = m.material as THREE.Material | THREE.Material[] | undefined; if (Array.isArray(mm)) mm.forEach((x) => x.dispose()); else mm?.dispose?.(); });
      videos.forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); });
      pmrem.dispose(); composer.dispose(); renderer.dispose();
    },
  };
}
