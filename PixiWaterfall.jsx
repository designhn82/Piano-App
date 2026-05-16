import React, { useEffect, useRef } from "react";
import * as PIXI from "pixi.js";

// HỆ MÀU: Cyan (Tay phải) & Magenta (Tay trái) rực rỡ
const RIGHT = 0x00ffff;
const LEFT = 0xff00ff;
const TARGET = 0xffffff;
const HIT_COLOR = 0x00ffff;
const WHITE = 0xffffff;

// Bảng màu hạt lấp lánh
const SPARK_COLORS = [0x00ffff, 0xff00ff, 0xffffff, 0x00ffcc, 0xff66ff];
const WHITE_PCS = new Set([0, 2, 4, 5, 7, 9, 11]);

// Hằng số cấu hình (thay thế magic numbers)
const HIT_Y_OFFSET       = 25;   // px từ đáy canvas đến đường hit
const VIEW_WINDOW        = 2200; // ticks hiển thị trong khung nhìn
const LOOK_BEHIND_TICKS  = 120;  // ticks nhìn về trước
const LOOK_AHEAD_TICKS   = 2500; // ticks nhìn về sau
const HIT_TOLERANCE      = 22;   // ticks để coi là "hit"
const NEAR_TICKS         = 250;  // ticks để hiệu ứng "near"
const WAVE_SPEED         = 0.0035; // tốc độ sóng hitline
const HIT_CACHE_MAX      = 2000;   // giới hạn cache trước khi purge
const LABEL_RENDER_MAX   = 60;     // số nốt tối đa được vẽ label
const MAX_POOL_SIZE      = 400;    // giới hạn kích thước pool tái chế

// FIX #4: isMobile được tính động, không bị đóng băng lúc load
function getIsMobile() {
  return typeof window !== "undefined" && window.innerWidth <= 820;
}

// Giới hạn đối tượng theo thiết bị (tính lại mỗi lần resize qua getter)
function getLimits() {
  const m = getIsMobile();
  return {
    MAX_EVENTS : m ? 60  : 95,
    MAX_NOTES  : m ? 80  : 180,
    MAX_PLUME  : m ? 100 : 250,
    MAX_FLASH  : m ? 25  : 60,
    MAX_STRIPS : m ? 15  : 40,
  };
}

function countWhiteBefore(midi) {
  let count = 0;
  for (let m = 21; m < midi; m += 1) {
    const pc = ((m % 12) + 12) % 12;
    if (WHITE_PCS.has(pc)) count += 1;
  }
  return count;
}

function midiToX(midi, width) {
  const m = Math.max(21, Math.min(108, midi));
  const pc = ((m % 12) + 12) % 12;
  const whiteW = width / 52;

  if (WHITE_PCS.has(pc)) return (countWhiteBefore(m) + 0.5) * whiteW;

  let prev = m - 1;
  while (prev >= 21 && !WHITE_PCS.has(((prev % 12) + 12) % 12)) prev -= 1;
  let next = m + 1;
  while (next <= 108 && !WHITE_PCS.has(((next % 12) + 12) % 12)) next += 1;

  return (((countWhiteBefore(prev) + 0.5) * whiteW) + ((countWhiteBefore(next) + 0.5) * whiteW)) / 2;
}

// Bỏ số quãng tám, chỉ lấy chữ cái
function noteName(midi) {
  const names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  return names[((midi % 12) + 12) % 12];
}

// THUẬT TOÁN TÁCH MÀU SIÊU CHỐNG LỖI (3-Layer Fallback)
function colorOf(note, isTarget) {
  if (isTarget) return TARGET;

  // 1. Ưu tiên đọc Staff (Khuông nhạc)
  if (note.staff === 2) return LEFT;
  if (note.staff === 1) return RIGHT;

  // 2. Nếu không có Staff, đọc theo Track
  if (note.track !== undefined) {
    return note.track === 1 ? LEFT : RIGHT;
  }

  // 3. Chốt hạ: Cưa đôi bàn phím ở nốt C4 (Pitch 60)
  return note.pitch < 60 ? LEFT : RIGHT;
}

// 1. Texture Sương mù (Glow)
function makeRadialTexture(app, size = 192) {
  const g = new PIXI.Graphics();
  const c = size / 2;
  g.beginFill(WHITE, 0.015); g.drawCircle(c, c, size * 0.50); g.endFill();
  g.beginFill(WHITE, 0.040); g.drawCircle(c, c, size * 0.38); g.endFill();
  g.beginFill(WHITE, 0.090); g.drawCircle(c, c, size * 0.26); g.endFill();
  g.beginFill(WHITE, 0.250); g.drawCircle(c, c, size * 0.14); g.endFill();
  g.beginFill(WHITE, 1.000); g.drawCircle(c, c, size * 0.03); g.endFill();
  const tex = app.renderer.generateTexture(g);
  g.destroy();
  return tex;
}

// 2. Texture Hạt tia lửa
function makeSparkTexture(app) {
  const g = new PIXI.Graphics();
  g.beginFill(WHITE, 0.15); g.drawCircle(16, 16, 14); g.endFill();
  g.beginFill(WHITE, 0.40); g.drawCircle(16, 16, 7);  g.endFill();
  g.beginFill(WHITE, 1.00); g.drawCircle(16, 16, 2.5);g.endFill();
  const tex = app.renderer.generateTexture(g);
  g.destroy();
  return tex;
}

// 3. Texture Vệt khói
function makeStripTexture(app) {
  const g = new PIXI.Graphics();
  g.beginFill(WHITE, 0.15); g.drawRect(0, 0, 8, 140);   g.endFill();
  g.beginFill(WHITE, 0.70); g.drawRect(2, 0, 4, 140);   g.endFill();
  g.beginFill(WHITE, 1.00); g.drawRect(3.5, 0, 1, 140); g.endFill();
  const tex = app.renderer.generateTexture(g);
  g.destroy();
  return tex;
}

// 4. Texture Nốt Pha lê
function makeNoteTexture(app, color, width = 54, height = 300) {
  const g = new PIXI.Graphics();
  const r = width * 0.2;

  g.beginFill(color, 0.85);
  g.drawRoundedRect(0, 0, width, height, r);
  g.endFill();

  g.beginFill(WHITE, 0.25);
  g.drawRoundedRect(width * 0.18, 4, width * 0.64, height - 8, r * 0.8);
  g.endFill();

  g.beginFill(WHITE, 0.75);
  g.drawRoundedRect(width * 0.22, 2, width * 0.56, Math.max(10, height * 0.1), r * 0.5);
  g.endFill();

  g.lineStyle(1.5, WHITE, 0.45);
  g.drawRoundedRect(0, 0, width, height, r);

  const tex = app.renderer.generateTexture(g);
  g.destroy();
  return tex;
}

// HỢP NHẤT HIỆU ỨNG (BATCH IMPACT)
function spawnBatchImpact({ flashes, plume, strips, textures, batchGroup, hitY, strong, primaryColor, limits }) {
  const { glowTex, sparkTex, stripTex } = textures;
  const isMobile = getIsMobile();

  let minX = Infinity, maxX = -Infinity;

  batchGroup.forEach(n => {
    if (n.x < minX) minX = n.x;
    if (n.x > maxX) maxX = n.x;
  });

  const noteW   = batchGroup[0].w;
  const centerX = (minX + maxX) / 2;
  const spread  = Math.max(noteW, (maxX - minX) * 0.8);

  // 1. Quầng sáng (Glow Pad)
  if (flashes.children.length < limits.MAX_FLASH) {
    const pad = new PIXI.Sprite(glowTex);
    pad.anchor.set(0.5);
    pad.tint   = primaryColor;
    pad.x      = centerX;
    pad.y      = hitY - 8;
    pad.width  = spread + noteW * (strong ? 8.0 : 5.0);
    pad.height = strong ? 90 : 60;
    pad.alpha  = strong ? 0.45 : 0.25;
    pad.life    = strong ? 24 : 16;
    pad.maxLife = pad.life;
    pad.vy      = -0.05;
    flashes.addChild(pad);
  }

  // 2. Tia lửa (Sparks)
  const count = strong ? (isMobile ? 8 : 16) : (isMobile ? 4 : 8);
  for (let i = 0; i < count && plume.children.length < limits.MAX_PLUME; i += 1) {
    const p = new PIXI.Sprite(sparkTex);
    p.anchor.set(0.5);
    p.tint    = Math.random() < 0.25 ? WHITE : primaryColor;
    p.x       = centerX + (Math.random() - 0.5) * (spread + noteW * 1.5);
    p.y       = hitY - 6 + (Math.random() - 0.5) * 6;
    p.scale.set(0.12 + Math.random() * 0.25);
    p.alpha   = strong ? 0.9 : 0.7;
    p.vx      = (Math.random() - 0.5) * 5.0;
    p.vy      = -(3.5 + Math.random() * 6.5);
    p.gravity = 0.15;
    p.life    = 35 + Math.random() * 25;
    p.maxLife = p.life;
    plume.addChild(p);
  }

  // 3. Vệt khói (Smoke Strips)
  if (Math.random() < (isMobile ? 0.2 : 0.4) && strips.children.length < limits.MAX_STRIPS) {
    const s = new PIXI.Sprite(stripTex);
    s.anchor.set(0.5, 1);
    s.tint    = Math.random() < 0.2 ? WHITE : primaryColor;
    s.x       = centerX + (Math.random() - 0.5) * spread;
    s.y       = hitY;
    s.scale.x = 0.2 + Math.random() * 0.5;
    s.scale.y = 0.3 + Math.random() * 0.6;
    s.alpha   = 0.7 + Math.random() * 0.2;
    s.vy      = -(7.0 + Math.random() * 5.0);
    s.life    = 24 + Math.random() * 12;
    s.maxLife = s.life;
    strips.addChild(s);
  }
}

export default function PixiWaterfall({
  events        = [],
  currentTick   = 0,
  activePitches = [],
  practiceMode  = false,
  targetEvent   = null,
  height        = 500
}) {
  const hostRef = useRef(null);
  const appRef  = useRef(null);
  const dataRef = useRef({ events, currentTick, activePitches, practiceMode, targetEvent });

  useEffect(() => {
    dataRef.current = { events, currentTick, activePitches, practiceMode, targetEvent };
  }, [events, currentTick, activePitches, practiceMode, targetEvent]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || appRef.current) return;

    const app = new PIXI.Application({
      width          : Math.max(960, host.clientWidth || 1280),
      height,
      backgroundColor: 0x0a1128,
      antialias      : true,
      resolution     : Math.min(2, window.devicePixelRatio || 1),
      autoDensity    : true,
      eventMode      : "none"
    });

    appRef.current = app;
    host.innerHTML = "";
    host.appendChild(app.view);

    const bg      = new PIXI.Graphics();
    const lanes   = new PIXI.Graphics();
    const ambient = new PIXI.Container();
    const beams   = new PIXI.Container();
    const notes   = new PIXI.Container();
    const labels  = new PIXI.Container();
    const flashes = new PIXI.Container();
    const plume   = new PIXI.Container();
    const strips  = new PIXI.Container();
    const hitLine = new PIXI.Container();

    const ADD = PIXI.BLEND_MODES?.ADD ?? "add";
    ambient.blendMode = ADD;
    beams.blendMode   = ADD;
    flashes.blendMode = ADD;
    plume.blendMode   = ADD;
    strips.blendMode  = ADD;
    hitLine.blendMode = ADD;

    app.stage.addChild(bg, lanes, ambient, beams, notes, labels, flashes, plume, strips, hitLine);

    const glowTex   = makeRadialTexture(app, 192);
    const sparkTex  = makeSparkTexture(app);
    const stripTex  = makeStripTexture(app);
    const texRight  = makeNoteTexture(app, RIGHT);
    const texLeft   = makeNoteTexture(app, LEFT);
    const texTarget = makeNoteTexture(app, TARGET);

    const textures = { glowTex, sparkTex, stripTex };

    // FIX #3: hitCache dùng Map<batchId, tick> để dọn entry cũ thay vì xóa toàn bộ
    const hitCache = new Map();

    // HỆ THỐNG TÁI CHẾ (Object Pooling)
    const graphicsPool = [];
    const spritePool   = [];
    const labelPool    = []; // pool riêng cho PIXI.Text để tránh tạo mới mỗi frame

    function getGraphics() {
      return graphicsPool.pop() || new PIXI.Graphics();
    }

    function getSprite(tex) {
      const s = spritePool.pop() || new PIXI.Sprite();
      s.texture = tex;
      return s;
    }

    function recycleContainer(container) {
      while (container.children.length > 0) {
        const child = container.removeChildAt(0);
        if (child instanceof PIXI.Graphics) {
          child.clear();
          // Giới hạn pool để tránh memory leak khi re-mount
          if (graphicsPool.length < MAX_POOL_SIZE) graphicsPool.push(child);
          else child.destroy(true);
        } else if (child instanceof PIXI.Sprite) {
          child.alpha = 1; child.tint = 0xFFFFFF; child.scale.set(1);
          if (spritePool.length < MAX_POOL_SIZE) spritePool.push(child);
          else child.destroy(true);
        } else {
          child.destroy({ children: true });
        }
      }
    }

    const labelStyle = new PIXI.TextStyle({
      fontFamily      : "Arial, sans-serif",
      fontSize        : 12,
      fontWeight      : "900",
      fill            : WHITE,
      stroke          : 0x020617,
      strokeThickness : 4,
      dropShadow      : true,
      dropShadowColor : 0x000000,
      dropShadowAlpha : 0.8,
      dropShadowBlur  : 4,
      dropShadowDistance: 1
    });

    function textureOf(note, isTarget) {
      if (isTarget) return texTarget;
      return colorOf(note, isTarget) === LEFT ? texLeft : texRight;
    }

    function drawBase() {
      const w    = app.screen.width;
      const h    = app.screen.height;
      const hitY = h - HIT_Y_OFFSET;
      // FIX #4: tính isMobile tại thời điểm resize
      const isMobile = getIsMobile();

      bg.clear();
      bg.beginFill(0x0a1128, 1);
      bg.drawRect(0, 0, w, h);
      bg.endFill();

      lanes.clear();
      for (let i = 0; i <= 52; i += 1) {
        const x = (i / 52) * w;
        lanes.lineStyle(1, 0x1e3a8a, i % 7 === 0 ? 0.45 : 0.15);
        lanes.moveTo(x, 0);
        lanes.lineTo(x, h);
      }

      ambient.removeChildren();

      const fog1 = new PIXI.Sprite(glowTex);
      fog1.anchor.set(0.5); fog1.tint = RIGHT;
      fog1.x = w * 0.65; fog1.y = hitY + 10;
      fog1.width = w * 1.5; fog1.height = 200; fog1.alpha = 0.16;
      ambient.addChild(fog1);

      const fog2 = new PIXI.Sprite(glowTex);
      fog2.anchor.set(0.5); fog2.tint = LEFT;
      fog2.x = w * 0.35; fog2.y = hitY + 10;
      fog2.width = w * 1.2; fog2.height = 180; fog2.alpha = 0.14;
      ambient.addChild(fog2);

      hitLine.removeChildren();

      const segments = isMobile ? 40 : 80;
      const segW = w / segments;

      for (let i = 0; i < segments; i++) {
        const waveGlow = new PIXI.Sprite(glowTex);
        waveGlow.tint       = HIT_COLOR;
        waveGlow.anchor.set(0.5);
        waveGlow.x          = i * segW + segW / 2;
        waveGlow.y          = hitY;
        waveGlow.width      = segW * 4.5;
        waveGlow.baseHeight = 35;
        waveGlow.height     = 35;
        waveGlow.phase      = i * 0.15;
        waveGlow.isWaveGlow = true;
        hitLine.addChild(waveGlow);

        const waveCore = new PIXI.Graphics();
        waveCore.beginFill(WHITE, 1);
        waveCore.drawRect(0, 0, segW + 1.5, 3.0);
        waveCore.endFill();
        waveCore.pivot.set((segW + 1.5) / 2, 1.5);
        waveCore.x          = i * segW + segW / 2;
        waveCore.y          = hitY;
        waveCore.phase      = i * 0.15;
        waveCore.isWaveCore = true;
        hitLine.addChild(waveCore);
      }
    }

    drawBase();

    function visibleEvents(list, tick) {
      const out = [];
      const limits = getLimits();
      for (let i = 0; i < list.length; i += 1) {
        const ev = list[i];
        if (ev.tick < tick - LOOK_BEHIND_TICKS) continue;
        if (ev.tick > tick + LOOK_AHEAD_TICKS)  break;
        out.push(ev);
        if (out.length >= limits.MAX_EVENTS) break;
      }
      return out;
    }

    function render() {
      const state  = dataRef.current;
      const w      = app.screen.width;
      const h      = app.screen.height;
      const hitY   = h - HIT_Y_OFFSET;
      const active = new Set(state.activePitches || []);
      // FIX #4: limits dựa trên kích thước màn hình hiện tại
      const limits = getLimits();

      recycleContainer(beams);
      recycleContainer(notes);
      // Trả label về pool thay vì chỉ remove (tránh tạo PIXI.Text mới mỗi frame)
      while (labels.children.length > 0) {
        const lbl = labels.removeChildAt(0);
        if (labelPool.length < MAX_POOL_SIZE) labelPool.push(lbl);
        else lbl.destroy();
      }

      const time = Date.now() * WAVE_SPEED;
      hitLine.children.forEach((child) => {
        if (child.phase !== undefined) {
          const wave1 = Math.sin(time + child.phase);
          if (child.isWaveGlow) {
            child.alpha  = 0.20 + 0.35 * Math.max(0, wave1);
            child.height = child.baseHeight + 20 * wave1;
          }
          if (child.isWaveCore) {
            child.alpha = 0.5 + 0.5 * Math.max(0, wave1);
          }
        }
      });

      const visible          = visibleEvents(state.events || [], state.currentTick);
      let rendered           = 0;
      const currentImpactBatch = [];

      for (const ev of visible) {
        if (rendered >= limits.MAX_NOTES) break;

        const yBottom = hitY - ((ev.tick - state.currentTick) / VIEW_WINDOW) * (h - 38);
        const isHit   = Math.abs(ev.tick - state.currentTick) <= HIT_TOLERANCE;
        const isNear  = ev.tick >= state.currentTick && ev.tick <= state.currentTick + NEAR_TICKS;

        for (const n of ev.notes || []) {
          if (rendered >= limits.MAX_NOTES) break;
          rendered += 1;

          const x       = midiToX(n.pitch, w);
          const pc      = ((n.pitch % 12) + 12) % 12;
          const isWhite = WHITE_PCS.has(pc);
          const whiteW  = w / 52;

          const isTarget = state.practiceMode && state.targetEvent?.tick === ev.tick;
          const strong   = active.has(n.pitch) || isTarget;

          const color = colorOf(n, isTarget);
          const tex   = textureOf(n, isTarget);

          const noteW = isWhite ? Math.max(18, whiteW * 0.64) : Math.max(13, whiteW * 0.46);

          // FIX #7: tính duration an toàn khi start/end undefined độc lập nhau
          const noteStart = n.start ?? ev.tick;
          const noteEnd   = n.end   ?? noteStart + 480;
          const duration  = noteEnd - noteStart;
          const rawHeight = (duration / VIEW_WINDOW) * (h - 38);
          const noteH     = Math.max(15, rawHeight - 8);

          const beam = getGraphics();
          beam.beginFill(color, strong ? 0.25 : 0.12);
          beam.drawRoundedRect(x - noteW * 0.20, yBottom - noteH * 0.02, noteW * 0.40, Math.max(0, hitY - yBottom + noteH * 0.04), noteW * 0.20);
          beam.endFill();
          beam.beginFill(color, strong ? 0.06 : 0.03);
          beam.drawRoundedRect(x - noteW * 0.6, yBottom, noteW * 1.2, Math.max(0, hitY - yBottom), noteW * 0.4);
          beam.endFill();
          beams.addChild(beam);

          if (isNear || strong) {
            const keyGlow = getSprite(glowTex);
            keyGlow.anchor.set(0.5); keyGlow.tint = color;
            keyGlow.x      = x; keyGlow.y = hitY - 12;
            keyGlow.width  = noteW * (strong ? 7.0 : 4.5);
            keyGlow.height = strong ? 70 : 45;
            keyGlow.alpha  = strong ? 0.35 : 0.15;
            beams.addChild(keyGlow);
          }

          const note = getSprite(tex);
          note.anchor.set(0.5, 1); note.x = x; note.y = yBottom;
          note.width  = noteW * (strong ? 1.20 : 1.05);
          note.height = noteH;
          notes.addChild(note);

          // Vẽ label trên tất cả nốt hiển thị (giới hạn LABEL_RENDER_MAX để tránh quá tải),
          // ưu tiên nốt strong luôn luôn có label dù đã vượt giới hạn.
          // Label được tái sử dụng qua labelPool thay vì tạo mới mỗi frame.
          if (strong || rendered <= LABEL_RENDER_MAX) {
            const label = labelPool.pop() || new PIXI.Text("", labelStyle);
            label.text = noteName(n.pitch);
            label.anchor.set(0.5);
            label.x = x;
            label.y = yBottom - Math.min(noteH * 0.50, 42);
            labels.addChild(label);
          }

          if (isHit || strong) {
            currentImpactBatch.push({ tick: ev.tick, pitch: n.pitch, x, w: noteW, color, strong });
          }
        }
      }

      if (currentImpactBatch.length > 0) {
        const groups = {};
        currentImpactBatch.forEach(item => {
          const key = `${item.tick}_${item.color}`;
          if (!groups[key]) groups[key] = [];
          groups[key].push(item);
        });

        Object.keys(groups).forEach(keyStr => {
          const group   = groups[keyStr];
          const batchId = `batch_${keyStr}_${group[0].pitch}`;

          if (!hitCache.has(batchId)) {
            const isStrong = group.some(n => n.strong);
            spawnBatchImpact({
              flashes, plume, strips,
              textures,
              batchGroup   : group,
              hitY,
              strong       : isStrong,
              primaryColor : group[0].color,
              limits
            });
            // FIX #3: simpan tick agar bisa dibersihkan berdasarkan waktu
            hitCache.set(batchId, state.currentTick);
          }
        });
      }

      // FIX #3: bersihkan entry yang sudah lewat jauh (bukan clear semua)
      if (hitCache.size > HIT_CACHE_MAX) {
        const expireBefore = state.currentTick - LOOK_BEHIND_TICKS * 4;
        for (const [id, tick] of hitCache) {
          if (tick < expireBefore) hitCache.delete(id);
          if (hitCache.size <= HIT_CACHE_MAX / 2) break;
        }
      }

      // FIX #1: removeChild trước khi destroy để tránh memory leak
      for (const f of [...flashes.children]) {
        f.y += f.vy || 0;
        f.life -= 1;
        f.alpha = Math.max(0, (f.life / f.maxLife) * 0.85);
        if (f.life <= 0) {
          flashes.removeChild(f);
          f.destroy();
        }
      }

      for (const p of [...plume.children]) {
        p.life -= 1;
        p.x  += p.vx;
        p.y  += p.vy;
        p.vx *= 0.96;
        p.vy += p.gravity;
        p.alpha     = Math.max(0, (p.life / p.maxLife));
        p.scale.x  *= 0.98; p.scale.y *= 0.98;
        if (p.life <= 0) {
          plume.removeChild(p);
          p.destroy();
        }
      }
      // Guard thừa: giới hạn cứng nếu vì lý do nào đó plume vẫn quá lớn
      while (plume.children.length > limits.MAX_PLUME) {
        const child = plume.removeChildAt(0);
        child.destroy();
      }

      for (const s of [...strips.children]) {
        s.y += s.vy;
        s.life -= 1;
        s.alpha    = Math.max(0, (s.life / s.maxLife) * 0.85);
        s.scale.x += 0.02;
        s.scale.y += 0.01;
        if (s.life <= 0) {
          strips.removeChild(s);
          s.destroy();
        }
      }
      while (strips.children.length > limits.MAX_STRIPS) {
        const child = strips.removeChildAt(0);
        child.destroy();
      }
    }

    app.ticker.add(render);

    const onResize = () => {
      if (!appRef.current || !hostRef.current) return;
      // FIX #4: drawBase() tính lại isMobile nội bộ sau mỗi resize
      app.renderer.resize(Math.max(960, hostRef.current.clientWidth || 1280), height);
      drawBase();
    };

    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      if (appRef.current) {
        app.ticker.remove(render);
        // FIX #2: xóa pool trước khi destroy app để tránh dangling texture refs
        graphicsPool.forEach(g => { try { g.destroy(true); } catch (_) {} });
        graphicsPool.length = 0;
        spritePool.forEach(s => { try { s.destroy(true); } catch (_) {} });
        spritePool.length = 0;
        labelPool.forEach(l => { try { l.destroy(true); } catch (_) {} });
        labelPool.length = 0;
        app.destroy(true, { children: true, texture: true, baseTexture: true });
        appRef.current = null;
      }
    };
  }, [height]);

  return (
    <div
      className="waterfall-keyboard-fused"
      ref={hostRef}
      style={{
        width        : "100%",
        height,
        background   : "#000",
        borderRadius : "18px 18px 0 0",
        overflow     : "hidden"
      }}
    />
  );
}
