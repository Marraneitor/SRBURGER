/**
 * services/wa-live-menu.js
 * Lee el menú tal como se ve en srsburger.com/paginaburger.html:
 *   menuData (js/script.js.backup) + admin-settings/main en Firebase
 *   (customProducts, priceOverrides, productInfoOverrides, hiddenProducts, hiddenCategories).
 * Devuelve un Map productId → { id, name, price, description, category, hidden }.
 */

const fs = require('fs');
const path = require('path');
const store = require('./wa-firestore');

const SCRIPT_FILE = path.join(__dirname, '..', 'js', 'script.js.backup');

function readBaseMenu() {
  try {
    const src = fs.readFileSync(SCRIPT_FILE, 'utf8');
    const start = src.indexOf('const menuData = {');
    if (start < 0) return {};
    // Buscar la llave de cierre del objeto contando llaves
    let i = src.indexOf('{', start);
    let depth = 0;
    let end = -1;
    let inStr = null;
    for (; i < src.length; i++) {
      const ch = src[i];
      if (inStr) {
        if (ch === '\\') { i++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) return {};
    const literal = src.slice(src.indexOf('{', start), end + 1);
    // Archivo propio del repo (no viene de fuera): es un objeto literal de datos.
    return new Function(`return (${literal});`)();
  } catch (e) {
    console.warn('[WA bot] No se pudo leer menuData:', e.message);
    return {};
  }
}

async function loadLiveMenu() {
  const base = readBaseMenu();
  const settings = (await store.getDoc('admin-settings/main')) || {};
  const all = [];
  for (const [category, list] of Object.entries(base)) {
    for (const p of list || []) all.push({ ...p, category });
  }
  for (const [category, list] of Object.entries(settings.customProducts || {})) {
    for (const p of list || []) all.push({ ...p, category });
  }
  const hiddenIds = new Set((settings.hiddenProducts || []).map(Number));
  const hiddenCats = new Set(settings.hiddenCategories || []);
  const byId = new Map();
  for (const p of all) {
    const id = Number(p.id);
    if (!Number.isFinite(id)) continue;
    const price = settings.priceOverrides?.[id]?.price ?? settings.priceOverrides?.[String(id)]?.price;
    const info = settings.productInfoOverrides?.[id] || settings.productInfoOverrides?.[String(id)] || {};
    byId.set(id, {
      id,
      category: p.category,
      name: info.name || p.name,
      description: String(info.description || p.description || '').replace(/\s+/g, ' ').trim(),
      price: Number(price != null ? price : p.price),
      hidden: hiddenIds.has(id) || hiddenCats.has(p.category),
    });
  }
  return byId;
}

module.exports = { loadLiveMenu, readBaseMenu };
