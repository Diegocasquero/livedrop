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
import { getDatabase, ref, set, update, remove, onValue, get, onDisconnect, serverTimestamp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { getAuth, signInAnonymously } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { getStorage, ref as sRef, uploadBytesResumable, getDownloadURL, deleteObject } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js';

/* ------------------------------ utilidades ------------------------------ */
const $  = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const round2 = v => Math.round(v * 100) / 100;
const num = (v, d) => (typeof v === 'number' && isFinite(v)) ? v : d;
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const isMedia = t => t === 'video' || t === 'audio' || t === 'tts';   // tts = voz IA (se reproduce como audio)
const MB = 1024 * 1024;
// Versión de la app: el panel la publica en la sala y el OBS se recarga solo si tiene una más vieja.
const APP_VERSION = 39;
const MAX_TTS_VOL = 2;         // las voces IA pueden subir hasta 200%
const TTS_DEFAULT_VOL = 1.15;  // y empiezan en 115%
const DRIFT = 0.35;            // segundos de desfase tolerados antes de corregir
const START_GRACE = 2.5;
const LOAD_GRACE = 30;         // si el archivo aún se está descargando, se espera hasta esto para empezar desde 0       // al EMPEZAR desde 0, un retraso de red menor a esto no recorta el inicio (se reproduce desde 0 un poco tarde)
// Animaciones (se guardan por sala en rooms/{sala}/settings)
const FX_DEFAULT = { mode: 'move', ms: 800, fade: true, fadeMs: 350 };
const EASE = 'cubic-bezier(.22,.8,.24,1)';
// ¿El elemento toca el rectángulo de la escena (0–100%)? Lo que está totalmente fuera NO se ve ni suena en OBS.
const inCanvas = it => it.x < 100 && it.x + it.w > 0 && it.y < 100 && it.y + it.h > 0;
// Al soltar, decide el CENTRO: centro dentro de la escena = en escena; centro fuera = va a la zona de espera.
const centerIn = it => { const cx = it.x + it.w / 2, cy = it.y + it.h / 2; return cx >= 0 && cx <= 100 && cy >= 0 && cy <= 100; };
// Márgenes del área gris alrededor de la escena, en fracciones del tamaño de la escena.
// L = zona de espera a la izquierda (se puede agrandar desde el panel).
const ZONE = { L: 0.7, G: 0.12, R: 0.6, T: 0.45, B: 0.45 };   // G: zona libre entre la espera y la escena   // R/T/B: área de trabajo a la derecha, arriba y abajo de la escena
const ZONE_SIZES = { normal: 0.4, grande: 0.7, enorme: 1.1 };
const ICON = { video: '🎬', image: '🖼️', audio: '🔊', text: '🔤', tts: '🗣️' };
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
    opacity: clamp(num(v.opacity, 1), 0, 1), volume: clamp(num(v.volume, 1), 0, v.type === 'tts' ? MAX_TTS_VOL : 1),
    visible: v.visible !== false, muted: !!v.muted, loop: !!v.loop, playing: !!v.playing, hold: !!v.hold,
    offset: num(v.offset, 0), startAt: num(v.startAt, 0), fit: v.fit || 'contain',
    fontSize: num(v.fontSize, 80), strokeWidth: num(v.strokeWidth, 6), bgAlpha: clamp(num(v.bgAlpha, 0.6), 0, 1)
  };
}

/* ------------------------------ Voz IA (Piper TTS en el navegador) ------------------------------
 * Gratis y sin API key: el modelo de voz se descarga una sola vez (queda guardado en el navegador)
 * y el audio se genera en TU PC. Luego se sube como un audio normal, así OBS lo reproduce sin problemas. */
const TTS_VOICES = [
  ['es_MX-claude-high', 'Claude · México (alta calidad)'],
  ['es_MX-ald-medium', 'Ald · México'],
  ['es_ES-davefx-medium', 'Dave · España'],
  ['es_ES-sharvard-medium', 'Sharvard · España'],
  ['es_ES-carlfm-x_low', 'Carl · España (ligera, descarga rápida)'],
  ['en_US-hfc_female-medium', 'Inglés · mujer'],
  ['en_US-lessac-medium', 'Inglés · hombre'],
  ['pt_BR-faber-medium', 'Portugués · Brasil']
];
const TTS_WASM = {
  onnxWasm: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/',
  piperData: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.data',
  piperWasm: 'https://cdn.jsdelivr.net/npm/@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.wasm'
};
let ttsLib = null;
async function synthVoice(text, voiceId, onProg) {
  ttsLib ||= await import('./lib/piper/piper-tts-web.js');
  const T = ttsLib.TtsSession;
  if (T._instance && T._instance.voiceId !== voiceId) T._instance = null;    // otra voz → sesión nueva
  try {
    const s = await T.create({ voiceId, progress: onProg, wasmPaths: TTS_WASM });
    return await s.predict(text);
  } catch (e) { T._instance = null; throw e; }
}

/* ------------------------------ Voz IA con Fish Audio (voces clonadas / personalizadas) ------------------------------
 * La API key se guarda SOLO en este navegador (localStorage), nunca en Firebase.
 * Si el navegador bloquea la llamada directa (CORS), se puede usar un intermediario (fish-proxy-worker.js). */
const FISH_MODELS = [
  ['s3-pro-free', 'S3 Pro · gratis (recomendado)'],
  ['s2.1-pro-free', 'S2.1 Pro · gratis'],
  ['s3-pro', 'S3 Pro · de pago (usa saldo)'],
  ['s2.1-pro', 'S2.1 Pro · de pago (usa saldo)']
];
const fishCfg = { key: '', model: 's3-pro-free', proxy: '' };
try { Object.assign(fishCfg, JSON.parse(localStorage.getItem('livedrop-fish') || '{}')); } catch {}
const saveFishCfg = () => { try { localStorage.setItem('livedrop-fish', JSON.stringify(fishCfg)); } catch {} };
const fishBase = () => (fishCfg.proxy || 'https://api.fish.audio').trim().replace(/\/+$/, '');
const fishId = v => (String(v || '').match(/[a-f0-9]{32}/i) || [''])[0].toLowerCase();   // acepta el ID o la URL de la voz
async function fishFetch(path, init = {}) {
  if (!fishCfg.key) throw new Error('Falta tu API key de Fish Audio (abre ⚙️ Configurar Fish Audio)');
  let res;
  try {
    res = await fetch(fishBase() + path, { ...init, headers: { Authorization: `Bearer ${fishCfg.key.trim()}`, ...(init.headers || {}) } });
  } catch {
    throw new Error(fishCfg.proxy
      ? 'No se pudo conectar con tu intermediario. Revisa la URL del proxy.'
      : 'El navegador bloqueó la conexión directa con Fish Audio. Configura el intermediario gratuito (ver "¿No conecta?" en ⚙️ Configurar Fish Audio).');
  }
  if (!res.ok) {
    let msg = ''; try { const j = await res.json(); msg = j.message || j.detail || ''; } catch {}
    const base = { 400: 'Petición inválida (¿ID de voz correcto?)', 401: 'API key inválida', 402: 'Sin saldo para ese modelo: elige un modelo "gratis"', 403: 'Sin permiso para usar esa voz o ese modelo', 429: 'Demasiadas peticiones, espera un momento' }[res.status] || `Error ${res.status} de Fish Audio`;
    throw new Error(base + (msg ? ` — ${msg}` : ''));
  }
  return res;
}
async function fishTTS(text, voiceId, speed = 1) {
  const body = { text, format: 'mp3', mp3_bitrate: 128, latency: 'normal', prosody: { speed: clamp(+speed || 1, 0.5, 2) } };
  if (voiceId) body.reference_id = voiceId;
  const res = await fishFetch('/v1/tts', { method: 'POST', headers: { 'Content-Type': 'application/json', model: fishCfg.model || 's3-pro-free' }, body: JSON.stringify(body) });
  const buf = await res.arrayBuffer();
  if (buf.byteLength < 200) throw new Error('Fish Audio devolvió un audio vacío');
  return new Blob([buf], { type: 'audio/mpeg' });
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

/* ---------- Archivos subidos (guardados dentro de la DB) ----------
 * Para no gastar la cuota de descargas de Firebase (10 GB/mes en el plan gratis):
 *  1) cada archivo se guarda en la caché del navegador (IndexedDB) y se descarga UNA sola vez por PC,
 *     aunque el panel o el OBS se recarguen mil veces;
 *  2) las descargas van de una en una y primero lo que está en la escena (una voz nueva no espera
 *     detrás de 50 MB de memes que están en la zona de espera). */
const MEDIA_CACHE_MAX = 500 * 1024 * 1024;   // tope de la caché local (se borran los más viejos)
let idbP = null;
function idb() {
  if (!idbP) idbP = new Promise(res => {
    try {
      const rq = indexedDB.open('livedrop-media', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('m');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = rq.onblocked = () => res(null);
    } catch { res(null); }
  });
  return idbP;
}
async function idbDo(mode, fn) {
  const d = await idb(); if (!d) return null;
  return new Promise(res => {
    try {
      const tx = d.transaction('m', mode), st = tx.objectStore('m');
      const r = fn(st); let out = null;
      if (r) r.onsuccess = () => { out = r.result; };
      tx.oncomplete = () => res(out); tx.onerror = tx.onabort = () => res(null);
    } catch { res(null); }
  });
}
const cacheGet = id => idbDo('readonly', st => st.get(id));
const cachePut = (id, blob) => idbDo('readwrite', st => st.put({ blob, size: blob.size, at: Date.now() }, id)).then(pruneCache);
const cacheTouch = (id, rec) => idbDo('readwrite', st => st.put({ ...rec, at: Date.now() }, id));
async function pruneCache() {
  const all = await idbDo('readonly', st => st.getAll()); const keys = await idbDo('readonly', st => st.getAllKeys());
  if (!all || !keys) return;
  let total = all.reduce((a, r) => a + (r?.size || 0), 0); if (total <= MEDIA_CACHE_MAX) return;
  const order = keys.map((k, i) => [k, all[i]]).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0));
  await idbDo('readwrite', st => { for (const [k, r] of order) { if (total <= MEDIA_CACHE_MAX * 0.8) break; st.delete(k); total -= r?.size || 0; } return null; });
}
async function dataToBlob(data) {
  try { return await (await fetch(data)).blob(); } catch {}
  const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(data || ''); if (!m) return null;
  const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type: m[1] || 'application/octet-stream' });
}
const mediaCache = new Map();     // mediaId -> { p: Promise<url>, prio, state: 'cache'|'queued'|'loading'|'done', go }
const dlQueue = [];
let dlBusy = 0;
function pumpDownloads() {
  while (dlBusy < 2 && dlQueue.length) {
    dlQueue.sort((a, b) => b.prio - a.prio);
    const e = dlQueue.shift(); dlBusy++; e.state = 'loading';
    e.go().finally(() => { dlBusy--; pumpDownloads(); });
  }
}
function resolveSrc(it, prio = 0) {
  if (!it.mediaId) return Promise.resolve(it.src || '');
  const id = it.mediaId;
  let e = mediaCache.get(id);
  if (!e) {
    e = { prio, state: 'cache' };
    e.p = new Promise(resolve => {
      e.go = async () => {
        try {
          const snap = await get(ref(db, rp(`media/${id}`)));
          const blob = await dataToBlob(snap.val());
          if (!blob) return resolve('');
          cachePut(id, blob);
          resolve(URL.createObjectURL(blob));
        } catch { resolve(''); mediaCache.delete(id); }   // si falló, se reintenta la próxima vez
        finally { e.state = 'done'; }
      };
      cacheGet(id).then(rec => {
        if (rec?.blob) { e.state = 'done'; cacheTouch(id, rec); return resolve(URL.createObjectURL(rec.blob)); }
        e.state = 'queued'; dlQueue.push(e); pumpDownloads();
      });
    });
    mediaCache.set(id, e);
  } else if (prio > e.prio) e.prio = prio;           // si ya está en la cola, sube de prioridad
  return e.p;
}
function bumpMedia(it, prio) { const e = it.mediaId && mediaCache.get(it.mediaId); if (e && prio > e.prio) e.prio = prio; }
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
function unlockAudio() { boostCtx(); if (!audioLocked) return; audioLocked = false; lockListeners.forEach(f => f(false)); }

/* Volumen por encima de 100% (voces IA, hasta 200%). El <audio> solo llega hasta 100%, así que se pasa por
 * Web Audio (GainNode). Solo se conecta si el AudioContext está activo: si el navegador lo bloquea
 * (p. ej. sin clic), la voz suena al 100% en vez de quedarse muda. */
let actx = null;
function boostCtx() {
  try {
    if (!actx) { const C = window.AudioContext || window.webkitAudioContext; if (!C) return null; actx = new C(); }
    if (actx.state !== 'running') actx.resume().catch(() => {});
  } catch { actx = null; }
  return actx;
}
function applyVolume(n, m, vol) {
  if (vol > 1 && !n.gain) {
    const c = boostCtx();
    if (c && c.state === 'running') {
      try { const src = c.createMediaElementSource(m); n.gain = c.createGain(); src.connect(n.gain).connect(c.destination); } catch { n.gain = null; }
    }
  }
  if (n.gain) { m.volume = 1; n.gain.gain.value = vol; }
  else m.volume = Math.min(1, vol);
}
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
    for (const n of this.nodes.values()) if (n.textEl) this.applyText(n, this.items[n.id]);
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
      // Rendimiento: si nada de este elemento cambió (datos, hueco en la espera, zoom, selección), no se toca su DOM.
      const sig = JSON.stringify(it) + '|' + JSON.stringify(this.opts.layout?.(id) || 0) + '|' + this.scale + '|' + (this.opts.selected?.() === id);
      if (n.sig === sig && !n.fresh) continue;
      n.sig = sig;
      this.apply(n, it, T);
    }
  }
  prioOf(it) { return inCanvas(it) ? 2 : (this.interactive ? 1 : 0); }   // primero lo que está en escena
  create(id, it) {
    const wrap = document.createElement('div');
    wrap.className = `item item-${it.type}`; wrap.dataset.id = id;
    const n = { id, type: it.type, wrap, media: null, textEl: null, srcKey: srcKey(it), lastSeek: -1e9, fresh: true, hideT: 0 };
    if (it.type === 'image') {
      const img = document.createElement('img');
      img.className = 'media'; img.draggable = false; img.alt = '';
      n.media = img; wrap.append(img);
      resolveSrc(it, this.prioOf(it)).then(u => { if (this.nodes.get(id) === n) img.src = u; });
    } else if (isMedia(it.type)) {
      const m = document.createElement(it.type === 'video' ? 'video' : 'audio');
      m.className = 'media'; m.preload = 'auto'; m.playsInline = true; m.muted = true;
      m.setAttribute('playsinline', '');
      ['loadedmetadata', 'canplay'].forEach(ev => m.addEventListener(ev, () => this.sync(id)));
      m.addEventListener('error', () => this.opts.onMediaError?.(id));
      n.media = m; wrap.append(m);
      if ((it.type === 'audio' || it.type === 'tts') && this.interactive) {
        n.chip = document.createElement('div'); n.chip.className = 'audio-chip'; wrap.append(n.chip);
      }
      if (it.type === 'tts') { n.textEl = document.createElement('div'); n.textEl.className = 'text-content'; wrap.append(n.textEl); }
      resolveSrc(it, this.prioOf(it)).then(u => { if (this.nodes.get(id) === n) { m.src = u; this.sync(id); } });
    } else {
      n.textEl = document.createElement('div'); n.textEl.className = 'text-content'; wrap.append(n.textEl);
    }
    if (this.interactive) {
      n.label = document.createElement('div'); n.label.className = 'item-label'; wrap.append(n.label);
      for (const h of ['nw', 'ne', 'sw', 'se']) {
        const d = document.createElement('div'); d.className = `handle h-${h}`; d.dataset.h = h; wrap.append(d);
      }
      // manija de rotación (círculo arriba) + barrita de herramientas (abajo)
      const stem = document.createElement('div'); stem.className = 'rot-stem'; wrap.append(stem);
      const rot = document.createElement('div'); rot.className = 'rot-handle'; rot.dataset.rot = '1'; rot.title = 'Arrastra para rotar (Shift = de 15° en 15°)'; rot.textContent = '⟳'; wrap.append(rot);
      const tools = document.createElement('div'); tools.className = 'item-tools';
      tools.innerHTML = '<button data-tool="flipx" title="Espejo horizontal">⇋</button><button data-tool="flipy" title="Espejo vertical">⇵</button><button data-tool="rot0" title="Quitar rotación">0°</button>';
      wrap.append(tools); n.tools = tools;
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
    const geoTr = T.geo ? ['left', 'top', 'width', 'height', 'transform'].map(p => `${p} ${T.geo}ms ${EASE}`) : [];
    let lay = this.opts.layout?.(n.id);         // panel: la zona de espera se dibuja en cuadrícula local
    const filteredOut = !!lay?.hide; if (filteredOut) lay = null;   // en espera pero de otra pestaña (cinta de formatos)
    const setGeom = () => {
      if (this.opts.isDragging?.(n.id)) return;
      const gm = lay || it;
      w.style.left = gm.x + '%'; w.style.top = gm.y + '%';
      w.style.width = gm.w + '%'; w.style.height = gm.h + '%';
    };
    w.style.zIndex = String(Math.round(it.z));
    // rotación (todo el elemento) y espejo (solo el contenido, para que las manijas no se volteen)
    const rot = lay ? 0 : num(it.rot, 0);                       // en la zona de espera no se gira
    if (!this.opts.isRotating?.(n.id)) w.style.transform = rot ? `rotate(${rot}deg)` : '';
    if (n.tools) n.tools.style.transform = `translateX(-50%) rotate(${-rot}deg)`;   // la barrita siempre derecha
    const inner = it.type === 'tts' ? (it.showText ? n.textEl : n.chip) : (n.textEl || (it.type !== 'audio' ? n.media : n.chip));
    if (inner) inner.style.transform = (it.flipX || it.flipY) ? `scale(${it.flipX ? -1 : 1}, ${it.flipY ? -1 : 1})` : '';
    if (this.interactive) {
      // panel: sin fundidos (respuesta inmediata)
      w.style.transition = this.opts.animate?.() && T.geo ? geoTr.join(',') : '';
      n.fresh = false;
      setGeom();
      w.style.opacity = String(it.opacity);
      w.classList.toggle('is-hidden', !it.visible);
      const waiting = this.opts.isWait ? this.opts.isWait(it) : !centerIn(it);
      w.classList.toggle('hidden-wait', !it.visible && waiting);          // oculto en la espera: no se dibuja
      w.classList.toggle('off-canvas', it.visible && !inCanvas(it));
      w.classList.toggle('free', it.visible && !inCanvas(it) && !waiting); // en la zona libre
      w.classList.toggle('is-wait', it.visible && waiting);
      w.classList.toggle('wait-filtered', filteredOut);
      w.title = it.name || '';
      w.classList.toggle('selected', this.opts.selected?.() === n.id);
      n.label.textContent = it.name || it.type;
      if (n.chip) n.chip.textContent = it.type === 'tts' ? `🗣️ ${it.name || 'Voz'}` : `🔊 ${it.name || 'Audio'}`;
      if (it.type === 'tts') { n.textEl.style.display = it.showText ? '' : 'none'; n.chip.style.display = it.showText ? 'none' : ''; }
    } else {
      const vis = it.visible && it.type !== 'audio' && !(it.type === 'tts' && !it.showText);   // voz sin texto: solo suena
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
    if (n.media && it.type !== 'audio' && it.type !== 'tts') n.media.style.objectFit = it.fit;
    if (n.textEl) this.applyText(n, it);
    bumpMedia(it, this.prioOf(it));
    if (isMedia(n.type)) this.sync(n.id);
  }
  applyText(n, it) {
    if (!it || !n.textEl) return;
    // en la zona de espera el texto se ve en miniatura (proporcional a su tamaño real)
    let lay = this.opts.layout?.(n.id); if (lay?.hide) lay = null;
    const mini = lay ? Math.min(1, lay.w / (it.fw || it.w)) : 1;
    const s = this.scale * mini, t = n.textEl;
    if (t.textContent !== (it.text || '')) t.textContent = it.text || '';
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
    applyVolume(n, m, it.volume);                       // voces IA pueden ir hasta 200%
    const wantMuted = !!(this.opts.forceMute?.() || it.muted || audioLocked);
    if (m.muted !== wantMuted) m.muted = wantMuted;
    // clave de "esta reproducción": si cambió y empezó desde 0 hace poco, hay periodo de gracia (ver abajo)
    const key = `${it.startAt}:${it.offset || 0}:${it.playing ? 1 : 0}`;
    if (n.playKey !== key) { n.playKey = key; n.shift = 0; n.grace = !(it.offset > 0) && mediaTime(it, null) < START_GRACE; }
    if (!m.getAttribute('src')) return;
    const dur = isFinite(m.duration) && m.duration > 0 ? m.duration : null;
    const target = mediaTime(it, dur);
    const canSeek = m.readyState >= 1;
    const onStage = this.interactive || inCanvas(it);        // en OBS, fuera de la escena no suena
    if (!(it.visible && it.playing && onStage)) {             // pausado, oculto o fuera de escena
      if (!m.paused) m.pause();
      if (canSeek && Math.abs(m.currentTime - target) > 0.25) { n.lastSeek = -1e9; this.seek(n, target); }
      return;
    }
    // Inicio sin recortes: la orden "play" llega con algo de retraso (red, reloj del otro mod, carga del archivo).
    // Si empezó desde 0 hace poco, en vez de saltar adelante (y comerse el inicio) se reproduce desde 0
    // y se recuerda ese retraso ("shift") para que la corrección de desfase no lo vuelva a recortar.
    // Si el archivo todavía se está descargando, se sigue esperando (hasta LOAD_GRACE) para empezar desde 0.
    if (n.grace) {
      const raw = mediaTime(it, null);
      const loading = m.readyState < 3;
      if (m.currentTime < 0.3 && (raw < START_GRACE || (loading && raw < LOAD_GRACE))) n.shift = Math.max(0, raw - m.currentTime);
      else n.grace = false;
    }
    let want = target;
    if (n.shift) { want = Math.max(0, mediaTime(it, null) - n.shift); if (dur) want = it.loop ? want % dur : Math.min(want, dur); }
    if (dur && !it.loop && want >= dur - 0.05) { if (!m.paused) m.pause(); return; }   // ya terminó
    if (canSeek && Math.abs(m.currentTime - want) > DRIFT) this.seek(n, want);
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

  /* Señal de vida: el panel del moderador ve si este OBS está conectado y al día (rooms/{sala}/viewers/{id}) */
  let vid; try { vid = sessionStorage.getItem('ldv') || newId(); sessionStorage.setItem('ldv', vid); } catch { vid = newId(); }
  const vRef = ref(db, rp(`viewers/${vid}`));
  let count = 0, lastAt = 0, connected = false, offSince = Date.now();
  const beat = () => connected && set(vRef, { at: serverTimestamp(), n: count, last: lastAt, ver: APP_VERSION, obs: /OBS\//.test(navigator.userAgent) }).catch(() => {});
  // Auto-actualización: si el panel del moderador ya usa una versión más nueva, esta página se recarga sola
  // (cambiando la URL para saltarse la caché de OBS). Máximo 3 intentos por versión.
  onValue(ref(db, rp('appVer')), s => {
    const v = num(s.val(), 0); if (v <= APP_VERSION) return;
    const key = `ld-reload-${v}`; let tries = 0; try { tries = +sessionStorage.getItem(key) || 0; } catch {}
    if (tries >= 3) return;
    try { sessionStorage.setItem(key, String(tries + 1)); } catch {}
    const u = new URL(location.href); u.searchParams.set('v', `${v}.${Date.now()}`);
    setTimeout(() => location.replace(u.toString()), 1500 + tries * 20000);
  });
  const beatSoon = throttle(beat, 2000);
  onValue(ref(db, '.info/connected'), s => {
    connected = !!s.val();
    if (connected) { onDisconnect(vRef).remove().catch(() => {}); beat(); }
    else offSince = Date.now();
  });
  // Si pierde la conexión más de 30 s, se recarga sola (útil si el PC del streamer se suspendió o cambió de red)
  setInterval(() => { if (connected) beat(); else if (Date.now() - offSince > 30000) location.reload(); }, 5000);

  onValue(ref(db, rp('items')), snap => {
    const raw = snap.val() || {}, items = {};
    for (const [k, v] of Object.entries(raw)) if (v && v.type) items[k] = norm(v);
    stage.render(items, num(raw._fx?.at, 0));
    count = Object.keys(items).length; lastAt = now(); beatSoon();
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
 * ===================================================================== */
async function bootMod() {
  if (!isConfigured(firebaseConfig)) return showSetup();
  initFirebase();
  $('#mod-root').hidden = false;
  // Si GitHub/el navegador sirve un index.html viejo con este app.js nuevo, avisar en vez de fallar raro
  if (!$('#workspace') || !$('#a-direct')) {
    $('#mod-root').innerHTML = '<div class="p-10 text-center text-zinc-200">⚠️ Archivos desactualizados: sube <b>index.html, app.js y style.css</b> juntos a GitHub, espera 1–2 minutos y recarga con <b>Ctrl+F5</b>.</div>';
    return;
  }
  document.title = `LiveDrop · ${ROOM}`;
  $('#room-name').textContent = ROOM;

  const SCENES = ['items'];
  const SCENE_NAME = { items: 'Escena' };
  const raw = { items: {} };      // datos tal cual llegan de Firebase (para deshacer)
  const scenes = { items: {} };   // datos normalizados (para pintar)
  const target = 'items';
  let items = scenes.items;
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

  /* ---------------- lienzo (escena + zona de espera alrededor) ---------------- */
  const mkStage = (el, scene) => new Stage(el, {
    interactive: true,
    isDragging: id => drag && drag.scene === scene && drag.id === id,
    selected: () => (target === scene ? sel : null),
    forceMute: () => !monitor,
    layout: id => layoutMap.get(id),
    isRotating: id => drag && drag.mode === 'rot' && drag.id === id,
    isWait: it => isWait(it),
    onMediaError: id => target === scene && toast(`No se pudo cargar "${scenes[scene][id]?.name || id}". ¿La URL es directa y pública?`, 'error', 5000)
  });
  const S = { items: mkStage($('#mod-stage'), 'items') };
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
  let fx = { ...FX_DEFAULT };
  const saveFx = () => ready && set(ref(db, rp('settings')), fx).catch(errToast);
  $('#fx-fade').onchange = e => { fx.fade = e.target.checked; saveFx(); };
  const showFx = () => { $('#fx-fade').checked = fx.fade; };
  showFx();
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

  const layersEl = $('#layers');
  const rows = new Map();
  const propsBox = $('#props');
  let propsFor = null;
  function applyLayout() {
    items = scenes.items;
    computeLayout();
    S.items.render(scenes.items);
    renderLayers(); renderProps();
  }
  /* ---------- zona de espera: tamaño + cuadrícula ---------- */
  // Todo se mide en % de la escena (x: 0–100 = ancho de la escena, y: 0–100 = alto). La espera está en x < 0.
  // L = ancho de la zona de espera (fracción del ancho de la escena). Lo cambian los botones o el borde arrastrable.
  /* Área de trabajo con scroll y zoom. La escena siempre es 1920×1080: el zoom solo cambia cómo la ves.
   * zoom = ancho en pantalla de la escena / 1920 (0.5 → la escena se ve de 960 px). */
  let zoom = 0, waitBottom = 0;
  // Posición de la escena dentro del área de trabajo (solo vista: la escena sigue siendo 1920×1080).
  // off = desplazamiento desde su lugar por defecto, en anchos/altos de escena.
  const off = { x: 0, y: 0 }; let scenePinned = false;
  try { const o = JSON.parse(localStorage.getItem('livedrop-sceneOff') || '{}'); off.x = num(o.x, 0); off.y = num(o.y, 0); scenePinned = localStorage.getItem('livedrop-scenePin') === '1'; } catch {}
  const SX = () => ZONE.L + ZONE.G + off.x;                        // borde izq. de la escena (en anchos de escena desde el borde del área)
  const SY = () => ZONE.T + off.y;                                 // borde sup. de la escena (en altos de escena)
  const effB = () => Math.max(ZONE.B, (waitBottom + 8) / 100 - 1);   // más alto si la espera lo necesita
  function applyBoard() {
    const sw = 1920 * zoom, sh = 1080 * zoom;
    const board = $('#board'), st = $('#mod-stage'), wz = $('.wait-zone');
    board.style.width = `${sw * (SX() + 1 + ZONE.R)}px`;
    board.style.height = `${sh * (SY() + 1 + effB())}px`;
    Object.assign(st.style, { left: `${SX() * sw}px`, top: `${SY() * sh}px`, width: `${sw}px` });
    Object.assign($('#scene-tab').style, { left: `${SX() * sw}px`, top: `${SY() * sh}px` });
    wz.style.width = `${(ZONE.L - 0.015) * sw}px`;
    $('#wait-split').style.left = `${(ZONE.L - 0.015) * sw - 6}px`;   // línea divisoria arrastrable
    $('#zoom-label').textContent = `${Math.round(zoom * 100)}%`;
    S.items.rescale();
  }
  // Cambia el zoom manteniendo fijo el punto (cx, cy) de la pantalla (por defecto, el centro de la vista)
  function setZoom(z, cx, cy, save = true) {
    const ws = $('#workspace'), r = ws.getBoundingClientRect();
    const ax = cx ?? r.left + r.width / 2, ay = cy ?? r.top + r.height / 2;
    const old = zoom || z;
    const bx = (ws.scrollLeft + ax - r.left) / old, by = (ws.scrollTop + ay - r.top) / old;   // punto en "px de escena"
    zoom = clamp(z, 0.12, 2.5);
    applyBoard(); relayout();
    ws.scrollLeft = bx * zoom - (ax - r.left); ws.scrollTop = by * zoom - (ay - r.top);
    if (save) try { localStorage.setItem('livedrop-zoom', String(zoom)); } catch {}
  }
  // Ajustar: que se vean la zona de espera y la escena completas
  function fitView() {
    const ws = $('#workspace'), W = ws.clientWidth - 16, H = ws.clientHeight - 16;
    // espera | hueco | escena | hueco → la escena queda centrada en el espacio a la derecha de la espera
    zoom = clamp(Math.min(W / (1920 * (SX() + ZONE.G + 1)), H / (1080 * 1.12)), 0.12, 2.5);
    applyBoard(); relayout();
    ws.scrollLeft = 0; ws.scrollTop = Math.max(0, SY() * 1080 * zoom - (ws.clientHeight - 1080 * zoom) / 2);   // centrada en vertical
    try { localStorage.setItem('livedrop-zoom', String(zoom)); } catch {}
  }
  // L = ancho de la zona de espera (fracción del ancho de la escena)
  function applyZone(size, save = true) {
    ZONE.L = typeof size === 'number' ? clamp(size, 0.12, 2.2) : (ZONE_SIZES[size] || ZONE_SIZES.grande);
    $$('[data-zone]').forEach(b => b.classList.toggle('active', Math.abs(ZONE_SIZES[b.dataset.zone] - ZONE.L) < 0.02));
    if (save) try { localStorage.setItem('livedrop-zoneL', String(ZONE.L)); } catch {}
    if (zoom) applyBoard();
  }
  /* La zona de espera se acomoda SOLO en esta pantalla (no se escribe en Firebase): así no hay "baile"
   * aunque haya varias pestañas o mods. En Firebase un elemento en espera guarda wait=true, su orden (wo)
   * y sus últimas dimensiones (fw/fh). */
  const PARK = { x: -400, y: 0 };                                  // posición "aparcada", fuera de todo
  const woOf = i => num(i.wo, num(i.createdAt, 0));
  // ¿Está en la ZONA DE ESPERA? (wait=true; los antiguos sin "wait" que estaban fuera de la escena, también)
  const isWait = i => i.wait === true || (i.wait == null && !centerIn(i));
  const realSize = i => ({ w: num(i.fw, i.w), h: num(i.fh, i.h) });   // últimas dimensiones editadas
  let layoutMap = new Map();
  // Acomoda la espera en filas (como texto), cada elemento con SU tamaño: nunca se enciman.
  function packWait(list) {
    const gx = 1.2, gy = gx * 16 / 9, x0 = -SX() * 100 + 1.5, maxW = ZONE.L * 100 - 3;
    let x = x0, y = -SY() * 100 + 1.5, rowH = 0; const out = [];          // empieza arriba del todo del área (no se mueve con la escena)
    for (const [id, sz] of list) {
      const k = Math.min(1, maxW / sz.w), w = sz.w * k, h = sz.h * k;     // si es más ancho que la zona, se ve más chico
      if (x > x0 + 0.01 && x + w > x0 + maxW + 0.01) { x = x0; y += rowH + gy; rowH = 0; }
      out.push([id, { x: round2(x), y: round2(y), w: round2(w), h: round2(h) }]);
      x += w + gx; rowH = Math.max(rowH, h);
    }
    return { out, bottom: y + rowH };
  }
  // Vista de iconos: casillas iguales de ~76 px en pantalla (sin importar el zoom); el tamaño real no cambia.
  let waitView = 'icons'; try { waitView = localStorage.getItem('livedrop-waitView') || 'icons'; } catch {}
  function packIcons(list) {
    const z = zoom || 0.5, sw = 1920 * z, sh = 1080 * z, CELL = 76, GAP = 8;
    const cw = CELL / sw * 100, ch = CELL / sh * 100, gx = GAP / sw * 100, gy = GAP / sh * 100;
    const x0 = -SX() * 100 + 1.5, maxW = ZONE.L * 100 - 3, y0 = -SY() * 100 + 1.5 * 16 / 9;   // desde arriba del todo del área
    const cols = Math.max(1, Math.floor((maxW + gx) / (cw + gx)));
    const out = list.map(([id, sz], k) => {
      const cx = x0 + (k % cols) * (cw + gx), cy = y0 + Math.floor(k / cols) * (ch + gy);
      const f = Math.min(CELL / (sz.w * sw / 100), CELL / (sz.h * sh / 100));   // encaja en la casilla (en píxeles)
      const w = sz.w * f, h = sz.h * f;
      return [id, { x: round2(cx + (cw - w) / 2), y: round2(cy + (ch - h) / 2), w: round2(w), h: round2(h) }];
    });
    return { out, bottom: y0 + Math.ceil(list.length / cols) * (ch + gy) };
  }
  const pack = list => (waitView === 'icons' ? packIcons(list) : packWait(list));
  function setWaitView(v) {
    waitView = v; try { localStorage.setItem('livedrop-waitView', v); } catch {}
    $('#workspace').classList.toggle('wait-icons', v === 'icons');
    $$('[data-wview]').forEach(b => b.classList.toggle('active', b.dataset.wview === v));
    relayout();
  }
  // Cinta de formatos de la zona de espera: cada mod elige qué ver (solo en su panel)
  const WAIT_TABS = [['all', 'Todo'], ['video', '🎬 Videos'], ['image', '🖼️ Imágenes'], ['audio', '🔊 Audios'], ['tts', '🗣️ Voces IA'], ['text', '🔤 Textos']];
  let waitFilter = 'all'; try { waitFilter = localStorage.getItem('livedrop-waitFilter') || 'all'; } catch {}
  if (!WAIT_TABS.some(([k]) => k === waitFilter)) waitFilter = 'all';
  const tabOf = t => WAIT_TABS.some(([k]) => k === t) ? t : 'image';
  const passFilter = i => waitFilter === 'all' || tabOf(i.type) === waitFilter;
  const waitAll = exceptId => Object.entries(items).filter(([id, i]) => id !== exceptId && i.visible && isWait(i)).sort((a, b) => woOf(a[1]) - woOf(b[1]));
  const waitList = exceptId => waitAll(exceptId).filter(([, i]) => passFilter(i));
  let prevWait = null, gotItems = false;
  function computeLayout() {
    const all = waitAll();
    const { out, bottom } = pack(all.filter(([, i]) => passFilter(i)).map(([id, i]) => [id, realSize(i)]));
    layoutMap = new Map(out);
    for (const [id, i] of all) if (!passFilter(i)) layoutMap.set(id, { hide: true });   // de otra pestaña: no se dibuja
    // contadores de la cinta + aviso si algo entró a la espera en una pestaña que no estás viendo
    const counts = { all: all.length }; for (const [, i] of all) counts[tabOf(i.type)] = (counts[tabOf(i.type)] || 0) + 1;
    $$('[data-wfilter]').forEach(b => { b.querySelector('.wf-n').textContent = counts[b.dataset.wfilter] || 0; b.classList.toggle('wf-empty', !counts[b.dataset.wfilter]); });
    if (gotItems && prevWait) for (const [id, i] of all) if (!prevWait.has(id) && !passFilter(i)) {
      const tab = WAIT_TABS.find(([k]) => k === tabOf(i.type));
      toast(`"${(i.name || i.type).slice(0, 40)}" está en la espera, en la pestaña ${tab[1]}`);
    }
    if (gotItems) prevWait = new Set(all.map(([id]) => id));
    if (Math.abs(bottom - waitBottom) > 0.5) { waitBottom = bottom; if (zoom) applyBoard(); }   // la espera puede pedir más alto
  }
  const relayout = () => { computeLayout(); S.items.render(scenes.items); };
  const maxWo = () => Math.max(0, ...Object.values(items).map(woOf));
  // Datos para mandar algo a la espera con su tamaño (al final de la cola, o en la posición wo indicada)
  function waitSpot(w, h, wo) {
    return { ...PARK, w: round2(w), h: round2(h), fw: round2(w), fh: round2(h), wait: true, wo: wo ?? Math.max(now(), maxWo() + 1) };
  }
  // Orden (wo) según dónde se soltó dentro de la espera: prueba cada hueco y elige el más cercano
  function woAtDrop(id, g) {
    const others = waitList(id), me = items[id] ? realSize(items[id]) : { w: g.w, h: g.h };
    const cx = g.x + g.w / 2, cy = g.y + g.h / 2;
    let best = Infinity, k = 0;
    for (let i = 0; i <= others.length; i++) {
      const list = others.map(([oid, o]) => [oid, realSize(o)]); list.splice(i, 0, ['__me', me]);
      const box = pack(list).out.find(([oid]) => oid === '__me')[1];
      const d = (box.x + box.w / 2 - cx) ** 2 + ((box.y + box.h / 2 - cy) * 9 / 16) ** 2;
      if (d < best) { best = d; k = i; }
    }
    const prev = others[k - 1]?.[1], next = others[k]?.[1];
    return prev && next ? (woOf(prev) + woOf(next)) / 2 : prev ? woOf(prev) + 1 : next ? woOf(next) - 1 : now();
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
  // Publica la versión del panel: los OBS con versión vieja se recargan solos
  get(ref(db, rp('appVer'))).then(s => { if (num(s.val(), 0) < APP_VERSION) set(ref(db, rp('appVer')), APP_VERSION).catch(() => {}); }).catch(() => {});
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
      else patch(id, isMedia(it.type) ? (it.hold ? { visible: true, playing: false, offset: 0 } : { visible: true, playing: true, offset: 0, startAt: now() }) : { visible: true });
    },
    restart(id) { patch(id, { playing: true, offset: 0, startAt: now() }); },
    pause(id) {
      const it = items[id], d = cur().duration(id);
      if (it.playing && !isEnded(it, d)) patch(id, { playing: false, offset: mediaTime(it, d) });
      else patch(id, { playing: true, offset: isEnded(it, d) ? 0 : (it.playing ? 0 : it.offset), startAt: now() });
    },
    stop(id) {                                  // ⏹️ detener y no reproducir solo al arrastrar a la escena
      const it = items[id]; if (!it) return;
      if (it.hold) { patch(id, { hold: false }); toast('▶️ Se reproducirá solo al arrastrarlo a la escena'); }
      else { patch(id, { hold: true, playing: false, offset: 0 }); toast('⏹️ Detenido · al arrastrarlo a la escena no sonará hasta que pulses ▶️'); }
    },
    loop(id) { const it = items[id]; patch(id, { loop: !it.loop, offset: mediaTime(it, cur().duration(id)), startAt: now() }); },
    mute(id) { patch(id, { muted: !items[id].muted }); },
    flipx(id) { patch(id, { flipX: !items[id].flipX }); },
    flipy(id) { patch(id, { flipY: !items[id].flipY }); },
    rot0(id) { patch(id, { rot: 0 }); },
    out(id) {                                   // regresar a la zona de espera con sus últimas dimensiones
      const it = items[id]; if (!it) return;
      patch(id, { ...waitSpot(it.w, it.h), playing: false, offset: 0 });   // su tamaño en escena es su tamaño real
    },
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
    for (const n of S.items.nodes.values()) n.wrap.classList.toggle('selected', n.id === sel);
    renderLayers(); renderProps();
    if (sel) {                                   // si su sección está cerrada, se abre y se muestra la fila
      const sec = lgSecs[groupOf(items[sel].type)], row = rows.get(sel);
      if (sec && sec.classList.contains('closed')) { sec.classList.remove('closed'); lgClosed[groupOf(items[sel].type)] = false; }
      row?.scrollIntoView({ block: 'nearest' });
    }
  }

  /* ---------------- arrastrar y redimensionar ---------------- */
  let panelsDirty = false;
  function flushPanels() { if (panelsDirty && !drag) { panelsDirty = false; renderLayers(); renderProps(); } }
  const sendGeom = throttle((sc, id, g) => write(sc, id, g), 45);
  const clearGuides = () => { guideKey = ''; $$('.guide').forEach(g => g.remove()); };
  const addGuide = (el, dir, pct) => {
    const g = document.createElement('div'); g.className = `guide ${dir}`;
    g.style[dir === 'v' ? 'left' : 'top'] = pct >= 100 ? 'calc(100% - 1px)' : pct + '%';
    el.append(g);
  };
  let guideKey = '';
  function snapMove(g, rect, el) {
    const tx = 8 / rect.width * 100, ty = 8 / rect.height * 100;
    let gv = null, gh = null;
    for (const [line, pos] of [[0, g.x], [50, g.x + g.w / 2], [100, g.x + g.w]])
      if (Math.abs(pos - line) < tx) { g.x += line - pos; gv = line; break; }
    for (const [line, pos] of [[0, g.y], [50, g.y + g.h / 2], [100, g.y + g.h]])
      if (Math.abs(pos - line) < ty) { g.y += line - pos; gh = line; break; }
    const k = `${gv}|${gh}`;
    if (k === guideKey && $('.guide')) return;       // mismas guías: no se toca el DOM
    clearGuides(); guideKey = k;
    if (gv !== null) addGuide(el, 'v', gv);
    if (gh !== null) addGuide(el, 'h', gh);
  }
  // Redimensionar respetando la rotación: la esquina opuesta queda fija en pantalla.
  function resizeGeom(s, h, dx, dy, keep, rotDeg = 0, W = 1920, H = 1080) {
    const th = rotDeg * Math.PI / 180, c = Math.cos(th), sn = Math.sin(th);
    const dxp = dx * W / 100, dyp = dy * H / 100;
    const lx = dxp * c + dyp * sn, ly = -dxp * sn + dyp * c;          // movimiento en los ejes del elemento
    const w0 = s.w * W / 100, h0 = s.h * H / 100;
    let w = w0 + (h.includes('e') ? lx : -lx), hh = h0 + (h.includes('s') ? ly : -ly);
    if (keep) { const r = w0 / h0; if (Math.abs(w / w0) >= Math.abs(hh / h0)) hh = w / r; else w = hh * r; }
    w = Math.max(W * 0.015, w); hh = Math.max(H * 0.015, hh);
    const ax = h.includes('e') ? -1 : 1, ay = h.includes('s') ? -1 : 1; // esquina opuesta (fija)
    const cx0 = s.x * W / 100 + w0 / 2, cy0 = s.y * H / 100 + h0 / 2;
    const Px = cx0 + (ax * w0 / 2) * c - (ay * h0 / 2) * sn, Py = cy0 + (ax * w0 / 2) * sn + (ay * h0 / 2) * c;
    const cx = Px - ((ax * w / 2) * c - (ay * hh / 2) * sn), cy = Py - ((ax * w / 2) * sn + (ay * hh / 2) * c);
    return { x: (cx - w / 2) / W * 100, y: (cy - hh / 2) / H * 100, w: w / W * 100, h: hh / H * 100 };
  }
  const sendRot = throttle((sc, id, r) => write(sc, id, { rot: r }), 45);
  for (const sc of SCENES) S[sc].el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const el = S[sc].el, wrap = e.target.closest('.item');
    if (!wrap) return select(null);
    const id = wrap.dataset.id, it = items[id]; if (!it) return;
    if (sel !== id) select(id);
    e.preventDefault();
    const tool = e.target.closest('[data-tool]')?.dataset.tool;
    if (tool) { e.stopPropagation(); return ops[tool](id); }
    if (e.target.dataset.rot) {                                  // girar con la manija
      const r = wrap.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      drag = { mode: 'rot', scene: sc, el, id, wrap, cx, cy, r0: num(it.rot, 0), a0: Math.atan2(e.clientY - cy, e.clientX - cx) * 180 / Math.PI, rot: null };
      try { wrap.setPointerCapture(e.pointerId); } catch {}
      return;
    }
    const lay = layoutMap.get(id), gm = lay || it;          // en espera: se agarra tal como se ve en la fila
    drag = {
      scene: sc, el, id, wrap, h: (lay && waitView === 'icons') ? null : (e.target.dataset.h || null), px: e.clientX, py: e.clientY, rect: el.getBoundingClientRect(),
      s: { x: gm.x, y: gm.y, w: gm.w, h: gm.h }, g: null, keep: it.type === 'image' || it.type === 'video',
      wasIn: inCanvas(gm), fromWait: !!lay, rot0: lay ? 0 : num(it.rot, 0)
    };
    const r0 = drag.rect;                        // punto agarrado, en % de la escena, relativo a la esquina del elemento
    drag.px0 = (e.clientX - r0.left) / r0.width * 100 - gm.x;
    drag.py0 = (e.clientY - r0.top) / r0.height * 100 - gm.y;
    drag.sx = (e.clientX - r0.left) / r0.width * 100; drag.sy = (e.clientY - r0.top) / r0.height * 100;   // puntero al empezar (en % de escena)
    try { wrap.setPointerCapture(e.pointerId); } catch {}
  });
  // Auto-scroll al arrastrar cerca de los bordes del área de trabajo
  let lastPtr = null, autoT = 0;
  const autoScroll = () => {
    autoT = 0; if (!drag || !lastPtr) return;
    const r = wsEl.getBoundingClientRect(), m = 36, sp = 14;
    let vx = 0, vy = 0;
    if (lastPtr.clientX < r.left + m) vx = -sp; else if (lastPtr.clientX > r.right - m) vx = sp;
    if (lastPtr.clientY < r.top + m) vy = -sp; else if (lastPtr.clientY > r.bottom - m) vy = sp;
    if (vx || vy) { wsEl.scrollLeft += vx; wsEl.scrollTop += vy; onDragMove(lastPtr); autoT = requestAnimationFrame(autoScroll); }
  };
  // Rendimiento: el ratón puede mandar cientos de eventos por segundo; se procesa como mucho uno por fotograma.
  let moveRAF = 0;
  window.addEventListener('pointermove', e => {
    if (!drag) return;
    lastPtr = { clientX: e.clientX, clientY: e.clientY, altKey: e.altKey, shiftKey: e.shiftKey };
    if (!moveRAF) moveRAF = requestAnimationFrame(() => { moveRAF = 0; onDragMove(lastPtr); if (!autoT) autoT = requestAnimationFrame(autoScroll); });
  });
  function onDragMove(e) {
    if (!drag) return;
    if (drag.mode === 'rot') {
      if (drag.rot === null) record(drag.scene);
      let r = drag.r0 + Math.atan2(e.clientY - drag.cy, e.clientX - drag.cx) * 180 / Math.PI - drag.a0;
      r = ((r + 180) % 360 + 360) % 360 - 180;                    // entre -180 y 180
      if (e.shiftKey) r = Math.round(r / 15) * 15;                 // de 15° en 15°
      else if (!e.altKey) for (const m of [-180, -90, 0, 90, 180]) if (Math.abs(r - m) < 4) r = m;   // imán en 0/90/180
      drag.rot = Math.round(r * 10) / 10;
      drag.wrap.style.transform = drag.rot ? `rotate(${drag.rot}deg)` : '';
      sendRot(drag.scene, drag.id, drag.rot);
      return;
    }
    drag.rect = drag.el.getBoundingClientRect();           // la escena pudo moverse por el scroll
    const dx = (e.clientX - drag.rect.left) / drag.rect.width * 100 - drag.sx;
    const dy = (e.clientY - drag.rect.top) / drag.rect.height * 100 - drag.sy;
    if (!drag.g && Math.abs(dx) + Math.abs(dy) < 0.2) return;
    if (!drag.g) record(drag.scene);                       // un paso de historial por arrastre
    let g;
    if (!drag.h) { g = { ...drag.s, x: drag.s.x + dx, y: drag.s.y + dy }; if (e.altKey) clearGuides(); else snapMove(g, drag.rect, drag.el); }
    else g = resizeGeom(drag.s, drag.h, dx, dy, drag.keep !== e.shiftKey, drag.rot0 || 0, drag.rect.width, drag.rect.height);
    // límites: que siempre quede algo dentro del área gris
    g.x = clamp(g.x, -SX() * 100 - g.w + 4, 100 + ZONE.R * 100 - 4); g.y = clamp(g.y, -SY() * 100 - g.h + 4, 100 + effB() * 100 - 4);
    // al salir de la columna de espera recupera sus dimensiones reales (si en la fila se veía reducido)
    if (drag.fromWait && !drag.h && !drag.restored && g.x + g.w / 2 > -(ZONE.G + off.x) * 100) {
      drag.restored = true;
      const it0 = items[drag.id], R = it0 && realSize(it0);
      if (R && R.w > g.w * 1.05) {
        const px = drag.s.x + dx + (drag.px0 ?? 0), py = drag.s.y + dy + (drag.py0 ?? 0);
        const rx = (px - g.x) / g.w, ry = (py - g.y) / g.h;
        const ng = { x: px - rx * R.w, y: py - ry * R.h, w: R.w, h: R.h };
        drag.s = { x: ng.x - dx, y: ng.y - dy, w: ng.w, h: ng.h };
        drag.px0 = rx * R.w; drag.py0 = ry * R.h;
        for (const k in ng) g[k] = round2(ng[k]);
      }
    }
    for (const k in g) g[k] = round2(g[k]);
    drag.g = g;
    const nowIn = inCanvas(g), crossed = nowIn !== drag.wasIn;
    if (crossed) {                               // cruzó el borde de la escena
      drag.wasIn = nowIn;
      const it = items[drag.id];
      if (it && isMedia(it.type)) write(drag.scene, drag.id, nowIn && !it.hold ? { playing: true, offset: 0, startAt: now() } : { playing: false, offset: 0 });
      drag.el.classList.toggle('drop-hint', nowIn);
    }
    Object.assign(drag.wrap.style, { left: g.x + '%', top: g.y + '%', width: g.w + '%', height: g.h + '%' });
    if (nowIn || crossed) sendGeom(drag.scene, drag.id, g);   // en la espera no hace falta avisar a nadie
  }
  const endDrag = () => {
    if (!drag) return;
    if (moveRAF) { cancelAnimationFrame(moveRAF); moveRAF = 0; if (lastPtr) onDragMove(lastPtr); }   // último movimiento pendiente
    const d = drag; drag = null; clearGuides(); d.el.classList.remove('drop-hint');
    setTimeout(flushPanels, 0);
    const dn = S[d.scene].nodes.get(d.id); if (dn) dn.sig = null;     // se movió "a mano": que el próximo render lo recoloque
    if (d.mode === 'rot') { if (d.rot !== null) write(d.scene, d.id, { rot: d.rot }); renderProps(); return; }
    if (!d.g) return;
    const it = items[d.id];
    if (!it) return;
    if (d.h && d.fromWait) {                                              // redimensionado dentro de la espera
      write(d.scene, d.id, { w: d.g.w, h: d.g.h, fw: d.g.w, fh: d.g.h, wait: true }); relayout(); return;
    }
    if (centerIn(d.g)) { write(d.scene, d.id, { ...d.g, wait: false }); relayout(); return; }   // en la escena
    if (d.g.x + d.g.w / 2 < -(ZONE.G + off.x) * 100) {                    // soltado en la columna de espera
      const sz = d.fromWait ? realSize(it) : { w: d.g.w, h: d.g.h };
      write(d.scene, d.id, waitSpot(sz.w, sz.h, woAtDrop(d.id, d.g))); relayout(); return;
    }
    write(d.scene, d.id, { ...d.g, wait: false, fw: null, fh: null }); relayout();   // zona libre: se queda donde lo soltaste
  };
  $$('[data-zone]').forEach(b => b.onclick = () => { applyZone(b.dataset.zone); relayout(); });
  $$('[data-wview]').forEach(b => b.onclick = () => setWaitView(b.dataset.wview));
  const paintWaitTabs = () => $$('[data-wfilter]').forEach(b => b.classList.toggle('active', b.dataset.wfilter === waitFilter));
  $$('[data-wfilter]').forEach(b => b.onclick = () => {
    waitFilter = b.dataset.wfilter; try { localStorage.setItem('livedrop-waitFilter', waitFilter); } catch {}
    paintWaitTabs(); relayout();
    $('#workspace').scrollTo({ top: 0, behavior: 'smooth' });       // la espera empieza arriba
  });
  paintWaitTabs();
  // Mover la escena por el área de trabajo (pestaña de arriba) y fijarla con 📌
  const tab = $('#scene-tab'), pinBtn = $('#scene-pin');
  const showPin = () => {
    tab.classList.toggle('pinned', scenePinned);
    pinBtn.textContent = scenePinned ? '📌 Fijada' : '📍 Fijar';
    pinBtn.title = scenePinned ? 'La escena está fija. Clic para poder moverla' : 'Fijar la escena en su lugar';
    try { localStorage.setItem('livedrop-scenePin', scenePinned ? '1' : '0'); localStorage.setItem('livedrop-sceneOff', JSON.stringify(off)); } catch {}
  };
  showPin();
  pinBtn.addEventListener('pointerdown', e => e.stopPropagation());
  pinBtn.onclick = () => { scenePinned = !scenePinned; showPin(); };
  tab.addEventListener('dblclick', () => { if (scenePinned) return; off.x = 0; off.y = 0; applyBoard(); relayout(); showPin(); toast('Escena en su lugar original'); });
  tab.addEventListener('pointerdown', e => {
    if (e.button !== 0 || scenePinned) return;
    e.preventDefault(); e.stopPropagation();
    const x0 = e.clientX, y0 = e.clientY, ox = off.x, oy = off.y, sw = 1920 * zoom, sh = 1080 * zoom;
    tab.setPointerCapture(e.pointerId); tab.classList.add('active');
    const move = ev => {
      let nx = ox + (ev.clientX - x0) / sw, ny = oy + (ev.clientY - y0) / sh;
      if (!ev.altKey) { if (Math.abs(nx) < 0.02) nx = 0; if (Math.abs(ny) < 0.03) ny = 0; }    // imán a su lugar original
      off.x = clamp(nx, -ZONE.G + 0.02, 3); off.y = clamp(ny, -ZONE.T + 0.02, 3);
      applyBoard(); relayout();
    };
    const up = () => { tab.removeEventListener('pointermove', move); tab.removeEventListener('pointerup', up); tab.classList.remove('active'); showPin(); };
    tab.addEventListener('pointermove', move); tab.addEventListener('pointerup', up);
  });
  // Línea divisoria entre la zona de espera y el resto: arrástrala para hacer la espera más ancha o angosta
  $('#wait-split').addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const sp = e.currentTarget; sp.setPointerCapture(e.pointerId); sp.classList.add('active');
    const move = ev => {
      const bx = ev.clientX - $('#board').getBoundingClientRect().left;
      applyZone(bx / (1920 * zoom) + 0.015, false); relayout();
    };
    const up = () => { sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up); sp.classList.remove('active'); applyZone(ZONE.L); relayout(); };
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up);
  });
  setWaitView(waitView);
  let savedZone = ZONE_SIZES.grande; try { savedZone = parseFloat(localStorage.getItem('livedrop-zoneL')) || ZONE_SIZES.grande; } catch {}
  applyZone(savedZone);

  /* ---- panel redimensionable con el mouse ---- */
  // 1) Barrita inferior: cambia la ALTURA de la ventana del área de trabajo (no la escena).
  const wsEl = $('#workspace');
  let wsH = 560; try { wsH = parseInt(localStorage.getItem('livedrop-wsH')) || Math.round(window.innerHeight * 0.62); } catch {}
  wsEl.style.height = `${wsH}px`;
  $('#ws-resize').addEventListener('pointerdown', e => {
    e.preventDefault();
    const H0 = wsEl.clientHeight, y0 = e.clientY;
    const h = e.currentTarget; h.setPointerCapture(e.pointerId); h.classList.add('active');
    const move = ev => { wsH = Math.max(200, H0 + ev.clientY - y0); wsEl.style.height = `${wsH}px`; };
    const up = () => {
      h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.classList.remove('active');
      try { localStorage.setItem('livedrop-wsH', String(wsH)); } catch {}
    };
    h.addEventListener('pointermove', move); h.addEventListener('pointerup', up);
  });
  // Zoom: botones, Ctrl + rueda del mouse (hacia donde apunta el cursor)
  $('#zoom-in').onclick = () => setZoom(zoom * 1.2);
  $('#zoom-out').onclick = () => setZoom(zoom / 1.2);
  $('#zoom-fit').onclick = () => fitView();
  $('#zoom-100').onclick = () => setZoom(0.5);
  wsEl.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey)) return;                 // rueda normal = scroll vertical, Shift + rueda = horizontal
    e.preventDefault();
    setZoom(zoom * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });
  // Arrastrar el fondo (o con el botón del medio) = desplazarse por el área de trabajo
  wsEl.addEventListener('pointerdown', e => {
    const onEmpty = e.target === wsEl || e.target.id === 'board' || e.target.classList.contains('wait-zone') || (e.target.id === 'mod-stage' && e.button === 1);
    if (!(onEmpty || e.button === 1) || drag) return;
    if (e.button === 0 && onEmpty) select(null);
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY, sl = wsEl.scrollLeft, stp = wsEl.scrollTop;
    wsEl.setPointerCapture(e.pointerId); wsEl.classList.add('panning');
    const move = ev => { wsEl.scrollLeft = sl - (ev.clientX - x0); wsEl.scrollTop = stp - (ev.clientY - y0); };
    const up = () => { wsEl.removeEventListener('pointermove', move); wsEl.removeEventListener('pointerup', up); wsEl.classList.remove('panning'); };
    wsEl.addEventListener('pointermove', move); wsEl.addEventListener('pointerup', up);
  });
  let savedZoom = 0; try { savedZoom = parseFloat(localStorage.getItem('livedrop-zoom')) || 0; } catch {}
  requestAnimationFrame(() => {
    if (!savedZoom) return fitView();
    zoom = savedZoom; applyBoard(); relayout();
    wsEl.scrollLeft = 0; wsEl.scrollTop = Math.max(0, SY() * 1080 * zoom - (wsEl.clientHeight - 1080 * zoom) / 2);   // escena centrada en vertical
  });
  // 2) Divisor entre la escena y Capas: arrastrar = Capas más ancha/angosta; doble clic o ◀▶ = contraer/expandir.
  const mainEl = $('#mod-main'), split = $('#side-split');
  let sideW = 400, sideOpen = true;
  try { sideW = parseInt(localStorage.getItem('livedrop-sideW')) || 400; sideOpen = localStorage.getItem('livedrop-sideOpen') !== '0'; } catch {}
  const applySide = () => {
    mainEl.style.setProperty('--side', sideOpen ? `${sideW}px` : '0px');
    mainEl.classList.toggle('side-closed', !sideOpen);
    $('#side-toggle').textContent = sideOpen ? '▶' : '◀';
    $('#side-toggle').title = sideOpen ? 'Contraer Capas' : 'Mostrar Capas';
    try { localStorage.setItem('livedrop-sideW', String(sideW)); localStorage.setItem('livedrop-sideOpen', sideOpen ? '1' : '0'); } catch {}
    requestAnimationFrame(() => S.items.rescale());
  };
  applySide();
  $('#side-toggle').addEventListener('click', e => { e.stopPropagation(); sideOpen = !sideOpen; applySide(); });
  split.addEventListener('dblclick', () => { sideOpen = !sideOpen; applySide(); });
  split.addEventListener('pointerdown', e => {
    if (e.target.id === 'side-toggle') return;
    e.preventDefault();
    const x0 = e.clientX, w0 = sideOpen ? sideW : 0;
    split.setPointerCapture(e.pointerId); split.classList.add('active');
    const move = ev => {
      const w = w0 + (x0 - ev.clientX);
      if (w < 160) { sideOpen = false; } else { sideOpen = true; sideW = clamp(w, 260, Math.min(900, window.innerWidth * 0.6)); }
      applySide();
    };
    const up = () => { split.removeEventListener('pointermove', move); split.removeEventListener('pointerup', up); split.classList.remove('active'); };
    split.addEventListener('pointermove', move); split.addEventListener('pointerup', up);
  });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  /* ---------------- atajos de teclado ---------------- */
  let lastEsc = 0;
  document.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;   // ahí Ctrl+Z deshace el texto
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); return undo(); }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); return redo(); }
    if (mod && k === 'd' && sel) { e.preventDefault(); return ops.dup(sel); }
    if (e.key === 'Escape') { if (Date.now() - lastEsc < 500) ops.hideAll(); lastEsc = Date.now(); return select(null); }
    const it = sel && items[sel]; if (!it || mod) return;
    const st = e.shiftKey ? 5 : 0.5;
    const mv = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key];
    if (mv && layoutMap.has(sel)) return;          // en la espera el orden es automático
    if (mv) { e.preventDefault(); patch(sel, { x: round2(it.x + mv[0]), y: round2(it.y + mv[1]) }, `nudge:${sel}`); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); ops.del(sel); }
    else if (k === 'h') ops.visible(sel);
  });

  /* ---------------- panel de capas ---------------- */
  const ROW_HTML = `
    <div class="flex items-center gap-1.5">
      <span class="type-badge"></span>
      <span class="layer-name flex-1 truncate font-medium"></span>
      <button class="ib" data-act="out" title="Regresar a la zona de espera (con su tamaño actual)">↩️</button>
      <button class="ib" data-act="visible" title="Mostrar / Ocultar (H)"></button>
      <button class="ib" data-act="front" title="Traer al frente">⏫</button>
      <button class="ib" data-act="back" title="Enviar atrás">⏬</button>
      <button class="ib" data-act="del" title="Eliminar (Supr)">🗑️</button>
    </div>
    <div class="media-ctrl mt-2">
      <div class="flex items-center gap-1.5">
        <button class="ib" data-act="restart" title="Reproducir desde el inicio">⏮️</button>
        <button class="ib" data-act="pause" title="Pausar / Reanudar"></button>
        <button class="ib" data-act="stop" title="Stop: detener y que NO se reproduzca solo al arrastrarlo a la escena (luego pulsa ▶️ cuando quieras). Pulsa otra vez para quitarlo.">⏹️</button>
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
    $('[data-act=out]', row).hidden = isWait(it);
    $('.layer-name', row).title = inCanvas(it) ? 'En escena (el streamer lo ve)' : 'En zona de espera (el streamer NO lo ve)';
    row.classList.toggle('waiting', isWait(it));
    const mc = $('.media-ctrl', row); mc.hidden = !isMedia(it.type);
    if (!isMedia(it.type)) return;
    const d = cur().duration(id);
    $('[data-act=pause]', row).textContent = it.playing && !isEnded(it, d) ? '⏸️' : '▶️';
    $('[data-act=loop]', row).className = 'ib ' + (it.loop ? 'info' : '');
    $('[data-act=stop]', row).className = 'ib ' + (it.hold ? 'bad' : '');
    const mu = $('[data-act=mute]', row);
    mu.textContent = it.muted ? '🔇' : '🔊'; mu.className = 'ib ' + (it.muted ? 'bad' : '');
    const vol = $('[data-act=volume]', row);
    vol.max = it.type === 'tts' ? MAX_TTS_VOL * 100 : 100;
    vol.title = it.type === 'tts' ? 'Volumen (las voces IA llegan hasta 200%)' : 'Volumen';
    if (document.activeElement !== vol) vol.value = Math.round(it.volume * 100);
    $('.vol-label', row).textContent = Math.round(it.volume * 100) + '%';
  }
  const LAYER_GROUPS = [
    { key: 'video', label: '🎬 Videos' }, { key: 'image', label: '🖼️ Imágenes' }, { key: 'audio', label: '🔊 Audios' },
    { key: 'tts', label: '🗣️ Voces IA' }, { key: 'text', label: '🔤 Textos' },
  ];
  const groupOf = t => LAYER_GROUPS.some(g => g.key === t) ? t : 'image';
  let lgClosed = {}; try { lgClosed = JSON.parse(localStorage.getItem('livedrop-layerGroups') || '{}') || {}; } catch {}
  const lgSecs = {};
  function layerSection(g) {
    if (lgSecs[g.key]) return lgSecs[g.key];
    const sec = document.createElement('section'); sec.className = 'lg'; sec.dataset.group = g.key;
    sec.innerHTML = `<button type="button" class="lg-head"><span class="lg-arrow">▾</span> ${g.label} <span class="lg-count"></span></button><div class="lg-body space-y-2"></div>`;
    sec.classList.toggle('closed', !!lgClosed[g.key]);
    sec.querySelector('.lg-head').onclick = () => {
      lgClosed[g.key] = !lgClosed[g.key]; sec.classList.toggle('closed', lgClosed[g.key]);
      try { localStorage.setItem('livedrop-layerGroups', JSON.stringify(lgClosed)); } catch {}
    };
    layersEl.append(sec);                                  // se crean en el orden de LAYER_GROUPS
    return (lgSecs[g.key] = sec);
  }
  function renderLayers() {
    const sorted = Object.entries(items).sort((a, b) => b[1].z - a[1].z || (b[1].createdAt || 0) - (a[1].createdAt || 0));
    for (const [id, row] of rows) if (!items[id]) { row.remove(); rows.delete(id); }
    for (const [id, it] of sorted) {
      let row = rows.get(id);
      if (!row) { row = document.createElement('div'); row.className = 'layer'; row.dataset.id = id; row.innerHTML = ROW_HTML; rows.set(id, row); }
      updateRow(row, id, it);
    }
    // cada formato en su propia sección (videos, imágenes, audios, voces IA, textos)
    for (const g of LAYER_GROUPS) {
      const sec = layerSection(g), body = sec.querySelector('.lg-body');
      const ids = sorted.filter(([, i]) => groupOf(i.type) === g.key).map(([id]) => id);
      sec.hidden = !ids.length;
      sec.querySelector('.lg-count').textContent = ids.length;
      const cur = [...body.children].map(r => r.dataset.id);
      if (cur.join() !== ids.join()) ids.forEach(id => body.append(rows.get(id)));
    }
    $('#layers-empty').hidden = sorted.length > 0;
    const onS = sorted.filter(([, i]) => inCanvas(i)).length, onW = sorted.filter(([, i]) => isWait(i)).length;
    $('#layer-count').textContent = sorted.length ? `${onS} en escena · ${onW} en espera · ${sorted.length - onS - onW} libres` : '';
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
      if (it.autoHide && it.type !== 'tts' && it.visible && it.playing && inCanvas(it) && isEnded(it, S.items.duration(id)) && mediaTime(it, null) >= S.items.duration(id) + 0.8) {   // margen: el OBS pudo empezar un poco tarde
        if (!autoHidden.has(id)) {
          autoHidden.add(id);
          write('items', id, { visible: false, playing: false, offset: 0 });               // se desvanece en OBS…
          setTimeout(() => items[id] && write('items', id, { ...waitSpot(it.w, it.h), visible: true }), (fx.fade ? fx.fadeMs : 0) + 250);   // …y vuelve a la espera
        }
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
    if (t !== 'audio') h += `<div class="grid grid-cols-4 gap-2 items-end">
        ${field('Rotación °', '<input data-f="rot" type="number" step="1" min="-180" max="180" class="input py-1 mt-0.5">')}
        <button class="btn btn-xs h-8" data-pact="rot0" title="Quitar rotación">⟲ 0°</button>
        <button class="btn btn-xs h-8" data-pact="flipx" title="Espejo horizontal">⇋ Espejo H</button>
        <button class="btn btn-xs h-8" data-pact="flipy" title="Espejo vertical">⇵ Espejo V</button>
      </div>`;
    if (t === 'image' || t === 'video') h += field('Ajuste', `<select data-f="fit" class="input py-1 mt-0.5">
        <option value="contain">Contener (sin recorte)</option><option value="cover">Cubrir (recorta)</option><option value="fill">Estirar</option></select>`);
    if (isMedia(t) && t !== 'tts') h += '<label class="chk text-xs text-zinc-300"><input type="checkbox" data-f="autoHide"> Ocultar automáticamente al terminar (si no hay bucle)</label>';
    if (t === 'tts') h += `<div class="rounded-lg border border-zinc-700 p-2 space-y-2">
        ${(it.engine || 'piper') === 'fish'
          ? field('Voz (Fish Audio)', `<select data-f="voice" class="input py-1 mt-0.5">${voiceOpts(it.voice)}${it.voice && !fishVoices.some(v => v.id === it.voice) ? `<option value="${it.voice}" selected>${(it.voiceName || it.voice.slice(0, 8)).replace(/</g, '&lt;')}</option>` : ''}</select>`)
            + field('Velocidad', '<input data-f="speed" type="number" min="0.5" max="2" step="0.05" class="input py-1 mt-0.5">')
          : field('Voz (Piper)', `<select data-f="voice" class="input py-1 mt-0.5">${TTS_VOICES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>`)}
        <label class="chk text-xs text-zinc-300"><input type="checkbox" data-f="showText"> Mostrar el texto en pantalla</label>
        <button class="btn btn-xs w-full" data-pact="regen" title="Vuelve a generar el audio con el texto y la voz de aquí">🔄 Regenerar voz (si cambiaste el texto o la voz)</button>
      </div>`;
    if (t === 'text' || t === 'tts') {
      h += field(t === 'tts' ? 'Texto (lo que dice la voz)' : 'Texto', '<textarea data-f="text" rows="2" class="input mt-0.5"></textarea>');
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
      <button class="btn btn-xs" data-pact="towait">↩️ A la zona de espera</button>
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
    const lay = layoutMap.get(sel);
    $$('[data-f]', propsBox).forEach(el => {
      const f = el.dataset.f;
      if (['x', 'y'].includes(f)) el.disabled = !!lay;              // en la espera la posición es automática
      if (el === document.activeElement) return;
      const v = lay && ['x', 'y', 'w', 'h'].includes(f) ? round2(lay[f]) : it[f];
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
    if (isWait(items[sel]) && ['x', 'y', 'w', 'h'].includes(f)) {     // en la espera: solo cuenta el tamaño
      if (f === 'x' || f === 'y' || v < 1) return;
      record(target, `prop:${target}:${sel}:${f}`);
      return write(target, sel, { [f]: round2(v), [f === 'w' ? 'fw' : 'fh']: round2(v) });
    }
    if (pendId && (pendId !== sel || pendScene !== target)) flushProps();
    record(target, `prop:${target}:${sel}:${f}`);
    pendId = sel; pendScene = target; (pend ||= {})[f] = v;
    if (!pendT) pendT = setTimeout(flushProps, 60);
  });
  propsBox.addEventListener('click', e => {
    const act = e.target.closest('[data-pact]')?.dataset.pact; const it = sel && items[sel]; if (!act || !it) return;
    if (act === 'center') patch(sel, { x: round2(50 - it.w / 2), y: round2(50 - it.h / 2) });
    if (act === 'rot0' || act === 'flipx' || act === 'flipy') ops[act](sel);
    if (act === 'full') patch(sel, { x: 0, y: 0, w: 100, h: 100 });
    if (act === 'dup') ops.dup(sel);
    if (act === 'towait') ops.out(sel);
    if (act === 'regen') regenVoice(sel);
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
    $('#text-fields').hidden = t !== 'text' && t !== 'tts';
    $('#src-fields').hidden = t === 'text' || t === 'tts';
    $('#tts-fields').hidden = t !== 'tts';
    $('#a-text').placeholder = t === 'tts' ? 'Escribe lo que dirá la voz…' : 'Escribe el texto…';
    $$('#add-form .media-only').forEach(el => el.hidden = !isMedia(t));
    $('#a-autohide').closest('label').hidden = !isMedia(t) || t === 'tts';   // la voz IA no vuelve sola a la espera (para eso está ⏹️)
    fileIn.accept = t === 'text' || t === 'tts' ? '' : `${t}/*`;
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

  /* ---- Voz IA: Fish Audio (tus voces) o Piper (gratis, en tu PC) ---- */
  const ttsStatus = $('#a-tts-status'), TTS_HINT = { fish: 'Fish Audio: voces clonadas o de su biblioteca. Tu API key se guarda solo en este navegador.', piper: 'Piper: gratis y en tu PC. La primera vez que uses una voz se descarga (20–120 MB) y queda guardada.' };
  let ttsEngine = 'fish'; try { ttsEngine = localStorage.getItem('livedrop-ttsEngine') || 'fish'; } catch {}
  let fishVoices = [];                                          // [{vid, name, id}] — lista compartida de la sala (los IDs no son secretos)
  $('#a-voice').innerHTML = TTS_VOICES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  try { $('#a-voice').value = localStorage.getItem('livedrop-voice') || TTS_VOICES[0][0]; } catch {}
  $('#a-voice').onchange = e => { try { localStorage.setItem('livedrop-voice', e.target.value); } catch {} };
  $('#fish-model').innerHTML = FISH_MODELS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  $('#fish-key').value = fishCfg.key; $('#fish-model').value = fishCfg.model; $('#fish-proxy').value = fishCfg.proxy;
  $('#fish-key').oninput = e => { fishCfg.key = e.target.value.trim(); saveFishCfg(); updFishState(); };
  $('#fish-model').onchange = e => { fishCfg.model = e.target.value; saveFishCfg(); };
  $('#fish-proxy').oninput = e => { fishCfg.proxy = e.target.value.trim(); saveFishCfg(); };
  $('#fish-key-show').onclick = () => { const k = $('#fish-key'); k.type = k.type === 'password' ? 'text' : 'password'; };
  function updFishState() {
    $('#fish-state').textContent = fishCfg.key ? (fishVoices.length ? `✔ API key guardada · ${fishVoices.length} voz(es)` : '✔ API key guardada · añade tus voces abajo') : '⚠️ Falta la API key';
    $('#fish-state').className = 'text-[11px] ' + (fishCfg.key ? 'text-emerald-400' : 'text-amber-400');
  }
  const voiceOpts = (sel) => fishVoices.length
    ? fishVoices.map(v => `<option value="${v.id}" ${v.id === sel ? 'selected' : ''}>${v.name.replace(/</g, '&lt;')}</option>`).join('')
    : '<option value="">(voz por defecto de Fish Audio)</option>';
  function renderFishVoices() {
    const cur = $('#a-fish-voice').value;
    $('#a-fish-voice').innerHTML = voiceOpts(cur);
    if (cur && fishVoices.some(v => v.id === cur)) $('#a-fish-voice').value = cur;
    $('#fish-list').innerHTML = fishVoices.length ? fishVoices.map(v =>
      `<div class="flex items-center gap-2 text-xs"><span class="flex-1 truncate">🐟 ${v.name.replace(/</g, '&lt;')} <span class="text-zinc-500">${v.id.slice(0, 8)}…</span></span><button type="button" class="btn btn-xs" data-delvoice="${v.vid}" title="Quitar de la lista">✕</button></div>`).join('')
      : '<p class="text-[11px] text-zinc-500">Aún no hay voces. Pega el ID (o la URL) de una voz de fish.audio, o pulsa "Cargar mis voces".</p>';
    updFishState(); propsFor = null; renderProps();
  }
  $('#fish-add').onclick = () => {
    const id = fishId($('#fish-new-id').value), name = $('#fish-new-name').value.trim();
    if (!id) return toast('Pega el ID de 32 caracteres o la URL de la voz de fish.audio', 'error');
    if (fishVoices.some(v => v.id === id)) return toast('Esa voz ya está en la lista');
    set(ref(db, rp(`voices/${newId()}`)), { id, name: name || `Voz ${fishVoices.length + 1}`, at: now() }).catch(errToast);
    $('#fish-new-id').value = ''; $('#fish-new-name').value = '';
  };
  $('#fish-list').addEventListener('click', e => { const vid = e.target.dataset.delvoice; if (vid) remove(ref(db, rp(`voices/${vid}`))).catch(errToast); });
  $('#fish-load').onclick = async () => {
    const b = $('#fish-load'); b.disabled = true;
    try {
      const res = await fishFetch('/model?self=true&page_size=100&page_number=1');
      const j = await res.json(), list = j.items || j.data || [];
      let n = 0;
      for (const m of list) {
        const id = fishId(m._id || m.id); if (!id || fishVoices.some(v => v.id === id)) continue;
        await set(ref(db, rp(`voices/${newId()}`)), { id, name: (m.title || 'Mi voz').slice(0, 60), at: now() }); n++;
      }
      toast(n ? `✔ ${n} voz(es) cargadas de tu cuenta` : 'No se encontraron voces nuevas en tu cuenta', n ? 'ok' : 'info');
    } catch (e) { toast(e.message || String(e), 'error', 8000); }
    finally { b.disabled = false; }
  };
  onValue(ref(db, rp('voices')), snap => {
    fishVoices = Object.entries(snap.val() || {}).filter(([, v]) => v && v.id).map(([vid, v]) => ({ vid, id: v.id, name: v.name || 'Voz', at: num(v.at, 0) })).sort((a, b) => a.at - b.at);
    renderFishVoices();
  }, () => {});
  function setEngine(e) {
    ttsEngine = e; try { localStorage.setItem('livedrop-ttsEngine', e); } catch {}
    $$('[data-engine]').forEach(b => b.classList.toggle('active', b.dataset.engine === e));
    $('#fish-box').hidden = e !== 'fish'; $('#piper-box').hidden = e !== 'piper';
    ttsStatus.textContent = TTS_HINT[e];
  }
  $$('[data-engine]').forEach(b => b.onclick = () => setEngine(b.dataset.engine));
  $('#a-fish-speed').oninput = e => { $('#a-fish-speed-v').textContent = `${(+e.target.value).toFixed(2)}×`; };
  setEngine(ttsEngine); renderFishVoices();

  const ttsProgress = p => {
    if (!p || !p.total) return;
    if (p.url === 'tts://inference-progress') { ttsStatus.textContent = `🗣️ Generando voz… ${p.loaded}/${p.total}`; return; }
    setProg(p.loaded / p.total);
    ttsStatus.textContent = `⬇️ Descargando la voz ${Math.round(p.loaded / p.total * 100)}% (solo la primera vez, luego queda guardada)`;
  };
  // cfg = { engine, voice, speed } → { blob, ext, mime }
  async function makeVoice(text, cfg) {
    ttsStatus.textContent = cfg.engine === 'fish' ? '🐟 Generando con Fish Audio…' : '🗣️ Preparando la voz…';
    try {
      if (cfg.engine === 'fish') return { blob: await fishTTS(text, cfg.voice, cfg.speed), ext: 'mp3', mime: 'audio/mpeg' };
      return { blob: await synthVoice(text, cfg.voice || TTS_VOICES[0][0], ttsProgress), ext: 'wav', mime: 'audio/wav' };
    } finally { ttsStatus.textContent = TTS_HINT[ttsEngine]; }
  }
  const formVoiceCfg = () => ttsEngine === 'fish'
    ? { engine: 'fish', voice: $('#a-fish-voice').value, speed: +$('#a-fish-speed').value, voiceName: fishVoices.find(v => v.id === $('#a-fish-voice').value)?.name || '' }
    : { engine: 'piper', voice: $('#a-voice').value, speed: 1, voiceName: TTS_VOICES.find(v => v[0] === $('#a-voice').value)?.[1] || '' };
  $('#a-tts-preview').onclick = async () => {
    const text = $('#a-text').value.trim(); if (!text) return toast('Escribe lo que dirá la voz', 'error');
    const b = $('#a-tts-preview'); b.disabled = true;
    try { const v = await makeVoice(text, formVoiceCfg()); setProg(null); new Audio(URL.createObjectURL(v.blob)).play().catch(() => {}); }
    catch (e) { setProg(null); toast('No se pudo generar la voz: ' + (e.message || e), 'error', 8000); }
    finally { b.disabled = false; }
  };
  async function regenVoice(id) {
    const it = items[id]; if (!it || !it.text) return toast('Escribe un texto primero', 'error');
    const nid = newId();
    try {
      toast('🗣️ Generando voz…');
      const v = await makeVoice(it.text, { engine: it.engine || 'piper', voice: it.voice, speed: num(it.speed, 1) });
      const up = await upload(new File([v.blob], `voz.${v.ext}`, { type: v.mime }), nid);
      setProg(null);
      patch(id, { mediaId: up.mediaId ?? null, assetId: up.assetId ?? null, src: up.src ?? null, storagePath: up.storagePath ?? null, playing: false, offset: 0 });
      toast('✔ Voz regenerada (pulsa ▶ para escucharla)', 'ok');
    } catch (e) { setProg(null); toast('No se pudo generar la voz: ' + (e.message || e), 'error', 8000); }
  }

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
    mediaCache.set(id, { p: Promise.resolve(URL.createObjectURL(file)), prio: 2, state: 'done' });   // el preview no necesita re-descargarlo
    cachePut(id, file);                                                // y queda en la caché de esta PC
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
    const direct = $('#a-direct').checked;      // directo a la escena o a la zona de espera
    const visible = true;
    const id = newId();
    let type = addType;
    let item = { type, name: $('#a-name').value.trim(), visible, opacity: 1, z: maxZ() + 1, createdAt: now() };

    if (type === 'text') {
      const text = $('#a-text').value.trim(); if (!text) return toast('Escribe un texto', 'error');
      Object.assign(item, {
        name: item.name || text.slice(0, 30), text, color: $('#a-color').value, fontSize: +$('#a-size').value || 80,
        font: $('#a-font').value, align: 'center', bold: false, stroke: true, strokeColor: '#000000', strokeWidth: 8,
        shadow: true, bgOn: false, bg: '#000000', bgAlpha: 0.6, ...(direct ? { x: 20, y: 40, w: 60, h: 20 } : waitSpot(60, 20))
      });
    } else if (type === 'tts') {
      const text = $('#a-text').value.trim(); if (!text) return toast('Escribe lo que dirá la voz', 'error');
      const vc = formVoiceCfg();
      if (vc.engine === 'fish' && !fishCfg.key) { $('#fish-settings').open = true; return toast('Pega tu API key de Fish Audio en ⚙️ Configurar Fish Audio', 'error'); }
      busy = true; $('#a-submit').disabled = true;
      try {
        const v = await makeVoice(text, vc);
        Object.assign(item, {
          name: item.name || text.slice(0, 30), text, engine: vc.engine, voice: vc.voice, voiceName: vc.voiceName, speed: vc.speed, showText: $('#a-showtext').checked,
          color: $('#a-color').value, fontSize: +$('#a-size').value || 80, font: $('#a-font').value, align: 'center', bold: false,
          stroke: true, strokeColor: '#000000', strokeWidth: 8, shadow: true, bgOn: false, bg: '#000000', bgAlpha: 0.6,
          muted: $('#a-muted').checked, loop: $('#a-loop').checked, autoHide: false, hold: $('#a-hold').checked, volume: TTS_DEFAULT_VOL, playing: direct && !$('#a-hold').checked, offset: 0,
          ...(direct ? { x: 20, y: 40, w: 60, h: 20 } : waitSpot(60, 20))
        });
        Object.assign(item, await upload(new File([v.blob], `voz.${v.ext}`, { type: v.mime }), id));
      } catch (err) {
        busy = false; $('#a-submit').disabled = false; setProg(null);
        return toast('No se pudo generar la voz: ' + (err.message || err), 'error', 7000);
      }
    } else {
      if (!file && !url) return toast('Pega una URL o elige un archivo', 'error');
      if (file) type = typeFromMime(file.type) || type;
      else if (!/^https?:\/\//i.test(url)) return toast('La URL debe empezar con http:// o https://', 'error');
      item.type = type;
      busy = true; $('#a-submit').disabled = true; setProg(file ? 0.02 : null);
      try {
        const localUrl = file ? URL.createObjectURL(file) : url;
        const ratio = await probeRatio(type, localUrl);
        let w = type === 'video' ? 32 : type === 'audio' ? 16 : 24, h = type === 'audio' ? 7 : 24;
        if (ratio) { h = w * (16 / 9) / ratio; if (h > 80) { h = 80; w = h * ratio * 9 / 16; } }
        const pos = direct ? { x: type === 'audio' ? 2 : 50 - w / 2, y: type === 'audio' ? 2 : 50 - h / 2, w, h } : waitSpot(w, h);
        Object.assign(item, {
          name: item.name || (file ? file.name : decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || type)).slice(0, 60),
          x: round2(pos.x), y: round2(pos.y), w: round2(pos.w), h: round2(pos.h), fit: 'contain',
          ...(pos.wait ? { fw: pos.fw, fh: pos.fh, wo: pos.wo, wait: true } : { wait: false })
        });
        if (isMedia(type)) Object.assign(item, {
          muted: $('#a-muted').checked, loop: $('#a-loop').checked, autoHide: $('#a-autohide').checked,
          hold: $('#a-hold').checked, volume: 1, playing: direct && !$('#a-hold').checked, offset: 0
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
      toast(direct ? `"${item.name}" añadido a la escena ✔` : `"${item.name}" en la zona de espera · arrástralo a la escena`, 'ok');
      urlIn.value = ''; fileIn.value = ''; $('#a-name').value = ''; $('#a-text').value = '';
      $('#a-file-label').textContent = '📁 Subir archivo local';
      if (scene === target) select(id);
    } catch (err) { errToast(err); }
    busy = false; $('#a-submit').disabled = false; setProg(null);
  });

  /* ---------------- suscripción en tiempo real (al final: todo lo anterior ya está listo) ---------------- */
  onValue(ref(db, rp('settings')), s => { fx = { ...FX_DEFAULT, ...(s.val() || {}) }; S.items.settings = fx; showFx(); });
  let wasOnline = null;
  onValue(ref(db, '.info/connected'), s => {
    const on = !!s.val();
    $('#conn-dot').className = 'h-2 w-2 rounded-full ' + (on ? 'bg-emerald-400' : 'bg-red-500 animate-pulse');
    if (wasOnline === true && !on) toast('⚠️ Sin conexión con Firebase: tus cambios NO llegan al streamer hasta que vuelva', 'error', 8000);
    if (wasOnline === false && on) toast('✔ Conexión recuperada', 'ok');
    wasOnline = on;
  });
  /* ¿El OBS del streamer está conectado y recibiendo los cambios? */
  let viewers = {}, mismatchSince = 0;
  onValue(ref(db, rp('viewers')), s => { viewers = s.val() || {}; }, () => {});
  setInterval(() => {
    const el = $('#obs-state'); if (!el) return;
    const live = Object.values(viewers).filter(v => v && now() - num(v.at, 0) < 20000);
    const mine = Object.keys(scenes.items).length;
    const stale = live.length && live.every(v => num(v.n, -1) !== mine);
    mismatchSince = stale ? (mismatchSince || Date.now()) : 0;
    const obsN = live.filter(v => v.obs).length;
    const oldVer = live.filter(v => num(v.ver, 0) < APP_VERSION).length;
    if (live.length && oldVer) { el.textContent = '📺 OBS con versión vieja'; el.className = 'obs-pill warn'; el.title = 'El OBS del streamer usa una versión anterior (sin las funciones nuevas). Que haga clic derecho en la fuente → Propiedades → "Actualizar caché de la página actual". Desde la próxima versión se actualiza solo.'; }
    else if (!live.length) { el.textContent = '📺 OBS no conectado'; el.className = 'obs-pill off'; el.title = 'Nadie tiene abierta la URL de OBS de esta sala (o se desconectó). Pídele al streamer que actualice la fuente de navegador.'; }
    else if (mismatchSince && Date.now() - mismatchSince > 8000) { el.textContent = '📺 OBS desactualizado'; el.className = 'obs-pill warn'; el.title = 'El OBS está conectado pero no tiene tus últimos cambios. Pídele que haga clic derecho en la fuente → Actualizar.'; }
    else { el.textContent = `📺 OBS conectado${live.length > 1 ? ` (${live.length})` : ''}`; el.className = 'obs-pill ok'; el.title = `${obsN} en OBS · ${live.length - obsN} en navegador · recibiendo cambios en tiempo real`; }
  }, 2000);
  applyLayout();
  for (const sc of SCENES) onValue(ref(db, rp(sc)), snapV => {
    raw[sc] = snapV.val() || {};
    const n = {};
    for (const [k, v] of Object.entries(raw[sc])) if (v && v.type) n[k] = norm(v);
    scenes[sc] = n;
    if (sc === target) { items = n; if (sel && !items[sel]) sel = null; }
    if (sc === 'items') { computeLayout(); gotItems = true; if (!prevWait) prevWait = new Set(waitAll().map(([id]) => id)); }
    S[sc].render(n, num(raw[sc]._fx?.at, 0));
    if (sc === target) { if (drag) panelsDirty = true; else { renderLayers(); renderProps(); } }
  }, errToast);

  setTimeout(gcMedia, 3000);
}


/* ------------------------------ arranque ------------------------------ */
if (VIEW === 'obs') bootObs();
else if (VIEW === 'mod' && ROOM && KEY) bootMod();
else bootLanding();
