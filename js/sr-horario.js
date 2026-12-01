// Horario de servicio con la hora de México (Minatitlán, Veracruz → America/Mexico_City).
// Lunes cerrado · Martes a viernes 6:00 PM – 9:50 PM · Sábado y domingo 4:00 PM – 9:50 PM.
// La página abre y cierra sola: el indicador se actualiza cada 30 s y el checkout
// (js/script.js.backup → validateCheckoutForm) no deja enviar pedidos fuera de horario.
(function () {
  'use strict';

  const TZ = 'America/Mexico_City';
  const CLOSE = 21 * 60 + 50; // 9:50 PM
  // 0 = domingo … 6 = sábado. null = cerrado todo el día. [abre, cierra] en minutos.
  const SCHEDULE = {
    0: [16 * 60, CLOSE],
    1: null,
    2: [18 * 60, CLOSE],
    3: [18 * 60, CLOSE],
    4: [18 * 60, CLOSE],
    5: [18 * 60, CLOSE],
    6: [16 * 60, CLOSE],
  };
  const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

  function mxNow(date) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date || new Date());
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
    return { day, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
  }

  function fmt(min) {
    let h = Math.floor(min / 60);
    const m = min % 60;
    const ampm = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return m ? `${h}:${String(m).padStart(2, '0')} ${ampm}` : `${h} ${ampm}`;
  }

  // Estado actual: { open, closesAt, opensText, label }
  function status(date) {
    const { day, minutes } = mxNow(date);
    const today = SCHEDULE[day];
    if (today && minutes >= today[0] && minutes < today[1]) {
      return { open: true, closesAt: today[1], label: `Abierto · cerramos a las ${fmt(today[1])}` };
    }
    // Próxima apertura
    if (today && minutes < today[0]) {
      return { open: false, label: `Cerrado · abrimos hoy a las ${fmt(today[0])}` };
    }
    for (let i = 1; i <= 7; i++) {
      const d = (day + i) % 7;
      const sch = SCHEDULE[d];
      if (sch) {
        const when = i === 1 ? 'mañana' : `el ${DAYS[d]}`;
        return { open: false, label: `Cerrado · abrimos ${when} a las ${fmt(sch[0])}` };
      }
    }
    return { open: false, label: 'Cerrado' };
  }

  const SCHEDULE_TEXT = 'Martes a viernes 6 PM – 9:50 PM · Sábado y domingo 4 PM – 9:50 PM · Lunes descansamos';

  window.srHorario = {
    isOpen: () => status().open,
    status,
    text: SCHEDULE_TEXT,
  };

  // ── Indicador en la portada ──
  function render() {
    const st = status();
    document.querySelectorAll('[data-sr-horario]').forEach((el) => {
      el.classList.toggle('is-open', st.open);
      el.classList.toggle('is-closed', !st.open);
      const label = el.querySelector('[data-sr-horario-label]');
      if (label) label.textContent = st.label;
    });
    // Si cambió el estado (abrió o cerró), revalidar el checkout
    if (render._last !== st.open) {
      render._last = st.open;
      try { if (typeof window.validateCheckoutForm === 'function') window.validateCheckoutForm(); } catch (_) {}
      document.dispatchEvent(new CustomEvent('sr:horario', { detail: st }));
    }
  }

  function start() {
    render();
    setInterval(render, 30000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
