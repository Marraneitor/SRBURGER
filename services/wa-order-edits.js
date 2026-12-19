/**
 * services/wa-order-edits.js
 * Lee en el mensaje del cliente las correcciones del pedido. No toca el pedido: solo dice qué
 * papel tiene cada producto mencionado y qué indicaciones dejó. El bot decide qué hacer.
 *
 *   quitar     "quita los aros", "la coca no", "sin las papas", "ya no quiero la premium"
 *   cambiar    "cambia la premium por una bbq", "triple no, el combo amigos", "mejor el combo duo"
 *   cantidad   "solo una premium", "que sean 3 premium", "mejor 2 premium"
 *   indicación "sin cebolla", "bien cocida", "la salsa aparte"
 *
 * Trabaja sobre el texto ya normalizado y con faltas corregidas (el mismo sobre el que el parser
 * midió `pos` y `end` de cada producto).
 */
'use strict';

// Marcas que cambian el sentido del producto que viene después. Si dos empiezan en el mismo
// lugar gana la primera de la lista.
const MARKERS = [
  ['noWant', '\\b(?:ya\\s+)?no\\s+(?:(?:me|le|les|nos|lo|la|los|las)\\s+)?(?:quiero|queria|quisiera|ocupo|necesito|era|eran|es|son|pedi|va|van|iba|iban|pongas?|pongan|mandes?|manden|traigas?|traigan|agregues?|incluyas?|anotes?)\\b'],
  ['rmVerb', '\\b(?:quita\\w*|quite\\w*|elimina\\w*|borra\\w*|cancela\\w*|retira\\w*)\\b'],
  ['instead', '\\ben\\s+(?:vez|lugar)\\s+del?\\b'],
  ['sin', '\\bsin\\b'],
  ['swapVerb', '\\b(?:cambia\\w*|cambie\\w*|sustitu\\w+|ree?mplaz\\w+|intercambi\\w+)\\b'],
  ['only', '\\b(?:solo|solamente|nada\\s+mas|nadamas|nomas|unicamente|que\\s+sean?|en\\s+total)\\b'],
  ['rather', '\\b(?:sino|si\\s+no(?!\\s+(?:hay|tiene\\w*|queda\\w*|se\\s+puede|puede\\w*|es\\s+molestia))|mas\\s+bien|mejor|prefiero)\\b'],
  ['oops', '\\b(?:me\\s+equivoque|equivocacion|perdon\\w*|disculp\\w*|quise\\s+decir|digo|correccion|corrijo)\\b'],
  ['addVerb', '\\b(?:agrega\\w*|anade\\w*|aumenta\\w*|suma\\w*|pon|ponme|ponle|ponga\\w*|dame|deme|quiero|quisiera|manda\\w*|tambien|ademas|otr[oa]s?|aparte)\\b'],
  ['bareNo', '\\b(?:ya\\s+)?no\\b'],
];
const MARKER_NAMES = MARKERS.map(([name]) => name);
const MARKER_RE = new RegExp(MARKERS.map(([name, src]) => `(?<${name}>${src})`).join('|'), 'g');
const ADDITIVE_RE = /^(?:agrega|anade|aumenta|suma|tambien|ademas|otr|aparte)/;

// Palabras que pueden ir entre la marca y el producto sin cambiar el sentido: "quita LOS aros"
const FILLER = '(?:\\s|,|\\b(?:el|la|los|las|lo|un|una|unos|unas|uno|mi|mis|su|sus|ese|esa|esos|esas|este|esta|estos|estas|de|del|al|ya|me|le|les|nos|por\\s+favor|porfa|porfis|plis|orden(?:es)?(?:\\s+de)?|\\d{1,2}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|par(?:\\s+de)?)\\b)*';
const FILLER_ONLY_RE = new RegExp(`^${FILLER}$`);
// Entre dos productos de una misma lista: "quita los aros Y LA coca", "ni la coca"
const CONNECTOR_RE = new RegExp(`^(?:\\s|,)*(?:\\b(?:y|ni|e|o|u)\\b)?${FILLER}$`);
const SWAP_TO_RE = /\b(?:por|a|al)\b/;

// Después del producto: "la coca no", "el triple ya no, …", "los aros tampoco", "las papas quítalas"
const AFTER_NO_RE = /^\s*,?\s*(?:(?:ya|mejor|siempre)\s+)*(?:no|tampoco)\b(?!\s+(?:se|te|trae\w*|tiene\w*|lleva\w*|incluye\w*|viene\w*|hay|es|son|era|esta\w*|alcanz\w*|importa|pasa|hace|creo|recuerdo))/;
const AFTER_RM_RE = /^\s*,?\s*(?:mejor\s+)?(?:quital[oa]s?|cancelal[oa]s?|eliminal[oa]s?|borral[oa]s?)\b/;
// "combo amigos NO QUIERO aros": la negación es del producto que sigue, no del anterior
const NEXT_NEG_RE = new RegExp('^\\s*,?\\s*(?:(?:ya|mejor|siempre)\\s+)*no\\s+(?:(?:me|le|les|nos)\\s+)?'
  + '(?:quiero|queria|quisiera|ocupo|necesito|pongas?|pongan|mandes?|manden|traigas?|traigan|agregues?|incluyas?|anotes?)\\b' + FILLER + '$');
// "NO LE quites los aros": la negación va antes del verbo de quitar
const KEEP_BEFORE_RE = /\b(?:no|nunca|tampoco)\s+(?:(?:me|le|les|nos|se|lo|la|los|las)\s+)*$/;
// Antes del producto, cuando se habla de uno que ya está en el pedido: "sin cebolla EN LA premium"
const REF_BEFORE_RE = /(?:\b(?:en|a|de|para|sobre)\s+(?:la|el|las|los|mi|mis|su|sus)|\b(?:del|al))\s*$/;
const DEFINITE_BEFORE_RE = /\b(?:la|el|las|los|mi|mis|su|sus)\s*$/;

/**
 * Papel de cada producto mencionado.
 * @param {string} t      texto normalizado y con faltas corregidas
 * @param {{pos:number,end:number}[]} items  menciones ordenadas por posición
 * @param {{pos:number,end:number}[]} skip   tramos que no cuentan como marcas (indicaciones)
 * @returns {{items: object[], flags: object}}
 *   role:  'add' | 'remove' | 'set' | 'keep' ("no le quites los aros") | 'bareNo' ("no el combo amigos": depende de si ya lo tiene)
 */
function classify(t, items, skip = []) {
  let work = String(t || '');
  const blank = (a, b) => { work = work.slice(0, a) + ' '.repeat(Math.max(0, b - a)) + work.slice(b); };
  for (const s of skip) blank(s.pos, s.end);
  work = work.replace(/\bsin\s+azucar\b/g, (m) => ' '.repeat(m.length)); // "coca sin azúcar" es un tamaño

  // swap: "mejor", "sino", "cambia", "me equivoqué"… · noLead: "no, el combo amigos"
  // dangling: una negación que no va pegada a ningún producto ("no quiero ese, el combo amigos")
  const flags = { swap: false, noLead: false, additive: false, negative: false, dangling: false };
  const NEGATIVE = ['noWant', 'rmVerb', 'bareNo'];
  const out = [];
  let cursor = 0;
  let sticky = false;   // "quita…" / "no quiero…" sigue valiendo para "X y Y"
  let swapOpen = false; // se vio "cambia X" y falta el "por Y"

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const base = Math.min(cursor, it.pos);
    const before = work.slice(base, it.pos);
    let last = null;
    MARKER_RE.lastIndex = 0;
    let mk;
    while ((mk = MARKER_RE.exec(before)) !== null) {
      if (mk[0] === '') { MARKER_RE.lastIndex++; continue; }
      const name = MARKER_NAMES.find(n => mk.groups[n] !== undefined);
      if (last && NEGATIVE.includes(last.name)) flags.dangling = true; // había una negación antes de esta marca
      last = { name, text: mk[0], startIdx: mk.index, endIdx: mk.index + mk[0].length };
      if (['rather', 'oops', 'swapVerb', 'instead'].includes(name)) flags.swap = true;
      if (['noWant', 'rmVerb', 'sin', 'instead', 'bareNo'].includes(name)) flags.negative = true;
      if (name === 'addVerb' && ADDITIVE_RE.test(mk[0])) flags.additive = true;
    }
    const tail = last ? before.slice(last.endIdx) : before;
    const near = FILLER_ONLY_RE.test(tail);
    if (last && NEGATIVE.includes(last.name) && !near && !/^\s*[,.;:]/.test(tail)) flags.dangling = true;
    let role = 'add';
    let inherited = false;
    let anaphora = false;
    const via = last ? last.name : null;

    if (last && last.name === 'rmVerb' && near && KEEP_BEFORE_RE.test(before.slice(0, last.startIdx))) {
      role = 'keep'; sticky = false; // "no le quites los aros": los quiere
    } else if (last && (last.name === 'noWant' || last.name === 'rmVerb')) {
      if (near) { role = 'remove'; sticky = true; } else sticky = false;
    } else if (last && (last.name === 'instead' || last.name === 'sin')) {
      if (near) role = 'remove';
      sticky = false;
    } else if (last && last.name === 'swapVerb') {
      if (SWAP_TO_RE.test(tail)) { anaphora = true; swapOpen = false; }  // "cámbialo por el combo amigos"
      else if (near) { role = 'remove'; swapOpen = true; }               // "cambia la premium…"
      sticky = false;
    } else if (last && last.name === 'only') {
      if (near) role = 'set';
      sticky = false;
    } else if (last && last.name === 'bareNo') {
      // "no, el combo amigos" corrige; "no el combo triple" lo niega (si lo tiene anotado)
      if (/^\s*[,.;:]/.test(tail)) flags.noLead = true;
      else if (near) role = 'bareNo';
      sticky = false;
    } else if (last && last.name === 'oops') {
      if (sticky && CONNECTOR_RE.test(tail)) { role = 'remove'; inherited = true; } else sticky = false;
    } else if (last) { // rather, addVerb
      sticky = false;
    } else if (swapOpen && SWAP_TO_RE.test(before)) {
      swapOpen = false;                                                  // "…por una bbq"
    } else if (sticky && CONNECTOR_RE.test(before)) {
      role = 'remove'; inherited = true;
    } else {
      sticky = false;
    }

    const after = work.slice(it.end, items[i + 1] ? items[i + 1].pos : work.length);
    let an = AFTER_NO_RE.exec(after) || AFTER_RM_RE.exec(after);
    if (an && items[i + 1] && NEXT_NEG_RE.test(after)) an = null;
    let skipLen = 0;
    if (an) { role = 'remove'; inherited = false; flags.negative = true; skipLen = an[0].length; sticky = false; }

    out.push({
      ...it,
      role,
      via: an ? 'after' : via,
      viaStart: last ? base + last.startIdx : null, // dónde empieza la marca ("papas EN VEZ DE aros")
      inherited,
      anaphora,
      viaRather: !!(last && last.name === 'rather'),
      refLike: REF_BEFORE_RE.test(before),
      definite: DEFINITE_BEFORE_RE.test(before),
      additive: !!(last && last.name === 'addVerb'),
      plus: !!(last && last.name === 'addVerb' && ADDITIVE_RE.test(last.text)), // "otro", "también", "agrega…": es uno más
    });
    cursor = it.end + skipLen;
  }

  // Marcas después del último producto, o sin ningún producto ("me equivoqué", "mejor no")
  const rest = work.slice(cursor);
  MARKER_RE.lastIndex = 0;
  let mk;
  while ((mk = MARKER_RE.exec(rest)) !== null) {
    if (mk[0] === '') { MARKER_RE.lastIndex++; continue; }
    const name = MARKER_NAMES.find(n => mk.groups[n] !== undefined);
    if (['rather', 'oops', 'swapVerb', 'instead'].includes(name)) flags.swap = true;
    if (['noWant', 'rmVerb', 'sin', 'instead', 'bareNo'].includes(name)) flags.negative = true;
    if (NEGATIVE.includes(name)) flags.dangling = true;
    if (name === 'addVerb' && ADDITIVE_RE.test(mk[0])) flags.additive = true;
  }
  return { items: out, flags };
}

// ── Indicaciones para la cocina ("sin cebolla") ─────────────────────────
// Después de "sin": palabras que no son un ingrediente
const NOTE_STOP = new Set(['azucar', 'problema', 'problemas', 'prisa', 'pena', 'cuidado', 'duda', 'dudas', 'mas', 'envio', 'cambio', 'cambios', 'cobrar',
  'costo', 'falta', 'embargo', 'que', 'eso', 'esa', 'ese', 'esto', 'querer', 'compromiso', 'molestar', 'ofender',
  // "es todo, sin postre": no es una indicación para la cocina
  'postre', 'postres', 'pastel', 'pay', 'flan', 'helado', 'cheesecake', 'chesscake', 'brownie', 'gelatina', 'galletas', 'churros', 'crepas']);
const NOT_INGREDIENT = new Set(['un', 'una', 'unos', 'unas', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'quiero', 'dame', 'deme', 'ponme',
  'agrega', 'agregame', 'tambien', 'ademas', 'con', 'sin', 'para', 'por', 'porfa', 'porfis', 'favor', 'gracias', 'es', 'seria', 'serian',
  'mas', 'todo', 'eso', 'otra', 'otro', 'y', 'o', 'ni', 'el', 'la', 'los', 'las', 'mi', 'su', 'me', 'le', 'que', 'ya', 'solo', 'mejor',
  'aparte', 'si', 'no', 'bien', 'extra', 'doble', 'en', 'a', 'de', 'del', 'al', 'nada', 'luego', 'despues', 'ahorita', 'rapido']);
const INGREDIENTS = '(?:cebolla|jitomate|tomate|lechuga|pepinillos?|pepino|queso|tocino|mayonesa|mostaza|catsup|ketchup|aderezos?|salsas?|chiles?|jalapenos?|picante|pina|aguacate|verduras?|jamon|salchicha|chorizo|cheddar|crema|ajonjoli)';
// ¿La indicación es de cocina? ("sin cebolla", "bien dorada") y no de otra cosa ("sin timbre")
const KITCHEN_NOTE_RE = new RegExp(`\\b${INGREDIENTS}\\b|\\b(?:cocid|dorad|hech|tostad|frit)[ao]s?\\b|\\btermino medio\\b|\\btres cuartos\\b|\\b(?:partid|cortad)[ao]s?\\b`);
const NOTE_PHRASES_RE = new RegExp('\\b(?:bien\\s+(?:cocid|dorad|hech|tostad|frit)[ao]s?|termino\\s+medio|tres\\s+cuartos|poco\\s+(?:cocid|hech|dorad)[ao]s?'
  + '|(?:partid|cortad)[ao]s?\\s+(?:a\\s+la\\s+mitad|en\\s+(?:dos|2|cuatro|4))'
  + `|(?:(?:la|el|las|los)\\s+)?${INGREDIENTS}\\s+aparte|(?:con\\s+)?(?:poca|poco)\\s+${INGREDIENTS})\\b`, 'g');
const NOTE_NO_RE = new RegExp('\\b(?:que\\s+no\\s+(?:lleven?|traigan?|tengan?)|no\\s+(?:(?:le|les)\\s+)?(?:pongas?|pongan|eches?|echen|agregues?)'
  + `|quita(?:le|les|me)?|quite(?:le|les|me)?)\\s+(?:(?:la|el|los|las)\\s+|nada\\s+de\\s+)?(${INGREDIENTS})\\b`, 'g');

/**
 * Indicaciones del cliente que no son productos: [{ text:'sin cebolla', pos, end }].
 * `spans` son los tramos donde el parser encontró productos ("sin papas" no es indicación).
 */
function extractNotes(t, spans = []) {
  const text = String(t || '');
  const notes = [];
  const overlaps = (a, b) => spans.some(s => a < s.end && s.pos < b);
  const taken = (a, b) => notes.some(n => a < n.end && n.pos < b);
  const words = [];
  const wordRe = /[a-z0-9]+/g;
  let wm;
  while ((wm = wordRe.exec(text)) !== null) words.push({ w: wm[0], pos: wm.index, end: wm.index + wm[0].length });

  // "sin cebolla", "sin cebolla ni jitomate", "sin nada"
  for (let i = 0; i < words.length; i++) {
    if (words[i].w !== 'sin') continue;
    let j = i + 1;
    let lastEnd = -1;
    const take = (first) => {
      if (first && j < words.length && words[j].w === 'nada' && !(words[j + 1] && words[j + 1].w === 'de')) { lastEnd = words[j].end; j++; return true; }
      while (j < words.length && ['el', 'la', 'los', 'las', 'nada', 'de', 'tanta', 'tanto', 'mucha', 'mucho'].includes(words[j].w)) j++;
      const w = words[j];
      if (!w || NOTE_STOP.has(w.w) || NOT_INGREDIENT.has(w.w) || /^\d/.test(w.w) || overlaps(w.pos, w.end)) return false;
      lastEnd = w.end; j++;
      // "salsa de tomate"
      const de = words[j];
      const nx = words[j + 1];
      if (de && de.w === 'de' && nx && !NOT_INGREDIENT.has(nx.w) && !/^\d/.test(nx.w) && !overlaps(nx.pos, nx.end)) { lastEnd = nx.end; j += 2; }
      return true;
    };
    if (!take(true)) continue;
    for (;;) {
      const save = j;
      const c = words[j];
      if (!c) break;
      if (c.w === 'ni') { j++; if (words[j] && words[j].w === 'sin') j++; if (!take()) { j = save; break; } continue; }
      if ((c.w === 'y' || c.w === 'o') && words[j + 1] && words[j + 1].w === 'sin') { j += 2; if (!take()) { j = save; break; } continue; }
      if (c.w === 'y') { j++; if (!take()) { j = save; break; } continue; }
      break;
    }
    notes.push({ text: text.slice(words[i].pos, lastEnd).replace(/\s+/g, ' '), pos: words[i].pos, end: lastEnd });
    i = j - 1;
  }

  // "que no lleve cebolla", "no le pongas mayonesa", "quítale la cebolla" → "sin cebolla"
  NOTE_NO_RE.lastIndex = 0;
  let m;
  while ((m = NOTE_NO_RE.exec(text)) !== null) {
    const pos = m.index;
    const end = m.index + m[0].length;
    if (overlaps(pos, end) || taken(pos, end)) continue;
    notes.push({ text: `sin ${m[1]}`, pos, end });
  }

  // "bien cocida", "la salsa aparte", "con poca mayonesa"
  NOTE_PHRASES_RE.lastIndex = 0;
  while ((m = NOTE_PHRASES_RE.exec(text)) !== null) {
    const pos = m.index;
    const end = m.index + m[0].length;
    if (overlaps(pos, end) || taken(pos, end)) continue;
    notes.push({ text: m[0].replace(/\s+/g, ' '), pos, end });
  }
  return notes.sort((a, b) => a.pos - b.pos);
}

module.exports = { classify, extractNotes, FILLER, SWAP_TO_RE, KITCHEN_NOTE_RE };
