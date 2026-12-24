/**
 * wa-tunnel.js — Túnel automático para el webhook de WhatsApp (API oficial).
 *
 * Con WA_TUNNEL=cloudflared en el .env, el servidor abre su propio túnel rápido de
 * Cloudflare (sin cuenta), espera a que la dirección pública responda y le avisa a Meta
 * que mande ahí los mensajes de la cuenta (override por cuenta). Como la dirección de un
 * túnel rápido cambia en cada arranque, esto se repite solo cada vez. Si cloudflared se
 * cae o la dirección deja de responder, se vuelve a abrir.
 *
 * Variables (.env):
 *   WA_TUNNEL=cloudflared      activa el túnel automático
 *   WA_CLOUDFLARED_BIN         opcional: ruta de cloudflared (por defecto se busca en el PATH)
 *
 * Si se usa una dirección fija (WA_WEBHOOK_URL), no activar WA_TUNNEL.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');

const WEBHOOK_PATH = '/api/whatsapp/cloud/webhook';
const HEALTH_PATH = '/api/whatsapp/cloud/config';
const URL_RE = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i; // api.trycloudflare.com sale en errores, no es dirección
const CHECK_EVERY_MS = 2 * 60 * 1000;
const MAX_FAILED_CHECKS = 6; // ~12 min: la Mac puede tardar en ver por DNS una dirección que Meta ya usa
const READY_WAIT_MS = 10 * 60 * 1000;     // cuánto se espera a que una dirección nueva funcione
const RATE_LIMIT_WAIT_MS = 15 * 60 * 1000; // tras un 429 de Cloudflare

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBinary() {
  const fromEnv = String(process.env.WA_CLOUDFLARED_BIN || '').trim();
  if (fromEnv) return fromEnv;
  for (const p of ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']) {
    try { if (fs.existsSync(p)) return p; } catch (_) { /* sigue buscando */ }
  }
  return 'cloudflared';
}

async function responds(publicUrl) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(publicUrl + HEALTH_PATH, { signal: ctrl.signal });
    clearTimeout(t);
    return res.ok;
  } catch (_) { return false; }
}

class WebhookTunnel {
  /**
   * @param {object} opts
   * @param {number} opts.port            puerto local del servidor
   * @param {(webhookUrl: string) => Promise<any>} opts.onUrl  registra la URL en Meta
   */
  constructor({ port, onUrl }) {
    this.port = port;
    this.onUrl = onUrl;
    this.child = null;
    this.publicUrl = null;
    this.stopped = false;
    this.restarts = 0;
    this.failedChecks = 0;
    this.generation = 0;
    this.rateLimited = false;
  }

  status() {
    return { activo: !!this.child, url: this.publicUrl, reinicios: this.restarts };
  }

  start() {
    if (this.stopped || this.child) return;
    const bin = findBinary();
    const gen = ++this.generation;
    this.publicUrl = null;
    this.failedChecks = 0;
    console.log(`🌐 [Túnel] Abriendo túnel hacia el puerto ${this.port}…`);
    let child;
    try {
      child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${this.port}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      console.error('❌ [Túnel] No se pudo iniciar cloudflared:', e.message);
      this._retryLater();
      return;
    }
    this.child = child;

    const onData = (buf) => {
      const text = String(buf);
      // Errores de cloudflared al registro (antes no se guardaban). 429 = Cloudflare niega túneles nuevos por un rato
      for (const line of text.split('\n')) {
        if (/\bERR\b|failed|error/i.test(line)) console.warn(`⚠️ [Túnel] cloudflared: ${line.trim().slice(0, 200)}`);
      }
      if (/status 429|too many requests/i.test(text)) this.rateLimited = true;
      if (this.publicUrl || gen !== this.generation) return;
      const m = text.match(URL_RE);
      if (m) {
        this.publicUrl = m[0];
        this._announce(gen).catch((e) => console.error('❌ [Túnel]', e.message));
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      console.error(`❌ [Túnel] cloudflared falló (${e.code === 'ENOENT' ? 'no está instalado o no está en el PATH' : e.message})`);
    });
    child.on('close', () => {
      if (this.child === child) this.child = null;
      if (gen !== this.generation || this.stopped) return;
      console.warn('⚠️ [Túnel] El túnel se cerró; se vuelve a abrir.');
      this._retryLater();
    });

    // Si en un minuto no dio dirección, se reinicia
    setTimeout(() => {
      if (gen === this.generation && !this.publicUrl && !this.stopped) this.restart('no dio dirección');
    }, 60 * 1000);
  }

  /** Espera a que la dirección responda y la registra en Meta (con reintentos). */
  async _announce(gen) {
    const url = this.publicUrl;
    console.log(`🌐 [Túnel] Dirección pública: ${url}`);
    // Las direcciones nuevas a veces tardan varios minutos en funcionar (dic-23: más de 90 s y se descartaban
    // de más). Se espera hasta 10 min; desde los 2 min se prueba registrarla en Meta de todos modos, porque
    // la Mac puede tardar más que Meta en ver la dirección nueva (caché de DNS).
    let ready = false;
    const started = Date.now();
    let lastTry = 0;
    while (gen === this.generation && !this.stopped && Date.now() - started < READY_WAIT_MS) {
      if (await responds(url)) { ready = true; break; }
      const waited = Date.now() - started;
      if (waited > 2 * 60 * 1000 && Date.now() - lastTry > 60 * 1000) {
        lastTry = Date.now();
        try {
          const r = await this.onUrl(url + WEBHOOK_PATH);
          console.log(`🌐 [Túnel] Meta aceptó la dirección (desde aquí aún no respondía, ${Math.round(waited / 1000)} s).`);
          if (r && r.registrado === false) console.log('ℹ️ [Túnel] Listo. Falta el alta del número para avisarle a Meta.');
          this.restarts = 0;
          this._watch(gen);
          return;
        } catch (_) { /* todavía no: se sigue esperando */ }
      }
      await sleep(5000);
    }
    if (gen !== this.generation || this.stopped) return;
    if (!ready) return this.restart('la dirección no respondió en 10 min');

    for (let i = 0; i < 5 && gen === this.generation && !this.stopped; i++) {
      try {
        const r = await this.onUrl(url + WEBHOOK_PATH);
        if (r && r.registrado === false) console.log('ℹ️ [Túnel] Listo. Falta el alta del número para avisarle a Meta.');
        this.restarts = 0;
        this._watch(gen);
        return;
      } catch (e) {
        console.warn(`⚠️ [Túnel] Meta no aceptó la dirección (intento ${i + 1} de 5): ${e.message}`);
        await sleep(15000 * (i + 1));
      }
    }
    if (gen === this.generation && !this.stopped) this.restart('Meta no aceptó la dirección');
  }

  /** Revisa cada 2 minutos que la dirección siga viva; si no, abre otra. */
  async _watch(gen) {
    while (gen === this.generation && !this.stopped) {
      await sleep(CHECK_EVERY_MS);
      if (gen !== this.generation || this.stopped) return;
      if (await responds(this.publicUrl)) { this.failedChecks = 0; continue; }
      this.failedChecks += 1;
      if (this.failedChecks >= MAX_FAILED_CHECKS) return this.restart('la dirección dejó de responder');
    }
  }

  restart(reason) {
    if (this.stopped) return;
    console.warn(`⚠️ [Túnel] Se reinicia el túnel: ${reason}.`);
    this.generation += 1;
    const old = this.child;
    this.child = null;
    if (old) { try { old.kill('SIGTERM'); } catch (_) { /* ya estaba cerrado */ } }
    this._retryLater();
  }

  _retryLater() {
    if (this.stopped) return;
    this.restarts += 1;
    let wait = Math.min(5000 * this.restarts, 60000);
    if (this.rateLimited) {
      // Cloudflare negó el túnel por demasiadas solicitudes: insistir cada minuto alarga el bloqueo
      this.rateLimited = false;
      wait = RATE_LIMIT_WAIT_MS;
      console.warn('⚠️ [Túnel] Cloudflare pidió esperar (429). Se vuelve a intentar en 15 min.');
    }
    setTimeout(() => this.start(), wait);
  }

  stop() {
    this.stopped = true;
    this.generation += 1;
    if (this.child) { try { this.child.kill('SIGTERM'); } catch (_) { /* ya estaba cerrado */ } }
    this.child = null;
  }
}

/** Arranca el túnel si WA_TUNNEL=cloudflared. Devuelve la instancia o null. */
function startWebhookTunnel({ port, onUrl }) {
  if (String(process.env.WA_TUNNEL || '').trim().toLowerCase() !== 'cloudflared') return null;
  const tunnel = new WebhookTunnel({ port, onUrl });
  tunnel.start();
  const stop = () => tunnel.stop();
  process.once('exit', stop);
  process.once('SIGINT', () => { stop(); process.exit(0); });
  process.once('SIGTERM', () => { stop(); process.exit(0); });
  return tunnel;
}

module.exports = { startWebhookTunnel, WebhookTunnel };
