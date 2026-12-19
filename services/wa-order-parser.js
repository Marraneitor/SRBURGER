/**
 * services/wa-order-parser.js
 * Convierte el texto libre del cliente ("2 premium y unas papas gajo") en
 * renglones del pedido usando config/wa-bot-menu.json. Sin IA: reglas simples,
 * con tolerancia a faltas de ortografía ("amburgesa primiun" → "hamburguesa premium").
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
// Combo o boneless pedido sin sus papas (vienen incluidas; el precio no cambia)
const SIN_PAPAS = 'Sin papas';
// "en vez de", "cambia…", "quita…": se habla de cambiar una cosa por otra
const SWAP_HINT_RE = /\b(?:en\s+(?:vez|lugar)\s+del?|cambi\w+|quit\w+|sustitu\w+|ree?mplaz\w+|intercambi\w+)\b/;
// "papas gajo M en vez de…": lo que sigue al producto dice que reemplaza a otro
const SWAP_AFTER_RE = /^(?:\s+[a-z0-9.]+){0,2}\s+en\s+(?:vez|lugar)\s+del?\b/;

function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[¡!¿?*_~"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    // "en ves de", "envez de", "en bes d": siempre es "en vez de"
    .replace(/\ben ?(?:ves|bes|bez|vez) d(e|el)?\b/g, (m, x) => `en vez d${x || 'e'}`)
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
    // Alias que solo valen si el contexto no dice otra cosa ("bbq" también es una salsa de boneless)
    p._weak = (p.aliasDebil || []).map(a => ({ text: normalize(a), re: aliasRegex(a) }));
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

// ── Faltas de ortografía ────────────────────────────────────────────────
// Palabras que el bot también entiende fuera del menú (pago, preguntas frecuentes)
const EXTRA_VOCAB = ['hamburguesa', 'efectivo', 'tarjeta', 'transferencia', 'ubicacion', 'horario', 'asesor', 'domicilio', 'mediana', 'grande'];
// Palabras comunes que se parecen a algo del menú y NO deben corregirse
const COMMON_WORDS = new Set(['mando', 'manda', 'mande', 'mandar', 'mandas', 'ordeno', 'ordena', 'orden', 'ordenar', 'tengo', 'vengo', 'huevo', 'huevos',
  'fresca', 'fresco', 'fritos', 'frito', 'todos', 'todas', 'dudas', 'cambio', 'cosas', 'calle', 'casas', 'como', 'quiero', 'quiere',
  'quedo', 'queda', 'quede', 'puedo', 'puede', 'pueden', 'tiene', 'tienen', 'trae', 'traen', 'viene', 'vienen', 'lleva', 'llevan', 'llevo',
  'gracias', 'buenas', 'buenos', 'tardes', 'noches', 'favor', 'porfa', 'porfavor', 'amiga', 'amigas', 'perra', 'perros', 'extras',
  'cuanto', 'cuantos', 'cuanta', 'cuesta', 'cuestan', 'costo', 'precio', 'precios', 'envio', 'envios', 'pedido', 'pedir', 'pedidos',
  'tambien', 'nomas', 'nadamas', 'seria', 'serian', 'ahora', 'luego', 'antes', 'despues', 'listo', 'lista', 'misma', 'mismo',
  'salsa', 'salsas', 'carne', 'carnes', 'pollo', 'media', 'medio', 'doble', 'dobles', 'triples', 'grandes', 'chica', 'chico',
  'colonia', 'numero', 'entre', 'esquina', 'frente', 'junto', 'cerca', 'donde', 'cuando', 'porque', 'hasta', 'desde', 'sobre',
  'combos', 'caros', 'claro', 'clara', 'bolas', 'bolsa', 'bolsas', 'queso', 'quesos', 'pagar', 'pagare', 'pagos', 'tarde', 'tardan', 'tarda',
  'persona', 'personas']);

/** Distancia de edición (con letras volteadas como un solo error), cortada en `max`. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length];
}

/** Palabras que el bot reconoce (alias de productos, tamaños y opciones). */
function vocabulary(menu) {
  if (menu._vocab) return menu._vocab;
  const words = new Set();
  const add = (txt) => normalize(txt).split(/[^a-z0-9]+/).forEach(w => { if (w) words.add(w); });
  for (const p of menu.productos || []) {
    (p.alias || []).forEach(add);
    for (const t of p.tamanos || []) (t.alias || []).forEach(add);
  }
  for (const op of Object.values(menu.opciones || {})) {
    for (const aliases of Object.values(op.valores || {})) (aliases || []).forEach(add);
  }
  EXTRA_VOCAB.forEach(add);
  const known = words;
  const skip = new Set(['para', 'como', 'pero', 'esta', 'este', 'todo', 'solo', 'cada']);
  const targets = [...words].filter(w => w.length >= 4 && /^[a-z]+$/.test(w) && !skip.has(w));
  Object.defineProperty(menu, '_vocab', { value: { known, targets }, enumerable: false });
  return menu._vocab;
}

/**
 * Corrige faltas de ortografía hacia palabras del menú: "amburgesa" → "hamburguesa",
 * "primiun" → "premium", "arros" → "aros". Solo toca palabras de 5+ letras que no conoce,
 * y solo si hay una palabra del menú claramente más cercana.
 */
function fixTypos(menu, normalizedText) {
  if (!menu || !normalizedText) return normalizedText || '';
  const { known, targets } = vocabulary(menu);
  return normalizedText.replace(/[a-z]{5,}/g, (word) => {
    if (known.has(word) || COMMON_WORDS.has(word)) return word;
    const forms = [[word, '']];
    if (word.endsWith('es') && word.length >= 7) forms.push([word.slice(0, -2), 'es']);
    if (word.endsWith('s') && word.length >= 6) forms.push([word.slice(0, -1), 's']);
    if (forms.some(([base]) => known.has(base) || COMMON_WORDS.has(base))) return word;
    let best = null;
    let bestDist = 99;
    let tie = false;
    for (const [base, suffix] of forms) {
      for (const target of targets) {
        // Dos errores solo entre palabras largas; con 7 letras, además, misma inicial
        let max = 1;
        if (base.length >= 8 && target.length >= 7) max = 2;
        else if (base.length === 7 && target.length >= 7 && base[0] === target[0]) max = 2;
        // Hacia palabras de 4 letras ("aros", "gajo", "coca") solo si sobra una letra
        if (target.length === 4 && base.length !== 5) continue;
        const d = editDistance(base, target, max);
        if (d > max) continue;
        const fixed = target + suffix;
        if (d < bestDist) { best = fixed; bestDist = d; tie = false; }
        else if (d === bestDist && fixed !== best && !fixed.startsWith(best) && !best.startsWith(fixed)) tie = true;
      }
    }
    return best && !tie ? best : word;
  });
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
  // "una bbq" es la hamburguesa; "boneles bbq", "salsa bbq" o "bbq dulce" es la salsa
  for (const p of menu.productos) {
    for (const a of p._weak || []) {
      a.re.lastIndex = 0;
      let m;
      while ((m = a.re.exec(text)) !== null) {
        const start = m.index + m[1].length;
        const end = m.index + m[0].length;
        if (a.re.lastIndex === m.index) a.re.lastIndex++;
        const before = text.slice(Math.max(0, start - 30), start);
        if (/^\s+(?:dulce|picante|ranch)\b/.test(text.slice(end))) continue;
        if (/\b(?:con|de|en|salsa|sabor|banad[oa]s?)\s*$/.test(before)) continue;
        if (/\b(?:boneles|boneless|bonless|bonles|alitas)\b(?:(?!,|;|\by\b).)*$/.test(before)) continue;
        all.push({ product: p, start, end, len: a.text.length, weak: true });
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
 * más `pos`/`end` (dónde se mencionó, sobre el texto normalizado y corregido) y `qtyExplicit`.
 */
function parseOrderText(menu, rawText, context = {}) {
  const text = context.fuzzy === false ? normalize(rawText) : fixTypos(menu, normalize(rawText));
  if (!text) return [];
  const matches = findMatches(menu, text);
  const lines = [];
  let prevEnd = 0;

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const before = text.slice(prevEnd, m.start);
    const explicitQty = quantityBefore(before);
    const prev = lines[lines.length - 1];

    // "boneles con papas gajo": las papas son la opción del renglón anterior, no un producto nuevo.
    // No aplica cuando se habla de un cambio ("en vez de papas…", "papas en vez de aros") ni entre papas y papas.
    const afterText = text.slice(m.end, matches[i + 1] ? matches[i + 1].start : text.length);
    const isSwap = SWAP_HINT_RE.test(before) || SWAP_AFTER_RE.test(afterText);
    // "combo amigos con papas": también son las del combo (no el complemento de $25)
    const isPapasWord = m.product.key === 'papas' || (m.product.key === 'papas_burger' && text.slice(m.start, m.end) === 'con papas');
    const word = text.slice(m.start, m.end);
    // Entre papas y papas solo se junta el tipo dicho después ("papas xl gajo"); "papas m, papas xl" son dos
    // (y sin palabras de cambio en medio: "papas a francesas", "papas que sean francesas" sí son un cambio)
    const joins = prev && (prev.key !== 'papas'
      || (!/\bpap/.test(word) && !/\b(?:a|al|por|que|sean?|fueran?|mejor|sino|pero|no|ya|cambi\w*|en\s+(?:vez|lugar))\b/.test(before)));
    if (prev && explicitQty == null && isPapasWord && prev._opts.includes('papas') && !prev.options.papas
      && joins && !isSwap) {
      const zoneEnd = matches[i + 1] ? matches[i + 1].start : text.length;
      const sinPapas = /(^|\s)sin(\s+(las|la|sus|los))?\s*$/.test(before);
      // Papas con tamaño junto a un combo: "con papas XL" / "las papas XL" son las del combo, más grandes;
      // "y papas XL", "papas XL aparte" es una orden aparte
      let own = true;
      let said = null;
      if (prev.key !== 'papas' && !sinPapas) {
        const loose = menu.productos.find(p => p.key === 'papas');
        said = loose ? resolveSize(loose, text.slice(m.start, zoneEnd).split(/,|;|\+|\sy\s/)[0]) : null;
        const belongs = m.product.key === 'papas_burger' || /(^|\s)(con|las|sus|mis)\s*$/.test(before);
        const apart = /\b(aparte|extras?|adicional(es)?|sueltas?|orden(es)?(\s+de)?)\s*$/.test(before)
          || /^\s*([a-z0-9.]+\s+){0,2}(aparte|extras?|adicional(es)?|sueltas?)\b/.test(afterText.split(/,|;|\+|\sy\s/)[0]);
        if (apart || (said && !belongs)) own = false;
      }
      if (own) {
        prev._zoneEnd = zoneEnd;
        // "combo amigos sin papas": las papas vienen incluidas y el cliente no las quiere
        if (sinPapas) prev._fixed = { papas: SIN_PAPAS };
        else if (said) prev.papasSize = said; // "combo amigos con papas XL": el tamaño que pide para las papas del combo
        prevEnd = m.end;
        continue;
      }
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
      qtyExplicit: explicitQty != null, // dijo cuántos ("2 premium"), no se supuso 1
      weak: !!m.weak,                   // se reconoció por un alias débil ("bbq")
      pos: m.start,                     // dónde se mencionó en el texto (para leer "la coca no", "sin…")
      end: m.end,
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
        else {
          // Sin tamaño dicho: el primero que se pueda pedir (los ocultos en la web no cuentan)
          line.size = (product.tamanos.find(t => !t._ocultoWeb) || product.tamanos[0]).nombre;
          line.sizeDefault = true;
        }
      }
    }
    // "sin picante", "sin gajo": lo que va después de "sin" no es la opción elegida
    const zoneOpts = zone.replace(/\bsin\s+(?!azucar\b)(?:(?:la|el|las|los|nada\s+de)\s+)?[a-z]+/g, ' ');
    for (const opt of line._opts) {
      const val = (line._fixed && line._fixed[opt]) || resolveOption(menu, opt, zoneOpts);
      if (val) line.options[opt] = val;
      else line.missing.push(opt);
    }
    delete line._tipo; delete line._opts; delete line._zoneStart; delete line._zoneEnd; delete line._fixed;
  }

  return lines;
}

/** Precio de lista de un producto del menú (con su tamaño, si tiene). */
function listPrice(menu, key, size) {
  const p = menu.productos.find(x => x.key === key);
  if (!p) return 0;
  if (p.tamanos && p.tamanos.length) {
    const t = p.tamanos.find(x => x.nombre === size) || p.tamanos[0];
    return Number(t.precio || 0);
  }
  return Number(p.precio || 0);
}

/** Nombre corto de una parte de combo: "papas M", "aros", "salchipapas M", "dedos de queso", "Premium". */
function partName(menu, part, withSize = true) {
  const p = menu.productos.find(x => x.key === part.key);
  if (!p) return String(part.key || '');
  const base = p.corto || String(p.nombre || '').replace(/^Hamburguesa\s+/i, '');
  return withSize && part.size ? `${base} ${part.size}` : base;
}

/**
 * Partes de un combo con los cambios del cliente ya aplicados.
 *   producto.componentes = [{ key, size?, qty? }]           lo que trae el combo
 *   line.cambios = [{ slot, a: { key, size } | null }]      la parte `slot` se cambia por `a` (null: sin esa parte)
 * Se cobra la diferencia de precio de lista. Si lo nuevo cuesta menos, no se descuenta.
 */
function comboParts(menu, line) {
  const p = menu.productos.find(x => x.key === line.key);
  const comps = (p && Array.isArray(p.componentes)) ? p.componentes : [];
  return comps.map((c, slot) => {
    const orig = { key: c.key, size: c.size || null, qty: Number(c.qty || 1) };
    const cambio = (line.cambios || []).find(x => x.slot === slot) || null;
    let now = orig;
    let extra = 0;
    if (cambio) {
      now = cambio.a ? { key: cambio.a.key, size: cambio.a.size || null, qty: orig.qty } : null;
      if (now) extra = Math.max(0, listPrice(menu, now.key, now.size) - listPrice(menu, orig.key, orig.size)) * orig.qty;
    }
    return { slot, orig, now, changed: !!cambio, extra };
  });
}

/** Texto de un cambio: "papas M en vez de aros", "papas XL en vez de papas M", "sin aros". Con precio: "… +$15". */
function changeText(menu, part, withPrice = false) {
  if (!part.now) return `sin ${partName(menu, part.orig, false)}`;
  const money = Number.isInteger(part.extra) ? String(part.extra) : part.extra.toFixed(2);
  const sameProduct = part.now.key === part.orig.key;
  return `${partName(menu, part.now)} en vez de ${partName(menu, part.orig, sameProduct)}${withPrice && part.extra ? ` +$${money}` : ''}`;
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
  // Combo con cambios ("papas M en vez de aros"): se suma la diferencia y se describe cómo queda
  let detalle = p.detalle || '';
  let cambios = [];
  let cambiosPrecio = [];
  const parts = (line.cambios && line.cambios.length) ? comboParts(menu, line) : [];
  const changed = parts.filter(x => x.changed);
  if (changed.length) {
    unit += changed.reduce((sum, x) => sum + x.extra, 0);
    cambios = changed.map(x => changeText(menu, x));
    cambiosPrecio = changed.map(x => changeText(menu, x, true));
    detalle = parts.filter(x => x.now).map((x) => {
      const tipo = (menu.productos.find(y => y.key === x.now.key) || {}).tipo;
      return `${x.now.qty > 1 || tipo === 'burger' || tipo === 'hotdog' ? `${x.now.qty} ` : ''}${partName(menu, x.now)}`;
    }).join(' + ');
  }
  return {
    key: p.key,
    tipo: p.tipo,
    name,
    detalle,
    cambios,               // cambios dentro del combo: "papas M en vez de aros"
    cambiosPrecio,         // lo mismo con la diferencia que se cobra: "papas M en vez de aros +$15"
    nota: line.nota || '', // indicación del cliente para la cocina ("sin cebolla")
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
    if (p.ignorarOcultoWeb) continue;
    // Combinaciones (papas: "Gajo M", "Francesas XL"): cuáles están ocultas en la web.
    // Un tamaño queda oculto si todas sus combinaciones lo están.
    if (p.productIdPor) {
      p._ocultoPor = {};
      for (const [k, id] of Object.entries(p.productIdPor)) {
        const pi = live.get(Number(id));
        p._ocultoPor[k] = !!(pi && pi.hidden);
      }
      for (const t of p.tamanos || []) {
        const combos = Object.keys(p.productIdPor).filter(k => k.endsWith(' ' + t.nombre));
        if (combos.length) t._ocultoWeb = combos.every(k => p._ocultoPor[k]);
      }
    }
    // Producto que se vende por tamaños: si están ocultos todos los que existen en la web, no se
    // ofrece (los tamaños que solo tiene el bot, como Boneles 500 g y 1 kg, siguen al de la web).
    if (p.tamanos && p.tamanos.length) {
      const enWeb = p.tamanos.filter(t => t.productId != null
        || Object.keys(p.productIdPor || {}).some(k => k.endsWith(' ' + t.nombre)));
      if (enWeb.length && enWeb.every(t => t._ocultoWeb)) {
        p._ocultoWeb = true;
        for (const t of p.tamanos) t._ocultoWeb = true;
      }
    }
  }
  return menu;
}

/** ¿Se puede pedir ese tamaño? Los tamaños ocultos en la web no se ofrecen. */
function sizeAvailable(product, sizeName) {
  const t = ((product && product.tamanos) || []).find(x => x.nombre === sizeName);
  return !t || !t._ocultoWeb;
}

function isAvailable(product) {
  return !!product && product.activo !== false && !product._ocultoWeb;
}

module.exports = {
  applyLiveMenu, fixTypos, isAvailable, sizeAvailable, loadMenu, normalize, parseOrderText, priceLine, resolveOption, resolveSize,
  aliasRegex, testAny, listPrice, partName, comboParts, changeText, SIN_PAPAS,
};
