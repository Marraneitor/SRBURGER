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
// Papas mitad gajo y mitad francesas: en combos y en órdenes M o XL (opciones.papas.mitadEn)
const MITAD = 'Mitad y mitad';
const PAPAS_TYPE_WORD = '(?:gajos?|gajitos?|frances(?:a|as)?|fritas)';
// "mitad y mitad", "mita y mita", "mitad/mitad" · "mitad gajo…", "mitad de francesas" · "mitad de cada una" · "papas mixtas"
const MITAD_RE = new RegExp('\\bmitad?(?:\\s+y\\s+|\\s*/\\s*|\\s+)mitad?\\b'
  + `|\\bmitad?\\s+(?:de\\s+)?(?:las\\s+|papas\\s+)?${PAPAS_TYPE_WORD}\\b`
  + '|\\bmitad?\\s+de\\s+cada\\b'
  + '|\\bpap(?:as|itas)\\s+(?:mixtas|combinadas|revueltas|surtidas)\\b');
// Al contestar "¿gajo, francesas o mitad y mitad?" basta con "mitad" o "mixtas"…
const MITAD_ANSWER_RE = /\bmitad?\b|\b(?:mixt|combinad|revuelt|surtid)[ao]s?\b/;
// …y, si es una sola orden, "de las dos" o "ambas" ("una de cada una" con dos órdenes es otra cosa)
const MITAD_BOTH_RE = /\b(?:(?:de\s+)?l[ao]s\s+(?:dos|2)|amb[ao]s|de\s+cada\s+un[ao])\b/;
// Lo que NO es el tipo de papas: "partida a la mitad", "pago mitad y mitad"
const MITAD_NOISE_RE = /\b(?:a|por|en)\s+la\s+mitad\b|\b(?:pag\w+|efectivo|transfer\w*|tarjeta|deposit\w*)\b.*$/g;

/**
 * ¿El texto pide las papas mitad gajo y mitad francesas?
 * `answer`: 1 = contesta la pregunta del tipo de papas, 2 = lo mismo y es una sola orden.
 */
function saysMitad(zone, answer = 0) {
  const z = String(zone || '').replace(MITAD_NOISE_RE, ' ');
  if (MITAD_RE.test(z)) return true;
  // "gajo la mitad y la otra francesas"
  if (/\bmitad?\b/.test(z) && /\bgaj(?:o|os|ito|itos)\b/.test(z) && /\bfrances(?:a|as)?\b|\bfritas\b/.test(z)) return true;
  if (answer >= 1 && MITAD_ANSWER_RE.test(z)) return true;
  return answer >= 2 && MITAD_BOTH_RE.test(z);
}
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
const EXTRA_VOCAB = ['hamburguesa', 'efectivo', 'tarjeta', 'transferencia', 'ubicacion', 'horario', 'asesor', 'domicilio', 'mediana', 'grande', 'mitad'];
// Palabras comunes que se parecen a algo del menú y NO deben corregirse
// ("me PASAS el menú" no son papas, "CUATRO premium" no es un cuarto, "soy CLIENTE" no es caliente)
const COMMON_WORDS = new Set([
  'mando', 'manda', 'mande', 'mandar', 'mandas', 'ordeno', 'ordena', 'orden', 'ordenar', 'tengo', 'vengo', 'huevo', 'huevos', 'fresca', 'fresco',
  'fritos', 'frito', 'todos', 'todas', 'dudas', 'cambio', 'cosas', 'calle', 'casas', 'como', 'quiero', 'quiere', 'quedo', 'queda', 'quede', 'puedo',
  'puede', 'pueden', 'tiene', 'tienen', 'trae', 'traen', 'viene', 'vienen', 'lleva', 'llevan', 'llevo', 'gracias', 'buenas', 'buenos', 'tardes',
  'noches', 'favor', 'porfa', 'porfavor', 'amiga', 'amigas', 'perra', 'perros', 'extras', 'cuanto', 'cuantos', 'cuanta', 'cuesta', 'cuestan', 'costo',
  'precio', 'precios', 'envio', 'envios', 'pedido', 'pedir', 'pedidos', 'tambien', 'nomas', 'nadamas', 'seria', 'serian', 'ahora', 'luego', 'antes',
  'despues', 'listo', 'lista', 'misma', 'mismo', 'salsa', 'salsas', 'carne', 'carnes', 'pollo', 'media', 'medio', 'doble', 'dobles', 'triples',
  'grandes', 'chica', 'chico', 'colonia', 'numero', 'entre', 'esquina', 'frente', 'junto', 'cerca', 'donde', 'cuando', 'porque', 'hasta', 'desde',
  'sobre', 'combos', 'caros', 'claro', 'clara', 'bolas', 'bolsa', 'bolsas', 'queso', 'quesos', 'pagar', 'pagare', 'pagos', 'tarde', 'tardan', 'tarda',
  'persona', 'personas', 'cuatro', 'cinco', 'siete', 'nueve', 'trece', 'catorce', 'quince', 'veinte', 'treinta', 'pasas', 'pasan', 'pasar', 'pasos',
  'pasame', 'paseme', 'pasen', 'cliente', 'clientes', 'familia', 'familias', 'frias', 'fria', 'frio', 'frios', 'fruta', 'frutas', 'chida', 'chido',
  'chidas', 'chidos', 'checa', 'checas', 'checo', 'checar', 'checan', 'checame', 'checale', 'checalo', 'choca', 'chocas', 'choco', 'chocan', 'chiva',
  'chivas', 'chivo', 'chivos', 'quiso', 'quise', 'sencillo', 'sencillos', 'gallo', 'gallos', 'pero', 'arroz', 'semilla', 'semillas', 'balcon', 'balon',
  'norma', 'medina', 'sevilla', 'altas', 'alta', 'alto', 'altos', 'aleta', 'aletas', 'alias', 'grano', 'granos', 'pedro', 'paleta', 'paletas',
  'palita', 'palitas', 'aloja', 'union', 'frota', 'frotas', 'cerdo', 'cerro', 'medico', 'medicos', 'mexicana', 'mexicano', 'perdona', 'perdon',
  'perdone', 'perdoname', 'premio', 'premios', 'banquete', 'medicina', 'guapa', 'guapo', 'viola', 'arcos', 'cocoa', 'hueco', 'tapas', 'capas', 'mapas',
  'credito', 'creditos', 'bendito', 'benditos', 'regreso', 'regresa', 'picaste', 'valiente', 'bajito', 'piquete', 'pesos', 'franceses',
]);

// Teclado QWERTY: dónde está cada tecla, para saber si dos letras son vecinas (un dedo que cae en la de al lado)
const KEY_POS = {};
['qwertyuiop', 'asdfghjkl', 'zxcvbnm'].forEach((row, r) => [...row].forEach((ch, i) => { KEY_POS[ch] = [i + [0, 0.25, 0.75][r], r]; }));
function nearKeys(a, b) {
  const p = KEY_POS[a];
  const q = KEY_POS[b];
  return !!p && !!q && a !== b && Math.abs(p[1] - q[1]) <= 1 && Math.abs(p[0] - q[0]) <= 1;
}

/**
 * Cómo suena una palabra: quita lo que no cambia el sonido para quien escribe rápido.
 * "amburgesa" y "hamburguesa" quedan igual; también "sensiya"/"sencilla", "papaz"/"papas", "keso"/"queso".
 */
function soundKey(word, soft = false) {
  const key = word
    .replace(/sh/g, 'ch')
    .replace(/(^|[^c])h/g, '$1')                 // la h no suena (la de "ch" sí)
    .replace(/qu(?=[ei])/g, 'k').replace(/q/g, 'k')
    .replace(/gu(?=[ei])/g, 'g')                 // "gue" → "ge": así lo escribe quien pone "amburgesa"
    .replace(/c(?=[ei])/g, 's').replace(/c(?!h)/g, 'k')
    .replace(/z/g, 's')
    .replace(/v/g, 'b')
    .replace(/w/g, 'u').replace(/gu(?=a)/g, 'u') // "wacamole", "guacamole", "huacamole"
    .replace(/n(?=[bp])/g, 'm')                  // "conbo"
    .replace(/g(?=[ei])/g, 'j')                  // "targeta"
    .replace(/m$/, 'n');                         // "premiun"
  // La clave suave deja la "ll" como está: "sensila" es "sencilla" con una l de menos
  return (soft ? key : key.replace(/ll/g, 'y').replace(/y/g, 'i')) // "seboya", "hawayana"
    .replace(/([^rl])\1+/g, '$1');               // letras repetidas: "pappas" ("rr" y "ll" sí cambian el sonido)
}

const NOT_TYPO = 99;
const SIMILAR_VOWEL = { e: 'i', i: 'e', o: 'u', u: 'o' };

/**
 * Cuántos errores de dedo hay entre lo escrito y una palabra del menú (NOT_TYPO si no parece una falta).
 * Cuenta 1 por: letra que falta, letra de más (repetida o de la tecla vecina), dos letras volteadas,
 * tecla vecina, vocal parecida (e/i, o/u) y la a/o del final ("enchiladas"). Cambiar una letra por otra
 * cualquiera NO es una falta: "pasas" no es "papas" ni "guapa" es "guaca".
 */
function typoCost(typed, target, max, keyboard = true) {
  const near = keyboard ? nearKeys : () => false; // sobre el sonido no hay teclas vecinas
  const n = typed.length;
  const m = target.length;
  if (Math.abs(n - m) > max) return NOT_TYPO;
  let prev2 = null;
  let prev = Array.from({ length: m + 1 }, (_, j) => j); // faltan las primeras j letras
  for (let i = 1; i <= n; i++) {
    const a = typed[i - 1];
    const before = typed[i - 2];
    const after = typed[i];
    const extra = (a === before || a === after || near(a, before) || near(a, after)) ? 1 : NOT_TYPO;
    const cur = [Math.min(NOT_TYPO, prev[0] + extra)];
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const b = target[j - 1];
      let sub = 0;
      if (a !== b) {
        const lastVowel = i === n && j === m && ((a === 'a' && b === 'o') || (a === 'o' && b === 'a'));
        sub = (SIMILAR_VOWEL[a] === b || near(a, b) || lastVowel) ? 1 : NOT_TYPO;
      }
      let v = Math.min(prev[j - 1] + sub, prev[j] + extra, cur[j - 1] + 1);
      if (prev2 && i > 1 && j > 1 && a === target[j - 2] && before === b && a !== b) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = Math.min(v, NOT_TYPO);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return NOT_TYPO;
    prev2 = prev;
    prev = cur;
  }
  return prev[m];
}

/** "arros" es "aros" con una letra repetida. */
function isDoubledLetter(typed, target) {
  if (typed.length !== target.length + 1) return false;
  for (let i = 1; i < typed.length; i++) {
    if (typed[i] === typed[i - 1] && typed.slice(0, i) + typed.slice(i + 1) === target) return true;
  }
  return false;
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
  const targets = [...words].filter(w => w.length >= 4 && /^[a-z]+$/.test(w) && !skip.has(w)).map(w => ({ word: w, key: soundKey(w), soft: soundKey(w, true) }));
  Object.defineProperty(menu, '_vocab', { value: { known, targets }, enumerable: false });
  return menu._vocab;
}

/**
 * Corrige faltas de ortografía hacia palabras del menú: "amburgesa" → "hamburguesa",
 * "primiun" → "premium", "arros" → "aros", "keso" → "queso". Solo toca palabras que no conoce,
 * que empiezan con el mismo sonido y que se explican como faltas de dedo o de oído (ver typoCost).
 */
function fixTypos(menu, normalizedText) {
  if (!menu || !normalizedText) return normalizedText || '';
  const { known, targets } = vocabulary(menu);
  return normalizedText.replace(/[a-z]{4,}/g, (word) => {
    if (known.has(word) || COMMON_WORDS.has(word)) return word;
    const forms = [[word, '']];
    if (word.endsWith('es') && word.length >= 7) forms.push([word.slice(0, -2), 'es']);
    if (word.endsWith('s') && word.length >= 5) forms.push([word.slice(0, -1), 's']);
    if (forms.some(([base]) => known.has(base) || COMMON_WORDS.has(base))) return word;
    let best = null;
    let bestKey = null;
    let bestCost = NOT_TYPO;
    let tie = false;
    for (const [base, suffix] of forms) {
      const key = soundKey(base);
      const soft = soundKey(base, true);
      for (const target of targets) {
        // El principio de la palabra casi nunca se falla: misma letra o mismo sonido ("amburguesa", "gucamole")
        if (key[0] !== target.key[0] && base[0] !== target.word[0]) continue;
        let cost = 0;
        if (key !== target.key && soft !== target.soft) {
          // Con 4 letras solo vale lo que suena igual ("keso", "koka")
          if (base.length < 5) continue;
          if (target.word.length === 4) {
            // Hacia palabras de 4 letras ("aros", "gajo", "coca") solo una letra repetida: "arros", "gajjo"
            if (!isDoubledLetter(base, target.word)) continue;
            cost = 1;
          } else {
            // Dos errores solo entre palabras muy largas ("hamburguesa", "transferencia")
            const max = base.length >= 9 && target.word.length >= 9 ? 2 : 1;
            cost = Math.min(typoCost(base, target.word, max), typoCost(key, target.key, max, false), typoCost(soft, target.soft, max, false));
            if (cost > max) continue;
          }
        }
        const fixed = target.word + suffix;
        if (cost < bestCost) { best = fixed; bestKey = target.key; bestCost = cost; tie = false; }
        // Dos palabras distintas igual de cerca: no se adivina (dos formas de escribir lo mismo sí valen)
        else if (cost === bestCost && fixed !== best && target.key !== bestKey && !fixed.startsWith(best) && !best.startsWith(fixed)) tie = true;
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
  // "mitad y mitad" a secas también habla de las papas (como "gajo" o "francesas"), salvo que se hable del pago
  const papas = menu.opciones && menu.opciones.papas && (menu.opciones.papas.mitadEn || []).length
    ? menu.productos.find(p => p.key === 'papas') : null;
  if (papas) {
    const re = /(^|[^a-z0-9])(mitad? y mitad?)(?=$|[^a-z0-9])/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const start = m.index + m[1].length;
      if (!saysMitad(text.slice(0, start + m[2].length))) continue;
      all.push({ product: papas, start, end: start + m[2].length, len: m[2].length });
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
function quantityBefore(text, menu = null) {
  const re = /(^|[^a-z0-9.])(\d{1,2}|un|una|uno|unas|unos|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|par)(?=$|[^a-z0-9.])/g;
  const salsaAfter = menu ? salsaAfterRe(menu) : null;
  let found = null;
  let m;
  while ((m = re.exec(text)) !== null) {
    const after = text.slice(m.index + m[0].length);
    if (UNIT_AFTER.test(after)) continue;
    // "2 salsas", "2 de bbq dulce", "las dos bbq": cuenta salsas, no el producto que sigue
    if (salsaAfter && salsaAfter.test(after)) continue;
    // "cada uno con papas gajo": no es una cantidad
    if (/(?:^|\s)cada\s*$/.test(text.slice(0, m.index + m[1].length))) continue;
    const tok = m[2];
    const n = /^\d+$/.test(tok) ? Number(tok) : NUMBER_WORDS[tok];
    if (n > 0 && n <= 50) found = n;
  }
  return found;
}

// ── Salsas de los boneless ──────────────────────────────────────────────
// Un renglón puede llevar varias: options.salsa = "BBQ dulce + Parmesano ranch" ("2 BBQ dulce" si se repite).
// Cada tamaño o producto dice cuántas incluye (`salsas` en el config) y cada una de más cuesta opciones.salsa.extra.
const BBQ_ANY = 'BBQ'; // dijo "bbq" sin decir cuál: falta preguntarle
const SALSA_WORD = '(?:salsas?|salsitas?|dips?|deeps?|botes?|botecitos?|aderezos?)';
const SALSA_QTY = { un: 1, una: 1, uno: 1, otro: 1, otra: 1, dos: 2, tres: 3, cuatro: 4 };
// "2 de bbq dulce", "dos ranch", "una salsa extra de ranch": la cantidad pegada a la salsa
const SALSA_COUNT_RE = new RegExp(`(?:^|[^a-z0-9./])(\\d{1,2}|un|una|uno|otro|otra|dos|tres|cuatro)\\s+(${SALSA_WORD}\\s+)?(?:(?:extras?|adicional(?:es)?)\\s+)?(?:de\\s+)?(?:salsa\\s+)?$`);
const SALSA_BOTH_RE = /\b(?:(?:de\s+)?l[ao]s\s+(?:dos|2)|amb[ao]s)\b/;
// "cada una con…", "las dos con…": todas las órdenes llevan lo mismo
const SALSA_EACH_RE = /\bcada\s+(?:un[oa]|orden)\b|\b(?:l[ao]s\s+(?:dos|tres|2|3)|amb[ao]s|tod[ao]s)\s+(?:con|llevan|van\s+con)\b/;
// "poco picante", "no muy dulce": no es la salsa que pide
const SALSA_NOISE_RE = /\b(?:poc[oa]|menos|nada(?:\s+de)?|no(?:\s+(?:este|esten|sea|sean|es|son))?(?:\s+(?:muy|tan|mucho))?)\s+(?:picos[oa]s?|picantes?|dulces?|enchilad[oa]s?)\b/g;
// "con una salsa extra", "2 dips adicionales", "otra salsa": pide salsas de más (falta ver si dice de cuál)
const SALSA_MAS_RE = new RegExp(`(?:^|[^a-z0-9./])(?:(\\d|un|una|otro|otra|dos|tres|cuatro)\\s+)?(?:${SALSA_WORD}\\s+(?:extras?|adicional(?:es)?|(?:de\\s+)?mas)|extras?\\s+de\\s+${SALSA_WORD})(?=$|[^a-z0-9])|(?:^|[^a-z0-9./])(otr[ao])\\s+${SALSA_WORD}(?=$|[^a-z0-9])`, 'g');

/** Lo que sigue a un número cuando cuenta salsas: "salsas", "de bbq dulce", "ranch". null si el menú no maneja varias. */
function salsaAfterRe(menu) {
  const op = menu && menu.opciones && menu.opciones.salsa;
  if (!op || !(Number(op.extra) > 0)) return null;
  if (!op._afterRe) {
    const names = Object.values(op.valores || {}).flat().map(a => escapeRegex(normalize(a))).sort((a, b) => b.length - a.length);
    op._afterRe = new RegExp(`^\\s*(?:${SALSA_WORD}|(?:de\\s+)?(?:salsa\\s+)?(?:${[...names, 'bbq'].join('|')})(?:es|s)?)(?=$|[^a-z0-9])`);
  }
  return op._afterRe;
}

/** Precio de cada salsa de más. 0: el menú no maneja varias salsas (solo se elige una). */
function salsaExtra(menu) {
  const op = menu && menu.opciones && menu.opciones.salsa;
  const n = op ? Number(op.extra) : 0;
  return n > 0 ? n : 0;
}

/** "2 BBQ dulce + Parmesano ranch" → ['BBQ dulce', 'BBQ dulce', 'Parmesano ranch'] */
function salsaList(value) {
  const out = [];
  for (const part of String(value || '').split('+')) {
    const txt = part.trim();
    if (!txt) continue;
    const m = /^(\d{1,2})\s+(.+)$/.exec(txt);
    for (let i = 0; i < (m ? Number(m[1]) : 1); i++) out.push(m ? m[2] : txt);
  }
  return out;
}

/** Forma única de escribir varias salsas, en el orden en que se dijeron: "2 BBQ dulce + Parmesano ranch". */
function salsaText(list) {
  const count = new Map();
  for (const s of list || []) count.set(s, (count.get(s) || 0) + 1);
  return [...count].map(([s, n]) => (n > 1 ? `${n} ${s}` : s)).join(' + ');
}

/** Salsas que incluye cada orden de ese renglón, según su tamaño o su producto. */
function salsasIncluded(menu, line) {
  const p = menu.productos.find(x => x.key === line.key);
  if (!p || !(p.opciones || []).includes('salsa')) return 0;
  const t = (p.tamanos || []).find(x => x.nombre === line.size);
  const n = Math.floor(Number((t && t.salsas) || p.salsas || 1));
  return n >= 1 ? n : 1;
}

/** Las salsas BBQ del menú ("bbq" a secas puede ser cualquiera de ellas). */
function bbqFamily(menu) {
  const op = menu && menu.opciones && menu.opciones.salsa;
  return ((op && op._valores) || []).map(v => v.valor).filter(v => /^bbq\b/i.test(v));
}

/**
 * Salsas dichas en un texto, en el orden en que se dijeron.
 *   list     ['BBQ dulce', 'Parmesano ranch'], repetidas si dijo cuántas; BBQ_ANY si dijo "bbq" sin decir cuál
 *   bbq      falta saber cuál BBQ
 *   each     "cada una con…": lo mismo para todas las órdenes
 *   counted  cada salsa lleva su número y no se habla de "salsas": pueden ser órdenes ("2 de bbq dulce y 1 de ranch")
 *   mas      salsas de más que pide sin decir de cuál ("con una salsa extra")
 * `answer`: contesta la pregunta de la salsa (ahí valen "todas" y "de las tres").
 */
function resolveSalsas(menu, zone, answer = false) {
  const out = { list: [], bbq: false, each: false, counted: false, mas: 0 };
  const op = menu && menu.opciones && menu.opciones.salsa;
  if (!op || !op._valores) return out;
  const text = String(zone || '').replace(SALSA_NOISE_RE, m => ' '.repeat(m.length));
  const all = [];
  for (const v of op._valores) {
    for (const re of v.res) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        const start = m.index + m[1].length;
        all.push({ valor: v.valor, start, end: m.index + m[0].length, len: m[2].length });
        if (re.lastIndex === m.index) re.lastIndex++;
      }
    }
  }
  // La mención más larga gana ("bbq dulce" le gana a "dulce"), sin traslapes
  all.sort((x, y) => (y.len - x.len) || (x.start - y.start));
  const found = [];
  for (const m of all) if (!found.some(f => m.start < f.end && f.start < m.end)) found.push(m);
  const fam = bbqFamily(menu);
  if (fam.length) {
    const re = /(^|[^a-z0-9])(bbq)(?=$|[^a-z0-9])/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const start = m.index + m[1].length;
      const end = start + m[2].length;
      if (!found.some(f => start < f.end && f.start < end)) found.push({ valor: BBQ_ANY, start, end, len: m[2].length });
    }
  }
  found.sort((x, y) => x.start - y.start);
  for (const f of found) {
    if (f.valor === BBQ_ANY) continue; // "las dos bbq": el número dice cuáles, no cuántas
    const m = SALSA_COUNT_RE.exec(text.slice(0, f.start));
    if (!m) continue;
    f.count = /^\d/.test(m[1]) ? Number(m[1]) : SALSA_QTY[m[1]];
    f.byWord = !!m[2];                         // "2 salsas de…": seguro habla de salsas
    f.masc = m[1] === 'uno' || m[1] === 'otro'; // "uno bbq dulce y otro ranch": habla de los boneless
  }
  const allCounted = found.length > 0 && found.every(f => f.count >= 1 && f.valor !== BBQ_ANY);
  // "2 salsas: bbq dulce y ranch": el número es el total, no cuántas de la primera
  if (found.length > 1 && found[0].byWord && found.slice(1).every(f => f.count == null)) found[0].count = null;
  for (const f of found) {
    // Un número suelto solo cuenta si todas lo llevan ("2 bbq dulce y 1 ranch")
    const n = f.count >= 1 && (allCounted || f.byWord) ? Math.min(f.count, 9) : 0;
    if (n) for (let i = 0; i < n; i++) out.list.push(f.valor);
    else if (!out.list.includes(f.valor)) out.list.push(f.valor);
  }
  if (out.list.includes(BBQ_ANY)) {
    let bbqs = null;
    if (fam.length === 1) bbqs = fam;                                 // solo hay una BBQ
    else if (SALSA_BOTH_RE.test(text)) bbqs = fam;                    // "las dos bbq"
    else if (out.list.some(s => fam.includes(s))) bbqs = [];          // "bbq, la dulce": ya dijo cuál
    if (bbqs) out.list = [...new Set(out.list.flatMap(s => (s === BBQ_ANY ? bbqs : [s])))];
    else out.bbq = true;
  }
  if (!out.list.length) {
    // "de todas", "las tres salsas", "una de cada una"
    const num = { 2: '(?:dos|2)', 3: '(?:tres|3)', 4: '(?:cuatro|4)', 5: '(?:cinco|5)' }[op._valores.length];
    const strict = new RegExp(`\\btodas\\s+las\\s+salsas\\b|\\bde\\s+cada\\s+salsa\\b${num ? `|\\blas\\s+${num}\\s+salsas\\b` : ''}`);
    const loose = new RegExp(`\\b(?:de\\s+)?todas\\b|\\bde\\s+cada\\s+una\\b${num ? `|\\b(?:de\\s+)?las\\s+${num}\\b` : ''}`);
    if (strict.test(text) || (answer && loose.test(text))) out.list = op._valores.map(v => v.valor);
  }
  // "con una salsa extra" sin una salsa nombrada enseguida: falta saber de cuál
  SALSA_MAS_RE.lastIndex = 0;
  let mas;
  while ((mas = SALSA_MAS_RE.exec(text)) !== null) {
    const end = mas.index + mas[0].length;
    if (found.some(f => f.start >= end && /^\s*(?:de\s+)?(?:la\s+)?(?:salsa\s+)?$/.test(text.slice(end, f.start)))) continue;
    const tok = mas[1] || mas[2] || '';
    out.mas += /^\d/.test(tok) ? Number(tok) : (SALSA_QTY[tok] || 1);
  }
  out.each = SALSA_EACH_RE.test(text);
  out.counted = allCounted && !out.bbq && !found.some(f => f.byWord) && out.list.length >= 2
    && found.some(f => f.count >= 2 || f.masc);
  return out;
}

/**
 * Reparte las salsas dichas entre las órdenes de un renglón (cada orden incluye `k`).
 * Devuelve [{ qty, salsa }]: un grupo si todas las órdenes llevan lo mismo, varios si van distintas.
 * null: no alcanza para saber cuál lleva cada orden (3 órdenes y 2 salsas).
 */
function splitSalsas(list, qty, k, each = false) {
  if (!list || !list.length) return null;
  const n = Math.max(1, Number(qty) || 1);
  // Una orden, "cada una con…", o lo dicho cabe en lo que incluye una orden: todas llevan lo mismo
  if (n === 1 || each || list.length <= k) return [{ qty: n, salsa: salsaText(list) }];
  if (list.length < n) return null;
  // En orden y parejo: "2 boneles, bbq dulce y ranch" es uno de cada uno
  const base = Math.floor(list.length / n);
  let rest = list.length % n;
  const groups = [];
  let i = 0;
  for (let o = 0; o < n; o++) {
    const take = base + (rest-- > 0 ? 1 : 0);
    const salsa = salsaText(list.slice(i, i + take));
    i += take;
    const same = groups.find(g => g.salsa === salsa);
    if (same) same.qty++; else groups.push({ qty: 1, salsa });
  }
  return groups;
}

/** Salsas de un renglón ya anotado: cuáles entran en lo incluido y cuáles se cobran aparte (por orden). */
function salsaInfo(menu, line) {
  const list = salsaList(line.options && line.options.salsa);
  if (!list.length) return null;
  const precio = salsaExtra(menu);
  const k = precio > 0 ? (salsasIncluded(menu, line) || list.length) : list.length;
  const extras = list.slice(k);
  return { list, incluidas: list.slice(0, k), extras, precio, extraTotal: extras.length * precio };
}

/** Lee las salsas dichas junto al producto y las deja en el renglón (o lo que falta por preguntar). */
function readLineSalsas(menu, product, line, zone) {
  const r = resolveSalsas(menu, zone);
  if (r.mas) line.salsaMas = r.mas; // "con una salsa extra": el bot pregunta de cuál
  if (!r.list.length) { line.missing.push('salsa'); return; }
  const k = salsasIncluded(menu, line);
  // "boneles, 2 de bbq dulce y 1 de ranch": sin decir cuántas órdenes, son 2 de una y 1 de la otra
  if (r.counted && !line.qtyExplicit && product.tipo === 'boneles' && k === 1) line.qty = r.list.length;
  if (r.bbq) { line.salsaPend = r.list; line.missing.push('salsa'); return; } // falta saber cuál BBQ
  const groups = splitSalsas(r.list, line.qty, k, r.each);
  if (!groups) { line.salsaReparto = r.list; line.missing.push('salsa'); return; } // ¿cuántas de cada una?
  if (groups.length === 1) line.options.salsa = groups[0].salsa;
  else line.salsaSplit = groups; // varias órdenes con salsas distintas: el bot las separa en renglones
}

function resolveOption(menu, optKey, zone) {
  const op = menu.opciones[optKey];
  if (!op) return null;
  // Varias salsas: "bbq dulce y ranch" → "BBQ dulce + Parmesano ranch"
  if (optKey === 'salsa' && salsaExtra(menu) > 0) {
    const r = resolveSalsas(menu, zone);
    return r.list.length && !r.bbq ? salsaText(r.list) : null;
  }
  // "mitad gajo y mitad francesas" nombra los dos tipos: se revisa antes que cada uno
  if (optKey === 'papas' && (op.mitadEn || []).length && saysMitad(zone)) return MITAD;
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
    const explicitQty = quantityBefore(before, menu);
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
    // "mitad y mitad las papas xl", "francesas las papas": el tipo dicho antes y la palabra "papas" son la misma orden
    const sameOrder = !!prev && prev._typeOnly && /\bpap/.test(word) && !/,|;|\+|\by\b|\bmas\b|\btambien\b/.test(before);
    const joins = prev && (prev.key !== 'papas' || sameOrder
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
        if (sameOrder) prev._typeOnly = false;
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
      _typeOnly: product.key === 'papas' && !/\bpap/.test(word), // "gajo", "mitad y mitad": solo dijo el tipo
      _zoneStart: zoneStart,
      _zoneEnd: matches[i + 1] ? matches[i + 1].start : text.length,
    });
    prevEnd = m.end;
  }

  // El mismo producto dos veces ("boneles bbq dulce y un kilo de boneles ranch"): lo que va después
  // del separador y antes del segundo ("un kilo de") es del segundo, no del primero
  lines.forEach((line, i) => {
    const next = lines[i + 1];
    if (next && next.key === line.key && next._zoneStart > line.end) line._zoneEnd = Math.min(line._zoneEnd, next._zoneStart);
  });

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
      if (opt === 'salsa' && salsaExtra(menu) > 0) { readLineSalsas(menu, product, line, zoneOpts); continue; }
      const val = (line._fixed && line._fixed[opt]) || resolveOption(menu, opt, zoneOpts);
      if (val) line.options[opt] = val;
      else line.missing.push(opt);
    }
    delete line._tipo; delete line._opts; delete line._zoneStart; delete line._zoneEnd; delete line._fixed; delete line._typeOnly;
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
    const base = p.key === 'papas' ? 'Papas' : p.nombre;
    // "Papas M mitad y mitad": mitad gajo y mitad francesas
    name = (tipo === MITAD ? `${base} ${line.size || ''} mitad y mitad` : `${base} ${tipo} ${line.size || ''}`).replace(/\s+/g, ' ').trim();
    const pid = p.productIdPor && p.productIdPor[`${tipo} ${line.size || ''}`.trim()];
    if (pid != null) productId = pid;
  } else if (line.size) {
    name = `${p.nombre} ${line.size}`;
  }
  // Salsas: las que incluye su tamaño y las de más, que se cobran aparte (por orden)
  const sal = (p.opciones || []).includes('salsa') ? salsaInfo(menu, line) : null;
  if (sal) unit += sal.extraTotal;
  // Lo que eligió el cliente (salsa, tipo de papas). En las órdenes de papas el tipo ya va en el nombre
  const opciones = [];
  const orden = [...(p.opciones || []), ...Object.keys(line.options)].filter((k, i, all) => k in line.options && all.indexOf(k) === i);
  for (const k of orden) {
    const v = line.options[k];
    if ((p.key === 'papas' || p.key === 'papas_burger') && k === 'papas') continue;
    const op = menu.opciones[k] || {};
    const etiqueta = op.etiqueta || k;
    if (k === 'salsa' && sal) {
      opciones.push({ key: k, etiqueta, valor: salsaText(sal.incluidas) });
      if (sal.extras.length) opciones.push({ key: 'salsa_extra', etiqueta: op.extraEtiqueta || `${etiqueta} extra`, valor: salsaText(sal.extras), precio: sal.extraTotal });
      continue;
    }
    opciones.push({ key: k, etiqueta, valor: v });
  }
  // "Salsa extra (dip 2 oz): Parmesano ranch (+$10)"
  const extras = opciones.map(o => `${o.etiqueta}: ${o.valor}${o.precio ? ` (+$${o.precio}${line.qty > 1 ? ' c/u' : ''})` : ''}`);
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
    opciones,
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
  aliasRegex, testAny, listPrice, partName, comboParts, changeText, SIN_PAPAS, MITAD, saysMitad,
  BBQ_ANY, SALSA_WORD, salsaExtra, salsaList, salsaText, salsasIncluded, bbqFamily, resolveSalsas, splitSalsas, salsaInfo,
};
