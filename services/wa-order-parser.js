/**
 * services/wa-order-parser.js
 * Convierte el texto libre del cliente ("2 premium y unas papas gajo") en
 * renglones del pedido usando config/wa-bot-menu.json. Sin IA: reglas simples.
 */

const path = require('path');
const fs = require('fs');

const MENU_FILE = path.join(__dirname, '..', 'config', 'wa-bot-menu.json');

const NUMBER_WORDS = {
  un: 1, una: 1, uno: 1, unas: 1, unos: 1,
  dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  par: 2,
};
const UNIT_AFTER = /^\s*(g|gr|grs|gramos?|kg|kilos?|l|lt|lts|litros?|ml|pz|pzas?|piezas?)\b/;

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[¡!¿?*_~"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Regex de alias con plural opcional y límites de palabra (\b no sirve con "1.75").
function aliasRegex(alias) {
  const a = escapeRegex(normalize(alias));
  return new RegExp(`(^|[^a-z0-9])(${a})(?:es|s)?(?=$|[^a-z0-9])`, 'g');
}

function loadMenu() {
  const raw = JSON.parse(fs.readFileSync(MENU_FILE, 'utf8'));
  for (const p of raw.productos) {
    p._aliases = (p.alias || []).map(a => ({ text: normalize(a), re: aliasRegex(a) }));
    for (const t of p.tamanos || []) {
      t._aliases = (t.alias || []).map(a => aliasRegex(a));
      t._aliasLens = (t.alias || []).map(a => normalize(a).length);
    }
  }
  for (const [key, op] of Object.entries(raw.opciones || {})) {
    op.key = key;
    op._valores = Object.entries(op.valores || {}).map(([valor, aliases]) => ({
      valor,
      res: aliases.map(a => aliasRegex(a)),
    }));
  }
  return raw;
}

function testAny(regexes, text) {
  return regexes.some(re => { re.lastIndex = 0; return re.test(text); });
}

/** Busca todas las coincidencias de productos (la más larga gana, sin traslapes). */
function findMatches(menu, text) {
  const all = [];
  for (const p of menu.productos) {
    for (const a of p._aliases) {
      a.re.lastIndex = 0;
      let m;
      while ((m = a.re.exec(text)) !== null) {
        const start = m.index + m[1].length;
        const end = m.index + m[0].length;
        all.push({ product: p, start, end, len: a.text.length });
        if (a.re.lastIndex === m.index) a.re.lastIndex++;
      }
    }
  }
  all.sort((x, y) => (y.len - x.len) || (x.start - y.start));
  const taken = [];
  for (const m of all) {
    if (taken.some(t => m.start < t.end && t.start < m.end)) continue;
    taken.push(m);
  }
  return taken.sort((x, y) => x.start - y.start);
}

/** Cantidad explícita justo antes de la coincidencia (en el tramo desde la anterior). */
function quantityBefore(text) {
  const re = /(^|[^a-z0-9.])(\d{1,2}|un|una|uno|unas|unos|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|par)(?=$|[^a-z0-9.])/g;
  let found = null;
  let m;
  while ((m = re.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length);
    if (UNIT_AFTER.test(after)) continue;
    const tok = m[2];
    const n = /^\d+$/.test(tok) ? Number(tok) : NUMBER_WORDS[tok];
    if (n > 0 && n <= 50) found = n;
  }
  return found;
}

function resolveOption(menu, optKey, zone) {
  const op = menu.opciones[optKey];
  if (!op) return null;
  for (const v of op._valores) {
    if (testAny(v.res, zone)) return v.valor;
  }
  return null;
}

function resolveSize(product, zone) {
  if (!product.tamanos || !product.tamanos.length) return null;
  // Gana el alias más largo ("medio kilo" le gana a "kilo")
  let best = null;
  let bestLen = 0;
  for (const t of product.tamanos) {
    t._aliases.forEach((re, i) => {
      re.lastIndex = 0;
      if (re.test(zone) && t._aliasLens[i] > bestLen) { best = t.nombre; bestLen = t._aliasLens[i]; }
    });
  }
  return best;
}

/**
 * Convierte un texto en renglones. Cada renglón:
 * { key, qty, size, options:{papas:'Gajo'}, missing:['size'|'papas'|...] }
 */
function parseOrderText(menu, rawText, context = {}) {
  const text = normalize(rawText);
  if (!text) return [];
  const matches = findMatches(menu, text);
  const lines = [];
  let prevEnd = 0;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const before = text.slice(prevEnd, m.start);
    const explicitQty = quantityBefore(before);
    const prev = lines[lines.length - 1];

    // "boneles con papas gajo": las papas son la opción del renglón anterior, no un producto nuevo
    if (prev && explicitQty == null && m.product.key === 'papas' && prev._opts.includes('papas') && !prev.options.papas) {
      prev._zoneEnd = matches[i + 1] ? matches[i + 1].start : text.length;
      prevEnd = m.end;
      continue;
    }

    let product = m.product;
    const afterBurger = explicitQty == null && prev && ['burger', 'hotdog'].includes(prev._tipo);
    // "premium con papas francesas" = papas de $25 para esa burger, no papas M aparte
    if (product.key === 'papas' && afterBurger && /(^|\s)con\s*$/.test(before)) {
      product = menu.productos.find(p => p.key === 'papas_burger') || product;
    }
    let qty = explicitQty || 1;
    // "premium con papas": las papas extra van con la cantidad de la burger anterior
    if (product.acompana && afterBurger) qty = prev.qty;

    // La zona del renglón empieza después del último separador ("y", ",", "+")
    let zoneStart = prevEnd;
    const sepRe = /(,|;|\+|\n|(^|\s)y(?=\s)|(^|\s)mas(?=\s)|(^|\s)tambien(?=\s))/g;
    let sm;
    while ((sm = sepRe.exec(before)) !== null) zoneStart = prevEnd + sm.index + sm[0].length;

    lines.push({
      key: product.key,
      qty,
      size: null,
      options: {},
      missing: [],
      _tipo: product.tipo,
      _opts: product.opciones || [],
      _zoneStart: zoneStart,
      _zoneEnd: matches[i + 1] ? matches[i + 1].start : text.length,
    });
    prevEnd = m.end;
  }

  // Resolver tamaños y opciones con el texto de la zona de cada renglón
  for (const line of lines) {
    const product = menu.productos.find(p => p.key === line.key);
    const zone = text.slice(line._zoneStart, line._zoneEnd);
    if (product.tamanos && product.tamanos.length) {
      line.size = resolveSize(product, zone);
      if (!line.size) {
        if (product.preguntarTamano) line.missing.push('size');
        else line.size = product.tamanos[0].nombre;
      }
    }
    for (const opt of line._opts) {
      const val = resolveOption(menu, opt, zone);
      if (val) line.options[opt] = val;
      else line.missing.push(opt);
    }
    delete line._tipo; delete line._opts; delete line._zoneStart; delete line._zoneEnd;
  }

  void context;
  return lines;
}

/** Precio, nombre y productId de un renglón ya completo. */
function priceLine(menu, line) {
  const p = menu.productos.find(x => x.key === line.key);
  if (!p) return null;
  let unit = Number(p.precio || 0);
  let productId = p.productId;
  let name = p.nombre;
  if (p.tamanos && line.size) {
    const t = p.tamanos.find(x => x.nombre === line.size) || p.tamanos[0];
    unit = Number(t.precio);
    if (t.productId != null) productId = t.productId;
  }
  // Papas: "Papas Gajo M" / "Papas complemento Gajo"
  if (p.key === 'papas' || p.key === 'papas_burger') {
    const tipo = line.options.papas || '';
    name = `${p.key === 'papas' ? 'Papas' : p.nombre} ${tipo} ${line.size || ''}`.replace(/\s+/g, ' ').trim();
    const pid = p.productIdPor && p.productIdPor[`${tipo} ${line.size || ''}`.trim()];
    if (pid != null) productId = pid;
  } else if (line.size) {
    name = `${p.nombre} ${line.size}`;
  }
  const extras = Object.entries(line.options)
    .filter(([k]) => !((p.key === 'papas' || p.key === 'papas_burger') && k === 'papas'))
    .map(([k, v]) => `${(menu.opciones[k] && menu.opciones[k].etiqueta) || k}: ${v}`);
  return {
    key: p.key,
    tipo: p.tipo,
    name,
    detalle: p.detalle || '',
    extras,
    quantity: line.qty,
    unitPrice: unit,
    price: unit * line.qty,
    productId: productId == null ? null : productId,
  };
}

/**
 * Aplica precios, descripciones y productos ocultos de la web (wa-live-menu.js) al menú del bot.
 * Lo que no esté en la web conserva el precio del JSON.
 */
function applyLiveMenu(menu, live) {
  if (!menu || !live || !live.size) return menu;
  for (const p of menu.productos) {
    const info = p.productId != null ? live.get(Number(p.productId)) : null;
    if (info) {
      if (!p.tamanos && Number.isFinite(info.price)) p.precio = info.price;
      if (info.description) p.descripcion = info.description;
      p._ocultoWeb = !p.ignorarOcultoWeb && info.hidden;
    }
    for (const t of p.tamanos || []) {
      const ti = t.productId != null ? live.get(Number(t.productId)) : null;
      if (ti && Number.isFinite(ti.price)) t.precio = ti.price;
      if (ti && !p.descripcion && ti.description) p.descripcion = ti.description;
      t._ocultoWeb = !!(ti && ti.hidden);
    }
    if (p.productIdPor) {
      for (const [k, id] of Object.entries(p.productIdPor)) {
        const pi = live.get(Number(id));
        if (!pi || !Number.isFinite(pi.price)) continue;
        const size = (p.tamanos || []).find(t => k.endsWith(' ' + t.nombre));
        if (size) size.precio = pi.price;
        else if (!p.tamanos) p.precio = pi.price;
        if (!p.descripcion && pi.description) p.descripcion = pi.description;
      }
    }
  }
  return menu;
}

function isAvailable(product) {
  return !!product && product.activo !== false && !product._ocultoWeb;
}

module.exports = { applyLiveMenu, isAvailable, loadMenu, normalize, parseOrderText, priceLine, resolveOption, resolveSize, aliasRegex, testAny };
