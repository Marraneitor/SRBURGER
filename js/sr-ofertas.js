// Sección "Ofertas" de la página principal (paginaburger.html → #ofertas).
// Muestra primero la oferta de HOY con un botón para pedirla, luego el resto de la semana,
// combos, 10% en la primera compra y puntos. Las reglas de descuento reales viven en
// js/script.js.backup (dailyPromotions); aquí solo se describen para el cliente.
(function () {
  'use strict';

  const DAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

  // Debe coincidir con dailyPromotions de js/script.js.backup (días 2-5)
  const WEEKLY = [
    { day: 2, emoji: '🌭', title: 'Hot Dog Manía', big: '20% OFF', text: 'En todos los hot dogs.', cta: 'Ver hot dogs', target: 'Hot Dogs' },
    { day: 3, emoji: '🍔', title: 'BBQ Beacon Crunch', big: '$100', text: 'Precio especial todo el día (antes $115).', cta: 'Pedir BBQ', target: 'Hamburguesas', itemId: 2 },
    { day: 4, emoji: '🍟', title: 'Papas gratis', big: 'GRATIS', text: 'Papas complemento con tu hamburguesa o hot dog.', cta: 'Ver hamburguesas', target: 'Hamburguesas' },
    { day: 5, emoji: '🥩', title: 'Carne Suprema', big: '+$10', text: 'Doble carne por solo $10 (antes $30).', cta: 'Ver hamburguesas', target: 'Hamburguesas' },
  ];

  function categoryAnchor(category) {
    return 'cat-' + String(category).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-');
  }

  function goToCategory(category) {
    const el = document.getElementById(categoryAnchor(category)) || document.getElementById('menu');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function orderProduct(itemId, category) {
    const btn = document.querySelector(`#menu-categories [data-id="${itemId}"]`);
    if (btn) {
      btn.click(); // abre la personalización con el precio del día ya aplicado
    } else {
      goToCategory(category);
    }
  }

  function daysUntil(day, today) {
    return (day - today + 7) % 7;
  }

  function promoCard(p, today) {
    const isToday = p.day === today;
    const wait = daysUntil(p.day, today);
    const when = isToday ? 'HOY' : wait === 1 ? 'Mañana' : DAY_NAMES[p.day];
    const action = isToday
      ? `<button type="button" class="sr-offer-cta" data-offer-action="${p.itemId ? 'order' : 'category'}" data-target="${p.target}" ${p.itemId ? `data-item="${p.itemId}"` : ''}>${p.cta} <i class="fas fa-arrow-right" aria-hidden="true"></i></button>`
      : `<span class="sr-offer-when-note">Disponible el ${DAY_NAMES[p.day].toLowerCase()}</span>`;
    return `
      <article class="sr-offer${isToday ? ' is-today' : ''}">
        <span class="sr-offer-day">${when}</span>
        <div class="sr-offer-emoji" aria-hidden="true">${p.emoji}</div>
        <div class="sr-offer-big">${p.big}</div>
        <h3 class="sr-offer-title">${p.title}</h3>
        <p class="sr-offer-text">${p.text}</p>
        ${action}
      </article>`;
  }

  function staticCard({ cls, label, emoji, big, title, text, ctaHtml }) {
    return `
      <article class="sr-offer ${cls}">
        <span class="sr-offer-day">${label}</span>
        <div class="sr-offer-emoji" aria-hidden="true">${emoji}</div>
        <div class="sr-offer-big">${big}</div>
        <h3 class="sr-offer-title">${title}</h3>
        <p class="sr-offer-text">${text}</p>
        ${ctaHtml}
      </article>`;
  }

  function render() {
    const root = document.getElementById('sr-ofertas-list');
    if (!root) return;
    const today = new Date().getDay();
    const todayPromo = WEEKLY.find((p) => p.day === today);

    // Hoy primero, luego el resto en el orden en que vienen
    const weekly = WEEKLY.slice().sort((a, b) => daysUntil(a.day, today) - daysUntil(b.day, today));

    const combos = staticCard({
      cls: 'sr-offer-combo',
      label: 'Todos los días',
      emoji: '🍽️',
      big: 'Ahorra',
      title: 'Combos para compartir',
      text: 'Dúo, Amigos, Familiar y más: pagas menos que por separado.',
      ctaHtml: '<button type="button" class="sr-offer-cta" data-offer-action="category" data-target="Combos">Ver combos <i class="fas fa-arrow-right" aria-hidden="true"></i></button>',
    });
    const welcome = staticCard({
      cls: 'sr-offer-welcome',
      label: 'Nuevos clientes',
      emoji: '🎁',
      big: '10% OFF',
      title: 'Tu primera compra',
      text: 'Crea tu cuenta gratis y el descuento se aplica solo.',
      ctaHtml: '<a href="cliente.html" data-sr-auth-open="1" class="sr-offer-cta">Crear cuenta <i class="fas fa-arrow-right" aria-hidden="true"></i></a>',
    });
    const points = staticCard({
      cls: 'sr-offer-points',
      label: 'Siempre',
      emoji: '⭐',
      big: '$10 = 1 pt',
      title: 'Junta puntos',
      text: 'Canjéalos por envío gratis o hasta 25% de descuento.',
      ctaHtml: '<a href="cliente.html" data-sr-auth-open="1" class="sr-offer-cta">Mis puntos <i class="fas fa-arrow-right" aria-hidden="true"></i></a>',
    });

    // Sin promo diaria (sáb, dom, lun): los combos van primero
    const cards = todayPromo
      ? [promoCard(weekly[0], today), combos, ...weekly.slice(1).map((p) => promoCard(p, today)), welcome, points]
      : [combos, ...weekly.map((p) => promoCard(p, today)), welcome, points];
    root.innerHTML = cards.join('');

    const sub = document.getElementById('sr-ofertas-sub');
    if (sub) {
      sub.textContent = todayPromo
        ? `Hoy ${DAY_NAMES[today].toLowerCase()}: ${todayPromo.title} — ${todayPromo.big}`
        : 'De martes a viernes hay una promo distinta cada día.';
    }
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-offer-action]');
    if (!btn) return;
    const target = btn.getAttribute('data-target');
    if (btn.getAttribute('data-offer-action') === 'order') {
      orderProduct(btn.getAttribute('data-item'), target);
    } else {
      goToCategory(target);
    }
  });

  // Flechas de escritorio para la fila de ofertas
  document.addEventListener('click', (e) => {
    const arrow = e.target.closest('[data-offers-scroll]');
    if (!arrow) return;
    const list = document.getElementById('sr-ofertas-list');
    if (list) list.scrollBy({ left: Number(arrow.getAttribute('data-offers-scroll')) * list.clientWidth * 0.8, behavior: 'smooth' });
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
})();
