/**
 * store.js — ALMACÉN DE DATOS DEL NAVEGADOR (sincronización y modo sin conexión)
 * ----------------------------------------------------------------------------
 * La interfaz nunca modifica datos directamente: llama a store.dispatch(op).
 *
 * Tres modos (se detectan solos al iniciar):
 *  • "cloud": hay datos de Supabase en config.js. Cada cambio se guarda como
 *    una fila en la tabla "ops" y cada 4 s se traen las filas nuevas. Todos los
 *    dispositivos rearman el mismo estado aplicando las ops en el mismo orden
 *    (seed + ops), así que los conflictos se resuelven igual en todos lados.
 *  • "server": la app se abrió desde `node server.mjs`. Los cambios se envían
 *    al servidor y cada 4 s se consultan los cambios de otras personas.
 *    Si se cae la señal, las ops se guardan en una "bandeja de salida" y se
 *    envían al volver la conexión (requisito: tolerancia a "sin señal").
 *  • "local": no hay servidor (p. ej. GitHub Pages). Todo se guarda en
 *    localStorage. Varias pestañas del mismo navegador se sincronizan entre sí,
 *    lo que permite simular varios autores en las pruebas.
 *
 * Eventos que emite (la UI los escucha):
 *  'change'   → el estado cambió  (detail: {remote:boolean, newLog:[]})
 *  'status'   → cambió el estado de conexión (detail: {mode, online, pending})
 *  'conflict' → una op enviada sin conexión chocó al sincronizar
 */
import { applyOp, emptyState, uid } from './model.js';
import { seedState } from './seed.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const LS_STATE = 'mr.state.v3'; // v3: historia del campus (3 lugares) en el seed
const LS_OUTBOX = 'mr.outbox.v1';
const PAGE = 1000; // filas por consulta a Supabase
const POLL_MS = 4000;

/** Lectura/escritura segura de localStorage (puede estar bloqueado o lleno). */
const safeLS = {
  get(key) { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch { return false; }
  }
};

export class Store extends EventTarget {
  constructor() {
    super();
    this.state = emptyState();
    this.mode = 'local';
    this.online = navigator.onLine;
    this.outbox = safeLS.get(LS_OUTBOX) || []; // ops pendientes de enviar
    this.userId = null;
    this.ready = false; // hasta terminar init() no se anuncian cambios "remotos" (evita avisos masivos al abrir)
    // Solo modo nube:
    this.base = null;        // estado armado con seed + ops de Supabase (sin pendientes)
    this.cloudSeq = 0;       // última fila de Supabase ya aplicada
    this._mine = new Map();  // resultado de mis ops al aplicarlas en orden (para detectar conflictos)
    this._lock = Promise.resolve(); // evita dos lecturas a la vez
  }

  /** Detecta el modo, carga los datos y arranca la sincronización. */
  async init() {
    if (SUPABASE_URL && SUPABASE_KEY) {
      this.mode = 'cloud';
    } else {
      try {
        const r = await fetch('api/ping', { cache: 'no-store' });
        if (r.ok) this.mode = 'server';
      } catch { /* sin servidor → modo local */ }
    }

    if (this.mode === 'cloud') {
      // Mientras carga, se muestra la última copia guardada (o el ejemplo).
      this.state = safeLS.get(LS_STATE) || seedState();
      await this.pull(true);
      await this.flush();
      this._timer = setInterval(() => this.pull(), POLL_MS);
    } else if (this.mode === 'server') {
      // Mientras llega el estado del servidor, se muestra la última copia guardada.
      this.state = safeLS.get(LS_STATE) || this.state;
      await this.pull(true);
      await this.flush();
      this._timer = setInterval(() => this.pull(), POLL_MS);
    } else {
      this.state = safeLS.get(LS_STATE) || seedState();
      safeLS.set(LS_STATE, this.state);
      // Otra pestaña guardó → recargar (simula colaboración entre "dispositivos").
      window.addEventListener('storage', e => {
        if (e.key !== LS_STATE || !e.newValue) return;
        const prevRev = this.state.rev;
        try { this.state = JSON.parse(e.newValue); } catch { return; }
        this._emitChange(true, prevRev);
      });
    }

    this.ready = true;
    window.addEventListener('online', () => { this.online = true; this._emitStatus(); this.flush(); });
    window.addEventListener('offline', () => { this.online = false; this._emitStatus(); });
    this._emitStatus();
  }

  /**
   * Envía una operación. Devuelve {ok, error?, conflict?, pending?}.
   * La UI muestra el resultado al instante (retroalimentación inmediata).
   */
  async dispatch(type, payload) {
    if (!this.userId && type !== 'user.upsert') return { ok: false, error: 'sin-autor' };
    const op = { id: uid('op'), type, by: this.userId || payload?.id, at: new Date().toISOString(), payload };

    if (this.mode === 'local') {
      const before = JSON.stringify(this.state);
      const res = applyOp(this.state, op);
      if (!res.ok) return res;
      if (!safeLS.set(LS_STATE, this.state)) {
        // No cupo en localStorage (fotos/audios pesados): se revierte el cambio.
        this.state = JSON.parse(before);
        return { ok: false, error: 'almacenamiento-lleno' };
      }
      this._emitChange(false);
      return res;
    }

    // Modo servidor/nube: primero se valida localmente (respuesta inmediata) …
    const probe = applyOp(structuredClone(this.state), op);
    if (!probe.ok) return probe;

    if (this.mode === 'cloud') {
      try {
        this._mine.set(op.id, null);
        await this._sb('ops', { method: 'POST', body: JSON.stringify({ op }) });
        await this.pull();
        const result = this._mine.get(op.id) || probe; // resultado real al aplicarla en orden
        this._mine.delete(op.id);
        return result;
      } catch {
        this._mine.delete(op.id);
        return this._queue(op, probe);
      }
    }

    // … y luego se envía. Si no hay red, va a la bandeja de salida.
    try {
      const data = await this._post([op]);
      const result = data.results[0];
      this._replaceState(data.state, false);
      return result;
    } catch {
      return this._queue(op, probe);
    }
  }

  /** Sin red: la op va a la bandeja de salida y se ve igual en pantalla. */
  _queue(op, probe) {
    this.outbox.push(op);
    safeLS.set(LS_OUTBOX, this.outbox);
    applyOp(this.state, op);          // se ve el cambio aunque esté pendiente
    safeLS.set(LS_STATE, this.state);
    this.online = false;
    this._emitStatus();
    this._emitChange(false);
    return { ...probe, pending: true };
  }

  /** Trae el estado del servidor si cambió (polling cada 4 s). */
  async pull(force = false) {
    if (this.mode === 'cloud') return this._cloudPull(force);
    if (this.mode !== 'server') return;
    try {
      const since = force ? '' : `?since=${this.state.rev}`;
      const r = await fetch(`api/state${since}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('http');
      const data = await r.json();
      if (!this.online) { this.online = true; this._emitStatus(); this.flush(); }
      if (data.unchanged) return;
      // Si hay ops pendientes, se vuelven a aplicar sobre el estado nuevo para no "perderlas" de la vista.
      const next = data.state;
      for (const op of this.outbox) applyOp(next, op);
      this._replaceState(next, true);
    } catch {
      if (this.online) { this.online = false; this._emitStatus(); }
    }
  }

  /** Envía la bandeja de salida. Conflictos → evento 'conflict' para que la persona decida. */
  async flush() {
    if (this.mode === 'local' || !this.outbox.length) return;
    const ops = [...this.outbox];
    if (this.mode === 'cloud') {
      try {
        ops.forEach(op => this._mine.set(op.id, null));
        await this._sb('ops', { method: 'POST', body: JSON.stringify(ops.map(op => ({ op }))) });
        this.outbox = [];
        safeLS.set(LS_OUTBOX, this.outbox);
        await this.pull();
        for (const op of ops) {
          const r = this._mine.get(op.id);
          this._mine.delete(op.id);
          if (r && !r.ok && r.conflict) this.dispatchEvent(new CustomEvent('conflict', { detail: r }));
        }
        this._emitStatus();
      } catch { ops.forEach(op => this._mine.delete(op.id)); }
      return;
    }
    try {
      const data = await this._post(ops);
      this.outbox = [];
      safeLS.set(LS_OUTBOX, this.outbox);
      this._replaceState(data.state, true);
      data.results.filter(r => !r.ok && r.conflict).forEach(r =>
        this.dispatchEvent(new CustomEvent('conflict', { detail: r })));
      this._emitStatus();
    } catch { /* sigue sin red; se reintenta luego */ }
  }

  /** Restablece la demo (borra todo y vuelve a cargar los datos de ejemplo). */
  async reset() {
    if (this.mode === 'cloud') {
      await this._sb('ops?seq=gte.0', { method: 'DELETE' });
      this.outbox = [];
      safeLS.set(LS_OUTBOX, []);
      await this.pull(true);
    } else if (this.mode === 'server') {
      const r = await fetch('api/reset', { method: 'POST' });
      const data = await r.json();
      this.outbox = [];
      safeLS.set(LS_OUTBOX, []);
      this._replaceState(data.state, false);
    } else {
      this.state = seedState();
      safeLS.set(LS_STATE, this.state);
      this._emitChange(false);
    }
  }

  /** Importa un JSON exportado (solo modo local, para no pisar el servidor compartido). */
  importState(obj) {
    if (!obj || typeof obj !== 'object' || !obj.nodes || !obj.stories) throw new Error('Archivo no válido');
    this.state = obj;
    safeLS.set(LS_STATE, this.state);
    this._emitChange(false);
  }

  // ------------------------------------------------------------- internos
  /** Llamada a la API REST de Supabase (sin librerías). */
  async _sb(path, { method = 'GET', body } = {}) {
    const headers = { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };
    if (SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_KEY}`; // clave "anon" antigua (JWT)
    if (method !== 'GET') headers.Prefer = 'return=minimal';
    const r = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${path}`, { method, headers, body, cache: 'no-store' });
    if (!r.ok) throw new Error('supabase ' + r.status);
    return method === 'GET' ? r.json() : null;
  }

  /** Trae las filas nuevas de Supabase y las aplica en orden sobre el estado base. */
  _cloudPull(force = false) {
    const run = async () => {
      try {
        const fresh = force || !this.base;
        const base = fresh ? seedState() : this.base;
        let seq = fresh ? 0 : this.cloudSeq;
        let got = 0;
        for (;;) {
          const rows = await this._sb(`ops?select=seq,op&seq=gt.${seq}&order=seq.asc&limit=${PAGE}`);
          for (const row of rows) {
            const res = applyOp(base, row.op);
            if (this._mine.has(row.op.id)) this._mine.set(row.op.id, res);
            seq = row.seq;
          }
          got += rows.length;
          if (rows.length < PAGE) break;
        }
        if (!this.online) { this.online = true; this._emitStatus(); this.flush(); }
        this.base = base;
        this.cloudSeq = seq;
        if (!got && !fresh) return;
        // Vista = estado de la nube + lo que todavía no se pudo enviar.
        const view = structuredClone(base);
        for (const op of this.outbox) applyOp(view, op);
        this._replaceState(view, true);
      } catch {
        if (this.online) { this.online = false; this._emitStatus(); }
      }
    };
    this._lock = this._lock.then(run, run);
    return this._lock;
  }

  async _post(ops) {
    const r = await fetch('api/ops', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops })
    });
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  }

  _replaceState(next, remote) {
    const prevRev = this.state.rev;
    this.state = next;
    safeLS.set(LS_STATE, next);
    this._emitChange(remote, prevRev);
  }

  /** Avisa a la UI. Incluye las entradas nuevas del registro hechas por OTRAS personas. */
  _emitChange(remote, prevRev = this.state.rev) {
    const newLog = remote && this.ready
      ? this.state.log.filter((e, i, arr) => i >= arr.length - (this.state.rev - prevRev) && e.by !== this.userId)
      : [];
    this.dispatchEvent(new CustomEvent('change', { detail: { remote, newLog } }));
  }

  _emitStatus() {
    this.dispatchEvent(new CustomEvent('status', {
      detail: { mode: this.mode, online: this.online, pending: this.outbox.length }
    }));
  }
}
