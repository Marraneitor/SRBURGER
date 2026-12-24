/**
 * js/sr-address.js — La dirección del cliente, en partes.
 *
 * Los clientes la escriben toda junta: "La dirección es: Cristóbal Colón #21 col. Cuauhtémoc,
 * entre Serapio Rondón y Reyes Aztecas, casa azul". A Google Maps solo le sirve la calle, el
 * número y la colonia; las entre calles son para confirmar en el mapa que el punto cae ahí, y
 * las referencias son para el repartidor.
 *
 *   cleanAddressText(texto)   → sin "La dirección es:", saludos ni saltos de línea
 *   splitAddress(texto)       → { address, crossStreets, references }
 *   addressParts(customer)    → lo mismo, a partir de customer.address de un pedido
 *   mapsQuery(address, { city, state }) → lo que se busca en Google Maps
 *
 * Si no reconoce la calle, deja todo el texto en `address` (como estaba).
 * Es un script clásico: en el navegador queda como window.SRAddress y en Node se usa con
 * require('../js/sr-address'), para que el bot, el servidor local y Control de envíos
 * separen igual.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SRAddress = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** Sin acentos y en minúsculas, letra por letra: mide lo mismo que el original. */
  function fold(s) {
    const src = String(s == null ? '' : s);
    let out = '';
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const base = (ch.normalize('NFD')[0] || ch).toLowerCase();
      out += base.length === 1 ? base : ch;
    }
    return out;
  }

  // ── Limpieza ─────────────────────────────────────────────────────────────
  const DIR_WORD = '(?:direccion|direcion|dirrecion|domicilio|ubicacion)';
  // Se quitan del inicio (sobre el texto sin acentos), una y otra vez
  const LEAD_RES = [
    /^[\s,.;:!¡¿?*_~"'-]+/,
    /^(?:hola|holi|buen[oa]s?(?:\s+(?:noches|tardes|dias))?|buen\s+dia|ok|okey|oki|si|sale|va|claro|listo|perfecto|gracias|joven|senorita|amig[oa])\b[\s,.;:!¡-]*/,
    // "La dirección es:", "Mi domicilio es", "Dirección:", "aquí le va mi dirección:"
    new RegExp(`^(?:(?:aqui|ahi)\\s+(?:le|te|les)\\s+(?:va|mando|paso|dejo|envio)\\s+)?(?:(?:(?:mi|la|su|nuestra)\\s+${DIR_WORD}(?:\\s+(?:de\\s+entrega|completa))?(?:\\s+(?:es|seria|sera|queda))?)|${DIR_WORD}(?:\\s+(?:de\\s+entrega|completa))?\\s*(?=:)|${DIR_WORD}\\s+(?:es|seria|sera))\\s*[:=.,-]*\\s*`),
    // "es en la calle…", "sería para la colonia…"
    /^(?:es|seria|sera|queda|esta)\s+(?:en|para)\s+(?:la\s+|el\s+)?/,
    /^(?:vivo|vivimos|estoy|estamos)\s+en\s+(?:la\s+|el\s+)?/,
    // "me lo mandan a…", "mándelo a…", "tráiganlo a la casa de…"
    /^(?:(?:me|nos)\s+l[oa]s?\s+)?(?:mand|envi|llev|trai|trae)\w*\s+a\s+(?:la\s+(?=calle|colonia|col\b|avenida|av\b|privada|direccion)|el\s+(?=fracc|fraccionamiento|barrio)|)/,
    /^en\s+(?:la\s+|el\s+)?(?=calle|av\b|avenida|col\b|colonia|fracc|privada|priv\b|andador|callejon|carretera|unidad|barrio)/,
  ];
  // "…, gracias", "…porfa 🙏" al final
  const TAIL_RE = /(?:[\s,.!;]+(?:muchas\s+)?(?:gracias|porfa|porfis|por\s*favor|saludos|bendiciones))+[\s.!🙏]*$/;

  /** Quita "La dirección es:", saludos y despedidas; los saltos de línea pasan a ser comas. */
  function cleanAddressText(text) {
    let s = String(text == null ? '' : text)
      .replace(/\r/g, '')
      .replace(/[ \t]*\n+[ \t]*/g, ', ')
      .replace(/\s+/g, ' ')
      .trim();
    for (let round = 0; round < 6; round++) {
      const f = fold(s);
      let cut = 0;
      for (const re of LEAD_RES) {
        const m = re.exec(f);
        if (m && m[0].length) { cut = m[0].length; break; }
      }
      if (!cut) break;
      s = s.slice(cut);
    }
    const tail = TAIL_RE.exec(fold(s));
    if (tail && tail.index > 0) s = s.slice(0, tail.index);
    return s
      .replace(/\s*,(?:\s*,)+/g, ',')
      .replace(/\s+,/g, ',')
      .replace(/,(?=\S)/g, ', ')
      .replace(/^[\s,;:.-]+|[\s,;:-]+$/g, '')
      .trim();
  }

  // ── Separar ──────────────────────────────────────────────────────────────
  // Abreviaturas que terminan en punto sin terminar la frase ("col. Centro", "Av. Juárez")
  const ABBR = new Set(['av', 'ave', 'avda', 'col', 'fracc', 'frac', 'esq', 'no', 'num', 'nro', 'int', 'ext', 'lt', 'lte', 'mz',
    'mza', 'manz', 'prol', 'priv', 'cda', 'cerr', 'carr', 'blvd', 'calz', 'ampl', 'secc', 'unid', 'depto', 'dpto', 'edif', 'ref',
    'sr', 'sra', 'srta', 'dr', 'dra', 'gral', 'lic', 'ing', 'prof', 'profa', 'mtro', 'mtra', 'sta', 'sto', 'fco', 'ma', 'pte',
    'ote', 'nte', 'mpio', 'cong', 'loc', 'cp', 'tel', 'km', 'hab', 'cd', 'pob']);
  // Palabras tras las que va el nombre de una calle o colonia ("Col. Casa Blanca", "calle Frente Popular")
  const MARKERS = new Set(['calle', 'c', 'av', 'ave', 'avenida', 'col', 'colonia', 'fracc', 'frac', 'fraccionamiento', 'priv', 'privada',
    'cerrada', 'cda', 'andador', 'callejon', 'blvd', 'boulevard', 'bulevar', 'calz', 'calzada', 'prol', 'prolongacion', 'circuito',
    'retorno', 'barrio', 'unidad', 'conjunto', 'residencial', 'ampliacion', 'ampl', 'sector', 'ejido', 'congregacion', 'rancheria',
    'localidad', 'carretera', 'carr', 'paseo', 'pasaje']);
  const ARTICLES = new Set(['la', 'el', 'los', 'las', 'de', 'del']);

  // Entre calles: "entre X y Y" (con su "y"/"e") y "esquina con X"
  const ENTRE_RE = /\bentre\s+|\be\/\s*/g;
  const ESQUINA_RE = /(?<!\b(?:la|una|cada)\s)\besq(?:uina)?\b\.?\s*(?:con\s+|de\s+)?(?=[a-z0-9])/g;
  // Referencias para el repartidor
  const REF_RE = new RegExp([
    '\\bcasa(?!\\s*(?:#|no\\b|num|numero|\\d+(?!\\s*pisos)))',
    '\\b(?:en\\s+)?frente\\b', '\\benfrente\\b', '\\bcontra\\s*esquina\\b',
    '\\ba\\s+(?:un\\s+)?(?:lado|costado)\\b', '\\bal\\s+(?:lado|costado)\\b', '\\balado\\b', '\\bjunto\\b',
    '\\batras\\b', '\\bdetras\\b', '\\bcerca\\b', '\\bpasando\\b', '\\bantes\\s+de\\b', '\\bdespues\\s+de\\b',
    '\\bsaliendo\\s+de\\b', '\\bllegando\\s+a\\b', '\\ba\\s+la\\s+vuelta\\b', '\\ba\\s+espaldas\\b', '\\brumbo\\s+a\\b',
    '\\bpor\\s+(?:el|la|los|las|donde|ahi|aqui)\\b', '\\bdonde\\b',
    '\\ba\\s+(?:una|media|unas?|unos|dos|tres|cuatro|cinco|\\d+)\\s+(?:cuadras?|casas?|metros?|calles?|pasos?)\\b',
    '\\b(?:porton|zaguan|reja|barda|fachada)\\b', '\\bcolor\\b', '\\b(?:de\\s+)?(?:dos|tres|2|3)\\s+pisos\\b',
    '\\bref\\b\\.?', '\\breferencias?\\b', '\\b(?:como|para|de)\\s+referencia\\b',
    '\\b(?:tocar|toque|timbre|marcar|marque|llamar|llame|hablar|hable)\\b', '\\bhay\\s+una?\\b',
  ].join('|'), 'g');
  // Colonia o código postal dentro de una referencia: vuelve a la dirección
  const COLONIA_RE = /\b(?:col(?:onia)?|fracc?(?:ionamiento)?|barrio|unidad\s+habitacional|infonavit|conjunto(?:\s+habitacional)?|residencial|ampliacion|ampl|ejido|congregacion|rancheria|c\.?\s?p|codigo\s+postal)\b\.?(?=\s*[a-z0-9])/g;
  // "#12", "no. 12", "número 12" después de las entre calles: es el número de la casa
  const NUMBER_RE = /#\s*\d|\bno\.?\s*\d|\bnum(?:ero)?\.?\s*\d|\bn[°º]\s*\d/g;
  const HAS_COLONIA_RE = /\b(?:col(?:onia)?|fracc?(?:ionamiento)?|barrio|unidad|infonavit|residencial|ejido|congregacion|c\.?\s?p)\b/;

  /** Partes separadas por comas, punto y coma, paréntesis, "·" o punto final de frase. */
  function segmentsOf(text) {
    const f = fold(text);
    const segs = [];
    let start = 0;
    const push = (end) => {
      const s = text.slice(start, end);
      if (s.trim()) segs.push({ text: s, fold: f.slice(start, end) });
    };
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (',;|·•()[]'.includes(ch)) { push(i); start = i + 1; continue; }
      if (ch === '-' && text[i - 1] === ' ' && text[i + 1] === ' ') { push(i); start = i + 1; continue; }
      if (ch === '.' && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
        const m = /([a-z0-9]+)$/.exec(f.slice(0, i));
        const w = m ? m[1] : '';
        if (w && !ABBR.has(w) && (w.length >= 3 || /^\d+$/.test(w))) { push(i); start = i + 1; }
      }
    }
    push(text.length);
    return segs;
  }

  /** ¿La palabra en `pos` va justo después de "calle", "col.", "av."…? (es parte de un nombre) */
  function afterMarker(f, pos) {
    const words = f.slice(Math.max(0, pos - 30), pos).match(/[a-z0-9]+/g) || [];
    let k = words.length - 1;
    while (k >= 0 && ARTICLES.has(words[k])) k--;
    return k >= 0 && MARKERS.has(words[k]);
  }

  /** Corta una parte en trozos: dirección, entre calles o referencia. */
  function chunksOf(seg) {
    const f = seg.fold;
    const marks = [];
    const scan = (re, kind, test) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(f)) !== null) {
        if (!test || test(m)) marks.push({ pos: m.index, kind });
        if (!m[0].length) re.lastIndex++;
      }
    };
    // "entre" solo con su "y"/"e" ("entre Hidalgo y Juárez")
    scan(ENTRE_RE, 'cross', m => /\s(?:y|e)\s+\S/.test(f.slice(m.index + m[0].length)));
    scan(ESQUINA_RE, 'cross');
    scan(REF_RE, 'ref', m => !afterMarker(f, m.index));
    scan(COLONIA_RE, 'col');
    scan(NUMBER_RE, 'num');
    marks.sort((a, b) => a.pos - b.pos);

    const chunks = [];
    let kind = 'addr';
    let start = 0;
    let fromRef = false;
    for (const mk of marks) {
      if (mk.pos < start) continue;
      let next = null;
      if (mk.kind === 'cross' && kind !== 'cross') next = 'cross';
      else if (mk.kind === 'ref' && kind !== 'ref') next = 'ref';
      else if (mk.kind === 'col' && kind !== 'addr') next = 'addr';
      else if (mk.kind === 'num' && kind === 'cross') next = 'addr';
      if (!next) continue;
      chunks.push({ kind, text: seg.text.slice(start, mk.pos), fromRef });
      fromRef = kind === 'ref' && next === 'addr';
      kind = next;
      start = mk.pos;
    }
    chunks.push({ kind, text: seg.text.slice(start), fromRef });
    return chunks.filter(c => c.text.trim());
  }

  const EDGE_LEAD_RE = /^(?:[\s,.;:·-]+|(?:y|e|o|con|ademas)\s+)+/i;
  const EDGE_TAIL_RE = /(?:[\s,;:·-]+|\s+(?:y|e|o|de|del|la|el|los|las|es|en|a|al|con|un|una|por|que|son|esta|queda))+$/i;
  const FILLER_ONLY_RE = /^(?:(?:y|e|o|de|del|la|el|los|las|es|en|a|al|con|un|una|por|que|son|esta|queda|seria|mi|su)(?:\s+|$))+$/i;
  /** Sin comas ni "y", "de la", "es" sueltos en las orillas. */
  function tidy(s) {
    let out = String(s || '').replace(/\s+/g, ' ').trim();
    if (FILLER_ONLY_RE.test(out)) return '';
    for (let i = 0; i < 4; i++) {
      const before = out;
      out = out.replace(EDGE_LEAD_RE, '').replace(EDGE_TAIL_RE, '').trim();
      if (out === before) break;
    }
    return out.replace(/\.$/, (m) => (/\b[a-z]{1,4}\.$/i.test(out) ? m : '')).trim();
  }
  const capitalize = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

  /**
   * Separa la dirección en lo que va a Google Maps (calle, número y colonia), las entre calles
   * y las referencias. Si no queda una calle reconocible, deja todo el texto en `address`.
   * @returns {{ address: string, crossStreets: string, references: string }}
   */
  function splitAddress(text) {
    const clean = cleanAddressText(text);
    const whole = { address: clean, crossStreets: '', references: '' };
    if (!clean) return whole;

    const addrSegs = [];
    const cross = [];
    const refs = [];
    const movedCols = []; // colonia que venía dentro de una referencia
    for (const seg of segmentsOf(clean)) {
      const parts = [];
      for (const c of chunksOf(seg)) {
        if (c.kind === 'addr') {
          if (c.fromRef) movedCols.push({ text: c.text, segIdx: addrSegs.length, refIdx: refs.length - 1 });
          else parts.push(c.text);
        } else if (c.kind === 'cross') cross.push(c.text);
        else refs.push(c.text);
      }
      const a = tidy(parts.join(' '));
      if (a) addrSegs.push(a);
    }
    // La colonia que venía tras una referencia ("casa azul col. Centro") vuelve a la dirección,
    // salvo que la dirección ya traiga su colonia: entonces se queda en la referencia
    const hasCol = addrSegs.some(s => HAS_COLONIA_RE.test(fold(s)));
    for (const mc of movedCols) {
      if (!hasCol) addrSegs.push(tidy(mc.text));
      else if (refs[mc.refIdx] != null) refs[mc.refIdx] = `${refs[mc.refIdx]} ${mc.text}`;
    }

    const address = addrSegs.filter(Boolean).join(', ');
    // Sin calle reconocible ("por la iglesia, casa amarilla"): se queda como venía
    // Sin entre calles ni referencias: el texto se queda como lo escribió
    if (!address || !/[a-zA-ZÀ-ÿ]{2}/.test(address) || (!cross.length && !refs.length)) return whole;

    const crossStreets = cross.map(c => capitalize(tidy(c))).filter(Boolean).join('; ');
    const references = capitalize(refs
      .map(r => tidy(tidy(r).replace(/^(?:ref\b\.?|referencias?|(?:como|para|de)\s+referencia)\s*[:=.-]*\s*/i, '')))
      .filter(Boolean)
      .join(', '));
    return { address, crossStreets, references };
  }

  /** Las partes de la dirección de un pedido (customer.address). */
  function addressParts(customer) {
    const c = customer || {};
    return splitAddress(c.address || c.direccion || '');
  }

  // Ciudades de la zona al final ("…, Cosoleacaque, Ver."): si el cliente puso una, no se agrega
  // la del negocio. Solo al final: "Río Coatzacoalcos 12" es una calle.
  const TOWN_RE = /(?:^|[\s,])(?:minatitlan|cosoleacaque|coatzacoalcos|coatza|jaltipan|chinameca|oteapan|nanchital|ixhuatlan(?:\s+del\s+sureste)?|hidalgotitlan|las\s+choapas|pajapan|texistepec|acayucan|moloacan|soconusco)(?:\s*,?\s*(?:ver\.?|veracruz))?[\s.,]*$/;

  /**
   * Lo que se busca en Google Maps: sin "#" ni "No." antes del número y con la ciudad y el
   * estado del negocio si el cliente no puso los suyos. Sin número de casa y en una esquina
   * (opts.crossStreets "Esquina con Morelos"), se busca el cruce: "Hidalgo & Morelos".
   */
  function mapsQuery(address, opts) {
    const o = opts || {};
    let q = String(address || '')
      .replace(/#\s*(?=\d)/g, '')
      .replace(/\b(?:no|num|núm|numero|número|nro)\.?\s*(?=\d)/gi, '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s,]+|[\s,]+$/g, '');
    if (!q) return '';
    const corner = /^esq(?:uina)?\.?\s*(?:con\s+|de\s+)?(.+)$/i.exec(String(o.crossStreets || '').split(';')[0].trim());
    if (corner && !/\d/.test(q)) {
      const both = /^(.+?)\s+(?:y|e)\s+(.+)$/i.exec(corner[1].trim());
      if (both) {
        q = `${both[1].trim()} & ${both[2].trim()}, ${q}`;
      } else {
        COLONIA_RE.lastIndex = 0;
        const cm = COLONIA_RE.exec(fold(q));
        const cuts = [cm ? cm.index : -1, q.indexOf(',')].filter(i => i > 0);
        const at = cuts.length ? Math.min(...cuts) : q.length;
        const rest = q.slice(at).trim();
        q = `${q.slice(0, at).trim()} & ${corner[1].trim()}${rest ? (rest[0] === ',' ? rest : ` ${rest}`) : ''}`;
      }
    }
    const f = fold(q);
    const city = String(o.city || '').trim();
    const state = String(o.state || '').trim();
    if (city && !TOWN_RE.test(f) && !f.includes(fold(city))) q += `, ${city}`;
    if (state && !f.includes(fold(state)) && !/\bver\b\.?/.test(f)) q += `, ${state}`;
    return q;
  }

  return { cleanAddressText, splitAddress, addressParts, mapsQuery, fold };
});
