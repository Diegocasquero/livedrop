/* =====================================================================
 *  LiveDrop · app.js
 *  Una sola app, tres vistas según la URL:
 *    (sin parámetros)              → pantalla de inicio (crear/entrar a sala)
 *    ?view=mod&room=SALA&key=CLAVE → panel del moderador (edición)
 *    ?view=obs&room=SALA           → overlay transparente para OBS (solo lectura)
 *
 *  Modelo de datos en Realtime Database:
 *    rooms/{sala}/items/{id}  → { type, src|mediaId, x,y,w,h (%), z, visible, opacity,
 *                                  muted, volume, loop, playing, offset, startAt, ... }
 *    rooms/{sala}/media/{id}  → archivo subido en base64 (modo gratuito sin Storage)
 *    secrets/{sala}           → clave de la sala (nadie puede leerla)
 *    members/{sala}/{uid}     → editores autorizados (validados contra la clave)
 *
 *  Sincronización de reproducción: el moderador guarda "startAt" (hora del servidor)
 *  y "offset" (segundo de inicio). Cada cliente calcula la posición exacta con el
 *  reloj del servidor de Firebase y corrige la deriva si supera ~0.35 s.
 * ===================================================================== */

import { firebaseConfig, USE_FIREBASE_STORAGE, MAX_INLINE_MB, MAX_STORAGE_MB } from './config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getDatabase, ref, set, update, remove, onValue, get } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getStorage, ref as sRef, uploadBytesResumable, getDownloadURL, deleteObject } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js';

/* ------------------------------ utilidades ------------------------------ */
const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const round2 = v => Math.round(v * 100) / 100;
const num = (v, d) => (typeof v === 'number' && isFinite(v)) ? v : d;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const isMedia = t => t === 'video' || t === 'audio';
const MB = 1024 * 1024;
const DRIFT = 0.35;            // segundos de desfase tolerados antes de corregir
// Animaciones (se guardan por sala en rooms/{sala}/settings)
const FX_DEFAULT = { mode: 'move', ms: 800, fade: true, fadeMs: 350 };
const EASE = 'cubic-bezier(.22,.8,.24,1)';
const ICON = { video: '🎬', image: '🖼️', audio: '🔊', text: '🔤' };
const FONTS = {
  anton: "'Anton', Impact, sans-serif",
  impact: "Impact, 'Anton', 'Arial Black', sans-serif",
  bangers: "'Bangers', 'Comic Sans MS', cursive",
  comic: "'Comic Neue', 'Comic Sans MS', cursive",
  montserrat: "'Montserrat', 'Arial Black', sans-serif",
  inter: "'Inter', system-ui, sans-serif"
};
const EXT = {
  video: /\.(mp4|webm|mov|m4v|ogv)(\?|#|$)/i,
  image: /\.(png|jpe?g|gif|webp|avif|svg|bmp)(\?|#|$)/i,
  audio: /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus)(\?|#|$)/i
};
const detectType = url => Object.keys(EXT).find(t => EXT[t].test(url)) || null;
const typeFromMime = m => m?.startsWith('video/') ? 'video' : m?.startsWith('image/') ? 'image' : m?.startsWith('audio/') ? 'audio' : null;
const sanitizeRoom = r => (r || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
const isConfigured = c => !!(c && c.apiKey && c.databaseURL && !/PEGA/i.test(c.apiKey + c.databaseURL));
const buildUrl = p => `${location.origin}${location.pathname}?${new URLSearchParams(p)}`;
const fmtTime = s => { s = Math.max(0, Math.floor(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function hexToRgba(hex, a) {
  const h = (hex || '#000000').replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/./g, c => c + c) : h, 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function toast(msg, kind = 'info', ms = 3200) {
  const wrap = $('#toast-wrap'); if (!wrap) return;
  const t = document.createElement('div'); t.className = `toast ${kind}`; t.textContent = msg;
  wrap.append(t); setTimeout(() => t.remove(), ms);
}
function throttle(fn, ms) {
  let last = 0, timer = null, args = null;
  return (...a) => {
    args = a; const n = Date.now();
    if (n - last >= ms) { last = n; fn(...args); }
    else if (!timer) timer = setTimeout(() => { timer = null; last = Date.now(); fn(...args); }, ms - (n - last));
  };
}
function norm(v) {
  return {
    ...v,
    x: num(v.x, 35), y: num(v.y, 35), w: num(v.w, 30), h: num(v.h, 30), z: num(v.z, 0),
    opacity: clamp(num(v.opacity, 1), 0, 1), volume: clamp(num(v.volume, 1), 0, 1),
    visible: v.visible !== false, muted: !!v.muted, loop: !!v.loop, playing: !!v.playing,
    offset: num(v.offset, 0), startAt: num(v.startAt, 0), fit: v.fit || 'contain',
    fontSize: num(v.fontSize, 80), strokeWidth: num(v.strokeWidth, 6), bgAlpha: clamp(num(v.bgAlpha, 0.6), 0, 1)
  };
}

/* ------------------------------ rutas ------------------------------ */
const P = new URLSearchParams(location.search);
const VIEW = (P.get('view') || '').toLowerCase();
const ROOM = sanitizeRoom(P.get('room'));
const KEY = P.get('key') || '';
const rp = (p = '') => `rooms/${ROOM}` + (p ? `/${p}` : '');

/* ------------------------------ Firebase ------------------------------ */
let app, db, serverOffset = 0;
function initFirebase() {
  app = initializeApp(firebaseConfig);
  db = getDatabase(app);
  // Reloj del servidor: todos los clientes comparten la misma referencia de tiempo.
  onValue(ref(db, '.info/serverTimeOffset'), s => { serverOffset = s.val() || 0; });
}
const now = () => Date.now() + serverOffset;

/* Resuelve la fuente real de un elemento (URL directa o archivo guardado en la DB) */
const mediaCache = new Map();
function resolveSrc(it) {
  if (!it.mediaId) return Promise.resolve(it.src || '');
  if (!mediaCache.has(it.mediaId)) {
    mediaCache.set(it.mediaId, get(ref(db, rp(`media/${it.mediaId}`))).then(async snap => {
      const data = snap.val(); if (!data) return '';
      try { return URL.createObjectURL(await (await fetch(data)).blob()); } catch { return data; }
    }).catch(() => ''));
  }
  return mediaCache.get(it.mediaId);
}
const srcKey = it => it.mediaId ? `m:${it.mediaId}` : `u:${it.src || ''}`;

/* Posición (segundos) en la que DEBE estar un video/audio ahora mismo */
function mediaTime(it, dur) {
  let t = it.offset || 0;
  if (it.playing && it.startAt) t += Math.max(0, (now() - it.startAt) / 1000);
  if (dur) t = it.loop ? t % dur : Math.min(t, dur);
  return t;
}

/* ---------- Autoplay: OBS no bloquea audio; un navegador normal sí puede ---------- */
let audioLocked = false;
const lockListeners = new Set();
function safePlay(m) {
  let p; try { p = m.play(); } catch { return; }
  if (p && p.catch) p.catch(err => {
    if (err && err.name === 'NotAllowedError' && !m.muted) {
      // Política de autoplay: reproducimos en silencio y esperamos un clic para el audio.
      audioLocked = true; lockListeners.forEach(f => f(true));
      m.muted = true; m.play().catch(() => {});
    }
  });
}
function unlockAudio() { if (!audioLocked) return; audioLocked = false; lockListeners.forEach(f => f(false)); }
document.addEventListener('pointerdown', unlockAudio, true);
document.addEventListener('keydown', unlockAudio, true);

/* =====================================================================
 *  Stage: renderiza elementos en un contenedor 16:9 (OBS o vista previa)
 * ===================================================================== */
class Stage {
  constructor(el, opts = {}) {
    this.el = el; this.opts = opts; this.nodes = new Map(); this.items = {}; this.scale = 1;
    this.settings = { ...FX_DEFAULT }; this.fxAt = 0;      // fxAt = hora del último "pasar al vivo"
    new ResizeObserver(() => this.rescale()).observe(el);
    this.rescale();
    setInterval(() => this.syncAll(), 400);
  }
  get interactive() { return !!this.opts.interactive; }
  rescale() {
    this.scale = (this.el.clientHeight || window.innerHeight) / 1080;
    for (const n of this.nodes.values()) if (n.type === 'text') this.applyText(n, this.items[n.id]);
  }
  /* Duración de las animaciones para este cambio:
   *  - justo después de "pasar al vivo" con efecto Desplazar → todo se desliza (posición, tamaño y fundido)
   *  - en cualquier otro momento → solo fundido al aparecer/desaparecer (si está activado) */
  timing() {
    const s = this.settings, inMove = s.mode === 'move' && now() - this.fxAt < s.ms + 1500;
    return { geo: inMove ? s.ms : 0, fade: inMove ? s.ms : (s.fade ? s.fadeMs : 0) };
  }
  render(items, fxAt) {
    if (fxAt !== undefined) this.fxAt = fxAt || 0;
    const T = this.timing();
    const prev = this.items;
    this.items = items || {};
    for (const id of [...this.nodes.keys()]) if (!this.items[id]) this.destroy(id, prev[id]?.visible ? T.fade : 0);
    for (const [id, it] of Object.entries(this.items)) {
      let n = this.nodes.get(id);
      if (n && (n.type !== it.type || n.srcKey !== srcKey(it))) { this.destroy(id); n = null; }
      if (!n) n = this.create(id, it);
      this.apply(n, it, T);
    }
  }
  create(id, it) {
    const wrap = document.createElement('div');
    wrap.className = `item item-${it.type}`; wrap.dataset.id = id;
    const n = { id, type: it.type, wrap, media: null, textEl: null, srcKey: srcKey(it), lastSeek: -1e9, fresh: true, hideT: 0 };
    if (it.type === 'image') {
      const img = document.createElement('img');
      img.className = 'media'; img.draggable = false; img.alt = '';
      n.media = img; wrap.append(img);
      resolveSrc(it).then(u => { if (this.nodes.get(id) === n) img.src = u; });
    } else if (isMedia(it.type)) {
      const m = document.createElement(it.type);
      m.className = 'media'; m.preload = 'auto'; m.playsInline = true; m.muted = true;
      m.setAttribute('playsinline', '');
      ['loadedmetadata', 'canplay'].forEach(ev => m.addEventListener(ev, () => this.sync(id)));
      m.addEventListener('error', () => this.opts.onMediaError?.(id));
      n.media = m; wrap.append(m);
      if (it.type === 'audio' && this.interactive) {
        n.chip = document.createElement('div'); n.chip.className = 'audio-chip'; wrap.append(n.chip);
      }
      resolveSrc(it).then(u => { if (this.nodes.get(id) === n) { m.src = u; this.sync(id); } });
    } else {
      n.textEl = document.createElement('div'); n.textEl.className = 'text-content'; wrap.append(n.textEl);
    }
    if (this.interactive) {
      n.label = document.createElement('div'); n.label.className = 'item-label'; wrap.append(n.label);
      for (const h of ['nw', 'ne', 'sw', 'se']) {
        const d = document.createElement('div'); d.className = `handle h-${h}`; d.dataset.h = h; wrap.append(d);
      }
    }
    this.el.append(wrap); this.nodes.set(id, n);
    return n;
  }
  destroy(id, fadeMs = 0) {
    const n = this.nodes.get(id); if (!n) return;
    this.nodes.delete(id);
    const kill = () => {
      if (n.media && n.media.pause) { try { n.media.pause(); n.media.removeAttribute('src'); n.media.load(); } catch {} }
      n.wrap.remove();
    };
    if (fadeMs && !this.interactive && n.wrap.style.display !== 'none') {     // se desvanece antes de quitarse
      n.wrap.style.transition = `opacity ${fadeMs}ms ease`; n.wrap.style.opacity = '0';
      if (n.media?.pause) n.media.pause();
      setTimeout(kill, fadeMs + 30);
    } else kill();
  }
  apply(n, it, T = { geo: 0, fade: 0 }) {
    const w = n.wrap;
    const geoTr = T.geo ? ['left', 'top', 'width', 'height'].map(p => `${p} ${T.geo}ms ${EASE}`) : [];
    const setGeom = () => {
      if (this.opts.isDragging?.(n.id)) return;
      w.style.left = it.x + '%'; w.style.top = it.y + '%';
      w.style.width = it.w + '%'; w.style.height = it.h + '%';
    };
    w.style.zIndex = String(Math.round(it.z));
    if (this.interactive) {
      // panel: sin fundidos (respuesta inmediata); la vista "En vivo" del modo estudio sí muestra el desplazamiento
      w.style.transition = this.opts.animate?.() && T.geo ? geoTr.join(',') : '';
      n.fresh = false;
      setGeom();
      w.style.opacity = String(it.opacity);
      w.classList.toggle('is-hidden', !it.visible);
      w.classList.toggle('selected', this.opts.selected?.() === n.id);
      n.label.textContent = it.name || it.type;
      if (n.chip) n.chip.textContent = `🔊 ${it.name || 'Audio'}`;
    } else {
      const vis = it.visible && it.type !== 'audio';
      if (n.fresh) {                                   // recién creado: aparece en su sitio desde opacidad 0
        n.fresh = false; w.style.transition = 'none'; setGeom();
        w.style.opacity = T.fade ? '0' : String(it.opacity);
        w.style.display = vis ? '' : 'none';
        void w.offsetWidth;
      }
      const tr = [...geoTr]; if (T.fade) tr.push(`opacity ${T.fade}ms ease`);
      w.style.transition = tr.length ? tr.join(',') : 'none';
      setGeom();
      if (vis) {
        clearTimeout(n.hideT);
        if (w.style.display === 'none') { w.style.display = ''; if (T.fade) { w.style.opacity = '0'; void w.offsetWidth; } }
        w.style.opacity = String(it.opacity);
      } else if (w.style.display !== 'none') {
        if (T.fade) {                                  // se desvanece y luego se oculta
          w.style.opacity = '0'; clearTimeout(n.hideT);
          n.hideT = setTimeout(() => { w.style.display = 'none'; }, T.fade + 30);
        } else w.style.display = 'none';
      }
    }
    if (n.media && it.type !== 'audio') n.media.style.objectFit = it.fit;
    if (n.type === 'text') this.applyText(n, it);
    if (isMedia(n.type)) this.sync(n.id);
  }
  applyText(n, it) {
    if (!it || !n.textEl) return;
    const s = this.scale, t = n.textEl;
    t.textContent = it.text || '';
    t.style.color = it.color || '#ffffff';
    t.style.fontSize = `${it.fontSize * s}px`;
    t.style.fontFamily = FONTS[it.font] || FONTS.anton;
    t.style.fontWeight = it.bold ? '800' : '400';
    t.style.textAlign = it.align || 'center';
    t.style.justifyContent = it.align === 'left' ? 'flex-start' : it.align === 'right' ? 'flex-end' : 'center';
    t.style.webkitTextStroke = it.stroke ? `${Math.max(0.5, it.strokeWidth * s)}px ${it.strokeColor || '#000000'}` : '0';
    t.style.textShadow = it.shadow ? `0 ${4 * s}px ${14 * s}px rgba(0,0,0,.85)` : 'none';
    t.style.background = it.bgOn ? hexToRgba(it.bg || '#000000', it.bgAlpha) : 'transparent';
    t.style.padding = it.bgOn ? `${10 * s}px ${22 * s}px` : '0';
    t.style.borderRadius = `${14 * s}px`;
  }
  seek(n, t) {
    const m = n.media;
    if (m.seeking || performance.now() - n.lastSeek < 1200) return;   // evita tirones si hay buffering
    n.lastSeek = performance.now();
    try { m.currentTime = t; } catch {}
  }
  sync(id) {
    const n = this.nodes.get(id), it = this.items[id];
    if (!n || !it || !n.media || !n.media.play) return;
    const m = n.media;
    m.loop = it.loop;
    m.volume = it.volume;
    const wantMuted = !!(this.opts.forceMute?.() || it.muted || audioLocked);
    if (m.muted !== wantMuted) m.muted = wantMuted;
    if (!m.getAttribute('src')) return;
    const dur = isFinite(m.duration) && m.duration > 0 ? m.duration : null;
    const target = mediaTime(it, dur);
    const canSeek = m.readyState >= 1;
    if (!(it.visible && it.playing)) {                       // pausado u oculto
      if (!m.paused) m.pause();
      if (canSeek && Math.abs(m.currentTime - target) > 0.25) { n.lastSeek = -1e9; this.seek(n, target); }
      return;
    }
    if (dur && !it.loop && target >= dur - 0.05) { if (!m.paused) m.pause(); return; }   // ya terminó
    if (canSeek && Math.abs(m.currentTime - target) > DRIFT) this.seek(n, target);
    if (m.paused) safePlay(m);
  }
  syncAll() {
    for (const n of this.nodes.values()) if (isMedia(n.type)) this.sync(n.id);
    this.opts.onTick?.();
  }
  duration(id) {
    const m = this.nodes.get(id)?.media;
    return m && isFinite(m.duration) && m.duration > 0 ? m.duration : null;
  }
}

/* =====================================================================
 *  VISTA OBS (solo lectura, transparente)
 * ===================================================================== */
function bootObs() {
  $('#obs-root').hidden = false;
  if (!ROOM) return console.error('[LiveDrop] Falta ?room=nombre-de-sala en la URL de OBS');
  if (!isConfigured(firebaseConfig)) return console.error('[LiveDrop] Configura config.js con tus credenciales de Firebase');
  initFirebase();
  const stage = new Stage($('#obs-stage'));
  const hint = $('#audio-hint');
  lockListeners.add(locked => { hint.hidden = !locked; if (!locked) stage.syncAll(); });
  onValue(ref(db, rp('settings')), s => { stage.settings = { ...FX_DEFAULT, ...(s.val() || {}) }; });
  onValue(ref(db, rp('items')), snap => {
    const raw = snap.val() || {}, items = {};
    for (const [k, v] of Object.entries(raw)) if (v && v.type) items[k] = norm(v);
    stage.render(items, num(raw._fx?.at, 0));
  }, err => console.error('[LiveDrop] Error leyendo la sala:', err));
}

/* =====================================================================
 *  PANTALLA DE INICIO
 * ===================================================================== */
function showSetup() { $('#setup').hidden = false; }

function bootLanding() {
  if (!isConfigured(firebaseConfig)) return showSetup();
  $('#landing').hidden = false;
  const roomIn = $('#l-room'), keyIn = $('#l-key');
  if (ROOM) roomIn.value = ROOM;
  const refresh = () => {
    const r = sanitizeRoom(roomIn.value);
    $('#l-links').classList.toggle('hidden', !r);
    $('#l-obs').textContent = buildUrl({ view: 'obs', room: r });
  };
  roomIn.addEventListener('input', () => { const c = roomIn.selectionStart; roomIn.value = sanitizeRoom(roomIn.value); roomIn.setSelectionRange(c, c); refresh(); });
  $('#l-gen').addEventListener('click', () => {
    const a = new Uint8Array(9); crypto.getRandomValues(a);
    keyIn.value = btoa(String.fromCharCode(...a)).replace(/[+/=]/g, '').slice(0, 12);
    keyIn.type = 'text';
  });
  $('#landing-form').addEventListener('submit', e => {
    e.preventDefault();
    const r = sanitizeRoom(roomIn.value), k = keyIn.value.trim();
    if (!r || k.length < 4) return toast('Sala válida y clave de al menos 4 caracteres', 'error');
    location.href = buildUrl({ view: 'mod', room: r, key: k });
  });
  refresh();
}

/* =====================================================================
 *  PANEL DEL MODERADOR
 *  Escenas en Firebase:  rooms/{sala}/items  → EN VIVO (lo que lee OBS)
 *                        rooms/{sala}/draft  → BORRADOR (modo estudio, OBS no lo ve)
 * ===================================================================== */
async function bootMod() {
  if (!isConfigured(firebaseConfig)) return showSetup();
  initFirebase();
  $('#mod-root').hidden = false;
  document.title = `LiveDrop · ${ROOM}`;
  $('#room-name').textContent = ROOM;

  const SCENES = ['items', 'draft'];
  const SCENE_NAME = { items: 'En vivo', draft: 'Borrador' };
  const raw = { items: {}, draft: {} };      // datos tal cual llegan de Firebase (para deshacer)
  const scenes = { items: {}, draft: {} };   // datos normalizados (para pintar)
  let studio = false, target = 'items', items = scenes.items;   // "items" = escena que se está editando
  let sel = null, drag = null, monitor = false, ready = false;
  const autoHidden = new Set();

  const fatal = msg => {
    $('#auth-state').innerHTML = '';
    const s = document.createElement('span'); s.className = 'text-red-400 font-semibold'; s.textContent = '⛔ ' + msg;
    $('#auth-state').append(s); $('#a-submit').disabled = true; toast(msg, 'error', 9000);
  };
  const errToast = err => {
    const denied = /permission/i.test(err?.code || '') || /permission/i.test(err?.message || '');
    toast(denied ? 'Sin permiso: revisa la clave de sala o las reglas de Firebase.' : 'Error: ' + (err?.message || err), 'error');
  };
  const write = (scene, id, data) => ready ? update(ref(db, rp(`${scene}/${id}`)), data).catch(errToast) : Promise.resolve();

  /* ---------------- historial: Ctrl+Z / Ctrl+Y ---------------- */
  const hist = { undo: [], redo: [] };
  let lastRec = { key: null, t: 0 };
  const snap = scene => JSON.parse(JSON.stringify(raw[scene] || {}));
  function updHist() { $('#btn-undo').disabled = !hist.undo.length; $('#btn-redo').disabled = !hist.redo.length; }
  // Guarda el estado ANTES de un cambio. Cambios seguidos con la misma "key" (arrastrar, escribir, volumen) cuentan como uno.
  function record(scene, key = null) {
    const t = Date.now();
    if (key && lastRec.key === key && t - lastRec.t < 1200) { lastRec.t = t; return; }
    lastRec = { key, t };
    hist.undo.push({ scene, data: snap(scene) });
    if (hist.undo.length > 150) hist.undo.shift();
    hist.redo.length = 0; updHist();
  }
  async function undo() {
    const e = hist.undo.pop(); if (!e) return toast('Nada que deshacer');
    hist.redo.push({ scene: e.scene, data: snap(e.scene) }); lastRec = { key: null, t: 0 }; updHist();
    await set(ref(db, rp(e.scene)), e.data).catch(errToast);
    toast(`↶ Deshecho · ${SCENE_NAME[e.scene]}`);
  }
  async function redo() {
    const e = hist.redo.pop(); if (!e) return toast('Nada que rehacer');
    hist.undo.push({ scene: e.scene, data: snap(e.scene) }); lastRec = { key: null, t: 0 }; updHist();
    await set(ref(db, rp(e.scene)), e.data).catch(errToast);
    toast(`↷ Rehecho · ${SCENE_NAME[e.scene]}`);
  }
  // patch(): cambia un elemento de la escena que se edita. histKey=false → sin historial.
  const patch = (id, data, histKey) => { if (histKey !== false) record(target, histKey); return write(target, id, data); };

  /* ---------------- lienzos (en vivo + borrador) ---------------- */
  const mkStage = (el, scene) => new Stage(el, {
    interactive: true,
    isDragging: id => drag && drag.scene === scene && drag.id === id,
    selected: () => (target === scene ? sel : null),
    forceMute: () => scene === 'draft' || !monitor,          // el borrador nunca suena
    animate: () => scene === 'items' && studio && target !== 'items',   // ver el desplazamiento en la vista En vivo
    onMediaError: id => target === scene && toast(`No se pudo cargar "${scenes[scene][id]?.name || id}". ¿La URL es directa y pública?`, 'error', 5000)
  });
  const S = { items: mkStage($('#mod-stage'), 'items'), draft: mkStage($('#draft-stage'), 'draft') };
  const cur = () => S[target];

  /* ---- enlaces y botones de cabecera ---- */
  const obsUrl = buildUrl({ view: 'obs', room: ROOM });
  const modUrl = buildUrl({ view: 'mod', room: ROOM, key: KEY });
  const copy = async (text, label) => {
    try { await navigator.clipboard.writeText(text); toast(`${label} copiada ✔`, 'ok'); }
    catch { window.prompt('Copia esta URL:', text); }
  };
  $('#btn-copy-obs').onclick = () => copy(obsUrl, 'URL de OBS');
  $('#btn-copy-mod').onclick = () => copy(modUrl, 'URL de moderador');
  $('#btn-hide-all').onclick = () => ready && ops.hideAll();
  $('#btn-clear').onclick = () => ready && ops.clearAll();
  $('#btn-undo').onclick = () => ready && undo();
  $('#btn-redo').onclick = () => ready && redo();
  $('#btn-studio').onclick = () => ready && setStudio(!studio);
  $('#btn-copy-live').onclick = () => ready && copyLiveToDraft();
  let fx = { ...FX_DEFAULT };
  const saveFx = () => ready && set(ref(db, rp('settings')), fx).catch(errToast);
  $('#fx-fade').onchange = e => { fx.fade = e.target.checked; saveFx(); };
  const showFx = () => { $('#fx-fade').checked = fx.fade; };
  showFx();
  $$('#scene-tabs [data-scene]').forEach(b => b.onclick = () => setTarget(b.dataset.scene));
  updHist();

  const setBg = bg => {
    $$('.stage-preview').forEach(el => { el.classList.remove('bg-checker', 'bg-dark', 'bg-green'); el.classList.add(`bg-${bg}`); });
    $$('[data-bg]').forEach(b => b.classList.toggle('active', b.dataset.bg === bg));
    try { localStorage.setItem('livedrop-bg', bg); } catch {}
  };
  $$('[data-bg]').forEach(b => b.onclick = () => setBg(b.dataset.bg));
  let savedBg = 'checker'; try { savedBg = localStorage.getItem('livedrop-bg') || 'checker'; } catch {}
  setBg(savedBg);
  $('#monitor-audio').onchange = e => { monitor = e.target.checked; S.items.syncAll(); };

  /* ---------------- modo estudio ---------------- */
  const layersEl = $('#layers');
  const rows = new Map();
  const propsBox = $('#props');
  let propsFor = null;

  function applyLayout() {
    items = scenes[target];
    $('#draft-wrap').hidden = !studio;
    $('#studio-bar').hidden = !studio;
    $('#scene-tabs').hidden = !studio;
    $('#stages').classList.toggle('studio', studio);
    $$('.scene-tag').forEach(t => t.hidden = !studio);
    for (const sc of SCENES) {
      S[sc].el.classList.toggle('readonly', studio && target !== sc);
      S[sc].el.parentElement.classList.toggle('is-target', studio && target === sc);
    }
    $('#btn-studio').classList.toggle('active', studio);
    $('#btn-studio').textContent = studio ? '🎬 Modo estudio: ON' : '🎬 Modo estudio';
    $$('#scene-tabs [data-scene]').forEach(b => b.classList.toggle('active', b.dataset.scene === target));
    $('#a-submit').textContent = target === 'draft' ? 'Añadir al borrador' : 'Añadir al stream (en vivo)';
    $('#monitor-label').textContent = studio ? 'Escuchar en vivo' : 'Escuchar preview';
    S.draft.render(studio ? scenes.draft : {});
    S.items.render(scenes.items);
    renderLayers(); renderProps();
  }
  function resetEditUI() {
    sel = null; drag = null; propsFor = null;
    rows.forEach(r => r.remove()); rows.clear();
  }
  function setTarget(t) { if (t === target) return; target = t; resetEditUI(); applyLayout(); }
  function setStudio(on) {
    studio = on;
    try { localStorage.setItem(`livedrop-studio-${ROOM}`, on ? '1' : '0'); } catch {}
    const liveCopy = Object.fromEntries(Object.entries(raw.items || {}).filter(([k]) => !k.startsWith('_')));
    if (on && !Object.keys(raw.draft).length && Object.keys(liveCopy).length)
      set(ref(db, rp('draft')), liveCopy).catch(errToast);       // el borrador arranca como copia del vivo
    target = on ? 'draft' : 'items';
    resetEditUI(); applyLayout();
    if (on) toast('Modo estudio: arrastra un elemento del BORRADOR al lienzo EN VIVO para mandarlo');
  }
  // Manda UN elemento del borrador al vivo (al soltarlo en el lienzo EN VIVO o con el botón 📤).
  function sendToLive(id, pos) {
    const d = raw.draft[id]; if (!d) return;
    const l = raw.items[id], t = now();
    const o = { ...d, visible: true };
    if (pos) { o.x = round2(pos.x); o.y = round2(pos.y); }
    if (isMedia(o.type)) {
      if (l && l.visible !== false && l.playing && srcKey(l) === srcKey(o)) {      // ya sonaba en vivo: no se corta
        o.playing = true; o.offset = num(l.offset, 0); o.startAt = num(l.startAt, t);
      } else { o.playing = true; o.offset = 0; o.startAt = t; }                    // entra al vivo: arranca desde 0
    }
    o.z = l ? num(l.z, 0) : Math.max(0, ...Object.values(scenes.items).map(i => i.z)) + 1;
    const u = { [id]: o };
    if (l && l.visible !== false) u._fx = { at: t };          // si ya estaba en vivo, se desliza a su nuevo sitio
    record('items');
    update(ref(db, rp('items')), u).then(() => toast(`📤 "${o.name || o.type}" enviado al vivo`, 'ok')).catch(errToast);
  }
  function copyLiveToDraft() {
    record('draft');
    const copyIt = Object.fromEntries(Object.entries(raw.items || {}).filter(([k]) => !k.startsWith('_')));
    set(ref(db, rp('draft')), copyIt).then(() => toast('⇦ Vivo copiado al borrador')).catch(errToast);
  }
  /* ---------------- autenticación + validación de la clave ---------------- */
  if (KEY.length < 4) return fatal('La clave debe tener al menos 4 caracteres.');
  const auth = getAuth(app);
  try { await signInAnonymously(auth); }
  catch (e) { return fatal('Activa "Anónimo" en Firebase → Authentication → Método de acceso. (' + (e.code || e.message) + ')'); }
  const uid = auth.currentUser.uid;
  try { await set(ref(db, `secrets/${ROOM}`), KEY); } catch { /* la sala ya existe: es normal */ }
  try { await set(ref(db, `members/${ROOM}/${uid}`), KEY); }
  catch { return fatal('Clave incorrecta para esta sala (o no publicaste las reglas de database.rules.json).'); }
  ready = true;
  $('#auth-state').textContent = '✔ Editor autorizado';
  $('#auth-state').className = 'text-xs text-emerald-400';

  /* ---------------- operaciones ---------------- */
  const maxZ = () => Math.max(0, ...Object.values(items).map(i => i.z));
  const minZ = () => Math.min(0, ...Object.values(items).map(i => i.z));
  const isEnded = (it, d) => !!(d && !it.loop && mediaTime(it, d) >= d - 0.1);
  const sendVol = throttle((sc, id, v) => write(sc, id, { volume: v }), 60);

  const ops = {
    visible(id) {
      const it = items[id]; if (!it) return;
      if (it.visible) patch(id, { visible: false, playing: false, offset: 0 });
      else patch(id, isMedia(it.type) ? { visible: true, playing: true, offset: 0, startAt: now() } : { visible: true });
    },
    restart(id) { patch(id, { playing: true, offset: 0, startAt: now() }); },
    pause(id) {
      const it = items[id], d = cur().duration(id);
      if (it.playing && !isEnded(it, d)) patch(id, { playing: false, offset: mediaTime(it, d) });
      else patch(id, { playing: true, offset: isEnded(it, d) ? 0 : (it.playing ? 0 : it.offset), startAt: now() });
    },
    loop(id) { const it = items[id]; patch(id, { loop: !it.loop, offset: mediaTime(it, cur().duration(id)), startAt: now() }); },
    mute(id) { patch(id, { muted: !items[id].muted }); },
    tolive(id) { sendToLive(id); },
    front(id) { patch(id, { z: maxZ() + 1 }); },
    back(id) { patch(id, { z: minZ() - 1 }); },
    del(id) {
      const it = items[id]; if (!it) return;
      record(target);
      remove(ref(db, rp(`${target}/${id}`))).catch(errToast);   // el archivo se conserva para poder deshacer
      if (sel === id) select(null);
      toast(`🗑️ "${it.name || it.type}" eliminado · Ctrl+Z para deshacer`);
    },
    dup(id) {
      const it = raw[target][id]; if (!it) return;
      const nid = newId();
      const c = { ...it, name: (it.name || it.type) + ' (copia)', x: num(it.x, 35) + 3, y: num(it.y, 35) + 3, z: maxZ() + 1, createdAt: now() };
      if (isMedia(it.type)) Object.assign(c, { startAt: now(), offset: 0 });
      record(target);
      set(ref(db, rp(`${target}/${nid}`)), c).then(() => select(nid)).catch(errToast);
    },
    hideAll() {                                   // botón de pánico: siempre actúa sobre EN VIVO
      const u = {};
      for (const id of Object.keys(scenes.items)) { u[`${id}/visible`] = false; u[`${id}/playing`] = false; u[`${id}/offset`] = 0; }
      if (!Object.keys(u).length) return;
      record('items');
      update(ref(db, rp('items')), u).then(() => toast('🙈 Todo oculto en vivo · Ctrl+Z para deshacer')).catch(errToast);
    },
    async clearAll() {
      if (!confirm('¿Eliminar TODO de la sala (en vivo, borrador y archivos subidos)? No se puede deshacer.')) return;
      const idx = (await get(ref(db, rp('mediaIndex'))).catch(() => null))?.val() || {};
      await remove(ref(db, rp())).catch(errToast);
      Object.values(idx).forEach(i => i?.path && deleteObject(sRef(getStorage(app), i.path)).catch(() => {}));
      hist.undo.length = 0; hist.redo.length = 0; updHist();
      select(null); toast('Sala vaciada', 'ok');
    }
  };

  // Limpia archivos subidos que ya no usa ninguna escena (se ejecuta al abrir el panel).
  async function gcMedia() {
    try {
      const [ix, a, b] = await Promise.all(['mediaIndex', 'items', 'draft'].map(p => get(ref(db, rp(p)))));
      const used = new Set();
      for (const sc of [a.val() || {}, b.val() || {}]) for (const it of Object.values(sc)) { if (it?.mediaId) used.add(it.mediaId); if (it?.assetId) used.add(it.assetId); }
      const cutoff = now() - 10 * 60 * 1000;
      for (const [id, info] of Object.entries(ix.val() || {})) {
        if (used.has(id) || num(info?.at, 0) > cutoff) continue;
        remove(ref(db, rp(`media/${id}`))).catch(() => {});
        remove(ref(db, rp(`mediaIndex/${id}`))).catch(() => {});
        if (info?.path) deleteObject(sRef(getStorage(app), info.path)).catch(() => {});
      }
    } catch {}
  }

  /* ---------------- selección ---------------- */
  function select(id) {
    sel = id && items[id] ? id : null;
    for (const sc of SCENES) for (const n of S[sc].nodes.values()) n.wrap.classList.toggle('selected', sc === target && n.id === sel);
    renderLayers(); renderProps();
  }

  /* ---------------- arrastrar y redimensionar ---------------- */
  const sendGeom = throttle((sc, id, g) => write(sc, id, g), 45);
  const clearGuides = () => $$('.guide').forEach(g => g.remove());
  const addGuide = (el, dir, pct) => {
    const g = document.createElement('div'); g.className = `guide ${dir}`;
    g.style[dir === 'v' ? 'left' : 'top'] = pct >= 100 ? 'calc(100% - 1px)' : pct + '%';
    el.append(g);
  };
  function snapMove(g, rect, el) {
    clearGuides();
    const tx = 8 / rect.width * 100, ty = 8 / rect.height * 100;
    for (const [line, pos] of [[0, g.x], [50, g.x + g.w / 2], [100, g.x + g.w]])
      if (Math.abs(pos - line) < tx) { g.x += line - pos; addGuide(el, 'v', line); break; }
    for (const [line, pos] of [[0, g.y], [50, g.y + g.h / 2], [100, g.y + g.h]])
      if (Math.abs(pos - line) < ty) { g.y += line - pos; addGuide(el, 'h', line); break; }
  }
  function resizeGeom(s, h, dx, dy, keep) {
    let w = s.w + (h.includes('e') ? dx : -dx);
    let hh = s.h + (h.includes('s') ? dy : -dy);
    if (keep) { const r = s.w / s.h; if (Math.abs(w / s.w) >= Math.abs(hh / s.h)) hh = w / r; else w = hh * r; }
    w = Math.max(1.5, w); hh = Math.max(1.5, hh);
    return { x: h.includes('w') ? s.x + s.w - w : s.x, y: h.includes('n') ? s.y + s.h - hh : s.y, w, h: hh };
  }
  for (const sc of SCENES) S[sc].el.addEventListener('pointerdown', e => {
    if (e.button !== 0 || (studio && sc !== target)) return;
    const el = S[sc].el, wrap = e.target.closest('.item');
    if (!wrap) return select(null);
    const id = wrap.dataset.id, it = items[id]; if (!it) return;
    if (sel !== id) select(id);
    e.preventDefault();
    const ir = wrap.getBoundingClientRect();
    drag = {
      scene: sc, el, id, wrap, h: e.target.dataset.h || null, px: e.clientX, py: e.clientY, rect: el.getBoundingClientRect(),
      s: { x: it.x, y: it.y, w: it.w, h: it.h }, g: null, keep: it.type === 'image' || it.type === 'video',
      canExport: studio && sc === 'draft' && !e.target.dataset.h,          // se puede soltar en EN VIVO
      gx: e.clientX - ir.left, gy: e.clientY - ir.top, ghost: null, cx: e.clientX, cy: e.clientY
    };
    try { wrap.setPointerCapture(e.pointerId); } catch {}
  });
  const inRect = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  function makeGhost(wrap, scale) {
    const r = wrap.getBoundingClientRect();
    const g = wrap.cloneNode(true);
    g.className = 'item drag-ghost'; g.removeAttribute('data-id');
    g.querySelectorAll('.handle, .item-label, audio').forEach(x => x.remove());
    const v = wrap.querySelector('video'), gv = g.querySelector('video');
    if (v && gv) {                     // foto del frame actual del video
      const c = document.createElement('canvas'); c.width = v.videoWidth || 320; c.height = v.videoHeight || 180;
      try { c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); } catch {}
      c.className = 'media'; c.style.objectFit = v.style.objectFit || 'contain'; gv.replaceWith(c);
    }
    Object.assign(g.style, { left: '0px', top: '0px', width: r.width * scale + 'px', height: r.height * scale + 'px', transition: 'none', opacity: '' });
    document.body.append(g);
    return g;
  }
  window.addEventListener('pointermove', e => {
    if (!drag) return;
    drag.cx = e.clientX; drag.cy = e.clientY;
    if (drag.canExport) {
      const outside = !inRect(drag.rect, e.clientX, e.clientY);
      const liveR = S.items.el.getBoundingClientRect(), scale = liveR.width / drag.rect.width;
      if (outside) {
        if (!drag.ghost) {
          drag.ghost = makeGhost(drag.wrap, scale); clearGuides();
          Object.assign(drag.wrap.style, { left: drag.s.x + '%', top: drag.s.y + '%' });   // el original vuelve a su sitio
        }
        drag.ghost.style.transform = `translate(${e.clientX - drag.gx * scale}px, ${e.clientY - drag.gy * scale}px)`;
        $('#live-wrap').classList.toggle('drop-ok', inRect(liveR, e.clientX, e.clientY));
        return;
      }
      if (drag.ghost) { drag.ghost.remove(); drag.ghost = null; $('#live-wrap').classList.remove('drop-ok'); }
    }
    const dx = (e.clientX - drag.px) / drag.rect.width * 100;
    const dy = (e.clientY - drag.py) / drag.rect.height * 100;
    if (!drag.g && Math.abs(dx) + Math.abs(dy) < 0.2) return;
    if (!drag.g) record(drag.scene);                       // un paso de historial por arrastre
    let g;
    if (!drag.h) { g = { ...drag.s, x: drag.s.x + dx, y: drag.s.y + dy }; if (e.altKey) clearGuides(); else snapMove(g, drag.rect, drag.el); }
    else g = resizeGeom(drag.s, drag.h, dx, dy, drag.keep !== e.shiftKey);
    for (const k in g) g[k] = round2(g[k]);
    drag.g = g;
    Object.assign(drag.wrap.style, { left: g.x + '%', top: g.y + '%', width: g.w + '%', height: g.h + '%' });
    sendGeom(drag.scene, drag.id, g);
  });
  const endDrag = () => {
    if (!drag) return;
    const d = drag; drag = null; clearGuides();
    if (d.ghost) {                                   // se soltó fuera del borrador
      d.ghost.remove(); $('#live-wrap').classList.remove('drop-ok');
      if (d.g) write(d.scene, d.id, d.s);            // el original del borrador vuelve a su sitio
      const liveR = S.items.el.getBoundingClientRect(), scale = liveR.width / d.rect.width;
      if (inRect(liveR, d.cx, d.cy)) {
        const left = d.cx - d.gx * scale - liveR.left, top = d.cy - d.gy * scale - liveR.top;
        sendToLive(d.id, { x: left / liveR.width * 100, y: top / liveR.height * 100 });
      }
      return;
    }
    if (d.g) write(d.scene, d.id, d.g);
  };
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  /* ---------------- atajos de teclado ---------------- */
  let lastEsc = 0;
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (mod && e.key === 'Enter' && studio && target === 'draft' && sel) { e.preventDefault(); return sendToLive(sel); }
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;   // ahí Ctrl+Z deshace el texto
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); return undo(); }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); return redo(); }
    if (mod && k === 'd' && sel) { e.preventDefault(); return ops.dup(sel); }
    if (e.key === 'Escape') { if (Date.now() - lastEsc < 500) ops.hideAll(); lastEsc = Date.now(); return select(null); }
    const it = sel && items[sel]; if (!it || mod) return;
    const st = e.shiftKey ? 5 : 0.5;
    const mv = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key];
    if (mv) { e.preventDefault(); patch(sel, { x: round2(it.x + mv[0]), y: round2(it.y + mv[1]) }, `nudge:${sel}`); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); ops.del(sel); }
    else if (k === 'h') ops.visible(sel);
  });

  /* ---------------- panel de capas ---------------- */
  const ROW_HTML = `
    <div class="flex items-center gap-1.5">
      <span class="type-badge"></span>
      <span class="layer-name flex-1 truncate font-medium"></span>
      <button class="ib tolive" data-act="tolive" title="Enviar al vivo (o arrástralo al lienzo EN VIVO)">📤</button>
      <button class="ib" data-act="visible" title="Mostrar / Ocultar (H)"></button>
      <button class="ib" data-act="front" title="Traer al frente">⏫</button>
      <button class="ib" data-act="back" title="Enviar atrás">⏬</button>
      <button class="ib" data-act="del" title="Eliminar (Supr)">🗑️</button>
    </div>
    <div class="media-ctrl mt-2">
      <div class="flex items-center gap-1.5">
        <button class="ib" data-act="restart" title="Reproducir desde el inicio">⏮️</button>
        <button class="ib" data-act="pause" title="Pausar / Reanudar"></button>
        <button class="ib" data-act="loop" title="Bucle on/off">🔁</button>
        <button class="ib" data-act="mute" title="Silenciar / Activar audio"></button>
        <input type="range" class="vol" data-act="volume" min="0" max="100" step="1" title="Volumen">
        <span class="vol-label w-9 text-right text-[11px] text-zinc-400"></span>
      </div>
      <div class="flex items-center gap-2 mt-1.5">
        <div class="flex-1 h-1 rounded bg-zinc-800 overflow-hidden"><div class="prog h-full bg-fuchsia-500/80" style="width:0"></div></div>
        <span class="time text-[10px] text-zinc-500 tabular-nums">0:00</span>
      </div>
    </div>`;

  function updateRow(row, id, it) {
    row.classList.toggle('selected', sel === id);
    row.classList.toggle('off', !it.visible);
    $('.type-badge', row).textContent = ICON[it.type] || '•';
    $('.layer-name', row).textContent = it.name || '(sin nombre)';
    const vis = $('[data-act=visible]', row);
    vis.textContent = it.visible ? '👁️' : '🚫'; vis.className = 'ib ' + (it.visible ? 'on' : 'bad');
    $('[data-act=tolive]', row).hidden = !(studio && target === 'draft');
    const mc = $('.media-ctrl', row); mc.hidden = !isMedia(it.type);
    if (!isMedia(it.type)) return;
    const d = cur().duration(id);
    $('[data-act=pause]', row).textContent = it.playing && !isEnded(it, d) ? '⏸️' : '▶️';
    $('[data-act=loop]', row).className = 'ib ' + (it.loop ? 'info' : '');
    const mu = $('[data-act=mute]', row);
    mu.textContent = it.muted ? '🔇' : '🔊'; mu.className = 'ib ' + (it.muted ? 'bad' : '');
    const vol = $('[data-act=volume]', row);
    if (document.activeElement !== vol) vol.value = Math.round(it.volume * 100);
    $('.vol-label', row).textContent = Math.round(it.volume * 100) + '%';
  }
  function renderLayers() {
    const sorted = Object.entries(items).sort((a, b) => b[1].z - a[1].z || (b[1].createdAt || 0) - (a[1].createdAt || 0));
    for (const [id, row] of rows) if (!items[id]) { row.remove(); rows.delete(id); }
    for (const [id, it] of sorted) {
      let row = rows.get(id);
      if (!row) { row = document.createElement('div'); row.className = 'layer'; row.dataset.id = id; row.innerHTML = ROW_HTML; rows.set(id, row); layersEl.append(row); }
      updateRow(row, id, it);
    }
    const current = [...layersEl.children].map(r => r.dataset.id);
    if (current.join() !== sorted.map(s => s[0]).join()) sorted.forEach(([id]) => layersEl.append(rows.get(id)));
    $('#layers-empty').hidden = sorted.length > 0;
    $('#layer-count').textContent = (studio ? `${SCENE_NAME[target]} · ` : '') + (sorted.length ? `${sorted.length} elemento(s)` : '');
  }
  layersEl.addEventListener('click', e => {
    const row = e.target.closest('.layer'); if (!row) return;
    const id = row.dataset.id, act = e.target.closest('button[data-act]')?.dataset.act;
    if (act) ops[act](id);
    if (sel !== id && items[id]) select(id);
  });
  layersEl.addEventListener('input', e => {
    if (e.target.dataset.act !== 'volume') return;
    const id = e.target.closest('.layer').dataset.id, v = +e.target.value / 100;
    $('.vol-label', e.target.closest('.layer')).textContent = Math.round(v * 100) + '%';
    record(target, `vol:${target}:${id}`);
    sendVol(target, id, v);
  });

  /* ---------------- reloj: progreso + "ocultar al terminar" (solo en vivo) ---------------- */
  setInterval(() => {
    for (const [id, it] of Object.entries(items)) {
      if (!isMedia(it.type)) continue;
      const row = rows.get(id); if (!row) continue;
      const d = cur().duration(id), t = mediaTime(it, d);
      $('.prog', row).style.width = d ? `${clamp(t / d * 100, 0, 100)}%` : '0';
      $('.time', row).textContent = d ? `${fmtTime(t)} / ${fmtTime(d)}` : fmtTime(t);
      $('[data-act=pause]', row).textContent = it.playing && !isEnded(it, d) ? '⏸️' : '▶️';
    }
    for (const [id, it] of Object.entries(scenes.items)) {
      if (!isMedia(it.type)) continue;
      if (it.autoHide && it.visible && it.playing && isEnded(it, S.items.duration(id))) {
        if (!autoHidden.has(id)) { autoHidden.add(id); write('items', id, { visible: false, playing: false, offset: 0 }); }
      } else autoHidden.delete(id);
    }
  }, 400);

  /* ---------------- panel de propiedades ---------------- */
  const field = (label, html) => `<label class="lbl">${label}${html}</label>`;
  function propsHTML(it) {
    const t = it.type;
    let h = field('Nombre', '<input data-f="name" maxlength="60" class="input py-1 mt-0.5">');
    h += `<div class="grid grid-cols-4 gap-2">${['x', 'y', 'w', 'h'].map(k =>
      field(`${k.toUpperCase()} %`, `<input data-f="${k}" type="number" step="0.5" class="input py-1 mt-0.5">`)).join('')}</div>`;
    if (t !== 'audio') h += field('Opacidad', '<input data-f="opacity" data-scale="100" type="range" min="0" max="100" class="w-full accent-fuchsia-500">');
    if (t === 'image' || t === 'video') h += field('Ajuste', `<select data-f="fit" class="input py-1 mt-0.5">
        <option value="contain">Contener (sin recorte)</option><option value="cover">Cubrir (recorta)</option><option value="fill">Estirar</option></select>`);
    if (isMedia(t)) h += '<label class="chk text-xs text-zinc-300"><input type="checkbox" data-f="autoHide"> Ocultar automáticamente al terminar (si no hay bucle)</label>';
    if (t === 'text') {
      h += field('Texto', '<textarea data-f="text" rows="2" class="input mt-0.5"></textarea>');
      h += `<div class="grid grid-cols-3 gap-2">
        ${field('Color', '<input data-f="color" type="color" class="color">')}
        ${field('Tamaño px', '<input data-f="fontSize" type="number" min="8" max="400" class="input py-1 mt-0.5">')}
        ${field('Fuente', `<select data-f="font" class="input py-1 mt-0.5">${Object.keys(FONTS).map(f => `<option value="${f}">${f[0].toUpperCase() + f.slice(1)}</option>`).join('')}</select>`)}
      </div>
      <div class="grid grid-cols-3 gap-2 items-end">
        ${field('Alinear', '<select data-f="align" class="input py-1 mt-0.5"><option value="center">Centro</option><option value="left">Izquierda</option><option value="right">Derecha</option></select>')}
        ${field('Borde', '<input data-f="strokeColor" type="color" class="color">')}
        ${field('Grosor', '<input data-f="strokeWidth" type="number" min="0" max="40" class="input py-1 mt-0.5">')}
      </div>
      <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-300">
        <label class="chk"><input type="checkbox" data-f="bold"> Negrita</label>
        <label class="chk"><input type="checkbox" data-f="stroke"> Contorno</label>
        <label class="chk"><input type="checkbox" data-f="shadow"> Sombra</label>
        <label class="chk"><input type="checkbox" data-f="bgOn"> Fondo</label>
      </div>
      <div class="grid grid-cols-2 gap-2">
        ${field('Color de fondo', '<input data-f="bg" type="color" class="color">')}
        ${field('Opacidad fondo', '<input data-f="bgAlpha" data-scale="100" type="range" min="0" max="100" class="w-full accent-fuchsia-500 mt-2">')}
      </div>`;
    }
    h += `<div class="flex flex-wrap gap-2 pt-1">
      <button class="btn btn-xs" data-pact="center">⊕ Centrar</button>
      <button class="btn btn-xs" data-pact="full">⛶ Pantalla completa</button>
      ${t === 'image' || t === 'video' ? '<button class="btn btn-xs" data-pact="ratio">↔ Proporción original</button>' : ''}
      <button class="btn btn-xs" data-pact="dup">⧉ Duplicar</button>
    </div>
    <p class="src-info text-[11px] text-zinc-500 break-all"></p>`;
    return h;
  }
  function renderProps() {
    const it = sel && items[sel];
    if (!it) {
      if (propsFor !== null || !propsBox.dataset.init) { propsBox.innerHTML = '<p class="text-zinc-500 text-xs">Selecciona un elemento en el lienzo o en la lista.</p>'; propsFor = null; propsBox.dataset.init = 1; }
      return;
    }
    const key = `${target}:${sel}:${it.type}`;
    if (propsFor !== key) { propsBox.innerHTML = propsHTML(it); propsFor = key; }
    $$('[data-f]', propsBox).forEach(el => {
      if (el === document.activeElement) return;
      const v = it[el.dataset.f];
      if (el.type === 'checkbox') el.checked = !!v;
      else if (el.dataset.scale) el.value = Math.round((v ?? 0) * +el.dataset.scale);
      else el.value = v ?? (el.type === 'color' ? '#000000' : '');
    });
    const info = $('.src-info', propsBox);
    if (info) info.textContent = it.mediaId || it.assetId ? '📎 Archivo subido a la sala' : it.src ? `🔗 ${it.src.slice(0, 140)}` : '';
  }
  let pend = null, pendId = null, pendScene = null, pendT = null;
  const flushProps = () => { clearTimeout(pendT); pendT = null; if (pend && pendId) write(pendScene, pendId, pend); pend = null; pendId = null; };
  propsBox.addEventListener('input', e => {
    const el = e.target, f = el.dataset.f; if (!f || !sel) return;
    let v;
    if (el.type === 'checkbox') v = el.checked;
    else if (el.type === 'number' || el.type === 'range') { v = parseFloat(el.value); if (!isFinite(v)) return; if (el.dataset.scale) v /= +el.dataset.scale; }
    else v = el.value;
    if (pendId && (pendId !== sel || pendScene !== target)) flushProps();
    record(target, `prop:${target}:${sel}:${f}`);
    pendId = sel; pendScene = target; (pend ||= {})[f] = v;
    if (!pendT) pendT = setTimeout(flushProps, 60);
  });
  propsBox.addEventListener('click', e => {
    const act = e.target.closest('[data-pact]')?.dataset.pact; const it = sel && items[sel]; if (!act || !it) return;
    if (act === 'center') patch(sel, { x: round2(50 - it.w / 2), y: round2(50 - it.h / 2) });
    if (act === 'full') patch(sel, { x: 0, y: 0, w: 100, h: 100 });
    if (act === 'dup') ops.dup(sel);
    if (act === 'ratio') {
      const m = cur().nodes.get(sel)?.media;
      const nw = m?.videoWidth || m?.naturalWidth, nh = m?.videoHeight || m?.naturalHeight;
      if (!nw || !nh) return toast('Aún no se conocen las dimensiones del archivo');
      const h = clamp(it.w * (16 / 9) * nh / nw, 1.5, 300);
      patch(sel, { h: round2(h), y: round2(it.y + (it.h - h) / 2) });
    }
  });

  /* ---------------- formulario "Añadir elemento" ---------------- */
  let addType = 'video', busy = false;
  const fileIn = $('#a-file'), urlIn = $('#a-url');
  const progWrap = $('#a-progress'), progBar = progWrap.firstElementChild;
  $('#a-limit').textContent = USE_FIREBASE_STORAGE
    ? `Archivos locales: máx. ${MAX_STORAGE_MB} MB (Firebase Storage).`
    : `Archivos locales: máx. ${MAX_INLINE_MB} MB (modo gratuito). Para archivos pesados usa una URL directa.`;
  function setType(t) {
    addType = t;
    $$('#type-tabs .tab').forEach(b => b.classList.toggle('active', b.dataset.type === t));
    $('#text-fields').hidden = t !== 'text';
    $('#src-fields').hidden = t === 'text';
    $$('#add-form .media-only').forEach(el => el.hidden = !isMedia(t));
    fileIn.accept = t === 'text' ? '' : `${t}/*`;
  }
  $$('#type-tabs .tab').forEach(b => b.onclick = () => setType(b.dataset.type));
  setType('video');
  urlIn.addEventListener('input', () => { const t = detectType(urlIn.value); if (t) setType(t); });
  fileIn.addEventListener('change', () => {
    const f = fileIn.files[0];
    $('#a-file-label').textContent = f ? `📎 ${f.name} (${(f.size / MB).toFixed(1)} MB)` : '📁 Subir archivo local';
    const t = f && typeFromMime(f.type); if (t) setType(t);
  });
  const setProg = p => { progWrap.classList.toggle('hidden', p == null); progBar.style.width = `${Math.round((p || 0) * 100)}%`; };

  const readDataURL = (file, onProg) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onprogress = e => e.lengthComputable && onProg(e.loaded / e.total * 0.6);
    r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(file);
  });
  async function uploadInline(file, id) {
    if (file.size > MAX_INLINE_MB * MB)
      throw new Error(`El archivo pesa ${(file.size / MB).toFixed(1)} MB; el máximo en modo gratuito es ${MAX_INLINE_MB} MB. Usa una URL directa.`);
    const data = await readDataURL(file, setProg);
    setProg(0.75);
    await set(ref(db, rp(`mediaIndex/${id}`)), { kind: 'inline', size: file.size, at: now() });
    await set(ref(db, rp(`media/${id}`)), data);
    mediaCache.set(id, Promise.resolve(URL.createObjectURL(file)));   // el preview no necesita re-descargarlo
    return { mediaId: id, assetId: id };
  }
  async function uploadStorage(file, id) {
    if (file.size > MAX_STORAGE_MB * MB) throw new Error(`Máximo ${MAX_STORAGE_MB} MB por archivo.`);
    const path = `rooms/${ROOM}/${id}/${file.name.replace(/[^\w.\-]/g, '_')}`;
    const r = sRef(getStorage(app), path);
    const task = uploadBytesResumable(r, file, { contentType: file.type });
    await new Promise((res, rej) => task.on('state_changed', s => setProg(s.bytesTransferred / s.totalBytes), rej, res));
    await set(ref(db, rp(`mediaIndex/${id}`)), { kind: 'storage', path, size: file.size, at: now() });
    return { src: await getDownloadURL(r), storagePath: path, assetId: id };
  }
  async function upload(file, id) {
    if (!USE_FIREBASE_STORAGE) return uploadInline(file, id);
    try { return await uploadStorage(file, id); }
    catch (e) {
      if (file.size <= MAX_INLINE_MB * MB) { toast('Storage no disponible, usando modo gratuito…'); return uploadInline(file, id); }
      throw e;
    }
  }
  function probeRatio(type, url) {
    return new Promise(res => {
      if (type !== 'image' && type !== 'video') return res(null);
      const done = v => { clearTimeout(to); res(v); };
      const to = setTimeout(() => res(null), 5000);
      if (type === 'image') { const i = new Image(); i.onload = () => done(i.naturalWidth / i.naturalHeight || null); i.onerror = () => done(null); i.src = url; }
      else { const v = document.createElement('video'); v.preload = 'metadata'; v.muted = true;
        v.onloadedmetadata = () => done(v.videoWidth ? v.videoWidth / v.videoHeight : null); v.onerror = () => done(null); v.src = url; }
    });
  }

  $('#add-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (busy || !ready) return;
    const scene = target;                         // se añade a la escena que se edita
    const file = fileIn.files[0], url = urlIn.value.trim();
    const visible = $('#a-visible').checked;
    const id = newId();
    let type = addType;
    let item = { type, name: $('#a-name').value.trim(), visible, opacity: 1, z: maxZ() + 1, createdAt: now() };

    if (type === 'text') {
      const text = $('#a-text').value.trim(); if (!text) return toast('Escribe un texto', 'error');
      Object.assign(item, {
        name: item.name || text.slice(0, 30), text, color: $('#a-color').value, fontSize: +$('#a-size').value || 80,
        font: $('#a-font').value, align: 'center', bold: false, stroke: true, strokeColor: '#000000', strokeWidth: 8,
        shadow: true, bgOn: false, bg: '#000000', bgAlpha: 0.6, x: 20, y: 40, w: 60, h: 20
      });
    } else {
      if (!file && !url) return toast('Pega una URL o elige un archivo', 'error');
      if (file) type = typeFromMime(file.type) || type;
      else if (!/^https?:\/\//i.test(url)) return toast('La URL debe empezar con http:// o https://', 'error');
      item.type = type;
      busy = true; $('#a-submit').disabled = true; setProg(file ? 0.02 : null);
      try {
        const localUrl = file ? URL.createObjectURL(file) : url;
        const ratio = await probeRatio(type, localUrl);
        let w = type === 'video' ? 45 : type === 'audio' ? 16 : 30, h = type === 'audio' ? 7 : 30;
        if (ratio) { h = w * (16 / 9) / ratio; if (h > 80) { h = 80; w = h * ratio * 9 / 16; } }
        Object.assign(item, {
          name: item.name || (file ? file.name : decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || type)).slice(0, 60),
          x: type === 'audio' ? 2 : round2(50 - w / 2), y: type === 'audio' ? 2 : round2(50 - h / 2), w: round2(w), h: round2(h), fit: 'contain'
        });
        if (isMedia(type)) Object.assign(item, {
          muted: $('#a-muted').checked, loop: $('#a-loop').checked, autoHide: $('#a-autohide').checked,
          volume: 1, playing: visible, offset: 0
        });
        Object.assign(item, file ? await upload(file, id) : { src: url });
      } catch (err) {
        busy = false; $('#a-submit').disabled = false; setProg(null);
        return toast(err.message || String(err), 'error', 6000);
      }
    }
    if (isMedia(item.type)) item.startAt = now();   // el reloj arranca justo al publicar
    try {
      record(scene);
      await set(ref(db, rp(`${scene}/${id}`)), item);
      toast(`"${item.name}" añadido a ${SCENE_NAME[scene].toLowerCase()} ✔`, 'ok');
      urlIn.value = ''; fileIn.value = ''; $('#a-name').value = ''; $('#a-text').value = '';
      $('#a-file-label').textContent = '📁 Subir archivo local';
      if (scene === target) select(id);
    } catch (err) { errToast(err); }
    busy = false; $('#a-submit').disabled = false; setProg(null);
  });

  /* ---------------- suscripción en tiempo real (al final: todo lo anterior ya está listo) ---------------- */
  onValue(ref(db, rp('settings')), s => { fx = { ...FX_DEFAULT, ...(s.val() || {}) }; S.items.settings = fx; showFx(); });
  onValue(ref(db, '.info/connected'), s => {
    $('#conn-dot').className = 'h-2 w-2 rounded-full ' + (s.val() ? 'bg-emerald-400' : 'bg-red-500 animate-pulse');
  });
  let savedStudio = false; try { savedStudio = localStorage.getItem(`livedrop-studio-${ROOM}`) === '1'; } catch {}
  const firstLoad = new Set();
  applyLayout();
  for (const sc of SCENES) onValue(ref(db, rp(sc)), snapV => {
    raw[sc] = snapV.val() || {};
    const n = {};
    for (const [k, v] of Object.entries(raw[sc])) if (v && v.type) n[k] = norm(v);
    scenes[sc] = n;
    if (sc === target) { items = n; if (sel && !items[sel]) sel = null; }
    if (sc === 'items' || studio) S[sc].render(n, num(raw[sc]._fx?.at, 0));
    if (sc === target) { renderLayers(); renderProps(); }
    if (!firstLoad.has(sc)) { firstLoad.add(sc); if (firstLoad.size === 2 && savedStudio) setStudio(true); }
  }, errToast);

  setTimeout(gcMedia, 3000);
}

/* ------------------------------ arranque ------------------------------ */
if (VIEW === 'obs') bootObs();
else if (VIEW === 'mod' && ROOM && KEY) bootMod();
else bootLanding();
