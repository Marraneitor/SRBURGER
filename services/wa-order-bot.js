/**
 * services/wa-order-bot.js
 * Bot de pedidos por WhatsApp de SR & SRA BURGER.
 *
 * Flujo (solo servicio a domicilio, solo en horario):
 *   nombre → menú (imágenes) → pedido → "¿algo más? aros o coca" → ubicación
 *   → pedido a Control de envíos. Ahí se pone el costo de envío y "Enviar": eso guarda
 *   `waShippingFee` en el pedido y el bot (revisa cada 15 s) le manda al cliente el
 *   total con envío y le pregunta "¿confirmamos su pedido?". Al confirmar pregunta el pago
 *   (efectivo → con cuánto y cambio; transferencia → datos y comprobante). Cierra con el
 *   ticket, "en 45 min aprox" y el recordatorio de los puntos de la página web.
 *
 * El estado de cada conversación vive en chat.pedidoBot (se guarda en data/wa-chats.json).
 * Si alguien del negocio escribe a mano en un chat, el bot se calla 2 horas en ese chat.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const parser = require('./wa-order-parser');
const ai = require('./wa-ai');
const edits = require('./wa-order-edits');
const store = require('./wa-firestore');
const { loadLiveMenu } = require('./wa-live-menu');
const addressText = require('../js/sr-address'); // el mismo que usa Control de envíos
const { OwnerNotices } = require('./wa-owner-notices');

const ROOT = path.join(__dirname, '..');
const BOT_CONFIG_FILE = path.join(ROOT, 'data', 'wa-order-bot.json');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const HUMAN_PAUSE_MS = 2 * HOUR;      // si el negocio escribe a mano, el bot se calla
const HANDOFF_PAUSE_MS = 10 * MIN;    // tras "le paso con una persona": si nadie del negocio contestó, el bot regresa solo
const CART_EXPIRE_MS = 2 * HOUR;      // pedido a medias olvidado
const WAITING_EXPIRE_MS = 6 * HOUR;   // esperando envío sin respuesta
const DONE_QUIET_MS = 3 * HOUR;       // tras confirmar, no iniciar otro pedido enseguida
const REMINDER_COOLDOWN_MS = 10 * MIN;
const WATCH_INTERVAL_MS = 15 * 1000;
const LIVE_MENU_TTL_MS = 10 * MIN;    // precios de la web se refrescan cada 10 min

const NO_RE = /^(no+|nop|nel|nada|nada mas|es todo|eso es todo|seria todo|asi esta bien|asi|listo|ya|ya es todo|solo eso|no gracias|no,? gracias|ninguno|ninguna|terminar|ya no)\b/;
const YES_RE = /^(si+|sip|claro|va|ok|okey|dale|sale)\b/;
const CONFIRM_RE = /^(si+|sip|simon|claro|va|ok|okey|oki|dale|sale|confirm\w*|adelante|correcto|de acuerdo|esta bien|bien|perfecto|por favor|porfa|listo)\b/;
// Tras "¿se lo anoto?": "esa", "esa misma", "la quiero", "anótela"
const ACCEPT_ASKED_RE = /^(?:(?:quiero|dame|deme)\s+)?(?:es[aeo]s?(?:\s+mism[ao]s?|\s+mer[ao]s?|\s+quiero)?|l[ao]s?\s+quiero|anot[ae]\w*|apunt[ae]\w*)\b/;
const RESET_RE = /\b(borra|borrar|empezar de nuevo|empezar otra vez|reiniciar|cancela|cancelar)\b/;
const HUMAN_RE = /\b(asesor[a]?|humano|encargad[oa]|persona real|hablar con (alguien|una persona)|(con|a|atienda|atiende) una persona)\b/;
const HANDOFF_TEXT_RE = /^(Le paso con una persona|Claro 🙌 En un momento le atiende una persona)/;
const RESET_TEST_RE = /^\s*-\s*reset\s*$/i;  // "-reset": olvidar la conversación (pruebas)
const ORDER_VERB_RE = /^(quiero|quisiera|me (das|da|regalas|mandas|pones)|dame|mandame|regalame|ponme|pideme|ordeno|ordenar|seria|serian|van a ser|para mi)\b/;
const QUESTION_RE = /\b(traen?|incluyen?|vienen?)\b|^(que|cuanto|cuantos|cuanta|como|tienen|hay|traen?|incluyen?|lleva|llevan|de que)\b|que (trae|traen|lleva|llevan|tiene|tienen|incluye|incluyen)|ingredientes|cuanto (cuesta|cuestan|vale|valen|sale|salen|es)|precio/;
const PAPAS_FAQ_RE = /papas|papitas/;
const PAPAS_ASK_RE = /(incluy|trae|vien|lleva|tiene|con papas|sin papas)/;
const CASH_RE = /(efectivo|cash|billete|en persona|contra ?entrega)/;
const CARD_RE = /(tarjeta|terminal|debito|credito)/;
const TRANSFER_RE = /(transferencia|transferir|deposito|spei|clabe)/;
// "ya transferí", "listo", "ya quedó": dice que ya pagó (se le pide la foto del comprobante)
const PAID_RE = /\b(ya|listo|lista|hecho|hecha|transferi|transferido|transferida|deposite|depositado|pague|pagado|envie|enviado|enviada|mande|mandado|quedo|realizad[oa]|ahi esta|ahi va)\b/;
// "ahorita la hago", "ya casi", "deme un momento": todavía no paga
const RECEIPT_WAIT_RE = /\b(ahorita|orita|al rato|en un (?:momento|momentito|rato|ratito|minuto)|un (?:momento|momentito|minuto|segundo)|ya (?:casi|mero|merito|voy)|mas tarde|luego|espere|espereme|esperame|chance|aguante|permitame|voy a|la hago|lo hago)\b/;
// "¿me repite la cuenta?", "no me llegaron los datos"
const TRANSFER_AGAIN_RE = /\b(repit\w*|reenvi\w*|otra vez|de nuevo|no (?:me )?(?:llego|llegaron|aparece\w*|salio|salieron)|cual es|pasame|paseme|mandame|mandeme|datos|clabe|cuenta|banco|a nombre)\b/;
// Estados con el pedido ya en Control de envíos: no se olvidan al pasar el chat a una persona
const AFTER_ORDER_STATES = ['confirm_order', 'ask_payment', 'ask_cash', 'await_receipt'];
const ORDER_PLACED_STATES = ['awaiting_shipping', ...AFTER_ORDER_STATES, 'done']; // el pedido ya está en Control de envíos
const CLOSED_MENU_MS = 8 * 60 * MIN;  // cerrado: aviso de horario + menú, máximo una vez cada 8 h por chat (Joel dic-23: nada de repetidos)
const CLOSED_REMINDER_MS = 30 * MIN; // cerrado: entre medio, recordatorio corto máximo cada 30 min

// Horario (igual que js/sr-horario.js). 0 = domingo. [abre, cierra] en minutos.
const CLOSE_MIN = 21 * 60 + 50;
const SCHEDULE = { 0: [16 * 60, CLOSE_MIN], 1: null, 2: [18 * 60, CLOSE_MIN], 3: [18 * 60, CLOSE_MIN], 4: [18 * 60, CLOSE_MIN], 5: [18 * 60, CLOSE_MIN], 6: [16 * 60, CLOSE_MIN] };
const SCHEDULE_TEXT = 'Martes a viernes de 6 PM a 9:50 PM, sábado y domingo de 4 PM a 9:50 PM (lunes descansamos)';
function isOpenNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const min = Number(get('hour')) * 60 + Number(get('minute'));
  const sch = SCHEDULE[day];
  return !!(sch && min >= sch[0] && min < sch[1]);
}

/** Cuándo se abre la próxima vez, en palabras: "hoy a las 6 PM", "mañana a las 4 PM", "el martes a las 6 PM". */
/** `skipToday`: el dueño cerró por hoy, así que hoy ya no cuenta aunque todavía no fuera la hora de abrir. */
function nextOpeningText(date = new Date(), skipToday = false) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const min = Number(get('hour')) * 60 + Number(get('minute'));
  const names = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const hourText = m => { const h = Math.floor(m / 60), mm = m % 60; return `${h % 12 || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${h >= 12 ? 'PM' : 'AM'}`; };
  for (let i = 0; i < 8; i++) {
    const d = (day + i) % 7;
    const sch = SCHEDULE[d];
    if (!sch || (i === 0 && (skipToday || min >= sch[0]))) continue;
    const when = i === 0 ? 'hoy' : i === 1 ? 'mañana' : `el ${names[d]}`;
    return `${when} a las ${hourText(sch[0])}`;
  }
  return '';
}

/** Una apertura ya calculada (ms), en palabras respecto a `date`: "hoy a las 6 PM", "mañana…", "el viernes…". */
function openingTextAt(ms, date = new Date()) {
  const fmt = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(d); // AAAA-MM-DD
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const h = Number(get('hour')), mm = Number(get('minute'));
  const names = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const days = Math.round((Date.parse(fmt(new Date(ms))) - Date.parse(fmt(date))) / 86400000);
  const when = days <= 0 ? 'hoy' : days === 1 ? 'mañana' : `el ${names[day]}`;
  return `${when} a las ${h % 12 || 12}${mm ? ':' + String(mm).padStart(2, '0') : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** Momento (ms) de la próxima apertura sin contar hoy: hasta ahí dura el "cerrar" del dueño. */
function nextOpeningAfterToday(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const min = Number(get('hour')) * 60 + Number(get('minute'));
  const startOfMinute = date.getTime() - (date.getTime() % 60000);
  for (let i = 1; i < 8; i++) {
    const sch = SCHEDULE[(day + i) % 7];
    if (sch) return startOfMinute + (i * 1440 + sch[0] - min) * 60000;
  }
  return startOfMinute + 24 * 60 * 60000;
}

// Papas mitad gajo y mitad francesas: dónde sí se puede (ver opciones.papas.mitadEn)
const MITAD_SOLO = 'Las papas mitad y mitad van en las órdenes *M* o *XL* y en los combos 🍟';
// Salsas de los boneless: palabras con las que se habla de ellas y lo que se pide hacer con las ya anotadas
const SALSA_WORD_RE = new RegExp(`\\b${parser.SALSA_WORD}\\b`);
const SALSA_FAQ_RE = /\b(?:cuant[oa]s?|incluy\w*|traen?|vien\w+|llevan?|cuestan?|precio|costo|valen?|extras?|adicional(?:es)?|cuales|que|tienen|hay|manejan|sabores)\b/;
const SALSA_ADD_RE = /\b(?:agreg\w+|anad\w+|aument\w+|pon(?:me|le|ga|game|gale|er)?|otr[ao]s?|extras?|adicional(?:es)?|tambien|ademas|mas)\b/;
const SALSA_SWAP_RE = /\b(?:mejor|cambi\w+|en\s+(?:vez|lugar)|siempre\s+no|prefiero)\b/;
const SALSA_DROP_RE = /\b(?:quit\w+|sin|ya\s+no|cancel\w+|elimin\w+|borr\w+)\b/;
const GENERIC_BURGER_RE = /\b(hamburguesas?|hamburgesas?|amburguesas?|burgers?|burguers?)\b/;
const QTY_WORDS = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
const HAS_QTY_RE = /\b(\d{1,2}|una?|uno|dos|tres|cuatro|cinco|seis)\b/;

const COMPLEMENT_ANSWER_RE = /(burger|hamburguesa|hot ?dog|complemento|25|para (la|mi|el|las|mis|los))/;

// ── Correcciones a mitad del pedido ──
// "cancela todo", "ya no quiero nada": se olvida el pedido completo
const CANCEL_ALL_RE = /\b(?:ya\s+no\s+(?:quiero|voy\s+a\s+querer)\s+(?:nada|pedir|el\s+pedido|mi\s+pedido)|ya\s+no\s+voy\s+a\s+pedir|(?:cancela\w*|borra\w*|elimina\w*|quita\w*)\s+(?:todo|(?:el|mi|todo\s+el)\s+pedido|la\s+orden)|olvid[ae]l[oa]|olvidenlo)\b/;
// "ya no lo quiero", "mejor no", "quítalo", "ese no": deja el producto por el que se le preguntaba
const PENDING_CANCEL_RE = /\b(?:ya\s+no|mejor\s+no|siempre\s+no|quital[oa]s?|cancelal[oa]s?|eliminal[oa]s?|borral[oa]s?|no\s+l[oa]s?\s+(?:quiero|queria|ocupo)|es[eao]s?\s+no|no\s+quiero\s+(?:nada|es[eao]s?)|(?:quita\w*|cancela\w*|borra\w*|elimina\w*)\s+es[eao]s?)\b/;
// "no", "ninguna", "nada": respuesta corta que rechaza lo que se preguntó
const PLAIN_NO_RE = /^(?:no+|nop|nel|ningun[oa]s?|nada|sin|no,?\s+gracias|no\s+quiero)\s*$/;
// "que sean 2", "mejor dos": cambia la cantidad del producto por el que se preguntaba
const QTY_ONLY_RE = /^(?:mejor|que\s+sean?|ponme|dame|solo|nada\s+mas|nomas|mejor\s+que\s+sean)\s+(\d{1,2}|una?|uno|dos|tres|cuatro|cinco|seis)\s*(?:mejor|porfa|por\s+favor)?$/;
// Categorías dichas sin producto: "quita la hamburguesa", "ya no quiero el combo"
const GENERIC_TYPES = [
  { tipo: 'burger', re: /\b(?:hamburguesas?|hamburgesas?|amburguesas?|burgers?|burguers?)\b/g },
  { tipo: 'combo', re: /\b(?:combos?|paquetes?)\b/g },
  { tipo: 'postre', re: /\b(?:postres?|cheesecakes?|chesscakes?)\b/g },
];
const MAIN_TYPES = ['burger', 'hotdog', 'combo', 'boneles'];
// Postres: "¿tienen postres?", "un pay de queso", "algo dulce" (no "BBQ dulce": esa es salsa)
const DESSERT_RE = /\b(?:postre(?:s|cito|citos)?|pastel(?:es|ito|itos)?|pays?|pai(?:es)? de|ch(?:ee?|i)s+e?\s?[ck](?:ei|a|e)?[ck]\w*|brownies?|brownis|flan(?:es)?|helados?|gelatinas?|galletas?|churros?|crepas?|cupcakes?|algo (?:de |para lo )?dulce)\b/;
// Lo que va antes de la palabra cuando NO lo quiere: "sin postre", "ni postre", "no quiero postre"
// ("¿no tienen postres?" sí es pregunta)
const DESSERT_NEG_RE = /(?:\b(?:sin|ni|nada de)|\bno(?! (?:tienen|tiene|tendran|hay|habra|venden|manejan|hacen|preparan|traen)\b)(?:\s+\w+){0,2})\s*$/;
const NO_DESSERTS = 'Por ahora no tenemos postres 😔';
// Palabras de una dirección (para no confundir "y una coca" con la dirección)
const ADDRESS_WORD_RE = /\b(?:calle|av|avenida|col|colonia|fracc\w*|privada|priv|cerrada|andador|callejon|manzana|mz|lote|lt|numero|num|entre|esquina|esq|frente|casa|depto|departamento|edificio|interior|int|cp|referencia|porton|barrio|ejido|carretera|km|blvd|boulevard|bulevar|infonavit|unidad|sector|zona|centro|local|tienda|iglesia|escuela|parque)\b|#/;
const EDIT_HINT_RE = /\b(?:quita\w*|quite\w*|cambia\w*|cambie\w*|sustitu\w+|ree?mplaz\w+|intercambi\w+|agrega\w*|anade\w*|falt[ao]\w*|mejor|cancela\w*|ya\s+no)\b/;
// ── Paso de la dirección: mensajes que NO son la dirección ───────────────────
// Lugares y palabras de una dirección (más amplio que ADDRESS_WORD_RE; solo para saber si el
// mensaje trae una dirección aunque venga con una pregunta: "¿cuánto es de envío a calle Morelos 12?")
const ADDR_PLACE_RE = new RegExp(`${ADDRESS_WORD_RE.source}|\\b(?:cuadras?|oxxo|primaria|secundaria|kinder|prepa|hospital|clinica|imss|gasolinera|farmacia|mercado|plaza|torre|condominio|residencial|villas?|lomas|atras|enfrente|junto|pasando|contraesquina|taller|taqueria|abarrotes|bodega|estadio|cancha|puente|glorieta|semaforo|caseta|rancho|rancheria|congregacion|ampliacion|seccion|circuito|retorno|prolongacion|calzada|paseo|libramiento|malecon|playa)\\b`, 'g');
// "la misma", "a la de siempre", "es para la misma dirección de siempre"
const SAME_PREFIX_RE = /^(misma|la misma|igual|la de siempre|misma direccion)\b/;
const SAME_ADDRESS_RE = /^(?:(?:es|seria|si|a|en|para|que sea)[ ,]+)*(?:(?:la|el|al|lo)\s+)?(?:(?:de|donde)\s+siempre|mism[ao]s?|igual|de la (?:otra|ultima) vez|de la vez pasada|de (?:ayer|antes)|anterior)(?:\s+(?:direccion|direcion|ubicacion|domicilio|lugar|casa|de siempre|que siempre|(?:de|que) la otra vez|(?:de|que) la vez pasada|(?:de|que) antes|por favor|porfa|porfavor))*[\s.,]*$/;
// "¿dónde están?", "¿me pasa su dirección?": pregunta por el local (solo hay servicio a domicilio)
const ADDR_PICKUP_Q_RE = /\bdonde (?:estan|quedan|se ubican|se encuentran|los encuentro)(?: ubicad[oa]s| localizad[oa]s| ustedes)?\s*$|\b(?:donde (?:es|esta|queda|tienen)|cual es|me (?:das?|pasas?|mandas?|compartes?|puede[ns]? (?:dar|pasar|mandar|compartir))) (?:su|tu|la|el) (?:direccion|direcion|ubicacion|local|negocio|tienda|sucursal)\b|\b(?:tienen|hay) (?:local|sucursal)\b/;
// "paso por él", "es para recoger", "para llevar"
const ADDR_PICKUP_RE = /\b(?:paso|pasamos|pasare|pasar|voy|vamos|ir)(?: yo)? (?:por (?:el|ella|ellos|ellas)(?:\s*$|[,.])|por (?:el |mi |la |las |los )?(?:pedido|orden|comida|hamburguesas?|todo)\b|a (?:recoger|traer)\b)|\b(?:recoger(?:lo|la|los|las)?|recojo|recogemos)\b|\bpara llevar\b|\bsucursal\b|\bcomer ahi\b/;
// "ahorita se la mando", "espere", "deje le pregunto", "te mando la ubicación"
const ADDR_WAIT_RE = /\b(?:ahorita|orita|al rato|mas tarde|en un (?:momento|momentito|rato|ratito|minuto)|un (?:momento|momentito|minuto|segundo)|esper(?:e|a|eme|ame|enme|en)|aguant(?:e|a|eme|ame)|permit[ae]me|dej[ae](?:me)?(?: (?:le|te|lo|la))? (?:veo|checo|pregunto|reviso|busco|llego|consigo|confirmo)|voy a (?:preguntar|checar|ver|revisar|buscar|confirmar))\b/;
const ADDR_PROMISE_RE = /\b(?:(?:le|te|les|se (?:la|lo)) (?:mando|envio|paso|comparto)|voy a (?:mandar|enviar|pasar|compartir))\b/;
// "¿cómo mando la ubicación?", "no sé mi dirección"
const ADDR_HOW_RE = /\bcomo (?:(?:le|te|se|la|lo) )*(?:mando|envio|comparto|hago|paso)\b|\bno (?:me )?se (?:como|mandar|enviar|compartir|(?:bien )?(?:mi|la) (?:direccion|direcion|calle|ubicacion))\b|\bno (?:puedo|me deja|se puede) (?:mandar|enviar|compartir)\b/;
// Solo cortesías o "mi ubicación": "ok gracias 👍", "sale pues", "buenas noches", "es a domicilio por favor"
const ADDR_COURTESY_RE = /\b(?:ok(?:ey|i|is)?|va|vale|sale|si+|sip|simon|claro|esta bien|de acuerdo|perfecto|excelente|(?:muchas |mil )?gracias|listo|enterad[oa]|entendido|bueno|bien|ya|hola|buen(?:as|os)?(?: (?:dias|tardes|noches))?|por favor|porfa|porfavor|no|nada mas|eso es todo|es todo|seria todo|solo eso|asi esta bien|pues|entonces|oiga|joven|amig[oa]|senor(?:a|ita)?|jefe|ja(?:ja)+|je(?:je)+|(?:es |seria |para |servicio )?a domicilio|(?:es )?(?:mi |la |su )?(?:ubicacion|direccion|direcion|domicilio)|(?:es )?(?:a |en |para )?(?:mi|la) casa|(?:es )?(?:a |en )?es[ae](?: mer[ao])?|(?:ahi|aqui|alla)(?: mero| es)?)\b/g;
// "ya se la mandé", "arriba está", "es la que le mandé": dice que ya la dio y no llegó
const ADDR_SENT_RE = /\bya (?:(?:se|te) (?:la|lo) |la |lo |le |te |les )?(?:mande|envie|pase|comparti|di|puse|escribi)\b|\b(?:arriba|ahi) (?:esta|se la mande|la mande|la puse)\b|\bes la que (?:le|te|les) (?:mande|envie|pase|di)\b/;
// "¿aceptan tarjeta?", "es en efectivo", "me pasas tu cuenta", "traigo un billete de 500"
const ADDR_PAY_RE = /\b(?:tarjeta|targeta|transferencia|trasferencia|tranferencia|transferir|transfiero|clabe|billete)\b|(?<!sufragio )\b(?:efectivo|efetivo)\b|\bpag(?:o|ar|are|amos) (?:con|en|por|al)\b|\b(?:puedo|se puede|puede|podria|voy a|para) pagar\b|\b(?:su|tu|una|la|numero de) cuenta\b|\b(?:te|le|les) deposito\b|\bdepositar\b|\b(?:traigo|tengo|tienes?|traes?|traen|tienen|llevan?)\b.{0,14}\b(?:feria|cambio|sencillo|suelto)\b|\bcambio de \d/;
// "¿cuánto es de envío?", "¿tiene costo la entrega?"
const ADDR_FEE_RE = /\b(?:envio|enbio|embio|flete)\b|\b(?:cobran?|cuesta|costo|precio|vale|sale)\b.{0,20}\b(?:llevar\w*|traer\w*|entrega|domicilio|mandar\w*)\b/;
// "¿cuánto tarda?", "¿en cuánto tiempo llega?"
const ADDR_TIME_RE = /\b(?:cuanto (?:tiempo|(?:se )?tarda\w*|(?:se )?demora\w*)|en cuanto (?:tiempo )?(?:llega\w*|esta\w*|sale\w*|queda\w*)|tarda\w* (?:mucho|poco)|que tanto (?:se )?tarda\w*|a que hora (?:llega\w*|estaria|esta)|como en cuanto|cuanto (?:le |les )?falta|falta mucho)\b/;
// "¿cuánto sería?", "¿cuánto es en total?"
const ADDR_TOTAL_RE = /\bcuanto (?:(?:le|les|te|me) )?(?:es|seria|sera|va a ser|sale|saldria|debo|voy a pagar|pagaria|pago|queda)\b|\b(?:cual|que) (?:es|seria) (?:el|mi) total\b|\b(?:el|en) total\b/;
// "no entiendo", "¿cuál dirección?", "¿cómo?": no supo qué se le pide
const ADDR_CONFUSED_RE = /^(?:como|que|cual|mande|perdon|eh|otra vez|de nuevo)$|\b(?:cual|que|de que) (?:direccion|direcion|ubicacion)\b|\bno (?:le |te |lo )?(?:entiendo|entendi|comprendo)\b|\ba que se refiere\b/;
// "¿llegan a Las Choapas?", "¿sí entregan hasta Cosolea?"
const ADDR_COVER_RE = /^(?:(?:hola|oiga|oye|disculpe|perdon|una pregunta|pregunta|y|si|no se si|sabe si)[ ,]+)*(?:llegan|entregan|reparten|llevan|mandan|envian|cubren|tienen (?:servicio|reparto|entrega)|hay (?:servicio|reparto|entrega)|hacen (?:envios|entregas))\b/;
const ADDR_SCHEDULE_RE = /\b(?:horario|a que hora|hasta que hora|abren|cierran)\b/;
// Otra pregunta cualquiera ("¿tienen promociones?", "¿quién me lo trae?")
const ADDR_QUESTION_RE = /^(?:(?:hola|oiga|oye|disculpe|perdon|una pregunta|pregunta|y)[ ,]+)*(?:que|cual(?:es)?|cuando|cuant[oa]s?|quien|tienen|tienes?|hay|puedo|puede[ns]?|podria[ns]?|aceptan|manejan|hacen|venden|traen|incluye[ns]?|me (?:puede[ns]?|podria[ns]?|pasa[ns]?|da[ns]?|regala[ns]?)|se puede)\b/;
// "mi dirección es…", "vivo en…", "mándelo a…"
const ADDR_LEAD_RE = /\b(?:mi (?:direccion|direcion|domicilio|casa) es|la direccion es|vivo en|estoy en|es en la|es para la|seria (?:a|en|para) la|(?:mand|envi|llev)[ae]\w* a)\b/;
// Lo que cierra el pedido antes de dar la dirección: "no", "es todo", "sería todo, gracias"
const CLOSING_LEAD_RE = /^\s*(?:(?:no+|nop|nel|nada(?:\s+m[aá]s)?|es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|as[ií]\s+est[aá]\s+bien|listo|ya(?:\s+es\s+todo)?|s[oó]lo\s+eso|(?:muchas\s+)?gracias|por\s+favor|porfa)(?![a-záéíóúñ])[\s,.;:!-]*)+/i;
const ASK_ADDRESS_AGAIN = '¿Me comparte su ubicación 📍 o me escribe la dirección completa (calle, número y colonia)? 🙏';
// "no, a la misma" / "ok la misma" / "ya la tienen, es la misma": lo que va antes de decir que es la misma dirección
const SAME_LEAD_RE = /^(?:(?:no+|ok(?:ey)?|va|vale|sale|claro(?: que si)?|pues|si+|sip|simon|ya|por favor|porfa|porfavor|gracias|listo|bueno|mire?|oiga|oye|joven|amig[oa]|ya (?:la|lo) (?:tienen?|saben?|conocen?)|(?:a|en|para) (?:mi|la) casa|a domicilio)[\s,.]+)+/;
// "ahí mismo donde la otra vez", "al mismo lugar que ayer": habla de la dirección de antes
const SAME_HINT_RE = /\b(?:mism[ao]s?|(?:de|donde|como) siempre|(?:la|el) de siempre|(?:la|de la|que la) otra vez|(?:del|el) otro dia|la vez pasada|igual que (?:la|el|ayer|antes|siempre))\b/;
// "no es la misma", "la misma no", "ya no vivo ahí": la dirección de antes ya no vale
const NOT_SAME_RE = /\b(?:no (?:es|seria|sera|va a ser)|ya no|mism[ao]s? no|otr[ao]s?(?! (?:vez|dia))|diferente|distint[ao]|me (?:cambie|mude)|nos (?:cambiamos|mudamos))\b/;
// "es otra dirección", "no, es otra", "ya no vivo ahí": va a otra dirección pero no dice cuál
const ADDR_OTHER_RE = /^(?:no[ ,]+)?(?:(?:es|seria|sera|ahora es)[ ,]+)?(?:(?:a|en|para) )?(?:la |el |un |una )?otr[ao](?: (?:direccion|direcion|ubicacion|domicilio|lugar|lado|parte|casa))?[\s.,]*$|\botr[ao] (?:direccion|direcion|ubicacion|domicilio)\b|\bno es (?:la|el|en la|en el|a la|al) mism[ao]\b|\bmism[ao]s? no\b|\bya no (?:vivo|estoy|es|seria) (?:ahi|alli|alla|aqui|(?:en |a )?(?:la|el) mism[ao])\b|\b(?:me (?:cambie|mude)|nos (?:cambiamos|mudamos)|me equivoque)\b|\b(?:ahi|alla|esa|ese) (?:ya )?no(?: es)?(?=\s*$|\s*[,.!])|\bno (?:es )?(?:ahi|alla|esa|ese)(?=\s*$|\s*[,.!])/;
// Dirección de una ubicación sin nombre (WhatsApp solo manda las coordenadas)
const PIN_ADDRESS = 'Ubicación enviada por WhatsApp (pin)';
// Aviso en la tarjeta del pedido (Control de envíos) mientras el cliente manda la dirección nueva
const ADDRESS_CHANGE_NOTICE = 'El cliente avisó que la dirección es otra. Antes de poner el envío, revise cuál mandó.';
// "es todo, calle 5 de mayo 123": el cierre no es parte de la dirección ("No tengo número…" sí lo es: el "no" se queda)
const ADDRESS_NOISE_LEAD_RE = /^\s*(?:(?:es\s+todo|eso\s+es\s+todo|ser[ií]a\s+todo|nada\s+m[aá]s|ya\s+es\s+todo|s[oó]lo\s+eso|(?:muchas\s+)?gracias|listo|ok(?:ey)?|s[ií]|claro)\s*[,.;:!-]+\s*)+/i;

// ── Cambios dentro de un combo ("en vez de aros, papas M": se cobra la diferencia) ──
// "del combo", "en mi combo": se habla de lo que trae el combo, no de un producto aparte
const DEL_COMBO_RE = /\b(?:del|de\s+(?:mi|el|los|mis|su)|en\s+(?:el|mi|los|su)|al|a\s+mi)\s+(?:combos?|paquetes?)\b/;
// Entre "papas M" y "en vez de aros" cabe, cuando mucho, el tamaño o el tipo ("papas gajo M en vez de…")
const SWAP_NEAR_RE = /^(?:\s+(?!(?:y|e|o|ni|pero|con|mas)\b)[a-z0-9.]+){0,2}\s*$/;
// "los aros QUE SEAN papas", "las papas POR salchipapas"
const SWAP_GAP_RE = new RegExp('^\\s*(?:(?:que\\s+)?(?:mejor\\s+)?(?:sean?|fueran?|fuesen?)|por)\\b' + edits.FILLER + '$');
// "siempre SÍ QUIERO los aros", "mejor DÉJALE los aros", "REGRESA los aros": la parte que había cambiado vuelve
const RESTORE_RE = /\b(?:si\s+si|siempre\s+si|si\s+(?:quiero|queria|ponle|ponme|pon|dej[ae]\w*|van?)|mejor\s+si|dej[ae](?:l[aeo]s?|me(?:l[oa]s?)?)?|regres[ae]\w*|devuelv\w+|vuelv\w+\s+a\s+poner\w*)\b/;
// "las papas MEJOR francesas", "los aros MEJOR papas"
const RATHER_GAP_RE = new RegExp('^[\\s,]*(?:mejor|mas\\s+bien|prefiero)\\b' + edits.FILLER + '$');
// "las papas (del combo) QUE SEAN xl"
const SIZE_AFTER_RE = /^\s*(?:[a-z0-9.]+\s+)?(?:(?:del|de\s+mi|en\s+el|en\s+mi)\s+(?:combo|paquete)\s+)?(?:que\s+)?(?:sean?|fueran?)\b/;
// "agrándame las papas"
const UPSIZE_RE = /\bagrand\w+/;
// "déjelo como viene", "sin cambios", "quita el cambio": el combo vuelve a como se vende
const COMBO_RESET_RE = /\b(?:como\s+(?:viene|vienen|venia|venian|estaba|estaban)|sin\s+(?:el\s+|los\s+|ningun\s+)?cambios?|quit\w*\s+(?:el|los|ese|esos)\s+cambios?|(?:combo|paquete)\s+(?:normal|original|tal\s+cual)|l[oa]s?\s+(?:que|de)\s+(?:trae|traia|siempre)|dej[ae]l[oa]s?\s+(?:normal|normales)|ya\s+no\s+(?:l[oa]s?\s+)?cambie[sn]?)\b/;
// Pregunta por el precio de un cambio: se contesta antes de hacerlo
const PRICE_Q_RE = /\b(?:cuanto|cuanta|precio|costo|cuesta|cuestan|costaria|costarian|sale|salen|saldria|vale|valen|diferencia)\b/;
// "¿se pueden hacer cambios en los combos?"
const COMBO_CHANGE_Q_RE = /\b(?:cambi\w+|sustitu\w+|ree?mplaz\w+|modific\w+|mejorar|intercambi\w+|en\s+(?:vez|lugar)\s+del?)\b/;
const COMBO_WORD_RE = /\b(?:combos?|paquetes?)\b/;
// Tras "¿se lo cambio?"
const CHANGE_YES_RE = /^(?:si+|sip|simon|claro|va|ok|okey|oki|dale|sale|adelante|por favor|porfa|cambi[ae]l[oa]s?|cambi[ae]mel[oa]s?|hazlo|hagalo|asi|esta bien|de acuerdo)\b/;

// ── Pedido ya terminado: el bot se calla, salvo que el cliente quiera pedir otra vez ──
// Habla del pedido que ya hizo ("faltó la coca", "¿ya viene?", "llegó frío"): lo atiende una persona
const PAST_ORDER_RE = /\b(?:falt[oa]\w*|lleg[oau]\w*|trajo|trajeron|traia\w*|venia\w*|vino|vinieron|mandaron|dieron|entreg(?:o|aron)|cobr(?:o|aron)|pedi|pedimos|ordene|ordenamos|encargue|estab\w+|estuv\w+|eran?|fue|fueron|salio|salieron|sabian?|supo|equivoc\w+|incomplet\w+|fri[ao]s?|crud[ao]s?|quemad[ao]s?|mal[ao]?|tard\w+|demor\w+|reembols\w+|devol\w+|devuelv\w+|quej\w+|reclam\w+|repartidor\w*|saber|pregunt\w+|dudas?|ya\s+(?:viene|vienen|salio|merito|mero|casi|va|van|esta|estan|llego|no)|donde\s+(?:viene|va|esta|andan?)|cuanto\s+(?:falta|tarda|tardan|tiempo|mas))\b/;
// Quiere agregar o cambiar algo del pedido que ya hizo: lo confirma una persona
const ORDER_CHANGE_RE = /\b(?:agreg\w+|anad\w+|aument\w+|olvid\w+|cambi\w+|quit\w+|cancel\w+|sustitu\w+|ree?mplaz\w+|(?:a|de|en|con|sobre)\s+(?:mi|el|ese|la)\s+(?:pedido|orden)|(?:al|del)\s+(?:pedido|orden))\b/;
// "ah, y una coca", "también unas papas": algo más para el pedido que acaba de hacer
const ADD_MORE_RE = /^(?:ah+,?\s+)?y\s|\b(?:tambien|ademas)\b/;
// Dice claramente que quiere pedir (otra vez)
const NEW_ORDER_RE = /\b(?:(?:otro|nuevo|segundo)\s+pedido|(?:otra|nueva)\s+orden|(?:hacer\w*|levantar\w*|tomar\w*|tom[ae]s?|tomen|realizar)\s+(?:un|otro|mi|el|una|otra|la)\s+(?:pedido|orden)|(?:pedir|ordenar|encargar)\s+(?:otra\s+vez|de\s+nuevo|nuevamente|algo|otra\s+cosa|mas|otr[oa]s?)|(?:quiero|quisiera|necesito|ocupo|deseo|gustaria|puedo|podria|podemos|voy\s+a|vamos\s+a|vengo\s+a|para|volver\s+a)\s+(?:pedir|ordenar|encargar)(?!\s+(?:que|una?\s+(?:disculpa|reembolso|factura|favor)|disculpas?|perdon|reembolso|factura|de\s+favor)))\b/;
// Pide el menú o pregunta si hay servicio: también quiere pedir
const MENU_ASK_RE = /\b(?:menu|carta|(?:hay|tienen|tendran|siguen\s+con)\s+servicio|(?:siguen?|estan?)\s+abiert[oa]s?|todavia\s+(?:atienden|hay\s+servicio))\b/;
// Pide algo: "quiero…", "me da…", "mándame…" (en cualquier parte del mensaje: "hola, quiero 2 premium")
const ORDER_VERB_ANY_RE = /\b(?:quiero|quisiera|ocupo|necesito|deseo|me\s+(?:das?|regalas?|mandas?|pones?|traes?|envias?|vendes?)|(?:puedes?|podrias?)\s+(?:dar|mandar|traer|enviar|poner|vender|regalar)\w*|dame|deme|mandame|mandeme|regalame|regaleme|ponme|pongame|traeme|traigame|enviame|envieme|pideme|ordeno|serian?|van\s+a\s+ser|(?:voy|vamos)\s+a\s+querer|antoj\w+)\b/;
// "2 premium y una coca": el mensaje empieza con lo que pide ("la coca?" habla del pedido anterior)
const BARE_ORDER_LEAD_RE = /^(?:\s|,|\b(?:hola+|ola|holi|buenas?|buenos?|buen|dias?|tardes?|noches?|oye|oiga|disculpe?|amig[oa]|joven|porfa|por\s+favor|una?|un[oa]s|uno|otr[oa]s?|\d{1,2}|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|orden(?:es)?(?:\s+de)?|par(?:\s+de)?)\b)*$/;
const GREETING_ONLY_RE = /^(?:\s|,|\b(?:hola+|ola|holi|buenas?|buenos?|buen|dias?|tardes?|noches?|que\s+tal|hey|oye|oiga|disculpe?|amig[oa]|joven)\b)+$/;
// Tras "si gusta hacer otro pedido…": un sí claro ("ok" o "va" pueden ser solo un enterado)
const REORDER_YES_RE = /^(?:si+|sip|simon|claro)\b/;

const fmt = n => `$${Number(n || 0).toLocaleString('es-MX', { maximumFractionDigits: 2 })}`;

/** ¿Las mismas opciones? (sin importar en qué orden se anotaron) */
function sameOptions(a, b) {
  const flat = o => JSON.stringify(Object.keys(o || {}).sort().map(k => [k, o[k]]));
  return flat(a) === flat(b);
}

function phone10FromJid(jid) {
  let d = String(jid || '').split('@')[0].replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('521')) d = d.slice(3);
  else if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d;
}

function cleanName(text) {
  let t = String(text || '').trim()
    .replace(/^(hola[,!. ]*)/i, '')
    .replace(/^(soy|me llamo|mi nombre es|habla|le escribe|te escribe)\s+/i, '')
    .replace(/[^\p{L}\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.length < 2 || t.length > 40) return null;
  if (t.split(' ').length > 5) return null;
  return t.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

/** Coordenadas que sirven ({ lat, lng } con números reales) o null. */
function validCoords(c) {
  if (!c || c.lat == null || c.lng == null) return null;
  const lat = Number(c.lat);
  const lng = Number(c.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  return { lat, lng };
}

function mxDateParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
  return `${parts.year}${parts.month}${parts.day}`;
}

class OrderBot {
  constructor(wa) {
    this.wa = wa;
    this.menu = null;
    this.botMsgIds = new Set();
    this._watchTimer = null;
    this._watching = false;
    this._config = this._loadConfig();
    this._live = null;
    this._liveAt = 0;
    this._reloadMenu();
    this._refreshLiveMenu();
    this.owner = new OwnerNotices(this); // avisos al WhatsApp del dueño (envío pendiente y ticket)
  }

  // ── Config ────────────────────────────────────────────────────────────
  _loadConfig() {
    try {
      if (fs.existsSync(BOT_CONFIG_FILE)) return { enabled: true, ...JSON.parse(fs.readFileSync(BOT_CONFIG_FILE, 'utf8')) };
    } catch (_) {}
    return { enabled: true };
  }
  isEnabled() {
    if (String(process.env.WA_ORDER_BOT || '').toLowerCase() === 'off') return false;
    return this._config.enabled !== false;
  }
  setEnabled(enabled) {
    this._config.enabled = !!enabled;
    try {
      fs.mkdirSync(path.dirname(BOT_CONFIG_FILE), { recursive: true });
      fs.writeFileSync(BOT_CONFIG_FILE, JSON.stringify(this._config, null, 2));
    } catch (e) { console.error('[WA bot] No se pudo guardar config:', e.message); }
  }
  _reloadMenu() {
    try { this.menu = parser.applyLiveMenu(parser.loadMenu(), this._live); }
    catch (e) { console.error('[WA bot] Error leyendo config/wa-bot-menu.json:', e.message); this.menu = null; }
  }
  _product(key) { return this.menu.productos.find(p => p.key === key); }

  /** Precios, descripciones y ocultos de srsburger.com (menuData + admin-settings/main). */
  async _refreshLiveMenu(force = false) {
    if (!force && Date.now() - this._liveAt < LIVE_MENU_TTL_MS) return;
    this._liveAt = Date.now();
    try {
      const live = await loadLiveMenu();
      if (live && live.size) {
        this._live = live;
        this._reloadMenu();
        console.log(`[WA bot] Menú de la web cargado (${live.size} productos)`);
      }
    } catch (e) {
      console.warn('[WA bot] No se pudo leer el menú de la web; uso precios del JSON:', e.message);
    }
  }

  _price(key, size) {
    const line = parser.priceLine(this.menu, { key, qty: 1, size: size || null, options: {} });
    return line ? line.unitPrice : 0;
  }

  _burgerCount(st) {
    return (st.cart || []).filter(c => ['burger', 'hotdog'].includes(this._product(c.key)?.tipo)).reduce((n, c) => n + c.qty, 0);
  }

  // ── Lo que Joel oculta en el Admin de la web no se ofrece ──────────────
  /**
   * Tipos de papas que hay (Gajo, Francesas). Si en la web están ocultas todas las órdenes de
   * un tipo, ese tipo se da por agotado también como complemento y en combos.
   * Con `size`, la combinación exacta de la orden suelta (ej. Gajo XL).
   */
  _papasTypes(size) {
    const op = this.menu.opciones && this.menu.opciones.papas;
    if (!op) return [];
    const loose = this._product('papas');
    const hidden = (loose && loose._ocultoPor) || {};
    const sizes = ((loose && loose.tamanos) || []).map(t => t.nombre);
    return Object.keys(op.valores || {}).filter(v => {
      if (size) return !hidden[`${v} ${size}`];
      return !(sizes.length && sizes.every(sz => hidden[`${v} ${sz}`]));
    });
  }
  _tiposTexto(tipos) {
    const list = tipos.map(v => `*${v.toLowerCase()}*`);
    return list.length > 2 ? `${list.slice(0, -1).join(', ')} o ${list[list.length - 1]}` : list.join(' o ');
  }

  /** ¿Ese producto puede llevar las papas mitad gajo y mitad francesas? (opciones.papas.mitadEn: combos y órdenes M o XL) */
  _mitadEn(p) {
    const en = (this.menu.opciones && this.menu.opciones.papas && this.menu.opciones.papas.mitadEn) || [];
    return !!p && (en.includes(p.key) || en.includes(p.tipo));
  }

  /**
   * Tipos de papas que puede llevar un renglón: los que hay y, donde se puede, también
   * "Mitad y mitad" (hacen falta los dos tipos; en la orden suelta, los dos en ese tamaño).
   */
  _papasFor(line) {
    const p = this._product(line.key);
    const tipos = this._papasTypes(p && p.key === 'papas' ? line.size : null);
    return tipos.length > 1 && this._mitadEn(p) ? [...tipos, parser.MITAD] : tipos;
  }

  /** Tamaños que se pueden pedir de un renglón (sin los ocultos en la web). */
  _sizesFor(line) {
    const p = this._product(line.key);
    let sizes = ((p && p.tamanos) || []).filter(t => !t._ocultoWeb);
    const tipo = line.options && line.options.papas;
    if (p && p.key === 'papas' && tipo && p._ocultoPor) {
      sizes = sizes.filter(t => (tipo === parser.MITAD ? this._papasTypes(t.nombre).length > 1 : !p._ocultoPor[`${tipo} ${t.nombre}`]));
    }
    return sizes;
  }

  /** "*M* $65 o *XL* $130": las órdenes de papas sueltas que hay. */
  _sueltasTexto(sep = ' o ') {
    const loose = this._product('papas');
    if (!loose || !parser.isAvailable(loose)) return '';
    return this._sizesFor({ key: 'papas', options: {} }).map(t => `*${t.nombre}* ${fmt(t.precio)}`).join(sep);
  }

  _papasRule() {
    const base = 'Las hamburguesas y hotdogs no incluyen papas 🍟';
    const tipos = this._papasTypes();
    if (!tipos.length) return `${base}\nPor ahora no tenemos papas 😔`;
    const sueltas = this._sueltasTexto(' y ');
    return `${base}\nSe les agregan papas ${this._tiposTexto(tipos)} con queso cheddar líquido por *+${fmt(this._price('papas_burger'))}* la porción.${sueltas ? `\nTambién hay órdenes de papas: ${sueltas}.` : ''}`;
  }

  /** Regla de las papas mitad y mitad (para la IA). Vacía si no se ofrece o falta un tipo. */
  _mitadRule() {
    if (this._papasTypes().length < 2 || !(this._mitadEn(this._product('papas')) || this._mitadEn({ tipo: 'combo' }))) return '';
    return 'Las órdenes de papas M o XL y las papas de los combos pueden ir mitad gajo y mitad francesas ("mitad y mitad"), al mismo precio. El complemento de hamburguesa u hot dog y las papas de los boneless van de un solo tipo.';
  }

  /** Las papas de $25 solo van con hamburguesa u hotdog, y no más de una porción por cada una. */
  _fixPapas(st) {
    const n = this._burgerCount(st);
    const lines = (st.cart || []).filter(c => c.key === 'papas_burger');
    if (!lines.length) return null;
    if (n === 0) {
      st.cart = st.cart.filter(c => c.key !== 'papas_burger');
      const sueltas = this._sueltasTexto();
      return `Las papas de ${fmt(this._price('papas_burger'))} son complemento de hamburguesa u hotdog 🍟${sueltas ? ` Sueltas tenemos ${sueltas}.` : ''}`;
    }
    let total = lines.reduce((a, c) => a + c.qty, 0);
    for (let i = lines.length - 1; i >= 0 && total > n; i--) {
      const cut = Math.min(lines[i].qty, total - n);
      lines[i].qty -= cut;
      total -= cut;
    }
    st.cart = st.cart.filter(c => c.key !== 'papas_burger' || c.qty > 0);
    return null;
  }

  /** Quita del pedido lo que está oculto en la web (producto, tamaño o tipo de papas) y avisa. */
  _filterAvailable(lines) {
    const ok = [];
    const off = [];
    const notes = [];
    const tipos = this._papasTypes();
    for (const l of lines) {
      const p = this._product(l.key);
      if (!parser.isAvailable(p)) { off.push(p.nombre); continue; }
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      if ((p.opciones || []).includes('papas')) {
        if (!tipos.length) {
          if (esPapas) { off.push('papas'); continue; }
          // Combo o boneless: se anota, pero sin preguntar el tipo de papas
          l.missing = l.missing.filter(x => x !== 'papas');
          delete l.options.papas;
        } else if (l.options.papas === parser.MITAD && !this._mitadEn(p)) {
          // Complemento de $25 y papas de los boneless: van de un solo tipo
          notes.push(MITAD_SOLO);
          delete l.options.papas;
          l.wantedPapas = parser.MITAD; // si luego pide una orden M o XL, se le ponen así
          if (!l.missing.includes('papas')) l.missing.push('papas');
        } else if (l.options.papas && l.options.papas !== parser.SIN_PAPAS && !this._papasFor({ key: l.key }).includes(l.options.papas)) {
          const pedidas = `papas ${l.options.papas.toLowerCase()}`;
          if (esPapas) { off.push(`${pedidas} (sí hay ${this._tiposTexto(tipos)})`); continue; }
          notes.push(`Por ahora no tenemos ${pedidas} 😔`);
          delete l.options.papas;
          if (!l.missing.includes('papas')) l.missing.push('papas');
        }
      }
      if (l.size) {
        const sizes = this._sizesFor(l);
        if (!sizes.some(t => t.nombre === l.size)) {
          const nombre = p.key === 'papas' ? this._lineName(l) : `${p.nombre} ${l.size}`;
          off.push(sizes.length ? `${nombre} (sí hay ${sizes.map(t => `*${t.nombre}*`).join(' o ')})` : nombre);
          continue;
        }
        // No dijo tamaño y el de siempre está oculto: no se le anota otro por nuestra cuenta
        // (cuesta distinto); se le pregunta.
        if (l.sizeDefault && l.size !== p.tamanos[0].nombre) {
          l.size = null;
          if (!l.missing.includes('size')) l.missing.unshift('size');
        }
      }
      ok.push(l);
    }
    if (off.length) notes.unshift(`Por ahora no tenemos ${[...new Set(off)].join(', ')} 😔`);
    return { ok, note: notes.length ? [...new Set(notes)].join('\n') : null };
  }

  /** Cuando solo queda una opción posible no se pregunta: se anota y se avisa. */
  _autoFill(st) {
    const notes = [];
    const tipos = this._papasTypes();
    for (const l of st.cart || []) {
      const p = this._product(l.key);
      if (!p) continue;
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      // Combo o boneless con un solo tipo de papas disponible
      if (l.missing.includes('papas') && tipos.length === 1 && !esPapas) {
        l.options.papas = tipos[0];
        l.missing = l.missing.filter(x => x !== 'papas');
        notes.push(`Por ahora solo tenemos papas ${tipos[0].toLowerCase()} 🍟`);
      }
      // Solo queda el tamaño de siempre (el primero): se anota sin preguntar. Si el que queda es
      // otro, se pregunta con su precio. Las papas con hamburguesa se preguntan: complemento u orden.
      if (l.missing.includes('size') && !(p.key === 'papas' && this._burgerCount(st) > 0 && !l.aparte)) {
        const sizes = this._sizesFor(l);
        if (sizes.length === 1 && sizes[0].nombre === p.tamanos[0].nombre) { l.size = sizes[0].nombre; l.missing = l.missing.filter(x => x !== 'size'); }
      }
    }
    return notes.length ? [...new Set(notes)].join('\n') : null;
  }

  _productInfo(key) {
    const p = this._product(key);
    if (!p) return '';
    let price = '';
    if (p.tamanos && p.tamanos.length) {
      price = p.tamanos.filter(t => !t._ocultoWeb).map(t => `${t.nombre} ${fmt(t.precio)}`).join(' · ');
    } else {
      price = fmt(p.precio);
    }
    const desc = p.descripcion || p.detalle || '';
    let txt = `*${p.nombre}* — ${price}${desc ? '\n' + desc : ''}`;
    const tiposPapas = this._papasTypes();
    if (['burger', 'hotdog'].includes(p.tipo) && tiposPapas.length) txt += `\n🍟 No incluye papas: puede agregarle ${tiposPapas.map(v => v.toLowerCase()).join(' o ')} con cheddar por +${fmt(this._price('papas_burger'))}.`;
    if (!parser.isAvailable(p)) txt = `Por ahora no tenemos *${p.nombre}* 😔`;
    return txt;
  }

  // ── Postres ────────────────────────────────────────────────────────────
  /** ¿Hay algún postre a la venta? En el Admin se pueden ocultar todos. */
  _dessertsAvailable() {
    return (this.menu.productos || []).some(p => p.tipo === 'postre' && parser.isAvailable(p));
  }

  /**
   * "¿Tienen postres?", "un pay de queso", "algo dulce" cuando no hay ningún postre a la venta.
   * Devuelve null si no habla de postres, si sí hay, si dice que no quiere ("sin postre") o si
   * nombró uno del menú (ese se avisa como cualquier producto oculto: "Por ahora no tenemos…").
   * `only`: en el mismo mensaje no pide ni cambia nada más.
   */
  _noDessert(st, text, t) {
    const n = parser.normalize(text);
    const src = DESSERT_RE.test(t) ? t : n;
    const m = DESSERT_RE.exec(src);
    if (!m || this._dessertsAvailable()) return null;
    if (!/\?/.test(String(text || '')) && DESSERT_NEG_RE.test(src.slice(0, m.index))) return null;
    const lines = parser.parseOrderText(this.menu, text);
    if (lines.some(l => this._product(l.key)?.tipo === 'postre')) return null;
    return { only: !lines.length && !this._looksLikeOrderEdit(st, text, t) };
  }

  /** Dice que no hay postres y repite lo que se le estaba preguntando. */
  async _answerNoDessert(chat, st) {
    switch (st.state) {
      case 'idle': return this._start(chat, st, '', NO_DESSERTS);
      case 'ask_name': return this._say(chat, `${NO_DESSERTS}\n¿Me regala su nombre, por favor? 😊`);
      case 'ask_option': {
        const line = (st.cart || [])[st.asking?.idx];
        if (line) return this._say(chat, `${NO_DESSERTS}\n${this._questionFor(line, st.asking.what, st)}`);
        break;
      }
      case 'ask_address': return this._say(chat, `${NO_DESSERTS} ¿Me comparte su ubicación 📍 o su dirección?`);
      default: break;
    }
    return this._say(chat, (st.cart || []).length ? `${NO_DESSERTS} ¿Algo más, o es todo?` : `${NO_DESSERTS} ¿Qué otra cosa se le antoja? 😋`);
  }

  /** Preguntas: "¿qué trae la premium?", "¿traen papas?", "¿cuánto cuesta el combo duo?" */
  // ── "Una hamburguesa" sin decir cuál ───────────────────────────────────
  /** Lista de hamburguesas disponibles con precio, para preguntar de cuál. */
  _burgerListQuestion() {
    const rows = this.menu.productos
      .filter(p => p.tipo === 'burger' && parser.isAvailable(p))
      .map(p => `• *${p.nombre.replace(/^Hamburguesa\s+/i, '')}* ${fmt(p.precio)}`);
    return `Con gusto 🍔 ¿De cuál?\n${rows.join('\n')}`;
  }

  /** ¿Pidió "hamburguesa(s)" en general, sin que se reconociera ninguna del menú? Guarda la cantidad. */
  _isGenericBurger(st, t, lines) {
    if (!GENERIC_BURGER_RE.test(t)) return false;
    if (lines.some(l => this._product(l.key)?.tipo === 'burger')) return false;
    // "las papas son para la hamburguesa": habla de la que ya pidió, no pide otra
    if (this._burgerCount(st) > 0 && new RegExp('\\bpara (la|las|mi|mis|su|sus|el|los) ' + GENERIC_BURGER_RE.source.replace(/^\\b/, '')).test(t)) return false;
    const qm = new RegExp(HAS_QTY_RE.source + '\\s+(?:de\\s+)?(?:las\\s+|los\\s+)?' + GENERIC_BURGER_RE.source.replace(/^\\b/, '')).exec(t);
    const qty = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1;
    st.genericQty = qty > 1 ? qty : null;
    return true;
  }

  /** "2 hamburguesas" → "premium": la cantidad dicha antes aplica a la que eligió. */
  _applyGenericQty(st, t, lines) {
    if (!lines.length) return;
    const qty = st.genericQty;
    st.genericQty = null;
    if (!qty || lines.length !== 1 || HAS_QTY_RE.test(t)) return;
    if (this._product(lines[0].key)?.tipo === 'burger') lines[0].qty = qty;
  }

  /**
   * Tras preguntar "¿de cuál hamburguesa?", acepta el nombre corto ("bbq", "la guacamole").
   * Devuelve renglones solo si el texto apunta a UNA hamburguesa.
   */
  _pickBurgerByWord(t) {
    const words = new Set(t.split(/\s+/).filter(w => w.length >= 3));
    const hits = this.menu.productos.filter(p => p.tipo === 'burger' && parser.isAvailable(p)
      && parser.normalize(p.nombre).split(/\s+/).some(w => w.length >= 3 && !/^(hamburguesa|burger)$/.test(w) && words.has(w)));
    if (hits.length !== 1) return [];
    const qm = HAS_QTY_RE.exec(t);
    return [{ key: hits[0].key, qty: qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1, size: null, options: {}, missing: [] }];
  }

  // ── Correcciones del pedido: quitar, cambiar, cantidades e indicaciones ──
  /** Renglones del pedido a los que se refiere una mención ("la coca de 3 litros", "las papas"). */
  _cartMatches(st, l) {
    const keys = l.key === 'papas' ? ['papas', 'papas_burger'] : [l.key]; // "las papas" son las que tenga anotadas
    let cand = (st.cart || []).filter(c => keys.includes(c.key));
    // Si dijo tamaño u opción, solo los renglones que coinciden (cuando alguno coincide)
    const sizeSaid = l.size && !l.sizeDefault;
    const exact = cand.filter(c => (!sizeSaid || c.size === l.size)
      && Object.entries(l.options || {}).every(([k, v]) => c.options[k] === v));
    if (exact.length) cand = exact;
    return cand;
  }

  /** Nombre de un renglón para avisos: "Combo Triple Dog", "Coca-Cola 600 ml". */
  _lineName(c) {
    const pl = parser.priceLine(this.menu, c);
    return pl ? pl.name : (this._product(c.key)?.nombre || '');
  }
  _join(names) {
    const list = [...new Set(names.filter(Boolean))];
    return list.length > 1 ? `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}` : (list[0] || '');
  }

  /** Lo que el cliente dijo que no quiere: no se le vuelve a ofrecer en este pedido. */
  _decline(st, keys) {
    st.declined = [...new Set([...(st.declined || []), ...keys])];
    if (keys.some(k => k === 'papas' || k === 'papas_burger')) st.papasOffered = true;
  }

  // ── Cambios dentro de un combo: "en vez de aros, papas M" (se cobra la diferencia) ──
  /** El producto del renglón, si es un combo con sus partes definidas (`componentes`). */
  _comboProduct(line) {
    const p = line && this._product(line.key);
    return (p && p.tipo === 'combo' && Array.isArray(p.componentes) && p.componentes.length) ? p : null;
  }

  /**
   * Lee los cambios que el cliente pide dentro de un combo:
   *   "en vez de aros, papas M" · "papas en vez de aros" · "cambia las papas por salchipapas"
   *   "los aros que sean papas" · "con las papas XL" · "sin aros" · "déjelo como viene"
   * Solo se cambian guarniciones por guarniciones; la diferencia de precio la calcula el parser.
   * Los combos nuevos quedan con `cambios` y `cambioNota`; los que ya estaban anotados van en
   * plan.comboChanges. Devuelve las menciones ya atendidas (no son productos aparte).
   */
  _readComboChanges(st, roles, t, pending, plan) {
    const used = new Set();
    const refs = new Map();
    const prods = roles.filter(r => !r.generic);
    const cartCombos = (st.cart || []).filter(c => this._comboProduct(c));
    const named = prods.filter(r => r.role === 'add' && this._comboProduct(r.line));
    if (!named.length && !cartCombos.length) return { used, refs };

    const fam = k => (k === 'papas_burger' ? 'papas' : k);
    const tipoOf = k => (this._product(fam(k)) || {}).tipo;
    const isSide = r => !!r && tipoOf(r.line.key) === 'complemento';
    const sizeSaid = l => (l.size && !l.sizeDefault ? l.size : null);
    const delCombo = DEL_COMBO_RE.test(t);
    const upsize = UPSIZE_RE.test(t);
    const pendingCombo = pending && this._comboProduct(pending) ? pending : null;

    // ¿A qué renglón se refiere cada combo nombrado? Al que ya tiene anotado, o a uno nuevo
    const targetOf = new Map();
    const newLines = new Set();
    const firstNew = new Map();
    for (const cm of named) {
      const same = (st.cart || []).filter(c => c.key === cm.line.key);
      const mine = pendingCombo && same.includes(pendingCombo) ? pendingCombo : same[same.length - 1];
      const existing = !!mine && !cm.plus && (!cm.line.qtyExplicit || cm.line.qty === mine.qty);
      const first = firstNew.get(cm.line.key);
      if (!existing && first && (cm.refLike || cm.definite) && !cm.plus && !cm.line.qtyExplicit) {
        // "combo amigos y combo duo, en el duo cambia…": habla del que acaba de pedir, no de otro
        targetOf.set(cm, first);
        used.add(cm);
        for (const [k, v] of Object.entries(cm.line.options || {})) {
          if (first.options[k]) continue;
          first.options[k] = v;
          first.missing = first.missing.filter(x => x !== k);
        }
        continue;
      }
      targetOf.set(cm, existing ? mine : cm.line);
      if (!existing) { newLines.add(cm.line); if (!first) firstNew.set(cm.line.key, cm.line); }
    }
    // El texto sin los combos nombrados ni "del combo": "las papas DEL COMBO DUO por salchipapas" se lee de corrido
    let tm = t;
    const mask = (a, b) => { tm = tm.slice(0, a) + ' '.repeat(Math.max(0, b - a)) + tm.slice(b); };
    for (const cm of named) {
      const pre = /\b(?:del|al|de|en|a|para)\s+(?:(?:el|mi|mis|los|su)\s+)?$/.exec(t.slice(0, cm.pos));
      mask(pre ? pre.index : cm.pos, cm.end);
    }
    tm = tm.replace(new RegExp(DEL_COMBO_RE.source, 'g'), m => ' '.repeat(m.length));
    const seq = prods.filter(r => !named.includes(r));
    // Parte cambiada o quitada que el cliente pide de vuelta: "siempre sí quiero los aros"
    const restorable = (X) => {
      const key = fam(X.line.key);
      if (X.plus || X.line.qtyExplicit) return null;
      for (const line of linesFor(X, false)) {
        const part = partsOf(line).find(x => x.changed && x.orig.key === key && (!x.now || x.now.key !== key));
        if (part) return { line, part };
      }
      return null;
    };

    // Copias de trabajo: los cambios se suman ahí y al final se dejan en el renglón nuevo o en el plan
    const work = new Map();
    const scratch = (line) => {
      if (!work.has(line)) {
        work.set(line, {
          key: line.key, slots: [], tipo: null, sinPapas: false, notices: [], ask: null,
          cambios: (line.cambios || []).map(c => ({ slot: c.slot, a: c.a ? { ...c.a } : null })),
        });
      }
      return work.get(line);
    };
    const put = (w, slot, a) => {
      const orig = this._product(w.key).componentes[slot];
      w.cambios = w.cambios.filter(c => c.slot !== slot);
      const same = a && a.key === orig.key && (a.size || null) === (orig.size || null); // igual que como viene: no es cambio
      if (!same) w.cambios.push({ slot, a: a ? { key: a.key, size: a.size || null } : null });
      w.cambios.sort((x, y) => x.slot - y.slot);
      if (!w.slots.includes(slot)) w.slots.push(slot);
    };
    const partsOf = line => parser.comboParts(this.menu, scratch(line));
    const touched = w => !!w && (w.slots.length > 0 || w.sinPapas || w.notices.length > 0 || w.ask != null);

    // Combos a los que puede referirse una mención: el nombrado en el mensaje, el de la pregunta
    // pendiente y, si la frase es clara, el último del pedido
    const linesFor = (X, strongOnly) => {
      const before = named.filter(cm => cm.pos < X.pos).reverse();
      const order = [...before, ...named.filter(cm => !before.includes(cm))].map(cm => targetOf.get(cm));
      // Tiene ese producto anotado aparte y no nombró el combo: habla de su producto
      if (!order.length && !delCombo && this._cartMatches(st, X.line).length) return [];
      if (pendingCombo) order.push(pendingCombo);
      if (!strongOnly || delCombo) order.push(...[...cartCombos].reverse());
      return [...new Set(order)];
    };
    const findPart = (X, strongOnly) => {
      const key = fam(X.line.key);
      const said = sizeSaid(X.line);
      for (const line of linesFor(X, strongOnly)) {
        const cands = partsOf(line).filter(x => x.now && x.now.key === key);
        if (!cands.length) continue;
        // Primero la parte del tamaño dicho y, entre iguales, la que sigue como viene
        const rank = x => (said && x.now.size !== said ? 2 : 0) + (x.changed ? 1 : 0);
        cands.sort((a, b) => rank(a) - rank(b));
        return { line, part: cands[0] };
      }
      return null;
    };
    const replacement = (Y, part) => this._comboReplacement(Y.line, part);

    // "combo amigos con papas XL": el tamaño dicho junto a las papas del combo
    for (const cm of named) {
      const size = cm.line.papasSize;
      const loose = this._product('papas');
      if (!size || !loose) continue;
      const line = targetOf.get(cm);
      const cands = partsOf(line).filter(x => x.now && x.now.key === 'papas' && x.now.size !== size)
        .sort((a, b) => (a.changed ? 1 : 0) - (b.changed ? 1 : 0));
      if (!cands.length) continue;
      const w = scratch(line);
      if (!parser.sizeAvailable(loose, size) || !this._papasTypes(size).length) { w.notices.push(`Por ahora no tenemos papas ${size} 😔`); continue; }
      put(w, cands[0].slot, { key: 'papas', size });
    }

    // Parejas "esto por aquello" entre las guarniciones mencionadas
    const claimed = new Set();
    const pairs = [];
    const claim = (X, Y, kind) => { pairs.push({ X, Y, kind }); claimed.add(X); if (Y) claimed.add(Y); };
    const free = r => !!r && !claimed.has(r) && isSide(r);
    const canBeNew = r => free(r) && (r.role === 'add' || r.role === 'set');
    for (let i = 0; i < seq.length; i++) {
      const X = seq[i];
      if (!free(X)) {
        // "combo familiar sin coca": la bebida del combo se puede quitar (no cambiar por otra cosa)
        if (!claimed.has(X) && X.role === 'remove' && X.via !== 'instead' && X.via !== 'swapVerb' && tipoOf(X.line.key) === 'bebida') claim(X, null, 'drop');
        continue;
      }
      const next = seq[i + 1];
      const gapNext = next ? tm.slice(X.end, next.pos) : '';
      const lead = tm.slice(seq[i - 1] ? seq[i - 1].end : 0, X.pos);
      // "no le quites los aros", "siempre sí quiero los aros", "mejor déjale los aros": la parte vuelve a como viene
      if ((X.role === 'keep' || ((X.role === 'add' || X.role === 'set') && RESTORE_RE.test(lead))) && restorable(X)) { claim(X, null, 'restore'); continue; }
      if (X.role === 'keep') continue;
      // Lo que pide a cambio y no es guarnición ("cambia los aros por una coca")
      const notSide = r => (!!r && !r.generic && !claimed.has(r) && !isSide(r) && (r.role === 'add' || r.role === 'set') ? r : null);
      if (X.role === 'remove' && X.via === 'instead') {
        const prev = seq[i - 1];
        const before = notSide(prev) && X.viaStart != null && SWAP_NEAR_RE.test(tm.slice(prev.end, X.viaStart)) ? prev : null;
        if (canBeNew(next)) claim(X, next, 'swap');                                   // "en vez de aros, papas M"
        else claim(X, notSide(next) || before, 'ask');                                // "en vez de aros…" y no dijo qué
      } else if (X.role === 'remove' && X.via === 'swapVerb') {
        if (canBeNew(next) && edits.SWAP_TO_RE.test(gapNext)) claim(X, next, 'swap'); // "cambia los aros por papas"
        else if (sizeSaid(X.line) || upsize) claim(X, X, 'size');                     // "cambia las papas a XL"
        else claim(X, edits.SWAP_TO_RE.test(gapNext) ? notSide(next) : null, 'ask');  // "¿me cambia los aros?" y no dijo por cuál
      } else if (X.role === 'remove') {
        if (canBeNew(next) && next.viaRather) claim(X, next, 'weak');                 // "sin aros, mejor papas"
        else claim(X, null, 'drop');                                                  // "sin aros"
      } else if (X.role === 'add' || X.role === 'set') {
        const nextOut = free(next) && next.role === 'remove' && next.via === 'instead' && next.viaStart != null
          && SWAP_NEAR_RE.test(tm.slice(X.end, next.viaStart));
        if (nextOut) claim(next, X, 'swap');                                          // "papas M en vez de aros"
        else if (canBeNew(next) && X.role === 'add' && (next.anaphora || SWAP_GAP_RE.test(gapNext) || (X.definite && RATHER_GAP_RE.test(gapNext)))) claim(X, next, 'swap'); // "las papas cámbialas por salchipapas", "los aros que sean papas"
        else if (sizeSaid(X.line) || upsize) claim(X, X, 'size');                     // "las papas XL"
      }
    }

    for (const { X, Y, kind } of pairs) {
      if (kind === 'restore') {
        const back = restorable(X);
        if (!back) continue;
        used.add(X);
        put(scratch(back.line), back.part.slot, { ...this._product(back.line.key).componentes[back.part.slot] });
        continue;
      }
      if (kind === 'size') {
        // Mismo producto en otro tamaño: "las papas del combo XL"
        const key = fam(X.line.key);
        const p = this._product(key);
        const sizes = p ? this._sizesFor({ key, options: {} }) : [];
        const size = sizeSaid(X.line) || (upsize && sizes.length ? sizes[sizes.length - 1].nombre : null);
        if (!p || !size) continue;
        let found = null;
        for (const line of linesFor(X, false)) {
          const cands = partsOf(line).filter(x => x.now && x.now.key === key && x.now.size !== size && tipoOf(x.orig.key) === 'complemento')
            .sort((a, b) => (a.changed ? 1 : 0) - (b.changed ? 1 : 0));
          if (cands.length) { found = { line, part: cands[0] }; break; }
        }
        if (!found) {
          // "agrándame las papas" y ya son las más grandes
          const top = upsize && !X.plus && !X.line.qtyExplicit
            ? linesFor(X, false).find(l => partsOf(l).some(x => x.now && x.now.key === key && x.now.size === size)) : null;
          if (top) { used.add(X); scratch(top).notices.push(`Las ${parser.partName(this.menu, { key }, false)} de su ${this._product(top.key).nombre} ya son *${size}*, las más grandes 👍`); }
          continue;
        }
        const { line, part } = found;
        const isNamed = [...targetOf.values()].includes(line);
        const answering = line === pendingCombo && key === 'papas' && st.state === 'ask_option' && !!st.asking && st.asking.what === 'papas';
        const isRevert = part.changed && part.orig.key === key && (part.orig.size || null) === size;
        // Sin una señal clara, "papas XL" es una orden aparte (como siempre)
        const ok = !X.plus && !X.line.qtyExplicit && (delCombo || X.via === 'swapVerb' || upsize || SIZE_AFTER_RE.test(t.slice(X.end))
          || (isNamed && X.definite) || (line === pendingCombo && (X.definite || answering))
          || (isRevert && (X.definite || X.viaRather || plan.flags.noLead)));
        if (!ok) continue;
        used.add(X);
        const w = scratch(line);
        if (!parser.sizeAvailable(p, size) || (key === 'papas' && !this._papasTypes(size).length)) {
          w.notices.push(`Por ahora no tenemos ${parser.partName(this.menu, { key, size })} 😔`);
          continue;
        }
        put(w, part.slot, { key, size });
        // "no, las papas normales" regresa el tamaño: ahí "normales" no es el tipo
        if (key === 'papas' && X.line.options.papas && !isRevert) w.tipo = X.line.options.papas;
        continue;
      }
      // "sin aros" y "no quiero aros, mejor papas" solo valen si se habla del combo (lo nombró o se le está preguntando)
      const found = findPart(X, kind === 'weak' || kind === 'drop');
      if (!found) continue;
      const { line, part } = found;
      if (kind === 'ask') {
        // No dijo por cuál (o pidió algo que no es guarnición): se le pregunta
        if (tipoOf(part.orig.key) !== 'complemento') continue;
        const w = scratch(line);
        used.add(X);
        if (Y) { used.add(Y); w.notices.push('En los combos se cambia una guarnición por otra 👍'); }
        if (w.ask == null) w.ask = part.slot;
        continue;
      }
      const w = scratch(line);
      if (kind === 'drop') {
        if (!['complemento', 'bebida'].includes(tipoOf(part.orig.key))) continue;
        if (fam(X.line.key) === 'papas' && !part.changed) {
          // Las papas que trae el combo: es el "sin papas" de siempre. Ya anotado, lo lleva el paso de la pregunta
          if (!newLines.has(line)) continue;
          w.sinPapas = true;
        } else put(w, part.slot, null);
        used.add(X);
        continue;
      }
      const rep = replacement(Y, part);
      if (!rep) continue;
      used.add(X);
      used.add(Y);
      if (rep.off) { w.notices.push(rep.off); continue; }
      put(w, part.slot, rep.a);
      if (rep.tipo) w.tipo = rep.tipo;
      if (rep.notice) w.notices.push(rep.notice);
    }

    // Sin productos de por medio: "déjelo como viene", "no, déjelas medianas"
    if (![...work.values()].some(touched)) {
      const target = [...new Set([...named.map(cm => targetOf.get(cm)), pendingCombo, ...[...cartCombos].reverse()])]
        .find(l => l && !newLines.has(l) && (l.cambios || []).length);
      if (target && COMBO_RESET_RE.test(t)) {
        const w = scratch(target);
        const comp = this._product(target.key).componentes;
        const resetAt = t.search(COMBO_RESET_RE);
        // "deje los aros como vienen": solo esa parte. Sin decir cuál, el combo completo
        const slots = new Set();
        for (const r of prods) {
          if (used.has(r) || !isSide(r) || r.plus || r.line.qtyExplicit) continue;
          if (!(r.definite || r.role === 'remove' || r.end <= resetAt)) continue;
          const key = fam(r.line.key);
          const own = w.cambios.filter(c => comp[c.slot].key === key);
          const hit = own.length ? own : w.cambios.filter(c => c.a && c.a.key === key);
          if (!hit.length) continue;
          hit.forEach(c => slots.add(c.slot));
          used.add(r);
        }
        for (const c of [...w.cambios]) if (!slots.size || slots.has(c.slot)) put(w, c.slot, { ...comp[c.slot] });
      } else if (target && !prods.length && st.state !== 'ask_option' && (plan.flags.negative || plan.flags.swap || /\bdej[ae]l[oa]s?\b/.test(t))) {
        for (const part of partsOf(target)) {
          if (!part.changed || !part.now || part.now.key !== part.orig.key) continue;
          if (parser.resolveSize(this._product(part.orig.key), t) === part.orig.size) put(scratch(target), part.slot, { key: part.orig.key, size: part.orig.size });
        }
      }
    }

    // El combo nombrado que ya estaba en el pedido no es otro combo: es al que se le hizo el cambio
    for (const cm of named) {
      const line = targetOf.get(cm);
      const w = work.get(line);
      if (newLines.has(line) || !touched(w)) continue;
      used.add(cm);
      refs.set(cm, line);
      const tipo = cm.line.options.papas;
      if (tipo && tipo !== parser.SIN_PAPAS && !w.tipo) w.tipo = tipo;
    }
    for (const [line, w] of work) {
      if (!touched(w)) continue;
      if (newLines.has(line)) line.cambioNota = this._commitComboChanges(line, w);
      else plan.comboChanges.push({ target: line, ...w });
    }
    return { used, refs };
  }

  /**
   * Con qué se cambia una parte del combo: solo una guarnición por otra. Sin tamaño dicho, el de la parte.
   * @param {object} l    lo que pidió a cambio (renglón leído por el parser)
   * @param {object} part la parte del combo (de parser.comboParts)
   * @returns {{a:{key:string,size:string|null},tipo:string|null,notice:string|null}|{off:string}|null}
   */
  _comboReplacement(l, part) {
    const key = l.key === 'papas_burger' ? 'papas' : l.key;
    const p = this._product(key);
    const origTipo = (this._product(part.orig.key) || {}).tipo;
    if (!p || p.tipo !== 'complemento' || origTipo !== 'complemento') return null;
    if (l.qtyExplicit && l.qty > 1) return null; // "en vez de aros, 2 papas": eso ya es otro pedido
    let size = null;
    if (p.tamanos && p.tamanos.length) {
      const like = (part.now && part.now.size) || part.orig.size;
      size = (l.size && !l.sizeDefault ? l.size : null) || (p.tamanos.some(x => x.nombre === like) ? like : null)
        || (p.tamanos.find(x => !x._ocultoWeb) || p.tamanos[0]).nombre;
    }
    if (!parser.isAvailable(p) || (size && !parser.sizeAvailable(p, size))) {
      return { off: `Por ahora no tenemos ${parser.partName(this.menu, { key, size })} 😔` };
    }
    let tipo = null;
    let notice = null;
    if (key === 'papas') {
      const tipos = this._papasTypes();
      if (!tipos.length) return { off: 'Por ahora no tenemos papas 😔' };
      tipo = (l.options && l.options.papas) || null;
      // Son las papas de un combo: también pueden ir mitad y mitad
      const validos = tipos.length > 1 && this._mitadEn({ tipo: 'combo' }) ? [...tipos, parser.MITAD] : tipos;
      if (tipo && !validos.includes(tipo)) { notice = this._noHayPapas(tipo, null); tipo = null; }
    }
    return { a: { key, size }, tipo, notice };
  }

  /** Guarniciones por las que se puede cambiar una parte del combo: "*papas*, *salchipapas* o *dedos de queso*". */
  _swapChoices(part) {
    const now = part.now || part.orig;
    const names = this.menu.productos
      .filter(q => q.tipo === 'complemento' && q.key !== now.key && parser.isAvailable(q) && (q.key !== 'papas' || this._papasTypes().length))
      .map(q => `*${parser.partName(this.menu, { key: q.key }, false)}*`);
    return names.length > 1 ? `${names.slice(0, -1).join(', ')} o ${names[names.length - 1]}` : (names[0] || '');
  }

  /** Deja en el renglón los cambios leídos y devuelve el aviso para el cliente. */
  _commitComboChanges(line, w) {
    const before = new Set((line.cambios || []).map(c => c.slot));
    const tipoAntes = line.options.papas || null;
    if (w.cambios && w.cambios.length) line.cambios = w.cambios.map(c => ({ slot: c.slot, a: c.a ? { key: c.a.key, size: c.a.size || null } : null }));
    else delete line.cambios;
    if (w.sinPapas) {
      line.options.papas = parser.SIN_PAPAS;
      line.missing = line.missing.filter(x => x !== 'papas');
    }
    const extra = this._syncComboPapas(line, w.tipo);
    if (w.ask != null) {
      // "¿me cambia los aros?" sin decir por cuál: se le pregunta antes que lo demás
      line.cambioSlot = w.ask;
      line.missing = ['cambio', ...line.missing.filter(x => x !== 'cambio')];
    } else if ((w.slots || []).length && line.cambioSlot != null) {
      delete line.cambioSlot; // ya dijo el cambio: no hace falta preguntar
      line.missing = line.missing.filter(x => x !== 'cambio');
    }
    // Se avisa solo de lo que cambió o volvió a como viene ("cambia las papas a francesas" no cambia la parte)
    const now = new Set((line.cambios || []).map(c => c.slot));
    const slots = [...(w.slots || []), ...extra].filter(x => before.has(x) || now.has(x));
    const tipoAhora = line.options.papas || null;
    const tipoNote = (tipoAntes && tipoAhora && tipoAntes !== tipoAhora && tipoAntes !== parser.SIN_PAPAS && tipoAhora !== parser.SIN_PAPAS)
      ? `Listo, papas ${tipoAhora.toLowerCase()} en su ${this._product(line.key).nombre} 👍` : '';
    return [...(w.notices || []), this._changeNote(line, slots), tipoNote].filter(Boolean).join('\n');
  }

  /**
   * Tras un cambio en el combo: ¿sigue llevando papas? De eso depende que se pregunte gajo o francesas.
   * Devuelve las partes que pasaron a "sin papas".
   */
  _syncComboPapas(line, tipo = null, fresh = false) {
    const p = this._comboProduct(line);
    if (!p || !(p.opciones || []).includes('papas')) return [];
    const papasNow = () => parser.comboParts(this.menu, line).filter(x => x.now && x.now.key === 'papas');
    const converted = [];
    // "Sin papas" en un combo con cambios: cada orden de papas queda como parte quitada
    if (line.cambios && line.cambios.length && line.options.papas === parser.SIN_PAPAS) {
      for (const x of papasNow()) {
        const swappedIn = x.orig.key !== 'papas'; // papas que pidió a cambio de otra cosa
        if (swappedIn && !fresh) continue;         // las pidió después de decir "sin papas": sí las quiere
        line.cambios = line.cambios.filter(c => c.slot !== x.slot);
        // Acaba de decir "sin papas": lo que cambió por papas vuelve a como viene
        if (!swappedIn) line.cambios = [...line.cambios, { slot: x.slot, a: null }].sort((a, b) => a.slot - b.slot);
        converted.push(x.slot);
      }
      if (!line.cambios.length) delete line.cambios;
      delete line.options.papas;
    }
    const tipos = this._papasFor(line);
    if (!papasNow().length || !tipos.length) {
      // Ya no lleva papas (o no hay): no se pregunta el tipo. Se recuerda el que había dicho, por si las regresa
      if (line.options.papas !== parser.SIN_PAPAS) {
        if (line.options.papas) line.papasPrev = line.options.papas;
        delete line.options.papas;
      }
      line.missing = line.missing.filter(x => x !== 'papas');
      return converted;
    }
    if (tipo && tipos.includes(tipo) && line.options.papas !== parser.SIN_PAPAS) {
      // Lo dijo junto con el cambio ("cambia las papas a francesas"): ese tipo manda
      line.options.papas = tipo;
      line.missing = line.missing.filter(x => x !== 'papas');
    } else if (!line.options.papas) {
      const pick = [line.papasPrev].find(x => x && tipos.includes(x));
      if (pick) {
        line.options.papas = pick;
        line.missing = line.missing.filter(x => x !== 'papas');
      } else if (!line.missing.includes('papas')) line.missing.push('papas');
    }
    delete line.papasPrev;
    return converted;
  }

  /** "Su Combo Amigos lleva *papas M* en vez de aros (+$15) 👍" */
  _changeNote(line, slots) {
    const p = this._product(line.key);
    const parts = parser.comboParts(this.menu, line);
    const cu = line.qty > 1 ? ' c/u' : '';
    const lleva = [];
    const sin = [];
    const vuelve = [];
    for (const s of [...new Set(slots)].sort((a, b) => a - b)) {
      const x = parts[s];
      if (!x) continue;
      if (!x.changed) vuelve.push(parser.partName(this.menu, x.orig));
      else if (!x.now) sin.push(parser.partName(this.menu, x.orig, false));
      else {
        const de = parser.partName(this.menu, x.orig, x.now.key === x.orig.key);
        lleva.push(`*${parser.partName(this.menu, x.now)}* en vez de ${de} (${x.extra ? `+${fmt(x.extra)}${cu}` : 'mismo precio'})`);
      }
    }
    const bits = [];
    if (lleva.length) bits.push(`lleva ${this._join(lleva)}`);
    if (sin.length) bits.push(`va sin ${this._join(sin)} (mismo precio)`);
    if (vuelve.length) bits.push(`queda con ${this._join(vuelve)}, como viene`);
    return bits.length ? `Su ${p.nombre} ${bits.join(' y ')} 👍` : '';
  }

  /** Aplica los cambios leídos para combos que ya estaban en el pedido. Devuelve los avisos. */
  _applyComboChanges(st, plan) {
    const msgs = [];
    for (const ch of plan.comboChanges || []) {
      if (!(st.cart || []).includes(ch.target)) continue;
      const note = this._commitComboChanges(ch.target, ch);
      if (note) msgs.push(note);
      this._declineChanged(st, ch.target);
      plan.changed = true;
    }
    plan.comboChanges = [];
    return msgs;
  }

  /** Lo que el cliente cambió de su combo no se le vuelve a ofrecer ("¿le agrego aros?"). */
  _declineChanged(st, line) {
    if (!line.cambios || !line.cambios.length) return;
    const keys = parser.comboParts(this.menu, line).filter(x => x.changed).map(x => x.orig.key);
    if (keys.length) this._decline(st, keys);
  }

  /** Lo que eligió en un renglón, en corto: "salsa BBQ dulce", "papas mitad y mitad", "sin papas". */
  _optionBits(l) {
    return (l.opciones || []).map((o) => {
      if (o.key === 'papas') return o.valor === parser.SIN_PAPAS ? 'sin papas' : `papas ${String(o.valor).toLowerCase()}`;
      // "salsas BBQ dulce + BBQ picante", "salsa extra Parmesano ranch +$10"
      if (o.key === 'salsa' || o.key === 'salsa_extra') {
        const lista = parser.salsaList(o.valor);
        const extra = o.key === 'salsa_extra' ? ' extra' : '';
        // Varias de la misma: "2 salsas extra Parmesano ranch"
        let que = `salsas${extra} ${o.valor}`;
        if (lista.length === 1) que = `salsa${extra} ${lista[0]}`;
        else if (new Set(lista).size === 1) que = `${lista.length} salsas${extra} ${lista[0]}`;
        return `${que}${o.precio ? ` +${fmt(o.precio)}${l.quantity > 1 ? ' c/u' : ''}` : ''}`;
      }
      return `${String(o.etiqueta).toLowerCase()} ${o.valor}`;
    });
  }

  /** "(papas gajo, papas M en vez de aros, sin cebolla)": lo que eligió, los cambios del combo y su indicación, al repetir el pedido. */
  _lineExtras(l) {
    const bits = [...new Set([...this._optionBits(l), ...(l.cambios || []), ...String(l.nota || '').split(', ')].filter(Boolean))];
    return bits.length ? ` (${bits.join(', ')})` : '';
  }

  // ── Salsas de los boneless ─────────────────────────────────────────────
  /** "*BBQ dulce*, *BBQ picante* o *Parmesano ranch*" */
  _saboresTexto() {
    const s = Object.keys((this.menu.opciones.salsa || {}).valores || {}).map(v => `*${v}*`);
    return s.length > 1 ? `${s.slice(0, -1).join(', ')} o ${s[s.length - 1]}` : (s[0] || '');
  }

  /** Regla de las salsas: cuántas incluye cada tamaño y lo que cuesta la extra. Vacía si el menú no la maneja. */
  _salsaRule(paraIA = false) {
    const extra = parser.salsaExtra(this.menu);
    const op = this.menu.opciones.salsa;
    if (!extra || !op) return '';
    const cuantas = n => (n > 1 ? `hasta ${n}` : '1 salsa');
    const b = paraIA ? '' : '*';
    const filas = [];
    for (const p of this.menu.productos) {
      if (!(p.opciones || []).includes('salsa') || !parser.isAvailable(p)) continue;
      const ts = (p.tamanos || []).filter(t => !t._ocultoWeb);
      if (ts.length) filas.push(`${b}${p.nombre}${b} — ${ts.map(t => `${t.nombre}: ${cuantas(parser.salsasIncluded(this.menu, { key: p.key, size: t.nombre }))}`).join(' · ')}`);
      else if (!(p.tamanos || []).length) filas.push(`${b}${p.nombre}${b} — ${cuantas(parser.salsasIncluded(this.menu, { key: p.key }))}`);
    }
    if (!filas.length) return '';
    const precio = `Cada salsa extra${op.extraNota ? ` va ${op.extraNota} y` : ''} cuesta ${b}${fmt(extra)}${b}.`;
    const hay = `Hay ${this._join(Object.keys(op.valores))}.`;
    if (paraIA) return `Salsas incluidas (se pueden pedir menos): ${filas.join('; ')}. ${precio} ${hay} El cliente puede elegir varias salsas.`;
    return `🍗 ${filas.join('\n')}\n${precio}\n${hay}`;
  }

  /** Pregunta de la salsa: cuántas incluye ese tamaño y lo que cuesta la extra. */
  _salsaQuestion(line) {
    const op = this.menu.opciones.salsa;
    // "bbq" a secas: falta saber cuál
    if (line.salsaPend) {
      const fam = parser.bbqFamily(this.menu).map(v => `*${v.replace(/^bbq\s+/i, '')}*`);
      return `¿La BBQ ${fam.length > 1 ? `${fam.slice(0, -1).join(', ')} o ${fam[fam.length - 1]}` : fam[0]}?`;
    }
    // Varias órdenes y menos salsas que órdenes: falta saber cuántas de cada una
    if (line.salsaReparto && line.qty > 1) {
      const dichas = [...new Set(line.salsaReparto)];
      const ejemplo = dichas.map((s, i) => `${i === 0 ? Math.max(1, line.qty - (dichas.length - 1)) : 1} ${s}`);
      return `Son *${line.qty} órdenes* de ${this._product(line.key).nombre} 😊 ¿Cuántas de cada salsa? Por ejemplo: _${this._join(ejemplo)}_`;
    }
    const k = parser.salsasIncluded(this.menu, line);
    const extra = `salsa extra${op.extraNota ? ` ${op.extraNota}` : ''} +${fmt(parser.salsaExtra(this.menu))}`;
    const cada = line.qty > 1;
    if (k <= 1) return `${cada ? '¿Qué salsa lleva cada orden?' : '¿Qué salsa?'} ${this._saboresTexto()} (incluye 1${cada ? ' por orden' : ''}; ${extra})`;
    return `${cada ? '¿Qué salsas lleva cada orden?' : '¿Qué salsas?'} Puede elegir hasta ${k}${cada ? ' por orden' : ''}: ${this._saboresTexto()} (${extra})`;
  }

  /** Varias órdenes con salsas distintas ("2 boneles, uno bbq dulce y otro ranch"): ya completas, cada grupo queda en su renglón. */
  _expandSalsas(st) {
    for (const c of (st.cart || []).filter(x => x.salsaSplit && !x.missing.length)) {
      const { salsaSplit, ...base } = c;
      let groups = salsaSplit;
      // Cambió la cantidad después de decir las salsas: se reparten otra vez
      if (groups.reduce((n, g) => n + g.qty, 0) !== c.qty) {
        const list = groups.flatMap(g => Array.from({ length: g.qty }, () => parser.salsaList(g.salsa)).flat());
        const k = parser.salsasIncluded(this.menu, c);
        groups = parser.splitSalsas(list, c.qty, k) || parser.splitSalsas(Array.from({ length: c.qty }, (_, i) => list[i % list.length]), c.qty, k);
      }
      const parts = groups.map(g => ({ ...base, qty: g.qty, options: { salsa: g.salsa, ...c.options }, missing: [] }));
      st.cart.splice(st.cart.indexOf(c), 1, ...parts);
    }
  }

  /** Aviso, una vez por pedido, cuando pide más salsas de las que incluye: cuántas incluye y lo que cuesta la extra. */
  _salsaExtraNote(st, lines) {
    const extra = parser.salsaExtra(this.menu);
    if (!extra || st.salsaAvisada) return null;
    const con = lines.find((l) => {
      const k = parser.salsasIncluded(this.menu, l);
      return k > 0 && [l.options.salsa, ...(l.salsaSplit || []).map(g => g.salsa)].some(s => parser.salsaList(s).length > k);
    });
    if (!con) return null;
    st.salsaAvisada = true;
    const k = parser.salsasIncluded(this.menu, con);
    const op = this.menu.opciones.salsa;
    return `Su ${this._lineName(con)} incluye ${k > 1 ? `${k} salsas` : '1 salsa'}; cada salsa extra${op.extraNota ? ` va ${op.extraNota} y` : ''} cuesta ${fmt(extra)} 👍`;
  }

  /**
   * "Con una salsa extra" sin decir de cuál, dicho junto con el pedido: devuelve la pregunta
   * (y deja anotado de qué renglón se habla) o null si no hace falta.
   */
  _salsaMasQuestion(st) {
    const extra = parser.salsaExtra(this.menu);
    const op = this.menu.opciones.salsa;
    let pregunta = null;
    for (const c of (st.cart || []).filter(x => x.salsaMas)) {
      const n = c.salsaMas;
      delete c.salsaMas;
      const info = parser.salsaInfo(this.menu, c);
      if (pregunta || !extra || !info || info.extras.length) continue; // ya dijo cuáles lleva de más
      st.salsaAsk = { idx: st.cart.indexOf(c), n };
      const cual = n > 1 ? `¿De cuáles salsas quiere las ${n} extras?` : '¿De cuál salsa quiere la extra?';
      pregunta = `${this._anotado(st)}\n${cual} ${this._saboresTexto()} (${op.extraNota ? `${op.extraNota}, ` : ''}+${fmt(extra)}${n > 1 ? ' c/u' : ''})`;
    }
    return pregunta;
  }

  /**
   * Respuesta a "¿qué salsa?": una o varias, "bbq" a secas (se pregunta cuál) y, con varias órdenes,
   * cuál lleva cada una. Devuelve true si ya se anotó o se le preguntó algo más.
   */
  async _onSalsaAnswer(chat, st, t, line) {
    const fam = parser.bbqFamily(this.menu);
    const r = parser.resolveSalsas(this.menu, t, true);
    let list = r.list;
    if (line.salsaPend) {
      // Se le preguntó cuál BBQ: "dulce", "picante" o "las dos"
      let bbqs = list.filter(s => fam.includes(s));
      if (!bbqs.length && /\b(?:(?:de\s+)?l[ao]s\s+(?:dos|2)|amb[ao]s|de\s+cada\s+un[ao])\b/.test(t)) bbqs = fam;
      if (!bbqs.length) return false;
      const otras = list.filter(s => !fam.includes(s) && s !== parser.BBQ_ANY && !line.salsaPend.includes(s));
      list = [...new Set([...line.salsaPend.flatMap(s => (s === parser.BBQ_ANY ? bbqs : [s])), ...otras])];
    }
    if (!list.length) return false;
    if (list.includes(parser.BBQ_ANY)) {
      line.salsaPend = list;
      delete line.salsaReparto;
      await this._say(chat, this._questionFor(line, 'salsa', st));
      return true;
    }
    delete line.salsaPend;
    const k = parser.salsasIncluded(this.menu, line);
    let groups = parser.splitSalsas(list, line.qty, k, r.each);
    if (!groups) {
      // 3 órdenes y 2 salsas: se pregunta una vez cuántas de cada una; si no lo dice, se reparten por turnos
      if (!line.salsaReparto) {
        line.salsaReparto = list;
        await this._say(chat, this._questionFor(line, 'salsa', st));
        return true;
      }
      groups = parser.splitSalsas(Array.from({ length: line.qty }, (_, i) => list[i % list.length]), line.qty, k);
    }
    delete line.salsaReparto;
    delete line.salsaSplit;
    if (groups.length === 1) line.options.salsa = groups[0].salsa;
    else { delete line.options.salsa; line.salsaSplit = groups; }
    line.missing = line.missing.filter(x => x !== 'salsa');
    // "ranch y francesas": de paso dijo las papas que vienen con sus boneless
    if (line.missing.includes('papas')) {
      const tipo = parser.resolveOption(this.menu, 'papas', t);
      if (tipo && this._papasFor(line).includes(tipo)) { line.options.papas = tipo; line.missing = line.missing.filter(x => x !== 'papas'); }
    }
    await this._askPendingOrMore(chat, st);
    return true;
  }

  /**
   * Cambios en las salsas de unos boneless ya anotados, sin nombrar otro producto:
   * "agrégale salsa ranch", "una salsa extra de bbq picante", "mejor ranch", "quita la salsa extra".
   * Devuelve true si ya se atendió.
   */
  async _salsaEdit(chat, st, text, t) {
    if (!parser.salsaExtra(this.menu)) return false;
    const ask = st.salsaAsk;
    const asked = ask && st.cart[ask.idx] && st.cart[ask.idx].options.salsa ? st.cart[ask.idx] : null;
    st.salsaAsk = null;
    const con = (st.cart || []).filter(c => c.options && c.options.salsa && !c.missing.length);
    if (!con.length) return false;
    // Si nombra otro producto es un pedido normal; "a los boneles" solo dice de cuáles habla
    let target = asked;
    for (const l of parser.parseOrderText(this.menu, text).filter(x => !x.weak)) {
      const mine = con.filter(c => c.key === l.key && (!l.size || l.sizeDefault || c.size === l.size));
      const ref = /\b(?:(?:a|de|en|para)\s+)?(?:l[oa]s|el|mis?|sus?|es[oa]s?)\s+$/.test(t.slice(0, l.pos));
      if (!mine.length || !ref || l.qtyExplicit) return false;
      target = mine[mine.length - 1];
    }
    const r = parser.resolveSalsas(this.menu, t);
    const word = SALSA_WORD_RE.test(t);
    const swap = SALSA_SWAP_RE.test(t);
    const drop = !swap && SALSA_DROP_RE.test(t);
    const add = !swap && !drop && (SALSA_ADD_RE.test(t) || !!asked);
    // Se le preguntó de cuál quiere la extra y contesta "de la misma"
    const misma = !!asked && !swap && !drop && !r.list.length && /\b(?:mism[ao]s?|igual(?:es)?)\b/.test(t);
    if (!r.list.length && !word && !misma) return false;
    if (r.bbq && !word && !asked) return false; // "mejor una bbq" es la hamburguesa
    if (!target) target = con[con.length - 1];
    const actuales = parser.salsaList(target.options.salsa);
    let pedidas = r.list;
    if (misma) pedidas = [actuales[actuales.length - 1]];
    else if (asked && ask.n > 1 && pedidas.length === 1 && !r.bbq) pedidas = Array(ask.n).fill(pedidas[0]); // pidió 2 extras y dice una sola salsa
    const sabores = pedidas.filter(s => s !== parser.BBQ_ANY);
    const k = parser.salsasIncluded(this.menu, target);
    let line = target;
    let nuevas = null;
    if (drop) {
      // "quita la salsa extra" / "sin la ranch"
      if (sabores.length) {
        nuevas = [...actuales];
        for (const s of sabores) { const i = nuevas.lastIndexOf(s); if (i >= 0) nuevas.splice(i, 1); }
      } else if (actuales.length > k) nuevas = actuales.slice(0, k);
      if (!nuevas || !nuevas.length || nuevas.length === actuales.length) return false;
    } else if (r.bbq || ((add || swap) && !sabores.length)) {
      // Pide otra salsa sin decir cuál (o "bbq" a secas)
      if (!add && !swap) return false;
      st.salsaAsk = { idx: st.cart.indexOf(target), n: asked ? ask.n : 1 };
      const cual = r.bbq ? `¿La BBQ ${parser.bbqFamily(this.menu).map(v => `*${v.replace(/^bbq\s+/i, '')}*`).join(' o ')}?` : `¿De cuál salsa? ${this._saboresTexto()}`;
      await this._say(chat, `${cual}${swap ? '' : ` (salsa extra +${fmt(parser.salsaExtra(this.menu))})`}`);
      return true;
    } else if (swap) nuevas = r.list;
    else if (add) {
      nuevas = [...actuales, ...pedidas];
      // Varias órdenes iguales: la salsa de más es para una sola
      if (target.qty > 1 && !r.each) {
        target.qty -= 1;
        line = { ...target, qty: 1, options: { ...target.options }, missing: [] };
        st.cart.splice(st.cart.indexOf(target) + 1, 0, line);
      }
    } else return false;
    line.options.salsa = parser.salsaText(nuevas);
    const pl = parser.priceLine(this.menu, line);
    st.pendingNote = [st.pendingNote, `Listo, su ${pl.name} queda con ${this._join(this._optionBits(pl).filter(b => /^(?:\d+ )?salsas?\b/.test(b)))} 👍`].filter(Boolean).join('\n');
    st.fails = 0;
    await this._askPendingOrMore(chat, st);
    return true;
  }

  /** Regla de los combos, con un ejemplo sacado de los precios de hoy. */
  _comboRule() {
    let ejemplo = '';
    for (const p of this.menu.productos) {
      if (!this._comboProduct(p) || !parser.isAvailable(p)) continue;
      const parts = parser.comboParts(this.menu, { key: p.key });
      const sides = parts.filter(x => (this._product(x.orig.key) || {}).tipo === 'complemento');
      for (const from of sides) {
        const to = this.menu.productos.find(q => q.tipo === 'complemento' && q.key !== from.orig.key && parser.isAvailable(q)
          && parser.listPrice(this.menu, q.key, from.orig.size) > parser.listPrice(this.menu, from.orig.key, from.orig.size));
        if (!to) continue;
        const size = (to.tamanos || []).some(x => x.nombre === from.orig.size) ? from.orig.size : null;
        const extra = parser.listPrice(this.menu, to.key, size) - parser.listPrice(this.menu, from.orig.key, from.orig.size);
        ejemplo = ` Por ejemplo, en el ${p.nombre}: ${parser.partName(this.menu, { key: to.key, size })} en vez de ${parser.partName(this.menu, from.orig, false)} son +${fmt(extra)}.`;
        break;
      }
      if (ejemplo) break;
    }
    return `En los combos puede cambiar una guarnición por otra (papas, aros, salchipapas o dedos de queso) o pedirla más grande, y solo paga la diferencia 👍${ejemplo}`;
  }

  /**
   * Lee el mensaje como pedido y como corrección del pedido, sin cambiar nada todavía.
   *   adds     renglones nuevos (ya sin lo que dijo que NO quiere)
   *   removes  [{ targets, qty }] renglones del pedido que pide quitar (qty: "quita una")
   *   sets     [{ target, qty }] "solo una premium", "mejor 2 premium"
   *   declined productos que rechazó y no tenía anotados ("no quiero papas")
   *   notes    [{ text, targets }] indicaciones para renglones ya anotados; `loose` las que no dicen de cuál
   * @param {object|null} pending renglón por el que se le estaba preguntando (ask_option)
   */
  _readEdits(st, text, pending = null) {
    const t = parser.fixTypos(this.menu, parser.normalize(text));
    const lines = parser.parseOrderText(this.menu, text);
    const spans = lines.map(l => ({ pos: l.pos, end: l.end }));
    // Palabras de categoría sin decir cuál: "quita la hamburguesa", "ya no quiero el combo"
    const generic = [];
    for (const g of GENERIC_TYPES) {
      g.re.lastIndex = 0;
      let m;
      while ((m = g.re.exec(t)) !== null) {
        const pos = m.index;
        const end = m.index + m[0].length;
        if (!spans.some(s => pos < s.end && s.pos < end)) generic.push({ pos, end, generic: g.tipo });
      }
    }
    const rawNotes = edits.extractNotes(t, spans);
    const items = [...lines.map(l => ({ pos: l.pos, end: l.end, line: l })), ...generic].sort((a, b) => a.pos - b.pos);
    const { items: roles, flags } = edits.classify(t, items, rawNotes);
    const plan = {
      t, flags, adds: [], removes: [], sets: [], refs: [], declined: [], notes: [], loose: [],
      ambiguous: null, genericNeg: new Set(), anaphora: false, changed: false, comboChanges: [],
    };

    // Cambios dentro de un combo ("en vez de aros, papas M"): esas menciones no son productos aparte
    const combo = this._readComboChanges(st, roles, t, pending, plan);
    if (combo.used.size) {
      // Lo que quede en el mensaje se suma al pedido; no reemplaza al producto por el que se preguntaba
      flags.swap = roles.some(r => !r.generic && !combo.used.has(r) && (r.viaRather || ['oops', 'swapVerb', 'instead'].includes(r.via)));
      flags.noLead = false;
      flags.dangling = false;
    }

    for (const it of roles) {
      if (combo.used.has(it)) {
        // El combo nombrado que ya tenía anotado: las indicaciones ("sin cebolla") van a ese renglón
        const line = combo.refs.get(it);
        it.final = line ? 'ref' : 'combo';
        it.inCart = line ? [line] : [];
        continue;
      }
      if (it.generic) {
        if (it.role !== 'remove' && it.role !== 'bareNo') continue;
        const cand = (st.cart || []).filter(c => this._product(c.key)?.tipo === it.generic);
        if (it.role === 'bareNo' && !cand.length) continue;
        plan.genericNeg.add(it.generic);
        if (pending && cand.includes(pending)) plan.removes.push({ targets: [pending], qty: null });
        else if (cand.length === 1) plan.removes.push({ targets: cand, qty: null });
        else if (cand.length > 1) plan.ambiguous = it.generic;
        continue;
      }
      const l = it.line;
      const inCart = this._cartMatches(st, l);
      let role = it.role;
      if (role === 'keep') { it.final = 'keep'; it.inCart = inCart; continue; } // "no le quites los aros": se queda como está
      // "no el combo triple" lo niega si lo tiene anotado; si no, es "no, el combo amigos"
      if (role === 'bareNo') { role = inCart.length ? 'remove' : 'add'; if (role === 'add') flags.noLead = true; }
      // "quita los aros y una coca" (no tenía coca): la coca sí la pide
      if (role === 'remove' && it.inherited && !inCart.length && l.qtyExplicit) role = 'add';
      // "mejor 2 premium" cuando ya tiene premium: es la cantidad, no otras dos
      if (role === 'add' && it.viaRather && l.qtyExplicit && inCart.length === 1 && inCart[0].qty !== l.qty) role = 'set';
      if (role === 'set' && !(inCart.length === 1 && l.qtyExplicit)) role = 'add';
      // "sin cebolla en la premium": habla de la que ya pidió
      if (role === 'add' && it.refLike && inCart.length && !l.qtyExplicit) role = 'ref';
      if (it.anaphora) plan.anaphora = true;
      it.final = role;
      it.inCart = inCart;
      if (role === 'remove') {
        if (inCart.length) plan.removes.push({ targets: inCart, qty: l.qtyExplicit ? l.qty : null, line: l });
        else plan.declined.push(l);
      } else if (role === 'set') plan.sets.push({ target: inCart[0], qty: l.qty });
      else if (role === 'ref') plan.refs.push(it);
      else { l.additive = it.additive; plan.adds.push(l); }
    }

    // Indicaciones: van con el producto dicho justo antes; si no hay, con el que sigue
    const named = roles.filter(r => !r.generic && r.final !== 'remove' && r.final !== 'combo');
    const byItem = new Map();
    for (const n of rawNotes) {
      const prev = [...named].reverse().find(r => r.end <= n.pos);
      const next = named.find(r => r.pos >= n.end);
      const target = prev || next;
      if (!target) { plan.loose.push(n.text); continue; }
      byItem.set(target, [...(byItem.get(target) || []), n.text]);
    }
    // "la premium sin cebolla" / "los aros y la coca no": con artículo, sin cantidad y ya anotado,
    // se habla del que ya pidió, no de otro
    const negated = plan.removes.length || plan.declined.length;
    for (const it of roles) {
      if (it.generic || it.final !== 'add') continue;
      if (it.definite && it.inCart.length && !it.line.qtyExplicit && !it.additive && (byItem.has(it) || negated)) {
        it.final = 'ref';
        plan.adds = plan.adds.filter(l => l !== it.line);
        plan.refs.push(it);
      }
    }
    for (const [it, texts] of byItem) {
      const nota = [...new Set(texts)].join(', ');
      if (it.final === 'ref' || it.final === 'set') plan.notes.push({ text: nota, targets: it.inCart });
      else if (it.final === 'add') it.line.nota = nota;
    }
    return plan;
  }

  /** Aplica al pedido lo que el cliente pidió quitar, las cantidades y las indicaciones. Devuelve los avisos. */
  _applyEdits(st, plan) {
    const msgs = [...this._applyComboChanges(st, plan)];
    const gone = [];
    for (const r of plan.removes) {
      for (const c of r.targets) {
        if (!st.cart.includes(c)) continue;
        if (r.qty && r.targets.length === 1 && c.qty > r.qty) {
          c.qty -= r.qty;
          msgs.push(`Listo, le dejo ${c.qty} ${this._lineName(c)} 👍`);
          continue;
        }
        st.cart = st.cart.filter(x => x !== c);
        if (r.swap) plan.changed = true; else gone.push(c);
      }
    }
    if (gone.length) {
      msgs.push(`Listo, quité ${this._join(gone.map(c => this._lineName(c)))} 👍`);
      this._decline(st, gone.map(c => c.key));
    }
    for (const s of plan.sets) {
      if (!st.cart.includes(s.target)) continue;
      s.target.qty = s.qty;
      msgs.push(`Listo, ${s.qty} ${this._lineName(s.target)} 👍`);
    }
    for (const n of plan.notes) {
      const targets = n.targets.filter(c => st.cart.includes(c));
      if (!targets.length) continue;
      for (const c of targets) c.nota = [...new Set([...(c.nota ? c.nota.split(', ') : []), ...n.text.split(', ')])].join(', ');
      msgs.push(`Listo: ${this._join(targets.map(c => this._lineName(c)))} ${n.text} 👍`);
    }
    if (plan.declined.length) this._decline(st, plan.declined.map(l => l.key));
    const papasNote = (gone.length || plan.changed) ? this._fixPapas(st) : null;
    if (papasNote) msgs.push(papasNote);
    if (msgs.length) plan.changed = true;
    return msgs;
  }

  /** Indicación sin decir de cuál producto ("sin cebolla porfa"): al renglón que toca, o a todo el pedido. */
  _applyLooseNotes(st, plan, pending = null) {
    if (!plan.loose.length) return [];
    const nota = [...new Set(plan.loose)].join(', ');
    const main = (st.cart || []).filter(c => MAIN_TYPES.includes(this._product(c.key)?.tipo));
    const target = (pending && st.cart.includes(pending)) ? pending
      : (plan.adds.length === 0 && main.length === 1 ? main[0] : null);
    plan.loose = [];
    if (target) {
      target.nota = [...new Set([...(target.nota ? target.nota.split(', ') : []), ...nota.split(', ')])].join(', ');
      plan.changed = true;
      return [`Listo: ${this._lineName(target)} ${nota} 👍`];
    }
    if (!(st.cart || []).length && !plan.adds.length) return [];
    st.orderNote = [...new Set([...(st.orderNote ? st.orderNote.split(', ') : []), ...nota.split(', ')])].join(', ');
    plan.changed = true;
    return [`Listo: ${nota} 👍`];
  }

  /**
   * "mejor una bbq", "cámbiala por una guacamole": si el mensaje cambia un producto por otro sin
   * decir cuál quita, y en el pedido solo hay uno del mismo tipo, se cambia ese.
   * También "mejor francesas": cambia el tipo de las papas ya anotadas.
   */
  _inferSwap(st, plan) {
    if (plan.adds.length !== 1 || plan.removes.length || plan.flags.additive) return;
    const add = plan.adds[0];
    // Solo dijo el tipo de papas ("no, francesas"): también corrige
    const soloTipo = add.key === 'papas' && !!add.options.papas && !add.qtyExplicit && (!add.size || add.sizeDefault || add.missing.includes('size'));
    if (!plan.flags.swap && !plan.anaphora && !(soloTipo && plan.flags.noLead)) return;
    const p = this._product(add.key);
    if (!p) return;
    const cart = st.cart || [];
    // Papas: "mejor francesas" con unas papas ya anotadas → se cambia el tipo
    if (add.key === 'papas' && add.options.papas && (!add.size || add.sizeDefault || add.missing.includes('size'))) {
      const papas = cart.filter(c => c.key === 'papas' || c.key === 'papas_burger');
      const incluidas = cart.filter(c => c.options && c.options.papas && c.options.papas !== parser.SIN_PAPAS && !c.missing.includes('papas'));
      // "mejor mitad y mitad" en el complemento de $25 o en unos boneless: ahí van de un solo tipo
      const unico = papas.length === 1 ? papas[0] : (!papas.length && soloTipo && incluidas.length === 1 ? incluidas[0] : null);
      if (add.options.papas === parser.MITAD && unico && !this._mitadEn(this._product(unico.key))) {
        plan.adds = [];
        plan.swapNote = MITAD_SOLO;
        plan.changed = true;
        return;
      }
      if (papas.length === 1 && papas[0].options.papas !== add.options.papas
        && this._papasFor(papas[0]).includes(add.options.papas)) {
        papas[0].options.papas = add.options.papas;
        papas[0].missing = papas[0].missing.filter(x => x !== 'papas');
        plan.adds = [];
        plan.swapNote = `Listo, papas ${add.options.papas.toLowerCase()} 👍`;
        plan.changed = true;
      } else if (!papas.length && soloTipo) {
        // Las papas que vienen con su combo o sus boneless
        const con = cart.filter(c => c.options && c.options.papas && c.options.papas !== parser.SIN_PAPAS && !c.missing.includes('papas'));
        if (con.length === 1 && con[0].options.papas !== add.options.papas && this._papasFor(con[0]).includes(add.options.papas)) {
          con[0].options.papas = add.options.papas;
          plan.adds = [];
          plan.swapNote = `Listo, papas ${add.options.papas.toLowerCase()} en su ${this._lineName(con[0])} 👍`;
          plan.changed = true;
        }
      }
      return;
    }
    let target = null;
    const same = cart.filter(c => this._product(c.key)?.tipo === p.tipo);
    if (same.length === 1 && same[0].key !== add.key && (MAIN_TYPES.includes(p.tipo) || plan.anaphora)) target = same[0];
    else if (same.length === 1 && same[0].key === add.key && p.tamanos && add.size && !add.sizeDefault && same[0].size !== add.size) target = same[0]; // "mejor la coca de 3 litros"
    else if (!same.length && plan.anaphora && cart.length === 1) target = cart[0];
    if (!target) return;
    if (!add.qtyExplicit && target.qty > 1) add.qty = target.qty;
    plan.removes.push({ targets: [target], qty: null, swap: true });
    plan.swapped = { from: this._lineName(target) };
  }

  /** "cancela todo", "ya no quiero nada": se olvida el pedido completo. */
  _wantsCancelAll(t) {
    return CANCEL_ALL_RE.test(t);
  }
  async _cancelAll(chat, st) {
    await this._say(chat, 'Listo, sin pedido 👍 Aquí estamos cuando guste.');
    this._reset(st);
  }

  /**
   * Mientras se le pregunta una opción ("¿gajo o francesas?") el cliente puede cambiar de idea:
   * otro producto ("el combo amigos"), "ese no", "mejor…", "y una coca". Devuelve true si ya se atendió.
   */
  async _optionEdit(chat, st, text, t, line, p, what) {
    const plan = this._readEdits(st, text, line);
    const fam = (k) => (k === 'papas_burger' ? 'papas' : k);
    const isPapasLine = fam(line.key) === 'papas';
    const papasQ = what === 'papas' || isPapasLine;
    const hasSalsa = (p.opciones || []).includes('salsa');
    let removePending = false;
    let sinPapas = false;
    // ¿El mensaje trae la respuesta a lo que se preguntó? ("ya no hay gajo? entonces francesas")
    const answer = what === 'size' ? parser.resolveSize(p, t) : parser.resolveOption(this.menu, what, t);
    // Nombró el mismo producto por el que se pregunta ("sí, el combo amigos")
    const mentionedPending = !isPapasLine && (plan.adds.some(l => l.key === line.key) || plan.refs.some(r => r.line.key === line.key));

    for (const r of [...plan.removes]) {
      if (r.targets.includes(line)) { r.targets = [line]; removePending = true; continue; }
      // "sin papas" cuando las papas vienen con el combo: no se tocan otras papas del pedido
      if (papasQ && !isPapasLine && r.line && fam(r.line.key) === 'papas') {
        sinPapas = true;
        plan.removes.splice(plan.removes.indexOf(r), 1);
      }
    }
    if (papasQ && !isPapasLine && plan.declined.some(l => fam(l.key) === 'papas')) {
      sinPapas = true;
      plan.declined = plan.declined.filter(l => fam(l.key) !== 'papas');
    }
    // Lo que solo contesta la pregunta o habla del mismo producto no es un producto nuevo
    plan.adds = plan.adds.filter(l => {
      if (fam(l.key) === fam(line.key) && !l.additive) return false;       // "una coca de 3 litros" al preguntar el tamaño
      if (papasQ && fam(l.key) === 'papas') return false;                   // "gajo", "papas francesas"
      // Aún falta preguntarle sus papas incluidas y solo dijo el tipo ("ranch y francesas"): son esas
      if (!isPapasLine && line.missing.includes('papas') && l.key === 'papas' && l.options.papas && !l.qtyExplicit && !l.additive
        && (!l.size || l.sizeDefault || l.missing.includes('size'))) return false;
      if (hasSalsa && l.weak) return false;                                 // "bbq" es la salsa
      // "para la premium": la hamburguesa que ya pidió
      if (isPapasLine && ['burger', 'hotdog'].includes(this._product(l.key)?.tipo) && !l.qtyExplicit && !l.additive
        && st.cart.some(c => c.key === l.key)) return false;
      return true;
    });
    const adds = plan.adds;
    const plainNo = PLAIN_NO_RE.test(t);
    const cancelPending = !adds.length && !answer && (PENDING_CANCEL_RE.test(t) || (RESET_RE.test(t) && !plan.removes.length));

    // Rechazó lo que se le preguntaba sin nombrar otro producto
    if (!removePending && !adds.length && !sinPapas && (cancelPending || plainNo)) {
      if (cancelPending || isPapasLine || what === 'size') removePending = true;
      else if (what === 'papas') sinPapas = 'ask';
    }

    // Papas incluidas (combo, boneless): se pueden pedir sin papas
    if (sinPapas && !removePending && !adds.length) {
      if (sinPapas === 'ask' && !st.asking.noOnce) {
        st.asking.noOnce = true;
        await this._say(chat, `Las papas ya vienen con su ${p.nombre} 🍟 ¿Se las pongo ${this._tiposTexto(this._papasFor(line))}, o lo prefiere *sin papas*?`);
        return true;
      }
      line.options.papas = parser.SIN_PAPAS;
      line.missing = line.missing.filter(x => x !== 'papas');
      this._syncComboPapas(line, null, true); // en un combo con cambios queda anotado como parte quitada
      st.pendingNote = [`Va, su ${p.nombre} sin papas 👍`, st.pendingNote].filter(Boolean).join('\n');
      st.optionFails = 0;
      await this._askPendingOrMore(chat, st);
      return true;
    }

    // ¿Lo nuevo reemplaza al producto por el que se preguntaba, o se suma?
    let replaced = false;
    if (adds.length && !removePending) {
      const sameTipo = adds.every(l => this._product(l.key)?.tipo === p.tipo);
      const anyQty = adds.some(l => l.qtyExplicit);
      const additive = plan.flags.additive || /^\s*(?:y|e|mas)\b/.test(t);
      const f = plan.flags;
      if (!additive && (f.swap || f.noLead || f.dangling || plan.anaphora || (sameTipo && !anyQty))) replaced = removePending = true;
    } else if (adds.length && removePending) {
      replaced = true; // "triple no, el combo amigos"
    }
    const hadCombo = plan.comboChanges.length > 0; // "en vez de aros, papas": cambió algo de su combo
    if (!removePending && !adds.length && !plan.removes.length && !plan.sets.length && !plan.notes.length && !plan.loose.length && !hadCombo) {
      if (answer) return false; // contestó la pregunta: siguen las reglas de siempre
      // "triple no, el combo amigos" cuando ya es ese: se confirma y se repite la pregunta
      if (mentionedPending) {
        await this._say(chat, `Sí, ya quedó su ${this._lineName(line)} 👍\n${this._questionFor(line, what, st)}`);
        return true;
      }
      // "no quiero aros" mientras se le pregunta otra cosa
      if (plan.declined.length) {
        const que = this._join(plan.declined.map(l => (fam(l.key) === 'papas' ? 'papas' : String(this._product(l.key)?.nombre || '').toLowerCase())));
        this._decline(st, plan.declined.map(l => l.key));
        await this._say(chat, `Va, sin ${que} 👍 ${this._questionFor(line, what, st)}`);
        return true;
      }
      return false;
    }

    const msgs = [];
    if (removePending) {
      plan.removes = plan.removes.filter(r => !r.targets.includes(line));
      st.cart = st.cart.filter(c => c !== line);
      if (replaced) {
        if (adds.length === 1 && !adds[0].qtyExplicit && line.qty > 1) adds[0].qty = line.qty;
        msgs.push(`Listo, le cambio ${this._lineName(line)} por ${this._join(adds.map(l => `*${this._lineName(l)}*`))} 👍`);
      } else {
        msgs.push(isPapasLine ? 'Va, sin papas 👍' : `Listo, quité ${this._lineName(line)} 👍`);
        this._decline(st, [line.key]);
      }
    }
    msgs.push(...this._applyEdits(st, plan));
    msgs.push(...this._applyLooseNotes(st, plan, line));
    const papasNote = removePending ? this._fixPapas(st) : null;
    if (papasNote) msgs.push(papasNote);
    if (adds.length && !replaced) msgs.push(`Agregué ${this._join(adds.map(l => this._lineName(l)))} 👍`);
    st.pendingNote = [st.pendingNote, ...msgs].filter(Boolean).join('\n') || null;
    if (adds.length) {
      // "gajo, y una coca": además contestó la pregunta
      if (st.cart.includes(line)) {
        const head = t.slice(0, Math.min(...adds.map(l => l.pos)));
        const v = what === 'size' ? parser.resolveSize(p, head) : parser.resolveOption(this.menu, what, head);
        const ok = v && (what === 'size' ? this._sizesFor(line).some(sz => sz.nombre === v)
          : (what !== 'papas' || this._papasFor(line).includes(v)));
        if (ok) {
          if (what === 'size') line.size = v; else line.options[what] = v;
          line.missing = line.missing.filter(x => x !== what);
        }
      }
      this._take(st, adds);
    }
    // Solo dejó una indicación ("francesas, sin cebolla"): falta contestar la pregunta con las reglas de siempre
    // Si cambió algo de su combo, se le repite la pregunta, salvo que en el mismo mensaje la haya contestado
    if (!removePending && !adds.length && !plan.removes.length && !plan.sets.length && st.cart.includes(line)
      && (!hadCombo || (answer && line.missing.includes(what)))) return false;
    st.fails = 0;
    await this._askPendingOrMore(chat, st);
    return true;
  }

  // ── IA: interpreta lo que las reglas no entendieron ────────────────────
  _menuTextForAI() {
    const rows = [];
    for (const p of this.menu.productos) {
      if (!parser.isAvailable(p)) continue;
      if (p.key === 'papas_burger' && !this._papasTypes().length) continue;
      const price = p.tamanos && p.tamanos.length
        ? p.tamanos.filter(x => !x._ocultoWeb).map(x => `${x.nombre} ${fmt(x.precio)}`).join(' / ')
        : fmt(p.precio);
      const opts = (p.opciones || []).map(o => {
        const op = this.menu.opciones[o];
        if (!op) return '';
        const valores = o === 'papas' ? this._papasFor({ key: p.key }) : Object.keys(op.valores);
        return valores.length ? `${op.etiqueta.toLowerCase()}: ${valores.join(' o ')}` : '';
      }).filter(Boolean).join('; ');
      const desc = p.descripcion || p.detalle || '';
      const nota = p.key === 'papas_burger' ? ' (solo como complemento de hamburguesa u hot dog)' : '';
      rows.push(`- [${p.tipo}] ${p.nombre}${nota}: ${price}${opts ? ` | elegir ${opts}` : ''}${desc ? ` | ${String(desc).slice(0, 160)}` : ''}`);
    }
    return rows.join('\n');
  }

  /**
   * Pide a la IA que interprete el mensaje. Devuelve true si ya se contestó al cliente
   * (se anotó algo o se mandó una respuesta), false si hay que seguir con las reglas.
   */
  async _tryAI(chat, st, text) {
    if (!ai.isEnabled()) return false;
    const cart = this._priced(st).map(l => `${l.quantity} ${l.name}${this._lineExtras(l)}`).join(', ');
    const pending = st.state === 'ask_option' ? (st.cart[st.asking?.idx] || null) : null;
    let stateText = 'se le pidió que diga qué quiere pedir';
    if (st.state === 'more') stateText = 'ya tiene productos anotados; se le preguntó si desea agregar algo más';
    else if (st.state === 'ask_address') stateText = 'ya terminó de pedir y se le pidió su ubicación o dirección para el envío; todavía no la da. Si pregunta algo, contéstele en una frase, sin preguntarle qué se le antoja: el sistema le vuelve a pedir la dirección';
    else if (pending) {
      const q = this._questionFor(pending, st.asking.what, st).replace(/[*🍟]/g, '');
      stateText = `falta un dato de "${this._lineName(pending)}", que ya está anotado. PREGUNTA PENDIENTE: ${q}`;
    }
    const out = await ai.interpret({
      jid: chat.jid,
      text,
      negocio: this.menu.negocio,
      menuText: this._menuTextForAI(),
      rulesText: `- ${this._papasRule().replace(/[*🍟]/g, '').replace(/\n/g, '\n- ')}${this._mitadRule() ? `\n- ${this._mitadRule()}` : ''}${this._salsaRule(true) ? `\n- ${this._salsaRule(true)}` : ''}\n- ${this._comboRule().replace(/[*👍]/g, '')} Si lo nuevo cuesta menos, el precio del combo no baja.${this._dessertsAvailable() ? '' : '\n- Por ahora no hay postres (ni pay, pastel o cheesecake): si pide o pregunta por uno, dígale amablemente que por ahora no tenemos postres.'}`,
      scheduleText: SCHEDULE_TEXT,
      cartText: cart,
      stateText,
      history: (chat.messages || []).filter(m => m.text).slice(-9, -1),
    });
    if (!out) return false;
    return this._applyAI(chat, st, out, pending);
  }

  /**
   * Aplica lo que entendió la IA: qué quitar, la respuesta a la pregunta pendiente y qué agregar.
   * Los nombres pasan por el parser de siempre, así los precios salen del menú y no de la IA.
   */
  async _applyAI(chat, st, out, pending) {
    const msgs = [];
    let changed = false;
    const gone = [];
    const quitar = parser.normalize(out.quitar || '');
    if (quitar) {
      if (/^(?:todo|todos|el pedido|todo el pedido|pedido)$/.test(quitar)) { await this._cancelAll(chat, st); return true; }
      for (const l of parser.parseOrderText(this.menu, out.quitar)) {
        for (const c of this._cartMatches(st, l)) {
          if (!st.cart.includes(c)) continue;
          st.cart = st.cart.filter(x => x !== c);
          gone.push(c);
        }
      }
      if (gone.length) changed = true;
    }
    const stillPending = pending && st.cart.includes(pending);
    // La respuesta a lo que se le preguntaba ("las de cáscara" → Gajo)
    if (stillPending && out.opcion && st.asking.what === 'cambio') {
      const part = parser.comboParts(this.menu, pending)[pending.cambioSlot];
      const side = parser.parseOrderText(this.menu, out.opcion)
        .find(l => (this._product(l.key === 'papas_burger' ? 'papas' : l.key) || {}).tipo === 'complemento');
      const rep = part && part.now && side ? this._comboReplacement(side, part) : null;
      if (rep && rep.a) { this._setComboPart(st, pending, part.slot, rep.a, rep.tipo, rep.notice); changed = true; }
    } else if (stillPending && out.opcion) {
      const what = st.asking.what;
      const p = this._product(pending.key);
      const o = parser.normalize(out.opcion);
      let v = what === 'size' ? parser.resolveSize(p, o) : parser.resolveOption(this.menu, what, o);
      if (v && what === 'size' && !this._sizesFor(pending).some(sz => sz.nombre === v)) v = null;
      if (v && what === 'papas' && !this._papasFor(pending).includes(v)) v = null;
      if (!v && what === 'papas' && p.key !== 'papas' && p.key !== 'papas_burger' && /\bsin\b/.test(o)) v = parser.SIN_PAPAS;
      if (v) {
        if (what === 'size') pending.size = v; else pending.options[what] = v;
        pending.missing = pending.missing.filter(x => x !== what);
        if (v === parser.SIN_PAPAS) this._syncComboPapas(pending, null, true);
        changed = true;
      }
    }
    let added = [];
    if (out.pedido) {
      const plan = this._readEdits(st, out.pedido, stillPending ? pending : null);
      // "Combo Amigos en vez de aros papas M": cambio dentro de un combo que ya estaba anotado
      const comboMsgs = this._applyComboChanges(st, plan);
      if (comboMsgs.length) { msgs.push(...comboMsgs); changed = true; }
      let lines = plan.adds;
      // La IA repitió el producto por el que se preguntaba ("1 Combo Triple Dog con papas gajo"):
      // es la respuesta a la pregunta, no otro combo
      if (stillPending) {
        lines = lines.filter(l => {
          if (l.key !== pending.key || !pending.missing.length) return true;
          if (pending.missing.includes('size') && l.size && !l.sizeDefault && this._sizesFor(pending).some(sz => sz.nombre === l.size)) {
            pending.size = l.size; pending.missing = pending.missing.filter(x => x !== 'size'); changed = true;
          }
          for (const [k, v] of Object.entries(l.options || {})) {
            if (!pending.missing.includes(k)) continue;
            if (k === 'papas' && v !== parser.SIN_PAPAS && !this._papasFor({ key: pending.key }).includes(v)) continue;
            pending.options[k] = v; pending.missing = pending.missing.filter(x => x !== k); changed = true;
          }
          return false;
        });
      }
      if (st.state === 'more') {
        for (const l of lines) {
          if (l.key === 'coca' && l.missing.includes('size') && parser.sizeAvailable(this._product('coca'), '600 ml')) { l.size = '600 ml'; l.missing = l.missing.filter(x => x !== 'size'); }
        }
      }
      if (lines.length) {
        added = lines.map(l => this._lineName(l));
        this._take(st, lines);
        changed = true;
      }
    }
    if (gone.length) {
      const names = this._join(gone.map(c => this._lineName(c)));
      msgs.push(added.length ? `Listo, le cambio ${names} por ${this._join(added.map(n => `*${n}*`))} 👍` : `Listo, quité ${names} 👍`);
      if (!added.length) this._decline(st, gone.map(c => c.key));
      const papasNote = this._fixPapas(st);
      if (papasNote) msgs.push(papasNote);
    }
    if (changed) {
      st.fails = 0;
      st.genericQty = null;
      st.pendingNote = [...msgs, st.pendingNote].filter(Boolean).join('\n') || null;
      await this._askPendingOrMore(chat, st);
      return true;
    }
    if (out.respuesta) {
      st.fails = 0;
      // Sigue faltando el dato: se le vuelve a preguntar después de contestarle
      const again = stillPending ? `\n${this._questionFor(pending, st.asking.what, st)}`
        : (st.state === 'ask_address' ? '\n¿Me comparte su ubicación 📍 o su dirección?' : '');
      await this._say(chat, out.respuesta + again);
      return true;
    }
    return false;
  }

  async _maybeAnswer(chat, st, text, t) {
    const isQuestion = /\?/.test(String(text || '')) || QUESTION_RE.test(t);
    if (!isQuestion || ORDER_VERB_RE.test(t)) return false;
    const combo = await this._answerComboChange(chat, st, text, t);
    if (combo === 'answered') return true;
    if (combo === 'request') return false; // "¿me cambia los aros por papas?": lo hace el paso normal
    if (PAPAS_FAQ_RE.test(t) && PAPAS_ASK_RE.test(t)) {
      await this._say(chat, this._papasRule());
      return true;
    }
    // "¿cuántas salsas incluye?", "¿cuánto cuesta la salsa extra?" (si nombra una salsa, la está pidiendo)
    if (SALSA_WORD_RE.test(t) && SALSA_FAQ_RE.test(t) && this._salsaRule() && !parser.resolveSalsas(this.menu, t).list.length) {
      await this._say(chat, this._salsaRule());
      return true;
    }
    // "¿pueden ser mitad y mitad?" justo cuando se le pregunta el tipo de papas: es su respuesta
    const asked = st.state === 'ask_option' && st.asking && st.asking.what === 'papas' ? st.cart[st.asking.idx] : null;
    if (asked && parser.saysMitad(t) && this._papasFor(asked).includes(parser.MITAD)) return false;
    const lines = parser.parseOrderText(this.menu, text);
    if (!lines.length) return false;
    const keys = [...new Set(lines.map(l => l.key))].slice(0, 3);
    const parts = keys.map(k => this._productInfo(k)).filter(Boolean);
    // "¿las papas pueden ser mitad y mitad?"
    if (parser.saysMitad(t) && this._mitadEn(this._product('papas'))) {
      parts.unshift(this._papasTypes().length > 1 ? `Sí 👍 ${MITAD_SOLO}` : 'Por ahora no tenemos papas mitad y mitad 😔');
    }
    const canAdd = st.state === 'ordering' || st.state === 'more';
    if (canAdd) st.lastAsked = lines.filter(l => parser.isAvailable(this._product(l.key)));
    await this._say(chat, parts.join('\n\n') + (canAdd && st.lastAsked.length ? '\n\n¿Se lo anoto? 😊' : ''));
    return true;
  }

  /**
   * Preguntas sobre cambios en combos:
   *   "¿cuánto es cambiar los aros por papas?"  → dice la diferencia y pregunta si lo cambia
   *   "¿puedo pedir el combo amigos con papas en vez de aros?" → precio de ese combo y "¿se lo anoto así?"
   *   "¿se pueden hacer cambios en los combos?" → la regla, con un ejemplo
   * "¿Me cambia los aros por papas?" no es pregunta: es una petición y la atiende el paso normal.
   * @returns {'answered'|'request'|null}
   */
  async _answerComboChange(chat, st, text, t) {
    const pending = st.state === 'ask_option' ? (st.cart[st.asking?.idx] || null) : null;
    const plan = this._readEdits(st, text, pending);
    if (plan.comboChanges.length) {
      const ch = plan.comboChanges.find(c => c.slots.length && st.cart.includes(c.target));
      if (!ch || !PRICE_Q_RE.test(t)) return 'request';
      // Precio del cambio, sin hacerlo todavía
      const idx = st.cart.indexOf(ch.target);
      const antes = parser.priceLine(this.menu, ch.target);
      const prueba = { ...ch.target, options: { ...ch.target.options }, missing: [...ch.target.missing], cambios: ch.cambios };
      const despues = parser.priceLine(this.menu, prueba);
      const partes = parser.comboParts(this.menu, prueba).filter(x => ch.slots.includes(x.slot));
      const que = this._join(partes.map(x => (x.changed ? parser.changeText(this.menu, x) : `${parser.partName(this.menu, x.orig)} como viene`)));
      const dif = despues.unitPrice - antes.unitPrice;
      const cuanto = dif > 0 ? `son +${fmt(dif)}` : (dif < 0 ? `son ${fmt(-dif)} menos` : 'no cambia el precio');
      st.changeAsked = { idx, key: ch.target.key, cambios: ch.cambios, slots: ch.slots, tipo: ch.tipo, sinPapas: false, at: Date.now() };
      await this._say(chat, `En su ${antes.name}, ${que}: ${cuanto} (quedaría en ${fmt(despues.unitPrice)}${ch.target.qty > 1 ? ' c/u' : ''}). ¿Se lo cambio? 😊`);
      return 'answered';
    }
    const nuevos = plan.adds.filter(l => l.cambios && l.cambios.length);
    if (nuevos.length) {
      const canAdd = st.state === 'ordering' || st.state === 'more';
      const rows = nuevos.map((l) => {
        const pl = parser.priceLine(this.menu, l);
        return `*${pl.name}* con ${pl.cambiosPrecio.join(', ')}: *${fmt(pl.unitPrice)}*`;
      });
      if (canAdd) st.lastAsked = nuevos;
      await this._say(chat, rows.join('\n') + (canAdd ? '\n¿Se lo anoto así? 😊' : ''));
      return 'answered';
    }
    if (plan.adds.some(l => l.cambioSlot != null)) return 'request';
    if (COMBO_CHANGE_Q_RE.test(t) && COMBO_WORD_RE.test(t)) {
      await this._say(chat, `Sí 🙌 ${this._comboRule()}`);
      return 'answered';
    }
    return null;
  }

  /** Tras "¿se lo cambio?" (preguntó cuánto costaba un cambio en su combo): "sí" lo hace, "no" lo deja como está. */
  async _onChangeAsked(chat, st, t) {
    const ask = st.changeAsked;
    if (!ask) return false;
    st.changeAsked = null;
    const line = (st.cart || [])[ask.idx];
    if (!line || line.key !== ask.key || Date.now() - (ask.at || 0) > 30 * MIN) return false;
    if (CHANGE_YES_RE.test(t)) {
      const note = this._commitComboChanges(line, { ...ask, notices: [] });
      this._declineChanged(st, line);
      st.pendingNote = [st.pendingNote, note].filter(Boolean).join('\n') || null;
      st.fails = 0;
      await this._askPendingOrMore(chat, st);
      return true;
    }
    if (PLAIN_NO_RE.test(t) || /^(?:no+|nel|mejor no|asi no|dejalo|dejelo)\b/.test(t)) {
      st.pendingNote = [st.pendingNote, 'Va, se queda como está 👍'].filter(Boolean).join('\n');
      await this._askPendingOrMore(chat, st);
      return true;
    }
    return false;
  }

  /** "-reset": olvidar todo del chat para probar como cliente nuevo. */
  _testReset(chat) {
    chat.pedidoBot = { state: 'idle', cart: [], skipLookup: true, updatedAt: Date.now() };
    chat.botPaused = false;
    this.wa._scheduleChatsSave();
  }

  // ── Envío de mensajes (se marcan como del bot para no confundirlos con Joel) ──
  _newId() { return '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase(); }

  async _send(chat, content, logExtra = {}) {
    const sock = this.wa.sock;
    if (!sock || !this.wa.connected) throw new Error('WhatsApp no conectado');
    const id = this._newId();
    this.botMsgIds.add(id);
    if (this.botMsgIds.size > 500) this.botMsgIds.delete(this.botMsgIds.values().next().value);
    const res = await sock.sendMessage(chat.jid, content, { messageId: id });
    this.wa._pushMessage(chat, {
      id,
      ts: Date.now(),
      fromMe: true,
      bot: true,
      type: content.image ? 'image' : 'text',
      text: content.text || content.caption || '',
      imageUrl: logExtra.imageUrl || null,
    });
    return (res && res.key && res.key.id) || id; // con la API oficial, el id que pone Meta (sirve para saber a qué aviso contestan)
  }
  _say(chat, text) { return this._send(chat, { text }); }

  async _sendMenu(chat) {
    // 1) Imágenes subidas desde el panel (data/menu-images); 2) las del repo (img/menu-whatsapp)
    let sent = 0;
    for (const img of this.wa.listMenuImages()) {
      try {
        await this._send(chat, { image: fs.readFileSync(img.absPath), caption: img.caption || '', mimetype: img.mimetype },
          { imageUrl: `/api/whatsapp/menu-images/${encodeURIComponent(img.filename)}` });
        sent++;
      } catch (e) { console.error('[WA bot] Imagen menú:', e.message); }
    }
    if (sent) return;
    for (const rel of this.menu.imagenesMenu || []) {
      const abs = path.join(ROOT, rel);
      if (!fs.existsSync(abs)) continue;
      try {
        await this._send(chat, { image: fs.readFileSync(abs), mimetype: 'image/jpeg' }, { imageUrl: '/' + rel });
        sent++;
      } catch (e) { console.error('[WA bot] Imagen menú:', e.message); }
    }
    if (!sent) await this._say(chat, 'Puede ver el menú completo en *srsburger.com* 🍔');
  }

  // ── Mensajes propios (fromMe) ─────────────────────────────────────────
  /** Llamar con cada mensaje fromMe. Si no lo mandó el bot, alguien del negocio tomó el chat. */
  onOwnMessage(chat, m) {
    const id = m?.key?.id;
    if (!id || this.botMsgIds.has(id)) return;
    // "-reset" escrito desde el teléfono del negocio en ese chat
    if (RESET_TEST_RE.test(this.wa._extractText(m.message || {}))) { this._testReset(chat); return; }
    const ts = m.messageTimestamp ? Number(m.messageTimestamp) * 1000 : Date.now();
    if (Date.now() - ts > 2 * MIN) return; // historial viejo
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });
    st.humanUntil = Date.now() + HUMAN_PAUSE_MS;
    delete st.handoffAt; // ya lo atendió una persona
    this.wa._scheduleChatsSave();
  }

  /**
   * Pasa el chat a una persona. El bot se calla unos minutos; si nadie del negocio contestó
   * y el cliente vuelve a escribir, el bot regresa solo (antes el chat quedaba mudo para siempre).
   */
  async _handOff(chat, st, msg) {
    if (!AFTER_ORDER_STATES.includes(st.state)) this._reset(st);
    st.humanUntil = Date.now() + HANDOFF_PAUSE_MS;
    st.handoffAt = Date.now();
    this.wa.emit('order-bot-error', { jid: chat.jid });
    await this._say(chat, msg);
    this._touch(st);
  }

  // ── Mensajes del cliente ──────────────────────────────────────────────
  async handle(chat, m, text) {
    if (!this.isEnabled() || !this.menu) return false;

    // Pruebas: "-reset" olvida la conversación y lo trata como cliente nuevo
    if (RESET_TEST_RE.test(String(text || ''))) {
      this._testReset(chat);
      try { await this._say(chat, '🔄 Listo, olvidé esta conversación (modo prueba). Escriba algo para empezar como cliente nuevo.'); } catch (_) {}
      return true;
    }
    // El número del dueño es solo de administrador: sus respuestas a los avisos ("60" = costo de envío); nunca pide como cliente
    if (this.owner.isOwnerChat(chat)) return await this.owner.handleOwnerMessage(chat, m, text);
    if (chat.botPaused) return true;
    this._refreshLiveMenu();

    const now = Date.now();
    const st = chat.pedidoBot || (chat.pedidoBot = { state: 'idle' });
    const loc = m?.message?.locationMessage || m?.message?.liveLocationMessage || null;
    const pin = this._pinFrom(loc);

    // Si alguien del negocio tomó el chat a mano, el bot no se mete (tampoco fuera de horario)
    if (st.humanUntil && now < st.humanUntil) {
      // …pero la ubicación que mande el cliente sí se guarda en su pedido, sin contestarle
      if (pin && this._hasLiveOrder(st, now)) {
        try { await this._onLatePin(chat, st, pin); } catch (e) { console.warn('[WA bot] Ubicación:', e.message); }
      }
      return true;
    }

    // Caducar conversaciones viejas (antes de ver el horario: un pedido de otro día ya no está "en curso")
    const age = now - (st.updatedAt || 0);
    if (['ask_name', 'ordering', 'ask_option', 'more', 'ask_address'].includes(st.state) && age > CART_EXPIRE_MS) this._reset(st);
    if (['awaiting_shipping', 'confirm_order', 'ask_payment', 'ask_cash', 'await_receipt'].includes(st.state) && age > WAITING_EXPIRE_MS) this._reset(st);
    if (st.state === 'done' && age > DONE_QUIET_MS) this._reset(st);

    // Fuera de horario: avisa el horario y manda el menú, pero NO levanta pedidos.
    // Los pedidos que ya estaban en curso siguen su flujo.
    const enCurso = ['awaiting_shipping', 'confirm_order', 'ask_payment', 'ask_cash', 'await_receipt', 'done'].includes(st.state);
    if (!enCurso && this._closedNow()) {
      await this._sayClosed(chat, st, now);
      return true;
    }

    // Fotos y documentos: solo interesa el comprobante de la transferencia; lo demás lo ve una persona
    const mo = m?.message || {};
    const media = mo.imageMessage || mo.documentMessage || null;
    if (media) {
      if (st.state === 'await_receipt' || (st.state === 'done' && st.receiptPending)) {
        try { await this._onReceipt(chat, st); } catch (e) { console.error('[WA bot] Comprobante:', e.message); }
        return this._touch(st);
      }
      if (!String(media.caption || '').trim()) return true;
    }
    // Notas de voz: el bot no las puede escuchar
    if (mo.audioMessage) {
      if (!['awaiting_shipping', 'done'].includes(st.state) && (!st.audioNoticeAt || now - st.audioNoticeAt > REMINDER_COOLDOWN_MS)) {
        st.audioNoticeAt = now;
        this.wa._scheduleChatsSave();
        try { await this._say(chat, 'Disculpe 🙏 Por aquí no puedo escuchar audios. ¿Me lo escribe, por favor?'); } catch (e) { console.error('[WA bot] Aviso de audio:', e.message); }
      }
      return true;
    }
    if (mo.stickerMessage || mo.videoMessage || mo.contactMessage || mo.contactsArrayMessage || mo.reactionMessage || mo.pollCreationMessage || mo.pollCreationMessageV3) return true;
    // Con faltas de ortografía corregidas hacia el menú ("efetivo", "amburgesa"); el nombre y la dirección se dejan tal cual
    const t = ['ask_name', 'ask_address', 'ask_cash'].includes(st.state) ? parser.normalize(text) : parser.fixTypos(this.menu, parser.normalize(text));
    if (!t && !loc) return true; // stickers, audios… los ve Joel

    try {
      // Ubicación mientras todavía está pidiendo: se guarda y se usa al cerrar el pedido
      if (loc && this._isEarlyForPin(st)) {
        await this._onEarlyPin(chat, st, pin);
        return this._touch(st);
      }

      // Ubicación con el pedido ya creado: se agrega al pedido ("Ver ubicación" abre el punto exacto)
      if (pin && this._hasLiveOrder(st, now)) {
        const waiting = st.state === 'awaiting_shipping';
        const closed = waiting || st.state === 'done'; // en los demás pasos, después se repite la pregunta pendiente
        // Si el total ya se mandó, el negocio revisa que el envío siga siendo el correcto
        const saved = await this._onLatePin(chat, st, pin, waiting ? '' : 'El cliente mandó su ubicación después del total. Revise que el envío sea el correcto.');
        if (saved === 'saved') {
          if (waiting) st.lastReminderAt = now;
          await this._say(chat, waiting ? 'Ubicación recibida 📍 En un momento le mando el total.' : (closed ? 'Ubicación recibida 📍 Ya quedó en su pedido 🙌' : 'Ubicación recibida 📍'));
        }
        if (saved && closed) return true; // sin tocar updatedAt: el pedido caduca a su hora
      }

      // Pedir a una persona
      if ((HUMAN_RE.test(t) || HUMAN_RE.test(parser.normalize(text))) && !['awaiting_shipping', 'done'].includes(st.state)) {
        await this._handOff(chat, st, 'Claro 🙌 En un momento le atiende una persona.');
        return true;
      }

      // Horario / "¿dónde están?": solo servicio a domicilio (no se da la dirección del local)
      if (['idle', 'ordering', 'more'].includes(st.state)) {
        let reply = null;
        if (/\b(horario|a que hora|hasta que hora|abren|cierran)\b/.test(t)) reply = `🕐 ${SCHEDULE_TEXT}.`;
        else if (/(donde (estan|se ubican|quedan|se encuentran)|su (direccion|ubicacion)|(ir|pasar) por|recoger|sucursal|para llevar|comer ahi)/.test(t)) {
          reply = 'Por ahora solo tenemos *servicio a domicilio* 🛵 Le llevamos su pedido hasta su casa.';
        }
        if (reply) {
          await this._say(chat, reply);
          if (st.state === 'idle') await this._start(chat, st, '');
          return this._touch(st);
        }
      }

      // "¿Tienen postres?" sin ninguno a la venta (ocultos en el Admin): se le dice y se sigue
      let startNote = null;
      if (['idle', 'ask_name', 'ordering', 'more', 'ask_option'].includes(st.state)) {
        const postre = this._noDessert(st, text, t);
        if (postre && postre.only) { await this._answerNoDessert(chat, st); return this._touch(st); }
        // También pidió otra cosa: el aviso va primero (con el saludo, si apenas empieza)
        if (postre && st.state === 'idle') startNote = NO_DESSERTS;
        else if (postre && st.state !== 'ask_name') await this._say(chat, NO_DESSERTS);
      }

      // Preguntas sobre el menú (qué trae, cuánto cuesta, si incluye papas)
      if (['idle', 'ordering', 'more', 'ask_option'].includes(st.state) && await this._maybeAnswer(chat, st, text, t)) {
        if (st.state === 'idle') await this._start(chat, st, '', startNote);
        else if (st.state === 'ask_option' && st.cart[st.asking?.idx]) await this._say(chat, this._questionFor(st.cart[st.asking.idx], st.asking.what, st));
        return this._touch(st);
      }

      switch (st.state) {
        case 'idle': await this._start(chat, st, text, startNote); break;
        case 'ask_name': await this._onName(chat, st, text); break;
        case 'ordering': await this._onOrdering(chat, st, text, t); break;
        case 'ask_option': await this._onOption(chat, st, text, t); break;
        case 'more':
          // Una ubicación en "¿algo más?" quiere decir que ya es todo
          if (loc) { st.fails = 0; st.state = 'ask_address'; await this._onAddress(chat, st, text, loc); }
          else await this._onMore(chat, st, text, t);
          break;
        case 'ask_address': await this._onAddress(chat, st, text, loc); break;
        case 'confirm_order': await this._onConfirm(chat, st, text, t); break;
        case 'ask_payment': await this._onPayment(chat, st, text, t); break;
        case 'ask_cash': await this._onCash(chat, st, text, t); break;
        case 'await_receipt': await this._onAwaitReceipt(chat, st, text, t); break;
        case 'awaiting_shipping':
          // "no, es otra dirección", "ya no vivo ahí": la que mande ahora reemplaza a la anterior
          if (st.orderId && !loc && this._wantsOtherAddress(text)) {
            st.addressChange = true;
            st.lastReminderAt = now;
            this.wa._scheduleChatsSave();
            await this._say(chat, 'Claro 🙌 ¿Me comparte la nueva ubicación 📍 o me escribe la dirección (calle, número y colonia)?');
            await this._orderNotice(st, ADDRESS_CHANGE_NOTICE); // que no se ponga el envío con la dirección anterior
            return true;
          }
          // El pedido ya está en Control de envíos: un cambio lo ajusta una persona
          if (!st.changeAskedAt && (EDIT_HINT_RE.test(t) || parser.parseOrderText(this.menu, text).length)) {
            st.changeAskedAt = now;
            this.wa.emit('order-bot-error', { jid: chat.jid });
            await this._savePayment(st, { waNeedsHuman: `El cliente quiere cambiar su pedido: "${String(text || '').replace(/<[^>]*>/g, '').slice(0, 120)}". Escríbale por WhatsApp.` });
            await this._say(chat, 'Con gusto 🙌 Su pedido ya está en cocina; en un momento una persona le confirma el cambio.');
            return this._touch(st);
          }
          // "casa azul con portón negro", "entre Hidalgo y Juárez": una referencia más para el repartidor
          if (st.orderId && !loc && await this._onAddressDetail(chat, st, text)) return true;
          if (!st.lastReminderAt || now - st.lastReminderAt > REMINDER_COOLDOWN_MS) {
            st.lastReminderAt = now;
            await this._say(chat, 'Ya tenemos su pedido 🙌 En un momento le mando el total.');
          }
          return true; // no actualizar updatedAt para que caduque bien
        case 'done': return await this._onDone(chat, st, text, t);
        default:
          return true;
      }
    } catch (e) {
      console.error('[WA bot] Error:', e.message);
    }
    this._touch(st);
    return true;
  }

  /**
   * Pedido ya terminado. Qué quiere el cliente con este mensaje:
   * 'new' pedir otra vez · 'change' agregar o cambiar algo del que ya hizo · 'greet' solo saluda · null (lo ve una persona).
   */
  _afterOrderIntent(st, text, t) {
    const change = ORDER_CHANGE_RE.test(t);
    if (!change && NEW_ORDER_RE.test(t)) return 'new'; // lo dice con todas sus letras
    if (PAST_ORDER_RE.test(t)) return null;
    if (change) return 'change';
    if (MENU_ASK_RE.test(t)) return 'new';
    const lines = parser.parseOrderText(this.menu, text);
    const generic = !lines.length && GENERIC_BURGER_RE.test(t);
    const invited = !!st.reorderAskedAt;
    if (!lines.length && !generic) {
      if (invited && REORDER_YES_RE.test(t)) return 'new';
      return GREETING_ONLY_RE.test(t) ? 'greet' : null;
    }
    if (ADD_MORE_RE.test(t)) return 'change';
    if (invited || ORDER_VERB_ANY_RE.test(t)) return 'new';
    const first = generic ? t.search(GENERIC_BURGER_RE) : Math.min(...lines.map(l => l.pos));
    return BARE_ORDER_LEAD_RE.test(t.slice(0, first)) ? 'new' : null;
  }

  /**
   * Pedido ya terminado: lo que escriba el cliente lo ve una persona y el bot no se mete, salvo que
   * quiera pedir otra vez (empieza un pedido nuevo), salude (se le invita una vez) o quiera
   * agregar o cambiar algo del pedido que ya hizo (se avisa al negocio una vez).
   * No toca updatedAt: el pedido terminado caduca a su hora.
   */
  async _onDone(chat, st, text, t) {
    const intent = this._afterOrderIntent(st, text, t);
    // Fuera de horario no se empieza otro pedido (el que ya hizo sigue su curso): a quien quiere pedir
    // se le avisa cuándo se abre, y al que solo saluda no se le invita a pedir.
    if ((intent === 'new' || intent === 'greet') && this._closedNow()) {
      if (intent === 'new') await this._sayClosed(chat, st, Date.now(), true);
      return true;
    }
    if (intent === 'new') {
      this._reset(st);
      await this._start(chat, st, text);
      return this._touch(st);
    }
    if (intent === 'change' && !st.doneChangeAt) {
      st.doneChangeAt = Date.now();
      this.wa.emit('order-bot-error', { jid: chat.jid });
      await this._savePayment(st, { waNeedsHuman: `El cliente escribió sobre su pedido: "${String(text || '').replace(/<[^>]*>/g, '').slice(0, 120)}". Escríbale por WhatsApp.` });
      await this._say(chat, 'Con gusto 🙌 En un momento le atiende una persona para ayudarle con su pedido.');
      this.wa._scheduleChatsSave();
    } else if (intent === 'greet' && !st.reorderAskedAt) {
      st.reorderAskedAt = Date.now();
      await this._say(chat, '¡Hola de nuevo! 😊 Si gusta hacer *otro pedido*, dígame qué se le antoja 🍔');
      this.wa._scheduleChatsSave();
    }
    return true;
  }

  _touch(st) { st.updatedAt = Date.now(); this.wa._scheduleChatsSave(); return true; }

  /** ¿Está cerrado ahora? Con `respetarHorario: false` en la config el bot atiende a cualquier hora. */
  _closedNow() { return this._manualClosed() || (this._config.respetarHorario !== false && !isOpenNow()); }

  /** El dueño mandó "cerrar" desde su número: cerrado hasta la próxima apertura (sin contar hoy). */
  _manualClosed() {
    const until = Date.parse(this._config.cerradoHasta || '');
    return Number.isFinite(until) && Date.now() < until;
  }
  /** true: cerrar por hoy; false: volver al horario normal. Se guarda en data/wa-order-bot.json (aguanta reinicios). */
  setClosedToday(closed) {
    delete this._config.mensajeCerrado; // un mensaje especial (p. ej. Navidad) solo vale para el cierre en que se puso
    if (closed) this._config.cerradoHasta = new Date(nextOpeningAfterToday()).toISOString();
    else delete this._config.cerradoHasta;
    try {
      fs.mkdirSync(path.dirname(BOT_CONFIG_FILE), { recursive: true });
      fs.writeFileSync(BOT_CONFIG_FILE, JSON.stringify(this._config, null, 2));
    } catch (e) { console.error('[WA bot] No se pudo guardar config:', e.message); }
    return closed ? openingTextAt(Date.parse(this._config.cerradoHasta)) : nextOpeningText(new Date(), false);
  }

  /**
   * Fuera de horario: aviso con el horario y el menú (máximo cada 30 min por chat) y, entre medio,
   * un recordatorio corto (máximo cada 2 min). `keepState`: no olvida la conversación (pedido ya terminado).
   */
  async _sayClosed(chat, st, now, keepState = false) {
    const manual = this._manualClosed();
    // Cerrado a mano: se abre cuando dice `cerradoHasta` (p. ej. todo el 24 de dic hasta el 25 a las 6 PM)
    const abre = manual ? openingTextAt(Date.parse(this._config.cerradoHasta)) : nextOpeningText(new Date(), false);
    const sinServicioHoy = manual && !abre.startsWith('hoy'); // el día que reabre dice "estamos cerrados y abrimos hoy"
    try {
      if (!st.closedNoticeAt || now - st.closedNoticeAt > CLOSED_MENU_MS) {
        if (!keepState && !['idle', 'ask_name'].includes(st.state)) this._reset(st); // un carrito a medias no se queda abierto
        st.closedNoticeAt = now;
        st.closedReminderAt = now;
        this.wa._scheduleChatsSave();
        const especial = sinServicioHoy && String(this._config.mensajeCerrado || '').trim(); // texto propio del dueño, p. ej. Navidad
        const intro = especial ? especial : sinServicioHoy ? `¡Hola! 😊 Por hoy ya no tenemos servicio 🙏${abre ? ` Abrimos ${abre}.` : ''}` : `¡Hola! 😊 Por ahora estamos cerrados${abre ? ` y abrimos ${abre}` : ''}.`;
        await this._say(chat, `${intro}\nNuestro horario: ${SCHEDULE_TEXT}.\n\nLe comparto el menú para que lo vaya viendo 🍔`);
        await this._sendMenu(chat);
        await this._say(chat, `Para pedir, escríbanos ${abre || 'en nuestro horario'} y con gusto tomamos su pedido 🙌`);
      } else if (!st.closedReminderAt || now - st.closedReminderAt > CLOSED_REMINDER_MS) {
        st.closedReminderAt = now;
        this.wa._scheduleChatsSave();
        const especial = sinServicioHoy && String(this._config.mensajeCerrado || '').trim();
        if (especial) await this._say(chat, especial);
        else await this._say(chat, `${sinServicioHoy ? 'Por hoy ya no tenemos servicio' : 'Por ahora estamos cerrados'} y no podemos tomar pedidos 🙏 Abrimos ${abre || 'en nuestro horario'}. Arriba le dejé el menú.`);
      }
    } catch (e) { console.error('[WA bot] Aviso de cerrado:', e.message); }
  }

  _reset(st) {
    const keep = { name: st.name, registered: st.registered, address: st.address };
    if (st.address && st.coords) keep.coords = st.coords; // el pin de esa dirección, para "la misma"
    for (const k of Object.keys(st)) delete st[k];
    Object.assign(st, keep, { state: 'idle', cart: [] });
  }

  async _lookupName(phone10) {
    try {
      const manual = await store.getDoc(`manual_customers/p_${encodeURIComponent(phone10)}`);
      if (manual && manual.name) {
        // El pin guardado solo vale para la dirección con la que se guardó (la dirección se puede editar en la web)
        const coords = manual.waPin && manual.waPin.address === manual.address ? validCoords(manual.waPin) : null;
        return { name: manual.name, address: manual.address || '', coords };
      }
      const uniq = await store.getDoc(`unique_phones/${encodeURIComponent(phone10)}`);
      if (uniq && uniq.uid) {
        const cli = await store.getDoc(`clientes/${uniq.uid}`);
        if (cli && cli.nombre) return { name: cli.nombre, clienteId: uniq.uid };
      }
    } catch (e) { console.warn('[WA bot] Buscar cliente:', e.message); }
    return null;
  }

  /** Registro en la web: lista de clientes (manual_customers, misma que Pedido manual / Clientes). */
  async _registerClient(chat, st) {
    const phone10 = phone10FromJid(chat.jid);
    if (!phone10 || !st.name) return;
    try {
      const id = `p_${encodeURIComponent(phone10)}`;
      const existing = await store.getDoc(`manual_customers/${id}`);
      const now = new Date();
      const data = {
        name: st.name,
        nameLower: st.name.toLowerCase(),
        phone: phone10,
        phoneDigits: phone10,
        origen: existing?.origen || 'whatsapp',
        updatedAt: now,
      };
      if (st.address) {
        data.address = st.address;
        // El pin de esa dirección, para que "la misma" vuelva a abrir el punto exacto en Control de envíos
        data.waPin = st.coords ? { address: st.address, lat: st.coords.lat, lng: st.coords.lng } : null;
      } else if (!existing) data.address = '';
      if (!existing) data.createdAt = now;
      await store.mergeDoc(`manual_customers/${id}`, data);
      st.registered = true;
    } catch (e) { console.warn('[WA bot] Registrar cliente:', e.message); }
  }

  // ── Pasos ─────────────────────────────────────────────────────────────
  /** @param {string|null} note aviso que va antes de la primera pregunta ("Por ahora no tenemos postres") */
  async _start(chat, st, text, note = null) {
    st.cart = [];
    st.fails = 0;
    st.pendingNote = note || null;
    st.declined = [];
    st.orderNote = null;
    // "una premium sin cebolla, sin papas": lo que dice que NO quiere no se anota
    const plan = this._readEdits(st, text);
    const firstLines = plan.adds;
    if (plan.declined.length) this._decline(st, plan.declined.map(l => l.key));
    this._take(st, firstLines);
    this._applyLooseNotes(st, plan);
    st.askBurger = !plan.genericNeg.has('burger') && this._isGenericBurger(st, parser.normalize(text), firstLines);

    if (!st.name && !st.skipLookup) {
      const found = await this._lookupName(phone10FromJid(chat.jid));
      if (found) { st.name = found.name; st.clienteId = found.clienteId; if (found.address && !st.address) { st.address = found.address; st.coords = found.coords || null; } st.registered = true; }
    }

    if (!st.name) {
      st.state = 'ask_name';
      // El aviso se da desde el saludo (lo demás de pendingNote se dice al anotar)
      if (note && st.pendingNote) st.pendingNote = st.pendingNote.split('\n').filter(x => x !== note).join('\n') || null;
      await this._say(chat, `¡Hola! 😊 Bienvenido a *${this.menu.negocio}* 🍔${note ? `\n${note}` : ''}\n¿Me regala su nombre?`);
      return;
    }
    const first = st.name.split(' ')[0];
    // Regresa de un "le paso con una persona" sin que nadie del negocio contestara
    const waited = st.handoffAt && Date.now() - st.handoffAt < 3 * HOUR;
    delete st.handoffAt;
    const hola = waited ? `Disculpe la espera, ${first} 🙏 Con gusto le tomo su pedido.` : `¡Hola, ${first}! 👋`;
    if (st.cart.length) {
      await this._say(chat, hola);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, waited ? `${hola} Le paso el menú 👇` : `¡Hola, ${first}! 👋 Le paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _askOrder(chat, st) {
    await this._sendMenu(chat);
    st.state = 'ordering';
    const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
    st.pendingNote = null;
    if (st.askBurger) {
      st.askBurger = false;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    await this._say(chat, note + '¿Qué se le antoja? 😋');
  }

  async _onName(chat, st, text) {
    const lines = parser.parseOrderText(this.menu, text, { fuzzy: false }); // un nombre no se "corrige" hacia el menú
    if (lines.length) {
      this._take(st, lines);
      await this._say(chat, '¡Anotado! 📝 ¿A nombre de quién?');
      return;
    }
    if (this._isGenericBurger(st, parser.normalize(text), lines)) {
      st.askBurger = true;
      await this._say(chat, 'Claro 🍔 Primero, ¿me regala su nombre?');
      return;
    }
    const name = cleanName(text);
    if (!name) {
      await this._say(chat, '¿Me regala su nombre, por favor? 😊');
      return;
    }
    st.name = name;
    this._registerClient(chat, st); // sin esperar
    const first = name.split(' ')[0];
    if (st.cart && st.cart.length) {
      await this._say(chat, `Mucho gusto, ${first} 🙌`);
      await this._askPendingOrMore(chat, st);
    } else {
      await this._say(chat, `Mucho gusto, ${first} 🙌 Le paso el menú 👇`);
      await this._askOrder(chat, st);
    }
  }

  async _onOrdering(chat, st, text, t) {
    if (await this._onChangeAsked(chat, st, t)) return;
    if (RESET_RE.test(t)) { st.cart = []; await this._say(chat, 'Listo, sin pedido 👍 Aquí estamos cuando guste.'); this._reset(st); return; }
    if ((YES_RE.test(t) || ACCEPT_ASKED_RE.test(t)) && st.lastAsked && st.lastAsked.length) {
      const asked = st.lastAsked; st.lastAsked = null;
      this._take(st, asked);
      return this._askPendingOrMore(chat, st);
    }
    if (/\b(menu|carta)\b/.test(t)) { await this._askOrder(chat, st); return; }
    // "no quiero hamburguesa, un hot dog sin cebolla": lo negado no se anota; las indicaciones sí
    const plan = this._readEdits(st, text);
    const editMsgs = this._applyEdits(st, plan);
    let lines = plan.adds;
    const negOnly = !lines.length && (plan.declined.length > 0 || plan.genericNeg.size > 0);
    const fromAsked = this._linesFromLastAsked(st, text, t, lines);
    if (fromAsked) lines = fromAsked;
    if (!plan.genericNeg.has('burger') && this._isGenericBurger(st, t, lines)) {
      if (lines.length) { st.fails = 0; this._take(st, lines); }
      const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
      st.pendingNote = null;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    if (!lines.length && !negOnly) lines = this._pickBurgerByWord(t);
    this._applyGenericQty(st, t, lines);
    if (lines.length) editMsgs.push(...this._applyLooseNotes(st, plan));
    if (editMsgs.length) st.pendingNote = [st.pendingNote, ...editMsgs].filter(Boolean).join('\n');
    // Solo corrigió algo de lo que ya tenía anotado: se le muestra cómo quedó
    if (!lines.length && plan.changed && (st.cart || []).length) { st.fails = 0; return this._askPendingOrMore(chat, st); }
    if (!lines.length) {
      if (negOnly) {
        await this._say(chat, 'Va 👍 ¿Qué le gustaría pedir? 😊');
        return;
      }
      if (NO_RE.test(t) && !(st.cart || []).length) {
        await this._say(chat, 'Va 👍 Aquí estamos cuando guste.');
        this._reset(st);
        return;
      }
      if (await this._tryAI(chat, st, text)) return;
      return this._notUnderstood(chat, st, 'Perdón, no lo encontré en el menú 😅 ¿Me lo escribe como aparece? Ej: *1 Premium*.');
    }
    st.fails = 0;
    this._take(st, lines);
    await this._askPendingOrMore(chat, st);
  }

  /**
   * Después de "¿qué trae la premium?": "1 con papas" / "dame 2" se refiere a ese producto.
   * Devuelve los renglones a agregar o null.
   */
  _linesFromLastAsked(st, text, t, lines) {
    const asked = st.lastAsked;
    if (!asked || !asked.length) return null;
    const onlyPapas = lines.every(l => l.key === 'papas' || l.key === 'papas_burger');
    if (!onlyPapas) return null;
    const qm = /^\s*(\d{1,2}|una?|uno|dos|tres|cuatro|cinco)\b/.exec(t);
    const words = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
    if (!qm && !lines.length && !YES_RE.test(t)) return null;
    const qty = qm ? (Number(qm[1]) || words[qm[1]] || 1) : null;
    const out = asked.map(l => ({ ...l, qty: qty || l.qty, options: { ...l.options }, missing: [...l.missing] }));
    const isMain = out.some(l => ['burger', 'hotdog'].includes(this._product(l.key)?.tipo));
    for (const l of lines) {
      if (isMain && /con papas|papas/.test(t)) {
        out.push({ ...l, key: 'papas_burger', size: null, qty: qty || 1, missing: l.options.papas ? [] : ['papas'] });
      } else {
        out.push(l);
      }
    }
    st.lastAsked = null;
    return out;
  }

  /** Agrega renglones: quita lo no disponible y aplica la regla de papas complemento. */
  _take(st, lines) {
    st.lastAsked = null;
    const { ok, note } = this._filterAvailable(lines);
    // Combos pedidos con cambios: se le dice cómo quedó y lo que cambió ya no se le ofrece
    const cambioNotes = ok.map(l => l.cambioNota).filter(Boolean);
    for (const l of ok) this._declineChanged(st, l);
    const salsaNote = this._salsaExtraNote(st, ok);
    this._addLines(st, ok);
    const papasNote = this._fixPapas(st);
    const autoNote = this._autoFill(st);
    const notes = [st.pendingNote, note, ...cambioNotes, autoNote, papasNote, salsaNote].filter(Boolean);
    st.pendingNote = notes.length ? notes.join('\n') : null;
  }

  async _notUnderstood(chat, st, msg) {
    st.fails = (st.fails || 0) + 1;
    if (st.fails >= 3) {
      await this._handOff(chat, st, 'Le paso con una persona para ayudarle 🙌 En un momento le responden.');
      return;
    }
    await this._say(chat, st.fails === 2 ? `${msg}\nSi prefiere, escriba *asesor*.` : msg);
  }

  _addLines(st, lines) {
    st.cart = st.cart || [];
    for (const l of lines) {
      // Sumar a un renglón igual ya completo
      const same = st.cart.find(c => c.key === l.key && c.size === l.size && !c.missing.length && !l.missing.length
        && !c.salsaSplit && !l.salsaSplit && !l.salsaMas && (c.nota || '') === (l.nota || '') && sameOptions(c.options, l.options)
        && JSON.stringify(c.cambios || []) === JSON.stringify(l.cambios || []));
      if (same) same.qty += l.qty;
      else {
        const line = { key: l.key, qty: l.qty, size: l.size, options: { ...l.options }, missing: [...l.missing] };
        if (l.nota) line.nota = l.nota; // "sin cebolla"
        // Combo con cambios: "en vez de aros, papas M"
        if (l.cambios && l.cambios.length) line.cambios = l.cambios.map(c => ({ slot: c.slot, a: c.a ? { key: c.a.key, size: c.a.size || null } : null }));
        if (l.cambioSlot != null) line.cambioSlot = l.cambioSlot; // falta saber por cuál cambia esa parte
        if (l.wantedPapas) line.wantedPapas = l.wantedPapas;
        // Salsas a medias: falta saber cuál BBQ, cuántas de cada una, o van distintas en cada orden
        if (l.salsaPend) line.salsaPend = [...l.salsaPend];
        if (l.salsaReparto) line.salsaReparto = [...l.salsaReparto];
        if (l.salsaSplit) line.salsaSplit = l.salsaSplit.map(g => ({ ...g }));
        if (l.salsaMas) line.salsaMas = l.salsaMas; // pidió salsa extra sin decir de cuál
        st.cart.push(line);
      }
    }
  }

  /** ¿Estas papas sueltas podrían ser el complemento de $25? (hay hamburguesa u hot dog en el pedido) */
  _puedeComplemento(line, st) {
    const comp = this._product('papas_burger');
    const tipo = line.options && line.options.papas;
    const tipos = this._papasTypes();
    return this._burgerCount(st || this._st || {}) > 0 && !line.aparte && !!comp && parser.isAvailable(comp)
      && (tipo ? tipos.includes(tipo) : tipos.length > 0);
  }

  /** "En XL no tenemos papas gajo 😔 (sí hay en *M*)" o "Por ahora no tenemos papas gajo 😔". */
  _noHayPapas(tipo, size) {
    const nombre = `papas ${String(tipo).toLowerCase()}`;
    if (size && this._papasFor({ key: 'papas' }).includes(tipo)) {
      const otros = this._sizesFor({ key: 'papas', options: { papas: tipo } }).map(sz => `*${sz.nombre}*`);
      return `En *${size}* no tenemos ${nombre} 😔${otros.length ? ` (sí hay en ${otros.join(' o ')})` : ''}`;
    }
    return `Por ahora no tenemos ${nombre} 😔`;
  }

  _questionFor(line, what, st) {
    const p = this._product(line.key);
    let label = p.key === 'papas_burger' || p.key === 'papas' ? '' : `${p.nombre}: `;
    // Orden de papas aparte cuando ya hay un combo o boneless con papas: se dice de cuáles se pregunta
    if (p.key === 'papas' && what === 'papas' && ((st || this._st || {}).cart || []).some(c => c !== line && c.key !== 'papas' && c.key !== 'papas_burger' && (this._product(c.key)?.opciones || []).includes('papas'))) {
      label = `Orden de papas${line.size ? ` ${line.size}` : ''}: `;
    }
    if (what === 'cambio') {
      const part = parser.comboParts(this.menu, line)[line.cambioSlot];
      const now = part ? (part.now || part.orig) : null;
      const q = now ? this._product(now.key) : null;
      const de = now ? `${q && q.articulo ? q.articulo + ' ' : ''}*${parser.partName(this.menu, now, false)}*` : 'esa parte';
      const opciones = part ? this._swapChoices(part) : '';
      return `¿Por cuál le cambio ${de} de su ${p.nombre}?${opciones ? ` Puede ser ${opciones}; solo paga la diferencia 👍` : ''}`;
    }
    if (what === 'size') {
      const sizes = this._sizesFor(line);
      if (p.key === 'papas' && this._puedeComplemento(line, st)) {
        return `¿Las papas son *para su burger* (+${fmt(this._price('papas_burger'))}, con cheddar) o una orden aparte: ${sizes.map(t => `*${t.nombre}* ${fmt(t.precio)}`).join(' o ')}?`;
      }
      // Solo queda un tamaño y no es el de siempre: se confirma con su precio
      if (sizes.length === 1) {
        const tipo = p.key === 'papas' && line.options && line.options.papas;
        const nombre = p.key === 'papas' ? `las papas${tipo ? ' ' + tipo.toLowerCase() : ''}` : p.nombre;
        return `Por ahora ${nombre} solo hay en *${sizes[0].nombre}* (${fmt(sizes[0].precio)}) ¿Se lo anoto así?`;
      }
      if (p.key === 'papas') return `¿Las papas ${sizes.map(t => `*${t.nombre}* (${fmt(t.precio)})`).join(' o ')}?`;
      const opts = sizes.map(t => `*${t.nombre}*`);
      const list = opts.length > 1 ? `${opts.slice(0, -1).join(', ')} o ${opts[opts.length - 1]}` : opts[0];
      return `¿De qué tamaño ${p.tipo === 'bebida' ? 'la' : 'el'} ${p.nombre}? ${list}`;
    }
    if (what === 'papas') {
      const size = p.key === 'papas' ? line.size : null;
      const tipos = this._papasTypes(size);
      if (tipos.length === 1) {
        // En ese tamaño solo queda un tipo, o de plano solo hay un tipo de papas
        const donde = size && this._papasTypes().length > 1 ? `En *${size}* solo` : 'Por ahora solo';
        return `${label}${donde} tenemos papas *${tipos[0].toLowerCase()}* 🍟 ¿Se las pongo así?`;
      }
      // En combos y en órdenes M o XL también pueden ir mitad y mitad
      const validos = this._papasFor(line);
      if (validos.includes(parser.MITAD)) return `${label}¿Las papas ${this._tiposTexto(validos)}?`;
    }
    if (what === 'salsa' && parser.salsaExtra(this.menu) > 0) {
      const reparto = !line.salsaPend && line.salsaReparto && line.qty > 1;
      return `${reparto ? '' : label}${this._salsaQuestion(line)}`;
    }
    const op = this.menu.opciones[what];
    return `${label}${op ? op.pregunta : '¿Cuál prefiere?'}`;
  }

  async _askPendingOrMore(chat, st) {
    this._st = st;
    const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
    st.pendingNote = null;
    this._expandSalsas(st);
    for (const c of st.cart) if (!c.missing.includes('salsa')) { delete c.salsaPend; delete c.salsaReparto; }
    const idx = st.cart.findIndex(c => c.missing.length);
    if (idx >= 0) {
      st.state = 'ask_option';
      st.asking = { idx, what: st.cart[idx].missing[0] };
      st.optionFails = 0;
      await this._say(chat, note + this._questionFor(st.cart[idx], st.asking.what, st));
      return;
    }
    if (!st.cart.length) {
      st.state = 'ordering';
      await this._say(chat, note + '¿Qué le gustaría pedir? 😊');
      return;
    }
    st.state = 'more';
    // "con una salsa extra" sin decir de cuál: se le pregunta antes de ofrecerle algo más
    await this._say(chat, note + (this._salsaMasQuestion(st) || this._moreQuestion(st)));
  }

  async _onOption(chat, st, text, t) {
    const { idx, what } = st.asking || {};
    const line = st.cart[idx];
    if (!line) return this._askPendingOrMore(chat, st);
    const p = this._product(line.key);
    if (this._wantsCancelAll(t)) return this._cancelAll(chat, st);
    if (await this._onChangeAsked(chat, st, t)) return;
    if (what === 'cambio') return this._onSwapAnswer(chat, st, text, t, line);
    // "que sean 2", "mejor dos": la cantidad del producto por el que se pregunta
    const qtyOnly = QTY_ONLY_RE.exec(t);
    if (qtyOnly) {
      line.qty = Number(qtyOnly[1]) || QTY_WORDS[qtyOnly[1]] || line.qty;
      const papasNote = this._fixPapas(st);
      st.pendingNote = [`Listo, ${line.qty} ${this._lineName(line)} 👍`, papasNote].filter(Boolean).join('\n');
      return this._askPendingOrMore(chat, st);
    }
    // En vez de contestar puede estar cambiando de idea: "el combo amigos", "ese no", "y una coca"
    if (await this._optionEdit(chat, st, text, t, line, p, what)) return;
    let value = null;
    const num = /^\s*([1-9])\s*$/.exec(t);
    // Papas sin tamaño + hay burger: "para la burger" → papas complemento de $25
    if (what === 'size' && p.key === 'papas' && this._burgerCount(st) > 0 && COMPLEMENT_ANSWER_RE.test(t) && !parser.resolveSize(p, t)) {
      const yaTiene = st.cart.filter(c => c.key === 'papas_burger').reduce((n, c) => n + c.qty, 0);
      line.key = 'papas_burger';
      line.size = null;
      line.qty = Math.max(1, this._burgerCount(st) - yaTiene);
      // "gajo, para la burger": el tipo dicho en la misma respuesta también cuenta
      const tipoDicho = parser.resolveOption(this.menu, 'papas', t);
      if (tipoDicho && this._papasTypes().includes(tipoDicho)) line.options.papas = tipoDicho;
      line.missing = line.options.papas ? [] : ['papas'];
      const papasNote = this._fixPapas(st);
      if (papasNote) st.pendingNote = papasNote;
      return this._askPendingOrMore(chat, st);
    }
    if (what === 'size' && p.key === 'papas' && /(aparte|orden|suelta|sola|separad)/.test(t) && !parser.resolveSize(p, t)) {
      line.aparte = true;
      return this._askPendingOrMore(chat, st);
    }
    // Alias de tamaños de las papas sueltas y de tipos (gajo/francesas), para separar "xl francesas"
    const loose = this._product('papas');
    const sizeRes = loose ? loose.tamanos.flatMap(tm => tm._aliases) : [];
    const typeRes = ((this.menu.opciones.papas || {})._valores || []).flatMap(v => v.res);
    const strip = (txt, res) => res.reduce((acc, re) => { re.lastIndex = 0; return acc.replace(re, ' '); }, txt);

    // Se preguntaba el tipo del complemento ($25) y contestó con un tamaño ("xl francesas") o
    // "aparte": quiere una orden suelta, no el complemento.
    if (p.key === 'papas_burger' && what === 'papas' && loose && parser.isAvailable(loose)
      && (parser.resolveSize(loose, strip(t, typeRes)) || /\b(aparte|orden|suelta|sola|separad\w*)\b/.test(t))) {
      const qm = HAS_QTY_RE.exec(t);
      line.key = 'papas';
      line.size = null;
      line.aparte = true;
      line.qty = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 1) : 1;
      line.missing = ['size', ...(line.options.papas ? [] : ['papas'])];
      st.asking = { idx, what: 'size' };
      return this._onOption(chat, st, text, t);
    }

    // Papas sueltas: puede decir tamaño y tipo juntos ("gajo m"), o cambiar de tamaño cuando el
    // tipo que quería no hay en el que pidió ("en XL no hay gajo, sí en M" → "m").
    if (p.key === 'papas') {
      // En las palabras que valen para las dos cosas ("normales") manda lo que se preguntó
      const sz = what === 'size' ? parser.resolveSize(p, t) : parser.resolveSize(p, strip(t, typeRes));
      const tp = what === 'size' ? parser.resolveOption(this.menu, 'papas', strip(t, sizeRes)) : parser.resolveOption(this.menu, 'papas', t);
      const size2 = sz || line.size;
      const tipo2 = tp || line.options.papas || line.wantedPapas;
      const cambia = (sz && sz !== line.size) || (tp && tp !== line.options.papas);
      // Se le preguntaba el tamaño y cambió de tipo ("mejor gajo"): se anota y se sigue con el tamaño
      if (what === 'size' && tp && !sz && line.options.papas && tp !== line.options.papas && this._papasFor({ key: 'papas' }).includes(tp)) {
        line.options.papas = tp;
        return this._askPendingOrMore(chat, st);
      }
      if (cambia && size2 && tipo2) {
        const oculto = !this._papasFor({ key: 'papas', size: size2 }).includes(tipo2) || !parser.sizeAvailable(p, size2);
        if (!oculto) {
          line.size = size2;
          line.options.papas = tipo2;
          line.missing = [];
          delete line.wantedPapas;
          return this._askPendingOrMore(chat, st);
        }
        // Pidió una combinación que no hay ("gajo xl"): se queda el tamaño y se ofrece lo que sí hay
        if (sz && tp && parser.sizeAvailable(p, size2)) {
          line.size = size2;
          delete line.options.papas;
          line.missing = ['papas'];
          line.wantedPapas = tipo2;
          st.asking = { idx, what: 'papas' };
          const hay = this._papasTypes(size2);
          const q = hay.length === 1 ? `¿Se las pongo *${hay[0].toLowerCase()}*?` : this._questionFor(line, 'papas', st);
          await this._say(chat, `${this._noHayPapas(tipo2, size2)} ${q}`);
          return;
        }
      }
    }
    // Salsas: una o varias ("bbq dulce y ranch"), "bbq" a secas, varias órdenes con salsas distintas
    if (what === 'salsa' && parser.salsaExtra(this.menu) > 0 && await this._onSalsaAnswer(chat, st, t, line)) return;
    if (what === 'size') {
      value = parser.resolveSize(p, t);
      if (!value && num) value = (p.tamanos[Number(num[1]) - 1] || {}).nombre || null;
      // "Solo hay en XL ($95), ¿se lo anoto así?" → sí / no
      const sizes = this._sizesFor(line);
      if (!value && sizes.length === 1 && !(p.key === 'papas' && this._puedeComplemento(line, st))) {
        if (YES_RE.test(t)) value = sizes[0].nombre;
        else if (NO_RE.test(t)) {
          st.cart.splice(idx, 1);
          return this._askPendingOrMore(chat, st);
        }
      }
    } else {
      value = parser.resolveOption(this.menu, what, t);
      // Se le preguntó el tipo de papas: "mitad", "mixtas" o, en una sola orden, "de las dos"
      if (!value && what === 'papas' && this._mitadEn(p) && parser.saysMitad(t, line.qty === 1 ? 2 : 1)) value = parser.MITAD;
      if (!value && num) value = Object.keys(this.menu.opciones[what]?.valores || {})[Number(num[1]) - 1] || null;
    }
    // Lo oculto en la web no se anota
    if (what === 'size' && value && !this._sizesFor(line).some(sz => sz.nombre === value)) {
      await this._say(chat, `Ese tamaño no lo tenemos 😔 ${this._questionFor(line, what, st)}`);
      return;
    }
    if (what === 'papas') {
      const size = p.key === 'papas' ? line.size : null;
      const tipos = this._papasTypes(size);
      const esPapas = p.key === 'papas' || p.key === 'papas_burger';
      if (!value && tipos.length === 1 && YES_RE.test(t)) value = tipos[0];
      if (!value && tipos.length === 1 && esPapas && NO_RE.test(t)) {
        st.cart.splice(idx, 1); // "solo tenemos francesas, ¿se las pongo así?" → "no"
        st.papasOffered = true;  // ya dijo que no: no se le vuelven a ofrecer
        return this._askPendingOrMore(chat, st);
      }
      if (value === parser.MITAD && !this._mitadEn(p)) {
        // Complemento de $25 y papas de los boneless: van de un solo tipo
        line.wantedPapas = parser.MITAD;
        await this._say(chat, `${MITAD_SOLO}\n${this._questionFor(line, what, st)}`);
        return;
      }
      if (value && !this._papasFor(line).includes(value)) {
        line.wantedPapas = value;
        const q = tipos.length === 1 ? `¿Se las pongo *${tipos[0].toLowerCase()}*?` : this._questionFor(line, what, st);
        await this._say(chat, `${this._noHayPapas(value, size)} ${q}`);
        return;
      }
    }
    if (!value) {
      // Contestó otra cosa que también faltaba ("francesas" cuando se preguntó el tamaño)
      let filled = false;
      let noHay = null;
      for (const other of line.missing.filter(x => x !== what)) {
        let v = other === 'size' ? parser.resolveSize(p, t) : parser.resolveOption(this.menu, other, t);
        if (v && other === 'size' && !this._sizesFor(line).some(sz => sz.nombre === v)) v = null;
        if (v && other === 'papas' && !this._papasFor({ key: line.key }).includes(v)) { noHay = v; v = null; }
        if (v) {
          if (other === 'size') line.size = v; else line.options[other] = v;
          line.missing = line.missing.filter(x => x !== other);
          filled = true;
        }
      }
      if (filled) return this._askPendingOrMore(chat, st);
      if (noHay) {
        const hay = this._papasTypes();
        await this._say(chat, `${this._noHayPapas(noHay, null)}${hay.length ? ` (sí hay ${this._tiposTexto(hay)})` : ''} ${this._questionFor(line, what, st)}`);
        return;
      }
      // "bbq" a secas: falta saber cuál de las dos
      if (what === 'salsa' && /\bbbq\b/.test(t)) {
        await this._say(chat, '¿La BBQ *dulce* o *picante*?');
        return;
      }
      // Las reglas no lo entendieron: que lo lea la IA antes de repetir la pregunta
      st.optionFails = (st.optionFails || 0) + 1;
      if (st.optionFails <= 3 && await this._tryAI(chat, st, text)) return;
      if (st.optionFails >= 3) { await this._handOff(chat, st, 'Le paso con una persona para ayudarle 🙌 En un momento le responden.'); return; }
      const q = this._questionFor(line, what, st);
      await this._say(chat, st.optionFails === 1
        ? `Perdón, no le entendí 😅 ${q}`
        : `Disculpe 🙏 Solo me falta ese dato de su ${p.nombre}. ${q}\nSi prefiere otro producto, dígame cuál y se lo cambio.`);
      return;
    }
    if (what === 'size') line.size = value; else line.options[what] = value;
    line.missing = line.missing.filter(x => x !== what);
    delete line.wantedPapas;
    await this._askPendingOrMore(chat, st);
  }

  /** Cambia una parte del combo por `a` (null: sin esa parte) y deja listo el aviso. Cierra la pregunta "¿por cuál?". */
  _setComboPart(st, line, slot, a, tipo = null, notice = null) {
    const orig = this._product(line.key).componentes[slot];
    const same = !!a && a.key === orig.key && (a.size || null) === (orig.size || null);
    const cambios = (line.cambios || []).filter(c => c.slot !== slot);
    if (!same) cambios.push({ slot, a: a ? { key: a.key, size: a.size || null } : null });
    cambios.sort((x, y) => x.slot - y.slot);
    delete line.cambioSlot;
    line.missing = line.missing.filter(x => x !== 'cambio');
    const note = this._commitComboChanges(line, { cambios, slots: [slot], tipo: tipo || null, sinPapas: false, notices: [notice].filter(Boolean) });
    this._declineChanged(st, line);
    st.pendingNote = [st.pendingNote, note].filter(Boolean).join('\n') || null;
    st.fails = 0;
  }

  /**
   * Respuesta a "¿por cuál le cambio los aros?": una guarnición ("papas", "por salchipapas XL", "gajo"),
   * "quítelos" (sin esa parte) o "déjelo así". Lo demás (otro producto, quitar el combo) sigue las
   * reglas de siempre; si no se entiende dos veces, el combo se queda como viene (sin ciclarse).
   */
  async _onSwapAnswer(chat, st, text, t, line) {
    const p = this._product(line.key);
    const slot = line.cambioSlot;
    const part = parser.comboParts(this.menu, line)[slot];
    const drop = () => { delete line.cambioSlot; line.missing = line.missing.filter(x => x !== 'cambio'); };
    if (!part || !part.now) { drop(); return this._askPendingOrMore(chat, st); }
    const fam = k => (k === 'papas_burger' ? 'papas' : k);
    const isSide = l => (this._product(fam(l.key)) || {}).tipo === 'complemento';
    const apply = (a, tipo, notice) => this._setComboPart(st, line, slot, a, tipo, notice);

    const lines = parser.parseOrderText(this.menu, text);
    const tf = parser.fixTypos(this.menu, t);
    const { items: roles } = edits.classify(tf, lines.map(l => ({ pos: l.pos, end: l.end, line: l })), edits.extractNotes(tf, lines));
    const asked = fam(part.now.key);
    const news = roles.filter(r => isSide(r.line) && (r.role === 'add' || r.role === 'set'));
    // Lo demás del mensaje: repetir la parte que cambia ("en vez de los aros") o pedir otra cosa ("y una coca")
    const rest = roles.filter(r => !news.includes(r) && !(r.role === 'remove' && fam(r.line.key) === asked));
    // "gajo" / "francesas" a secas: papas de ese tipo
    let pick = news.length === 1 ? news[0].line : null;
    if (!roles.length) {
      const tipo = parser.resolveOption(this.menu, 'papas', t);
      if (tipo && tipo !== parser.SIN_PAPAS) pick = { key: 'papas', qty: 1, size: null, sizeDefault: true, options: { papas: tipo }, missing: [] };
    }
    if (pick && rest.every(r => r.role === 'add' && !isSide(r.line))) {
      const rep = this._comboReplacement(pick, part);
      if (rep && rep.off) {
        const opciones = this._swapChoices(part);
        await this._say(chat, `${rep.off}${opciones ? ` Puede ser ${opciones}.` : ''}`);
        return;
      }
      if (rep) {
        apply(rep.a, rep.tipo, rep.notice);
        if (rest.length) this._take(st, rest.map(r => r.line)); // "salchipapas, y una coca"
        return this._askPendingOrMore(chat, st);
      }
    }
    if (!roles.length) {
      // "quítelos", "sin eso": el combo va sin esa parte
      if (/^(?:mejor\s+)?(?:(?:quit|elimin|retir)\w+|sin(?:\s+(?:es[oa]s?|ell[oa]s|nada))?)(?:\s+(?:porfa|por\s+favor))?$/.test(t)) {
        apply(null, null, null);
        return this._askPendingOrMore(chat, st);
      }
      // "no", "déjelo así", "como viene": se queda como estaba
      if (PLAIN_NO_RE.test(t) || NO_RE.test(t) || COMBO_RESET_RE.test(t)
        || /^(?:mejor\s+no|asi\s+no|asi\s+dej[ae]l[oa]s?|dej[ae]l[oa]s?|olvid[ae]l[oa]|ya\s+no|siempre\s+no|por\s+ningun[oa]?)\b/.test(t)) {
        drop();
        st.pendingNote = [st.pendingNote, 'Va, se queda como viene 👍'].filter(Boolean).join('\n');
        return this._askPendingOrMore(chat, st);
      }
    }
    // Otra cosa: "y una coca", "mejor quita el combo", "sin aros"…
    if (await this._optionEdit(chat, st, text, t, line, p, 'cambio')) return;
    st.optionFails = (st.optionFails || 0) + 1;
    // Las reglas no lo entendieron ("los deditos"): que lo lea la IA antes de repetir la pregunta
    if (st.optionFails === 1 && await this._tryAI(chat, st, text)) return;
    if (st.optionFails >= 2) {
      drop();
      st.pendingNote = [st.pendingNote, 'Lo dejo como viene 👍 Si quiere cambiarlo, dígame por cuál.'].filter(Boolean).join('\n');
      return this._askPendingOrMore(chat, st);
    }
    await this._say(chat, `Perdón, no le entendí 😅 ${this._questionFor(line, 'cambio', st)}\nSi lo prefiere como viene, dígame *así está bien*.`);
  }

  _priced(st) {
    return (st.cart || []).map(l => parser.priceLine(this.menu, l)).filter(Boolean);
  }
  _subtotal(st) { return this._priced(st).reduce((s, l) => s + l.price, 0); }

  _summary(st) {
    const rows = this._priced(st).map(l => {
      const extra = l.extras.length ? ` (${l.extras.join(', ')})` : '';
      return `• ${l.quantity} ${l.name}${extra} — ${fmt(l.price)}`;
    });
    return `Anoté ✅\n${rows.join('\n')}\nSubtotal: *${fmt(this._subtotal(st))}*`;
  }

  _suggestions(st) {
    const keys = new Set((st.cart || []).map(c => c.key));
    const tipos = new Set((st.cart || []).map(c => this._product(c.key)?.tipo));
    const declined = new Set(st.declined || []);
    return (this.menu.sugerencias || []).filter(s => {
      if (keys.has(s.key) || declined.has(s.key)) return false;
      // Oculto en la web (el producto o ese tamaño): no se ofrece
      const p = this._product(s.key);
      if (!parser.isAvailable(p) || (s.tamano && !parser.sizeAvailable(p, s.tamano))) return false;
      if (s.soloSiHay && !s.soloSiHay.some(tp => tipos.has(tp))) return false;
      return true;
    });
  }

  /** Ofrece papas una vez por pedido: complemento si hay hamburguesa/hot dog, y siempre las órdenes M/XL. */
  _papasOffer(st) {
    st.papasOffer = null;
    const hasPapas = (st.cart || []).some(c => c.key === 'papas' || c.key === 'papas_burger');
    if (hasPapas || st.papasOffered) return '';
    const tamanos = this._sueltasTexto();
    const sueltas = tamanos ? `órdenes de papas ${tamanos}` : '';
    const comp = this._product('papas_burger');
    const tiposPapas = this._papasTypes();
    const n = this._burgerCount(st);
    st.papasOffered = true;
    if (n > 0 && comp && parser.isAvailable(comp) && tiposPapas.length) {
      st.papasOffer = 'complemento';
      const tipos = new Set(st.cart.map(c => this._product(c.key)?.tipo));
      const nombres = [tipos.has('burger') && (n > 1 ? 'hamburguesas' : 'hamburguesa'), tipos.has('hotdog') && (n > 1 ? 'hot dogs' : 'hot dog')].filter(Boolean);
      const paraQue = `${n > 1 ? 'sus' : 'su'} ${nombres.join(' y ')}`;
      const cuales = tiposPapas.map((v, i) => `*${i === 0 ? v : v.toLowerCase()}*`).join(' o ');
      return `\n🍟 ¿Le agrego papas a ${paraQue}? ${cuales} con cheddar por +${fmt(this._price('papas_burger'))}${n > 1 ? ' cada una' : ''}.${sueltas ? ` También hay ${sueltas}.` : ''}`;
    }
    if (sueltas) { st.papasOffer = 'sueltas'; return `\n🍟 También tenemos ${sueltas}.`; }
    return '';
  }

  _moreQuestion(st) {
    // Las sugerencias se ofrecen una vez por pedido; después solo "¿Algo más?"
    const sugs = st.sugsShown ? [] : this._suggestions(st);
    if (!st.sugsShown) st.sugs = sugs.map(s => s.key);
    st.sugsShown = true;
    const offer = sugs.map(s => `${s.texto} (${s.prefijo || ''}${fmt(this._price(s.key, s.tamano))})`);
    const list = offer.length > 1 ? `${offer.slice(0, -1).join(', ')} o ${offer[offer.length - 1]}` : (offer[0] || '');
    return `${this._anotado(st)}\n¿Algo más?${list ? ` Tenemos ${list} 😋` : ''}${this._papasOffer(st)}`;
  }

  /** Repite en corto lo que lleva, para que el cliente vea que se le entendió bien. */
  _anotado(st) {
    const llevo = this._priced(st).map(l => `${l.quantity} ${l.name}${this._lineExtras(l)}`).join(', ');
    const nota = st.orderNote ? `\n📝 ${st.orderNote}` : '';
    return `Anotado ✅ ${llevo} — *${fmt(this._subtotal(st))}*${nota}`;
  }

  async _onMore(chat, st, text, t) {
    if (this._wantsCancelAll(t)) return this._cancelAll(chat, st);
    if (await this._onChangeAsked(chat, st, t)) return;
    // Números de las sugerencias: "1", "1 y 2", "1,3"
    if (/^\s*[1-4](\s*(,|y|\s)\s*[1-4])*\s*$/.test(t)) {
      const picks = [...new Set(t.match(/[1-4]/g).map(Number))];
      for (const n of picks) {
        const key = (st.sugs || [])[n - 1];
        const sug = (this.menu.sugerencias || []).find(s => s.key === key);
        if (!sug) continue;
        const p = this._product(key);
        let qty = 1;
        if (key === 'papas_burger') {
          qty = st.cart.filter(c => ['burger', 'hotdog'].includes(this._product(c.key)?.tipo)).reduce((s, c) => s + c.qty, 0) || 1;
        }
        const line = { key, qty, size: sug.tamano || null, options: {}, missing: [...(p.opciones || [])] };
        if (p.tamanos && !line.size) line.size = p.tamanos[0].nombre;
        this._take(st, [line]);
      }
      st.fails = 0;
      return this._askPendingOrMore(chat, st);
    }
    if ((YES_RE.test(t) || ACCEPT_ASKED_RE.test(t)) && st.lastAsked && st.lastAsked.length) {
      const asked = st.lastAsked; st.lastAsked = null;
      this._take(st, asked);
      return this._askPendingOrMore(chat, st);
    }
    // "agrégale salsa ranch", "mejor salsa picante": cambia las salsas de los boneless ya anotados
    if (await this._salsaEdit(chat, st, text, t)) return;
    // Además de agregar, puede estar corrigiendo: "quita los aros", "mejor una bbq", "sin cebolla"
    const plan = this._readEdits(st, text);
    // "borra mi pedido" / "cancela" sin decir qué producto: se borra todo
    if (RESET_RE.test(t) && !plan.removes.length && !plan.adds.length && !plan.ambiguous) {
      st.cart = [];
      st.state = 'ordering';
      st.orderNote = null;
      await this._say(chat, 'Listo, borré su pedido 👍 ¿Qué le gustaría pedir?');
      return;
    }
    this._inferSwap(st, plan);
    const editMsgs = [...this._applyEdits(st, plan), ...this._applyLooseNotes(st, plan)];
    if (plan.swapNote) editMsgs.unshift(plan.swapNote);
    if (plan.swapped && plan.adds.length) editMsgs.unshift(`Listo, le cambio ${plan.swapped.from} por ${this._join(plan.adds.map(l => `*${this._lineName(l)}*`))} 👍`);
    if (editMsgs.length) st.pendingNote = [st.pendingNote, ...editMsgs].filter(Boolean).join('\n');
    let lines = plan.adds;
    // Solo corrigió (quitó algo, cambió la cantidad o dejó una indicación): se le muestra cómo quedó
    if (!lines.length && plan.changed) {
      st.fails = 0;
      return this._askPendingOrMore(chat, st);
    }
    if (!lines.length && plan.ambiguous) {
      const cuales = st.cart.filter(c => this._product(c.key)?.tipo === plan.ambiguous).map(c => `*${this._lineName(c)}*`);
      await this._say(chat, `¿Cuál le quito? ${cuales.join(' o ')}`);
      return;
    }
    // Rechazó algo que no tenía anotado ("no quiero papas", "sin aros")
    const negOnly = !lines.length && (plan.declined.length > 0 || plan.genericNeg.size > 0);
    const fromAsked = this._linesFromLastAsked(st, text, t, lines);
    if (fromAsked) lines = fromAsked;
    if (!negOnly && !plan.genericNeg.has('burger') && this._isGenericBurger(st, t, lines)) {
      if (lines.length) { st.fails = 0; this._take(st, lines); }
      const note = st.pendingNote ? st.pendingNote + '\n\n' : '';
      st.pendingNote = null;
      await this._say(chat, note + this._burgerListQuestion());
      return;
    }
    if (!lines.length && !negOnly && st.papasOffer !== 'complemento') lines = this._pickBurgerByWord(t);
    this._applyGenericQty(st, t, lines);
    // Se ofrecieron papas para su hamburguesa/hot dog: "sí", "gajo", "francesas"
    const soloPapasSinTamano = lines.length === 1 && lines[0].key === 'papas' && lines[0].missing.includes('size')
      && !/(aparte|orden|suelta|sola|separad)/.test(t);
    // "mitad y mitad" no va en el complemento: es una orden M o XL
    const pideMitad = !negOnly && (!lines.length || soloPapasSinTamano) && st.papasOffer === 'complemento'
      && parser.resolveOption(this.menu, 'papas', t) === parser.MITAD;
    if (pideMitad && !lines.length) lines = [{ key: 'papas', qty: 1, size: null, options: { papas: parser.MITAD }, missing: ['size'] }];
    if (!negOnly && !pideMitad && (!lines.length || soloPapasSinTamano) && st.papasOffer === 'complemento') {
      let tipoPapas = parser.resolveOption(this.menu, 'papas', t);
      if (tipoPapas || soloPapasSinTamano || (YES_RE.test(t) && !(st.lastAsked && st.lastAsked.length))) {
        // La oferta ya decía cuál hay: si solo queda un tipo, es ese
        const hay = this._papasTypes();
        if (!tipoPapas && hay.length === 1) tipoPapas = hay[0];
        const yaTiene = st.cart.filter(c => c.key === 'papas_burger').reduce((n, c) => n + c.qty, 0);
        const qm = HAS_QTY_RE.exec(t);
        const pedidas = qm ? (Number(qm[1]) || QTY_WORDS[qm[1]] || 0) : 0;
        const qty = pedidas || Math.max(1, this._burgerCount(st) - yaTiene);
        st.fails = 0;
        this._take(st, [{ key: 'papas_burger', qty, size: null, options: tipoPapas ? { papas: tipoPapas } : {}, missing: tipoPapas ? [] : ['papas'] }]);
        return this._askPendingOrMore(chat, st);
      }
    }
    if (lines.length) {
      // Se ofreció Coca de 600: si no dice tamaño, es esa
      for (const l of lines) {
        if (l.key === 'coca' && l.missing.includes('size') && parser.sizeAvailable(this._product('coca'), '600 ml')) { l.size = '600 ml'; l.missing = l.missing.filter(x => x !== 'size'); }
      }
      st.fails = 0;
      this._take(st, lines);
      return this._askPendingOrMore(chat, st);
    }
    // "no quiero papas" rechaza las papas, no dice que ya terminó (salvo "no, es todo, sin papas")
    const esTodo = /\b(?:es todo|seria todo|nada mas|nadamas|solo eso|asi esta bien|ya es todo)\b/.test(t);
    if (negOnly && !esTodo) {
      const que = this._join(plan.declined.map(l => ((l.key === 'papas' || l.key === 'papas_burger') ? 'papas' : String(this._product(l.key)?.nombre || '').toLowerCase())));
      await this._say(chat, `Va${que ? `, sin ${que}` : ''} 👍 ¿Algo más, o es todo?`);
      return;
    }
    if (NO_RE.test(t) || esTodo) {
      st.fails = 0;
      st.state = 'ask_address';
      // "es todo, mi dirección es Zaragoza 215" / "no, ¿cuánto es de envío?": ya viene la dirección o una pregunta
      if (await this._afterClosing(chat, st, text)) return;
      // Ya mandó su ubicación mientras pedía: no se le vuelve a pedir
      if (st.earlyLoc) return this._takeAddress(chat, st, st.earlyLoc.address, st.earlyLoc.coords, { fromPin: true, note: 'Se lo enviamos a la ubicación 📍 que nos compartió.' });
      await this._say(chat, `Perfecto 👍 ¿Me comparte su ubicación 📍 o su dirección con una referencia?${this._knownHint(st)}`);
      return;
    }
    if (YES_RE.test(t)) {
      await this._say(chat, '¿Qué más le agrego? 😊');
      return;
    }
    // Mandó la dirección sin que se la pidieran ("calle 5 de mayo 123 col centro"): es todo
    if (this._isClearAddress(t, true)) {
      st.fails = 0;
      st.state = 'ask_address';
      return this._takeAddress(chat, st, String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300), null);
    }
    if (await this._tryAI(chat, st, text)) return;
    return this._notUnderstood(chat, st, 'Perdón, no le entendí 😅 Dígame qué más le agrego, o *no* si es todo.');
  }

  /**
   * ¿El texto (ya normalizado) es claramente una dirección? Número + calle/colonia/lugar, "mi dirección es…",
   * o varios lugares. `strict` cuando no se le ha pedido la dirección (en "¿algo más?").
   */
  _isClearAddress(t, strict = false) {
    if (t.length < 10) return false;
    const hasDigit = /\d/.test(t);
    const places = new Set(t.match(ADDR_PLACE_RE) || []).size;
    const lead = ADDR_LEAD_RE.test(t);
    if ((hasDigit && places >= 1) || (lead && (hasDigit || places >= 1))) return true;
    return places >= (strict ? 3 : 2);
  }

  /**
   * Lo que viene después de cerrar el pedido en el mismo mensaje:
   *   "es todo, calle 5 de mayo 123 col centro" → toma la dirección
   *   "no, la misma dirección"                  → la que ya tenemos guardada
   *   "es todo, ¿cuánto es de envío?"           → lo contesta y se queda esperando la dirección
   * @returns {Promise<boolean>} true si ya contestó
   */
  async _afterClosing(chat, st, text) {
    const whole = String(text || '').replace(/\s+/g, ' ').trim();
    const rest = whole.replace(CLOSING_LEAD_RE, '').trim();
    if (!rest || rest.length === whole.length) return false;
    const t = parser.normalize(rest);
    if (this._saysSameAddress(rest, true)) {
      if (this._savedAddress(st)) await this._takeSaved(chat, st);
      else if (st.earlyLoc) return false; // no hay guardada, pero ya mandó su ubicación: se usa esa
      else await this._answerAtAddress(chat, st, 'misma');
      return true;
    }
    const intent = this._addressIntent(rest, t);
    if (!intent && this._isClearAddress(t)) { await this._takeAddress(chat, st, (addressText.cleanAddressText(rest) || rest).slice(0, 300), null); return true; }
    if (st.earlyLoc) return false; // ya mandó su ubicación: el pedido se cierra con ella
    if (intent && !['cortesia', 'pregunta', 'espera'].includes(intent)) { await this._answerAtAddress(chat, st, intent); return true; }
    return false;
  }

  /** Ubicación de WhatsApp → { address, coords }; null si no trae coordenadas que sirvan. */
  _pinFrom(loc) {
    if (!loc) return null;
    const coords = validCoords({ lat: loc.degreesLatitude, lng: loc.degreesLongitude });
    if (!coords) return null;
    const address = [loc.name, loc.address].filter(Boolean).join(', ').replace(/\s+/g, ' ').trim().slice(0, 300) || PIN_ADDRESS;
    return { address, coords };
  }

  /** Dirección guardada que sirve para "la misma" (una ubicación sin sus coordenadas no le dice nada al repartidor). */
  _savedAddress(st) {
    if (!st.address || (st.address === PIN_ADDRESS && !st.coords)) return null;
    return st.address;
  }

  /**
   * ¿Dice que va a la dirección de antes, sin traer otra? "la misma", "ok, a la de siempre", "ahí mismo donde la otra vez".
   * No cuenta si trae números o una dirección clara ("la misma calle pero número 50") ni si habla de productos.
   */
  _saysSameAddress(text, strict = false) {
    const t = parser.normalize(String(text || '').replace(/[^\p{L}\p{N}\s#/.,-]/gu, ' ')).replace(/\s+/g, ' ').trim();
    if (!t || t.length > 80 || /\d/.test(t) || NOT_SAME_RE.test(t) || this._isClearAddress(t)) return false;
    const core = t.replace(SAME_LEAD_RE, '').trim();
    if (!SAME_ADDRESS_RE.test(core) && (strict || (!SAME_PREFIX_RE.test(core) && !SAME_HINT_RE.test(core)))) return false;
    return parser.parseOrderText(this.menu, text).length === 0;
  }

  /** Con el pedido ya creado: "no, es otra dirección", "esa no", "me equivoqué" (sin hablar de productos). */
  _wantsOtherAddress(text) {
    return this._addressIntent(text, parser.normalize(text)) === 'otra' && parser.parseOrderText(this.menu, text).length === 0;
  }

  /** "O escriba *misma* si es en …", cuando hay una dirección guardada que sirve. */
  _knownHint(st) {
    const saved = this._savedAddress(st);
    if (!saved) return '';
    return `\nO escriba *misma* si es ${saved === PIN_ADDRESS ? 'la ubicación 📍 de su pedido anterior' : `en ${saved}`}`;
  }

  /** "La misma": el pedido va a la dirección guardada, y se le dice cuál para que la vea. */
  _takeSaved(chat, st) {
    const saved = this._savedAddress(st);
    const where = saved === PIN_ADDRESS ? 'la ubicación 📍 de su pedido anterior' : `*${saved.length > 90 ? `${saved.slice(0, 90)}…` : saved}*`;
    return this._takeAddress(chat, st, saved, st.coords || null, { note: `Se lo enviamos a ${where}.` });
  }

  /** ¿Todavía está pidiendo? (una ubicación aquí llega antes de tiempo) */
  _isEarlyForPin(st) {
    return ['idle', 'ask_name', 'ordering', 'ask_option'].includes(st.state) || (st.state === 'more' && !(st.cart || []).length);
  }

  /** Ubicación mientras todavía está pidiendo: se guarda para no pedírsela otra vez al cerrar el pedido. */
  async _onEarlyPin(chat, st, pin) {
    if (pin) st.earlyLoc = { address: pin.address, coords: pin.coords };
    const ack = pin ? 'Ubicación recibida 📍' : '';
    if (st.state === 'idle') return this._start(chat, st, '');
    if (st.state === 'ask_name') {
      await this._say(chat, `${ack} ¿Me regala su nombre, por favor? 😊`.trim());
      return;
    }
    if (st.state === 'ask_option' && st.cart[st.asking?.idx]) {
      await this._say(chat, `${ack}\n${this._questionFor(st.cart[st.asking.idx], st.asking.what, st)}`.trim());
      return;
    }
    await this._say(chat, `${ack} ¿Qué se le antoja? 😋`.trim());
  }

  /** ¿Hay en este chat un pedido ya creado y vigente? (los mismos plazos con los que caduca la conversación) */
  _hasLiveOrder(st, now) {
    if (!st.orderId || !ORDER_PLACED_STATES.includes(st.state)) return false;
    return now - (st.updatedAt || 0) <= (st.state === 'done' ? DONE_QUIET_MS : WAITING_EXPIRE_MS);
  }

  /** Aviso para el negocio en la tarjeta del pedido. No pisa otro aviso ni vuelve a crear un pedido que ya no está. */
  async _orderNotice(st, text) {
    try {
      const order = await store.getDoc(`orders/${st.orderId}`);
      if (order && !order.waNeedsHuman) await store.mergeDoc(`orders/${st.orderId}`, { waNeedsHuman: text });
    } catch (e) { console.warn('[WA bot] Aviso en el pedido:', e.message); }
  }

  /**
   * Pone en el pedido la dirección y la ubicación, solo si el pedido sigue en Control de envíos:
   * uno ya entregado se archivó, y escribirle lo volvería a crear vacío.
   * @param {string} [notice] aviso para el negocio en la tarjeta del pedido (no pisa uno que ya esté)
   * @param {boolean} [changed] es la dirección nueva que el cliente avisó que mandaría
   * @returns {Promise<boolean>} true si se guardó
   */
  async _saveOrderAddress(chat, st, address, coords, notice = '', changed = false) {
    try {
      const order = await store.getDoc(`orders/${st.orderId}`);
      if (!order || ['delivered', 'canceled', 'cancelled', 'cancelado'].includes(String(order.status || '').toLowerCase())) return false;
      const customer = order.customer && typeof order.customer === 'object' ? order.customer : {};
      const data = { customer: { ...customer, address, coordinates: coords || null } };
      // Llegó la dirección nueva: el aviso de esperarla ya cumplió. Cualquier otro aviso que esté puesto no se pisa
      if (changed && order.waNeedsHuman === ADDRESS_CHANGE_NOTICE) data.waNeedsHuman = notice;
      else if (notice && !order.waNeedsHuman) data.waNeedsHuman = notice;
      await store.mergeDoc(`orders/${st.orderId}`, data);
    } catch (e) {
      console.warn('[WA bot] Guardar dirección:', e.message);
      return false;
    }
    st.address = address;
    st.coords = coords || null;
    this.wa._scheduleChatsSave();
    this._registerClient(chat, st); // sin esperar
    return true;
  }

  /**
   * Ubicación que llega con el pedido ya creado: se agrega al pedido y al cliente.
   * La dirección escrita se queda; si lo que había era otra ubicación (o avisó que es otra), se cambia por esta.
   * @returns {Promise<'saved'|'same'|false>} 'same' si es la ubicación que ya estaba; false si no se pudo guardar
   */
  async _onLatePin(chat, st, pin, notice = '') {
    const changed = !!st.addressChange; // avisó que es otra dirección: esta la reemplaza
    const c = st.coords;
    if (!changed && c && c.lat === pin.coords.lat && c.lng === pin.coords.lng) return 'same';
    const replace = changed || !st.address || st.address === PIN_ADDRESS || st.address === st.pinLabel;
    if (!(await this._saveOrderAddress(chat, st, replace ? pin.address : st.address, pin.coords, notice, changed))) return false;
    if (replace) st.pinLabel = pin.address;
    delete st.addressChange;
    return 'saved';
  }

  /**
   * Con el pedido ya creado (falta el envío): una referencia o más datos de la dirección
   * ("casa azul con portón negro", "entre Hidalgo y Juárez") se agregan al pedido y al cliente.
   * @returns {Promise<boolean>} true si el mensaje era de la dirección y quedó guardado
   */
  async _onAddressDetail(chat, st, text) {
    let detail = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const sinCierre = detail.replace(ADDRESS_NOISE_LEAD_RE, '').trim(); // "es todo, calle 5 de mayo 123"
    if (sinCierre.length >= 8) detail = sinCierre;
    const t = parser.normalize(detail);
    if (detail.length < 5 || this._addressIntent(detail, t)) return false;
    const places = new Set(t.match(ADDR_PLACE_RE) || []).size;
    const pending = !!st.addressChange && detail.length >= 8;
    // Avisó que es otra dirección: lo que parece una dirección reemplaza a la anterior…
    const change = pending && (places > 0 || /\d/.test(t) || ADDR_LEAD_RE.test(t));
    // …y lo que no lo parece ("petrolera por el dif", "ah no, sí es esa") solo se agrega, para que lo vea el negocio
    const vague = pending && !change;
    if (!pending && !places && !this._isClearAddress(t)) return false;
    // Lo escrito se queda; si solo había una ubicación sin nombre, la referencia pasa a ser la dirección
    const current = change || !st.address || (st.address === PIN_ADDRESS && !vague) ? '' : st.address;
    // Se guarda sin "mi dirección es", "ok gracias," ni saltos de línea
    const clean = addressText.cleanAddressText(addressText.cleanAddressText(text).replace(ADDRESS_NOISE_LEAD_RE, '')).slice(0, 200) || detail;
    if (current && current.toLowerCase().includes(clean.toLowerCase())) return true; // ya estaba anotado
    const address = (current ? `${current} · ${clean}` : clean).slice(0, 300);
    if (!(await this._saveOrderAddress(chat, st, address, change ? null : st.coords, '', change))) return false;
    delete st.pinLabel;
    if (change) delete st.addressChange;
    const now = Date.now();
    st.lastReminderAt = now;
    if (change || !st.detailAckAt || now - st.detailAckAt > MIN) {
      st.detailAckAt = now;
      await this._say(chat, change ? 'Listo 📍 Ya cambié la dirección. En un momento le mando el total.' : 'Anotado 📍 En un momento le mando el total.');
    }
    return true;
  }

  async _onAddress(chat, st, text, loc) {
    const pin = this._pinFrom(loc);
    if (pin) return this._takeAddress(chat, st, pin.address, pin.coords, { fromPin: true });
    if (loc) return this._answerAtAddress(chat, st, 'reenviar'); // llegó sin coordenadas
    const t = parser.normalize(text);
    const hasDigit = /\d/.test(t);
    // "la misma", "a la de siempre": la dirección que ya tenemos guardada
    if (this._saysSameAddress(text)) return this._savedAddress(st) ? this._takeSaved(chat, st) : this._answerAtAddress(chat, st, 'misma');
    const editable = !ADDRESS_WORD_RE.test(t);
    const toMore = () => { st.state = 'more'; return this._onMore(chat, st, text, parser.fixTypos(this.menu, t)); };
    if (editable) {
      // "¿Tienen postres?", "y un pay de queso": no hay; se le vuelve a pedir la dirección
      const postre = !hasDigit ? this._noDessert(st, text, parser.fixTypos(this.menu, t)) : null;
      if (postre && postre.only) return this._answerNoDessert(chat, st);
      if (postre) await this._say(chat, NO_DESSERTS);
      // Pregunta del menú a media dirección ("¿la premium trae tocino?"): se contesta como en "¿algo más?"
      st.state = 'more';
      st.lastAsked = null;
      const answered = await this._maybeAnswer(chat, st, text, parser.fixTypos(this.menu, t));
      if (answered && ((st.lastAsked && st.lastAsked.length) || st.changeAsked)) return; // "¿Se lo anoto?": sigue en "¿algo más?"
      st.state = 'ask_address';
      if (answered) { await this._say(chat, '¿Me comparte su ubicación 📍 o su dirección?'); return; }
      // "ah, y una coca" / "quita los aros" / "sin cebolla": sigue cambiando el pedido
      if (this._looksLikeOrderEdit(st, text, t)) return toMore();
    }
    // "¿cuánto es de envío?", "ahorita se la mando", "ok gracias": no es la dirección
    const intent = this._addressIntent(text, t);
    if (intent === 'pregunta' && await this._tryAI(chat, st, text)) return;
    if (intent) return this._answerAtAddress(chat, st, intent);
    if (editable && EDIT_HINT_RE.test(t) && !hasDigit && t.length < 40) return toMore();
    // Sin "La dirección es:" ni saltos de línea. Las entre calles y referencias se quedan:
    // Control de envíos las separa para que a Maps solo vaya la calle, el número y la colonia
    let address = addressText.cleanAddressText(text);
    const sinCierre = addressText.cleanAddressText(address.replace(ADDRESS_NOISE_LEAD_RE, '')); // "es todo, calle 5 de mayo 123"
    if (sinCierre.length >= 8) address = sinCierre;
    address = address.slice(0, 300);
    if (address.length < 8 || !/[a-zA-ZáéíóúñÁÉÍÓÚÑ]/.test(address)) {
      await this._say(chat, ASK_ADDRESS_AGAIN);
      return;
    }
    return this._takeAddress(chat, st, address, null);
  }

  /** Ya se tiene la dirección (o el pin): crea el pedido en Control de envíos y avisa que falta el envío. */
  async _takeAddress(chat, st, address, coords, { fromPin = false, note = '' } = {}) {
    // Dirección escrita + una ubicación que mandó mientras pedía: la ubicación le pone el punto exacto
    if (!coords && st.earlyLoc) coords = st.earlyLoc.coords;
    delete st.earlyLoc;
    st.address = address;
    st.coords = coords || null;
    if (fromPin) st.pinLabel = address; else delete st.pinLabel; // el texto salió del pin: si manda otro, se cambia
    st.fails = 0;

    let orderId = null;
    try {
      orderId = await this._createOrder(chat, st);
    } catch (e) {
      console.error('[WA bot] No se pudo crear el pedido en Firebase:', e.message);
    }
    this._registerClient(chat, st);
    const first = (st.name || '').split(' ')[0];
    await this._say(chat, `¡Gracias${first ? ', ' + first : ''}! 🙌 ${note ? `${note} ` : ''}En un momento le mando el total con envío 🛵`);
    st.state = 'awaiting_shipping';
    st.orderId = orderId;
    st.orderAt = Date.now();
    st.lastReminderAt = Date.now();
    // Aviso al WhatsApp del dueño: "1.- COSTO DE ENVIO PENDIENTE" (contesta el número y sale el total)
    if (orderId && this._lastOrder && this._lastOrder.id === orderId) await this.owner.notifyShipping(chat, st, orderId, this._lastOrder.order);
    if (!orderId) {
      // Sin Firebase: que lo atienda una persona
      st.humanUntil = Date.now() + 3 * HOUR;
      this.wa.emit('order-bot-error', { jid: chat.jid });
    }
    this._ensureWatcher();
  }

  /** En el paso de la dirección: ¿el mensaje habla de productos en vez de dar la dirección? */
  _looksLikeOrderEdit(st, text, t) {
    if (this._wantsCancelAll(t)) return true;
    const plan = this._readEdits(st, text);
    if (plan.adds.length || plan.removes.length || plan.sets.length || plan.declined.length || plan.comboChanges.length) return true;
    // "la premium sin cebolla", "sin cebolla porfa" (no "sin timbre" ni "sin pavimentar": eso es de la dirección)
    return plan.notes.length > 0 || plan.loose.some(n => edits.KITCHEN_NOTE_RE.test(n));
  }

  /**
   * En el paso de la dirección: ¿qué quiso decir si NO es la dirección?
   * Devuelve null cuando el mensaje se toma como dirección (lo normal).
   * Una dirección clara (número + calle/colonia, o dos lugares) gana aunque venga con una pregunta.
   */
  _addressIntent(text, t) {
    // Sin emojis ni signos: "ok gracias 👍" son solo cortesías
    t = String(t || '').replace(/[^\p{L}\p{N}\s#/.,-]/gu, ' ').replace(/\s+/g, ' ').trim();
    const hasDigit = /\d/.test(t);
    if (!hasDigit && ADDR_PICKUP_Q_RE.test(t)) return 'recoger';
    const places = new Set(t.match(ADDR_PLACE_RE) || []).size;
    if ((hasDigit && places >= 1) || places >= 2) return null;
    if (!hasDigit && ADDR_OTHER_RE.test(t)) return 'otra';
    if (!t.replace(ADDR_COURTESY_RE, ' ').replace(/[\s,.-]+/g, '')) return 'cortesia';
    if (ADDR_HOW_RE.test(t)) return 'como';
    if (!hasDigit && ADDR_SENT_RE.test(t)) return 'reenviar';
    if (!hasDigit && ADDR_PICKUP_RE.test(t)) return 'recoger';
    // "ahorita le paso la dirección: Hidalgo 45" ya trae la dirección: no es espera
    if (!hasDigit && (ADDR_WAIT_RE.test(t) || (!places && ADDR_PROMISE_RE.test(t)))) return 'espera';
    if (ADDR_CONFUSED_RE.test(t)) return 'confuso';
    if (ADDR_FEE_RE.test(t)) return 'envio';
    if (ADDR_TIME_RE.test(t)) return 'tiempo';
    if (ADDR_TOTAL_RE.test(t)) return 'total';
    if (ADDR_PAY_RE.test(t)) return 'pago';
    if (ADDR_COVER_RE.test(t)) return 'cobertura';
    if (ADDR_SCHEDULE_RE.test(t)) return 'horario';
    if (!hasDigit && !places && (/\?/.test(String(text || '')) || ADDR_QUESTION_RE.test(t))) return 'pregunta';
    return null;
  }

  /** Contesta lo que preguntó en vez de dar la dirección y se queda esperándola (no crea el pedido). */
  async _answerAtAddress(chat, st, intent) {
    const ask = '¿Me comparte su ubicación 📍 o su dirección?';
    let reply = null;
    switch (intent) {
      case 'misma': reply = 'Aún no tengo guardada su dirección 🙏 ¿Me comparte su ubicación 📍 o me la escribe (calle, número y colonia)?'; break;
      case 'otra': reply = 'Claro 🙌 ¿Me comparte la nueva ubicación 📍 o me escribe la dirección (calle, número y colonia)?'; break;
      case 'recoger': reply = `Por ahora solo tenemos *servicio a domicilio* 🛵 ${ask}`; break;
      case 'confuso': reply = 'Es la dirección donde le entregamos su pedido 🛵 Escríbame calle, número y colonia, o comparta su ubicación 📍 (clip 📎 y luego *Ubicación*).'; break;
      case 'reenviar': reply = 'Aún no me llega 🙏 ¿Me la comparte otra vez, o me escribe su dirección (calle, número y colonia)?'; break;
      case 'como': reply = 'Toque el clip 📎 (o el *+*), elija *Ubicación* y luego *Enviar mi ubicación actual* 📍\nO escríbame su calle, número y colonia 🙏'; break;
      case 'espera':
        // Una sola vez por pedido; si vuelve a decir "ahorita", se le sigue esperando sin repetir
        if (st.addressWaitAt) return;
        st.addressWaitAt = Date.now();
        reply = 'Claro, aquí le espero 🙌';
        break;
      case 'pago': reply = `Puede pagar en *efectivo* (le llevamos cambio) o por *transferencia* 👍 Eso lo vemos al confirmar su pedido.\n${ask}`; break;
      case 'envio': reply = 'El envío depende de su zona 🛵 Con su ubicación 📍 o dirección le confirmo el costo.'; break;
      case 'tiempo': reply = `Llega en *${this.menu.tiempoEntrega || '45 min'}* aprox. ya confirmado su pedido 🛵\n${ask}`; break;
      case 'total': {
        const subtotal = this._priced(st).reduce((s, l) => s + l.price, 0);
        reply = `Su pedido va en *${fmt(subtotal)}* sin envío 🧾 Con su ubicación 📍 o dirección le confirmo el total.`;
        break;
      }
      case 'cobertura': reply = 'Con su ubicación 📍 o dirección le confirmo si llegamos a su zona y cuánto es el envío 🛵'; break;
      case 'horario': reply = `🕐 ${SCHEDULE_TEXT}.\n${ask}`; break;
      default:
        // Cortesías ("ok gracias") u otra pregunta: se le vuelve a pedir; a la tercera lo atiende una persona
        return this._notUnderstood(chat, st, intent === 'cortesia' ? ASK_ADDRESS_AGAIN + this._knownHint(st)
          : 'Para enviarle su pedido necesito su ubicación 📍 o su dirección completa (calle, número y colonia) 🙏');
    }
    await this._say(chat, reply);
  }

  /** Notas generales del pedido para la cocina, con la indicación del cliente si dejó alguna. */
  _orderNotes(st, text) {
    return `Pedido por WhatsApp (bot) · ${text}${st.orderNote ? ` · Indicación del cliente: ${st.orderNote}` : ''}`;
  }

  async _createOrder(chat, st) {
    this._expandSalsas(st);
    const priced = this._priced(st);
    const subtotal = priced.reduce((s, l) => s + l.price, 0);
    const phone10 = phone10FromJid(chat.jid);
    const items = priced.map(l => {
      // Control de envíos pinta una fila por dato ("dato · dato") y con un solo dato no pinta nada.
      // Pasa con un combo sin papas que elegir (ej. salchipapas en vez de papas): va pieza por pieza.
      const datos = [l.detalle, ...l.extras].filter(Boolean);
      const item = {
        name: l.name,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        price: l.price,
        customizations: (datos.length === 1 && l.detalle.includes(' + ') ? l.detalle.split(' + ') : datos).join(' · '),
        // Cambios del combo (con lo que se cobra de más) e indicación del cliente ("sin cebolla"); la cocina lo ve resaltado
        specifications: [
          l.cambiosPrecio.map(x => (l.quantity > 1 && /\+\$/.test(x) ? `${x} c/u` : x)).join(', '),
          String(l.nota || '').split(', ').filter(n => n && !l.cambios.includes(n)).join(', '), // sin repetir "sin papas"
        ].filter(Boolean).join(' · '),
      };
      // Lo que eligió (salsa, tipo de papas), en corto: sale en el total y en el ticket del cliente
      const elegido = this._optionBits(l).join(', ');
      if (elegido) item.waOpciones = elegido;
      if (l.productId != null) { item.id = l.productId; item.productId = l.productId; }
      return item;
    });
    const order = {
      customer: {
        name: st.name || chat.name || phone10,
        phone: phone10,
        address: st.address,
        ...(st.coords ? { coordinates: st.coords } : {}),
      },
      items,
      subtotal,
      subtotalAfterDiscount: subtotal,
      deliveryFee: 0,
      total: subtotal,
      notes: this._orderNotes(st, 'envío por confirmar'),
      deliveryType: 'delivery',
      paymentMethod: 'Por confirmar',
      discountAmount: 0,
      source: 'whatsapp-bot',
      waJid: chat.jid,
      waShippingPending: true,
      orderNumber: `${mxDateParts()}-${Math.floor(Math.random() * 900) + 100}`,
      timestamp: new Date(),
      status: 'pending',
      confirmed: false,
      onWaySent: false,
      arrivedSent: false,
      paid: false,
      pointsEarned: Math.max(0, Math.floor(subtotal / 10)),
      pointsCredited: false,
      pointsAdded: 0,
      estimatedTime: 15 + items.length * 5,
    };
    if (st.clienteId) order.clienteId = st.clienteId;
    const id = await store.addDoc('orders', order);
    console.log(`[WA bot] Pedido ${order.orderNumber} creado (${id}) para ${phone10}`);
    st.orderNumber = order.orderNumber;
    this._lastOrder = { id, order };
    return id;
  }

  // ── Método de pago ────────────────────────────────────────────────────
  /**
   * Datos para transferencia. En data/wa-order-bot.json:
   *   "transferencia": { "cuenta": "…", "titular": "…", "banco": "…" }
   * (también se acepta un texto libre, que se manda en un solo mensaje).
   */
  _transferData() {
    const raw = this._config.transferencia || this.menu.transferencia || '';
    if (raw && typeof raw === 'object') {
      const clean = (x) => String(x || '').replace(/<[^>]*>/g, '').trim().slice(0, 120);
      let cuenta = clean(raw.cuenta || raw.clabe);
      if (/^[\d\s-]+$/.test(cuenta)) cuenta = cuenta.replace(/\D/g, ''); // sin espacios: se pega directo en la app del banco
      const d = { cuenta, titular: clean(raw.titular || raw.nombre), banco: clean(raw.banco) };
      return (d.cuenta || d.titular || d.banco) ? d : null;
    }
    const texto = String(raw).trim();
    return texto ? { texto } : null;
  }

  /** Manda los datos para transferir, cada uno en su propio mensaje para que el cliente los pueda copiar. */
  async _sendTransferData(chat, st, datos) {
    if (datos.texto) {
      await this._say(chat, `Perfecto 👍 Estos son los datos para su transferencia de *${fmt(st.total)}*:`);
      await this._say(chat, datos.texto);
    } else {
      const digits = datos.cuenta.replace(/\D/g, '').length;
      const partes = [];
      if (datos.cuenta) partes.push(digits === 18 ? 'la *CLABE*' : (digits === 16 ? 'el *número de tarjeta*' : 'el *número de cuenta*'));
      if (datos.titular) partes.push('el *nombre*');
      if (datos.banco) partes.push('el *banco*');
      await this._say(chat, `Perfecto 👍 Para su transferencia de *${fmt(st.total)}* le mando por separado ${this._join(partes)}, para que los pueda copiar 👇`);
      for (const v of [datos.cuenta, datos.titular, datos.banco]) if (v) await this._say(chat, v);
    }
    await this._say(chat, 'Cuando la haga, mándeme por favor la *foto de su comprobante* por aquí 📸');
  }

  /** Esperando la foto del comprobante: el cliente escribió en vez de mandarla. */
  async _onAwaitReceipt(chat, st, text, t) {
    if (CASH_RE.test(t)) {
      st.state = 'ask_cash';
      await this._say(chat, `Claro, lo dejamos en efectivo 👍 ¿Con cuánto va a pagar? Para llevarle su cambio 💵 (su total es ${fmt(st.total)})`);
      return;
    }
    const datos = this._transferData();
    if (datos && TRANSFER_AGAIN_RE.test(t)) { await this._sendTransferData(chat, st, datos); return; }
    if (RECEIPT_WAIT_RE.test(t)) {
      if (!st.receiptWaitSaid) { st.receiptWaitSaid = true; await this._say(chat, 'Sin problema, aquí la espero 🙌'); }
      return;
    }
    if (PAID_RE.test(t)) {
      st.receiptNudges = (st.receiptNudges || 0) + 1;
      if (st.receiptNudges >= 2) {
        // Dice que ya pagó y no manda la foto: lo revisa una persona, sin detener el pedido
        st.receiptPending = true;
        this.wa.emit('order-bot-error', { jid: chat.jid });
        await this._savePayment(st, { waNeedsHuman: 'Dice que ya transfirió y no mandó la foto del comprobante. Revise su banco.' });
        return this._finish(chat, st, 'De acuerdo 🙌 En cuanto veamos su transferencia queda confirmado.\n');
      }
      await this._say(chat, '¡Gracias! 🙌 Mándeme por favor la *foto del comprobante* para confirmar su pago 📸');
      return;
    }
    const now = Date.now();
    if (!st.receiptReminderAt || now - st.receiptReminderAt > REMINDER_COOLDOWN_MS) {
      st.receiptReminderAt = now;
      await this._say(chat, 'Aquí espero la *foto de su comprobante* 📸 Si prefiere pagar en *efectivo*, dígame y lo cambio.');
    }
  }

  /** Llegó la foto (o el PDF) del comprobante. El pago lo confirma una persona en su banco. */
  async _onReceipt(chat, st) {
    const waiting = st.state === 'await_receipt';
    st.receiptPending = false;
    st.paymentText = 'Transferencia (comprobante enviado)';
    await this._savePayment(st, {
      waReceiptAt: new Date(),
      notes: this._orderNotes(st, 'Pago: Transferencia (mandó comprobante 📸, revíselo en WhatsApp)'),
    });
    await this._say(chat, '¡Comprobante recibido! ✅ Muchas gracias 🙌');
    if (waiting) await this._finish(chat, st);
  }

  async _savePayment(st, data) {
    if (!st.orderId) return;
    try {
      // Un pedido ya entregado se archivó (o se borró): escribirle lo volvería a crear, vacío, en Control de envíos
      if (await store.getDoc(`orders/${st.orderId}`)) await store.mergeDoc(`orders/${st.orderId}`, data);
    } catch (e) { console.warn('[WA bot] Guardar pago:', e.message); }
  }

  /** Ticket del pedido en texto: nombre, productos, dirección, envío, total y forma de pago. */
  _ticketText(st) {
    const tk = st.ticket || {};
    const rows = [`🧾 *Ticket · ${this.menu.negocio}*`];
    if (tk.orderNumber) rows.push(`Pedido: ${tk.orderNumber}`);
    if (st.name) rows.push(`Cliente: ${st.name}`);
    if (st.address) rows.push(`Entrega: ${st.address}`);
    rows.push('', ...(tk.rows || []));
    rows.push(`Envío: ${tk.fee > 0 ? fmt(tk.fee) : 'gratis'}`, `*Total: ${fmt(st.total)}*`);
    if (st.paymentText) rows.push(`Pago: ${st.paymentText}`);
    return rows.join('\n');
  }

  async _finish(chat, st, prefix = '') {
    const eta = this.menu.tiempoEntrega || '45 min';
    await this._say(chat, this._ticketText(st));
    await this._say(chat, `${prefix}En ${eta} aproximadamente estamos con usted 🛵 ¡Gracias por su pedido! 🍔`);
    const web = this.menu.web || 'https://srsburger.com';
    await this._say(chat, `⭐ La próxima vez, si pide por nuestra página gana puntos que se canjean por descuentos: ${web}`);
    st.state = 'done';
    // Aviso al WhatsApp del dueño: "2.- TICKET DEL CLIENTE" con la ubicación y la forma de pago
    await this.owner.notifyTicket(chat, st);
  }

  /** Tras mandar el total con envío: "¿confirmamos su pedido?" */
  async _onConfirm(chat, st, text, t) {
    // Si ya dice cómo paga, eso también es confirmar
    if (CASH_RE.test(t) || CARD_RE.test(t) || TRANSFER_RE.test(t)) {
      await this._savePayment(st, { waConfirmedAt: new Date() });
      st.state = 'ask_payment';
      return this._onPayment(chat, st, text, t);
    }
    if (CONFIRM_RE.test(t)) {
      await this._savePayment(st, { waConfirmedAt: new Date() });
      st.state = 'ask_payment';
      await this._say(chat, '¡Confirmado! ✅ ¿Paga en *efectivo* o por *transferencia*?');
      return;
    }
    if (NO_RE.test(t) || RESET_RE.test(t) || /\b(cambi|quita|agrega|falt|mejor)\w*/.test(t)) {
      st.humanUntil = Date.now() + 3 * HOUR;
      this.wa.emit('order-bot-error', { jid: chat.jid });
      await this._savePayment(st, { waNeedsHuman: 'El cliente no confirmó: quiere cambiar algo. Escríbale por WhatsApp.' });
      await this._say(chat, 'Sin problema 🙌 En un momento le atiende una persona para ajustarlo.');
      return;
    }
    await this._say(chat, `Su total es *${fmt(st.total)}* con envío. ¿Confirmamos su pedido? 😊`);
  }

  async _onPayment(chat, st, text, t) {
    if (CASH_RE.test(t)) {
      st.state = 'ask_cash';
      await this._say(chat, `¿Con cuánto va a pagar? Para llevarle su cambio 💵 (su total es ${fmt(st.total)})`);
      return;
    }
    if (CARD_RE.test(t)) {
      await this._savePayment(st, { paymentMethod: 'Tarjeta', notes: this._orderNotes(st, 'Pago: Tarjeta') });
      st.paymentText = 'Tarjeta al recibir';
      return this._finish(chat, st, 'Perfecto, pago con tarjeta al recibir 💳\n');
    }
    if (TRANSFER_RE.test(t)) {
      const datos = this._transferData();
      await this._savePayment(st, { paymentMethod: 'Transferencia', notes: this._orderNotes(st, 'Pago: Transferencia (esperando comprobante)') });
      st.paymentText = 'Transferencia';
      if (datos) {
        // El ticket se manda cuando llega la foto del comprobante
        await this._sendTransferData(chat, st, datos);
        st.state = 'await_receipt';
        st.receiptNudges = 0;
        st.receiptReminderAt = Date.now();
        return;
      }
      await this._say(chat, `Perfecto 👍 En un momento le pasamos los datos para transferencia. Monto: *${fmt(st.total)}*\nPor favor mándenos la foto de su comprobante a este mismo número 🙏`);
      this.wa.emit('order-bot-error', { jid: chat.jid });
      await this._savePayment(st, { waNeedsHuman: 'Falta mandarle al cliente los datos para la transferencia.' });
      await this._finish(chat, st);
      st.receiptPending = true;
      st.humanUntil = Date.now() + 3 * HOUR; // los datos se mandan a mano
      return;
    }
    await this._say(chat, '¿Paga en *efectivo* o por *transferencia*? 😊');
  }

  async _onCash(chat, st, text, t) {
    const total = Number(st.total || 0);
    let amount = null;
    if (/(exacto|justo|completo|cabal|sin cambio)/.test(t)) amount = total;
    else {
      const m = String(text || '').replace(/,(?=\d{3}\b)/g, '').match(/\d+(?:\.\d{1,2})?/);
      if (m) amount = Number(m[0]);
    }
    if (amount == null || !isFinite(amount)) {
      await this._say(chat, `¿Con cuánto va a pagar? Su total es *${fmt(total)}* 💵`);
      return;
    }
    if (amount < total) {
      await this._say(chat, `Su total es *${fmt(total)}* 😊 ¿Con cuánto va a pagar?`);
      return;
    }
    const change = Number((amount - total).toFixed(2));
    await this._savePayment(st, {
      paymentMethod: 'Efectivo',
      cashAmount: String(amount),
      changeAmount: change.toFixed(2),
      notes: this._orderNotes(st, `Pago: $${amount} | Cambio: $${change.toFixed(2)}`),
    });
    st.paymentText = change > 0 ? `Efectivo (paga con ${fmt(amount)}, cambio ${fmt(change)})` : 'Efectivo (pago exacto)';
    const prefix = change > 0 ? `Perfecto 👍 Le llevamos *${fmt(change)}* de cambio.\n` : 'Perfecto 👍 Pago exacto.\n';
    return this._finish(chat, st, prefix);
  }

  /**
   * La versión anterior dejaba el chat en pausa para siempre al pasarlo a una persona.
   * Si la pausa la puso el bot (hay un "le paso con una persona" suyo en el chat), se quita.
   * Las pausas puestas a mano desde el panel (botPausedManual) no se tocan.
   */
  _unpauseOldHandoffs() {
    let n = 0;
    for (const chat of Object.values(this.wa._chats || {})) {
      if (!chat || !chat.botPaused || chat.botPausedManual) continue;
      const byBot = (chat.messages || []).some(x => x && x.fromMe && x.bot && HANDOFF_TEXT_RE.test(String(x.text || '')));
      if (!byBot) continue;
      chat.botPaused = false;
      if (chat.pedidoBot) this._reset(chat.pedidoBot);
      n++;
    }
    if (n) {
      console.log(`[WA bot] ${n} chat(s) salieron de la pausa que dejó el bot al pasarlos a una persona`);
      this.wa._scheduleChatsSave();
    }
  }

  // ── Vigilar pedidos esperando costo de envío ─────────────────────────
  _ensureWatcher() {
    if (this._watchTimer) return;
    this._watchTimer = setInterval(() => this._checkShipping().catch(e => console.warn('[WA bot] watcher:', e.message)), WATCH_INTERVAL_MS);
    if (this._watchTimer.unref) this._watchTimer.unref();
  }

  start() {
    this._unpauseOldHandoffs();
    // Reanudar vigilancia de pedidos pendientes tras reiniciar el servidor
    const pending = Object.values(this.wa._chats || {}).some(c => c.pedidoBot && c.pedidoBot.state === 'awaiting_shipping');
    if (pending) this._ensureWatcher();
  }

  async _checkShipping() {
    if (this._watching || !this.wa.connected) return;
    this._watching = true;
    try {
      const chats = Object.values(this.wa._chats || {}).filter(c => c.pedidoBot && c.pedidoBot.state === 'awaiting_shipping' && c.pedidoBot.orderId);
      if (!chats.length) { clearInterval(this._watchTimer); this._watchTimer = null; return; }
      for (const chat of chats) {
        const st = chat.pedidoBot;
        const order = await store.getDoc(`orders/${st.orderId}`);
        if (!order) {
          const hist = await store.getDoc(`orders_history/${st.orderId}`);
          if (!hist) { st.state = 'done'; this._touch(st); }
          continue;
        }
        const status = String(order.status || '').toLowerCase();
        if (['canceled', 'cancelled', 'cancelado'].includes(status)) { st.state = 'done'; this._touch(st); continue; }
        if (order.waShippingFee == null || order.waShippingSentAt) continue;

        const fee = Number(order.waShippingFee) || 0;
        const subtotal = Number(order.subtotal || 0);
        const total = Number(order.total) > 0 ? Number(order.total) : subtotal + fee;
        const rows = (Array.isArray(order.items) ? order.items : [])
          .map((it) => {
            // Lo elegido (salsa, papas) y luego los cambios e indicaciones, sin repetir ("sin papas")
            const bits = [...new Set([...String(it.waOpciones || '').split(', '), ...String(it.specifications || '').split(' · ')].filter(Boolean))];
            return `• ${Number(it.quantity || 1)} ${it.name}${bits.length ? ` (${bits.join(' · ')})` : ''} — ${fmt(it.price)}`;
          });
        rows.push(`• Envío — ${fee > 0 ? fmt(fee) : 'gratis 🎉'}`);
        st.ticket = { rows: rows.slice(0, -1), fee, orderNumber: order.orderNumber || '' };
        const msg = `Su pedido 🧾\n${rows.join('\n')}\n\nEl total de su pedido es *${fmt(total)}* (${fee > 0 ? `${fmt(fee)} de envío` : 'envío gratis'}).\n¿Confirmamos su pedido? 😊`;
        try {
          await this._say(chat, msg);
          await store.mergeDoc(`orders/${st.orderId}`, { waShippingSentAt: new Date(), waShippingPending: false });
          st.state = 'confirm_order';
          st.total = total;
          st.humanUntil = 0;
          this._touch(st);
        } catch (e) {
          console.error('[WA bot] No se pudo confirmar envío:', e.message);
        }
      }
    } finally {
      this._watching = false;
    }
  }
}

module.exports = { OrderBot, phone10FromJid, cleanName };
