// Dirección de entrega para clientes SIN cuenta (pedido como invitado) en el carrito.
// Buscador (Photon) + "Usar mi ubicación" + mapa Leaflet con pin que se puede mover + referencias.
// Calcula la distancia al local y avisa a js/script.js.backup con window.srSetGuestAddress(sel).
// La última dirección se recuerda en este navegador (localStorage 'sr_guest_address_v1').
(function () {
  'use strict';

  const RESTAURANT = { lat: 18.022398, lng: -94.546974 };
  const SUGGEST_RADIUS_KM = 18;
  const STORAGE_KEY = 'sr_guest_address_v1';
  const LEAFLET_CSS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css';
  const LEAFLET_JS = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js';

  let root = null;
  let map = null;
  let marker = null;
  let selection = null; // { lat, lng, formatted, distanceKm }
  let suggestTimer = null;
  let suggestSeq = 0;
  let pointSeq = 0;

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const $ = (sel) => (root ? root.querySelector(sel) : null);

  function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  const kmFromLocal = (lat, lng) => haversineKm(RESTAURANT.lat, RESTAURANT.lng, lat, lng);
  const feeFor = (km) => (typeof window.srDeliveryFee === 'function' ? window.srDeliveryFee(km) : null);

  // ── Leaflet bajo demanda (la portada no lo carga) ─────────────────────────
  let leafletPromise = null;
  function loadLeaflet() {
    if (window.L) return Promise.resolve(window.L);
    if (leafletPromise) return leafletPromise;
    leafletPromise = new Promise((resolve, reject) => {
      if (!document.querySelector(`link[href="${LEAFLET_CSS}"]`)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = LEAFLET_CSS;
        document.head.appendChild(link);
      }
      const s = document.createElement('script');
      s.src = LEAFLET_JS;
      s.async = true;
      s.onload = () => resolve(window.L);
      s.onerror = () => { leafletPromise = null; reject(new Error('No cargó el mapa')); };
      document.head.appendChild(s);
    });
    return leafletPromise;
  }

  // ── Direcciones (OpenStreetMap) ───────────────────────────────────────────
  function formatOsm(a, fallback) {
    if (!a) return fallback || '';
    const calle = [a.road || a.pedestrian || a.street, a.house_number || a.housenumber].filter(Boolean).join(' ');
    const colonia = a.neighbourhood || a.suburb || a.quarter || a.district || a.residential;
    const ciudad = a.city || a.town || a.village || a.municipality;
    const parts = [calle, colonia, ciudad].filter(Boolean);
    return parts.length ? parts.join(', ') : fallback || '';
  }

  async function reverseGeocode(lat, lng) {
    try {
      const resp = await fetch(`/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
      const json = await resp.json().catch(() => null);
      const data = json && json.ok && json.data;
      return data ? formatOsm(data.address, data.display_name) : '';
    } catch (_) {
      return '';
    }
  }

  async function fetchSuggestions(query) {
    const d = SUGGEST_RADIUS_KM / 111;
    const bbox = [RESTAURANT.lng - d, RESTAURANT.lat - d, RESTAURANT.lng + d, RESTAURANT.lat + d].map((n) => n.toFixed(4)).join(',');
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&lat=${RESTAURANT.lat}&lon=${RESTAURANT.lng}&limit=8&bbox=${bbox}`;
    const resp = await fetch(url);
    const json = await resp.json().catch(() => null);
    const feats = (json && Array.isArray(json.features) && json.features) || [];
    const seen = new Set();
    return feats.map((f) => {
      const p = f.properties || {};
      const [lng, lat] = (f.geometry && f.geometry.coordinates) || [];
      const calle = p.street ? [p.street, p.housenumber].filter(Boolean).join(' ') : '';
      const title = calle && p.name && p.name !== p.street ? `${p.name} · ${calle}` : calle || p.name || '';
      const zona = [p.district || p.locality, p.city || p.county].filter(Boolean).join(', ');
      return { lat: Number(lat), lng: Number(lng), title, subtitle: zona, formatted: [title, zona].filter(Boolean).join(', ') };
    }).filter((s) => {
      if (!s.title || !isFinite(s.lat) || !isFinite(s.lng)) return false;
      if (kmFromLocal(s.lat, s.lng) > SUGGEST_RADIUS_KM) return false;
      const k = s.formatted.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 5);
  }

  // ── Estado y aviso al carrito ─────────────────────────────────────────────
  function refs() {
    const el = $('#sr-guest-refs');
    return el ? String(el.value || '').replace(/<[^>]*>/g, '').trim().slice(0, 160) : '';
  }

  function notify() {
    const fee = selection ? feeFor(selection.distanceKm) : null;
    const ok = !!(selection && selection.formatted && fee !== null);
    if (typeof window.srSetGuestAddress === 'function') {
      window.srSetGuestAddress(ok ? {
        formatted: selection.formatted + (refs() ? ` · Ref: ${refs()}` : ''),
        lat: selection.lat,
        lng: selection.lng,
        distanceKm: selection.distanceKm,
      } : null);
    }
    try {
      if (selection) localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...selection, refs: refs() }));
    } catch (_) {}
  }

  function renderStatus(msg, kind) {
    const box = $('#sr-guest-status');
    if (!box) return;
    if (msg) {
      box.className = `sr-guest-status is-${kind || 'info'}`;
      box.innerHTML = msg;
      return;
    }
    if (!selection) {
      box.className = 'sr-guest-status';
      box.innerHTML = '';
      return;
    }
    const km = selection.distanceKm;
    const fee = feeFor(km);
    if (fee === null) {
      box.className = 'sr-guest-status is-error';
      box.innerHTML = `<i class="fas fa-triangle-exclamation" aria-hidden="true"></i> Está a ${km.toFixed(1)} km: fuera de nuestra zona de entrega (máx. 12 km). Puedes elegir “Recoger en local”.`;
      return;
    }
    box.className = 'sr-guest-status is-ok';
    box.innerHTML = `<i class="fas fa-circle-check" aria-hidden="true"></i> <span><b>${esc(selection.formatted)}</b><br>${km.toFixed(1)} km · ${fee === 0 ? 'Envío GRATIS' : `Envío $${fee}`}</span>`;
  }

  async function selectPoint(lat, lng, opts) {
    const o = opts || {};
    const seq = ++pointSeq;
    selection = { lat, lng, formatted: o.formatted || selection && selection.formatted || '', distanceKm: kmFromLocal(lat, lng) };
    placeMarker(lat, lng);
    if (!o.formatted) {
      renderStatus('<i class="fas fa-circle-notch fa-spin" aria-hidden="true"></i> Buscando la dirección del punto…', 'info');
      const name = await reverseGeocode(lat, lng);
      if (seq !== pointSeq) return;
      selection.formatted = name || `Ubicación en el mapa (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
      const input = $('#sr-guest-input');
      if (input && name) input.value = name;
    }
    renderStatus();
    notify();
  }

  // ── Mapa ──────────────────────────────────────────────────────────────────
  function pinIcon() {
    return window.L.divIcon({
      className: '',
      html: '<div style="width:30px;height:30px;border-radius:50% 50% 50% 0;background:#e2231a;transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 6px 16px rgba(0,0,0,.4)"></div>',
      iconSize: [30, 30],
      iconAnchor: [15, 30],
    });
  }

  async function ensureMap() {
    const el = $('#sr-guest-map');
    if (!el || map) return map;
    try {
      const L = await loadLeaflet();
      if (map || !root) return map;
      map = L.map(el, { zoomControl: true, attributionControl: true }).setView([RESTAURANT.lat, RESTAURANT.lng], 14);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
      L.circleMarker([RESTAURANT.lat, RESTAURANT.lng], { radius: 7, color: '#161211', fillColor: '#ffd23f', fillOpacity: 1, weight: 3 })
        .addTo(map).bindTooltip('SR & SRA BURGER');
      map.on('click', (e) => selectPoint(e.latlng.lat, e.latlng.lng));
      if (selection) placeMarker(selection.lat, selection.lng);
      setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 150);
    } catch (_) {
      el.innerHTML = '<p class="sr-guest-map-error">No se pudo cargar el mapa. Escribe tu dirección arriba.</p>';
    }
    return map;
  }

  function placeMarker(lat, lng) {
    if (!map || !window.L) return;
    if (!marker) {
      marker = window.L.marker([lat, lng], { draggable: true, icon: pinIcon() }).addTo(map);
      marker.on('dragend', () => {
        const p = marker.getLatLng();
        selectPoint(p.lat, p.lng);
      });
    } else {
      marker.setLatLng([lat, lng]);
    }
    map.setView([lat, lng], Math.max(map.getZoom(), 16));
  }

  // ── Sugerencias ───────────────────────────────────────────────────────────
  function closeSuggestions() {
    const box = $('#sr-guest-suggest');
    if (box) { box.innerHTML = ''; box.hidden = true; }
  }

  function onInput() {
    clearTimeout(suggestTimer);
    const q = String($('#sr-guest-input').value || '').trim();
    if (q.length < 3) { closeSuggestions(); return; }
    suggestTimer = setTimeout(async () => {
      const seq = ++suggestSeq;
      let list = [];
      try { list = await fetchSuggestions(q); } catch (_) {}
      if (seq !== suggestSeq) return;
      const box = $('#sr-guest-suggest');
      if (!box) return;
      if (!list.length) {
        box.hidden = false;
        box.innerHTML = '<p class="sr-guest-suggest-empty">Sin resultados. Prueba con calle y colonia, o toca tu casa en el mapa.</p>';
        return;
      }
      box.hidden = false;
      box.innerHTML = list.map((s, i) => `
        <button type="button" class="sr-guest-suggest-item" data-i="${i}">
          <i class="fas fa-location-dot" aria-hidden="true"></i>
          <span><b>${esc(s.title)}</b>${s.subtitle ? `<small>${esc(s.subtitle)}</small>` : ''}</span>
        </button>`).join('');
      box.onclick = (e) => {
        const btn = e.target.closest('[data-i]');
        if (!btn) return;
        const s = list[Number(btn.getAttribute('data-i'))];
        $('#sr-guest-input').value = s.formatted;
        closeSuggestions();
        ensureMap().then(() => selectPoint(s.lat, s.lng, { formatted: s.formatted }));
        renderStatus('Mueve el pin si tu casa no quedó exacta.', 'info');
        setTimeout(() => renderStatus(), 1800);
      };
    }, 350);
  }

  function useMyLocation() {
    const btn = $('#sr-guest-geo');
    if (!('geolocation' in navigator)) {
      renderStatus('Tu navegador no permite obtener la ubicación. Escribe tu dirección.', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    renderStatus('<i class="fas fa-circle-notch fa-spin" aria-hidden="true"></i> Buscando tu ubicación…', 'info');
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        if (btn) btn.disabled = false;
        await ensureMap();
        selectPoint(pos.coords.latitude, pos.coords.longitude);
      },
      (err) => {
        if (btn) btn.disabled = false;
        renderStatus(err && err.code === 1
          ? 'No diste permiso de ubicación. Escribe tu dirección o toca tu casa en el mapa.'
          : 'No pudimos obtener tu ubicación. Escribe tu dirección o toca el mapa.', 'error');
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  // ── API pública ───────────────────────────────────────────────────────────
  function mount(container) {
    if (!container) return;
    if (root && root.isConnected) return;
    if (root) unmount(); // quedó fuera del DOM: limpiar el mapa viejo
    root = document.createElement('div');
    root.id = 'sr-guest-address';
    root.className = 'sr-guest';
    root.innerHTML = `
      <label for="sr-guest-input" class="sr-guest-label">Escribe tu dirección</label>
      <div class="sr-guest-search">
        <input id="sr-guest-input" type="text" autocomplete="street-address" maxlength="160"
          placeholder="Calle, número y colonia" class="sr-guest-input">
        <div id="sr-guest-suggest" class="sr-guest-suggest" hidden></div>
      </div>
      <button type="button" id="sr-guest-geo" class="sr-guest-geo">
        <i class="fas fa-location-crosshairs" aria-hidden="true"></i> Usar mi ubicación actual
      </button>
      <div id="sr-guest-map" class="sr-guest-map" role="application" aria-label="Mapa: toca tu casa para marcar la entrega"></div>
      <p class="sr-guest-hint">Toca el mapa o arrastra el pin rojo hasta tu casa.</p>
      <label for="sr-guest-refs" class="sr-guest-label">Referencias <span>(opcional)</span></label>
      <input id="sr-guest-refs" type="text" maxlength="160" placeholder="Ej. casa azul, portón negro, frente a la tienda" class="sr-guest-input">
      <div id="sr-guest-status" class="sr-guest-status" aria-live="polite"></div>`;
    container.appendChild(root);

    $('#sr-guest-input').addEventListener('input', onInput);
    $('#sr-guest-input').addEventListener('focus', () => ensureMap());
    $('#sr-guest-geo').addEventListener('click', useMyLocation);
    let refsTimer = null;
    $('#sr-guest-refs').addEventListener('input', () => { clearTimeout(refsTimer); refsTimer = setTimeout(notify, 300); });
    document.addEventListener('click', (e) => { if (root && !e.target.closest('.sr-guest-search')) closeSuggestions(); });

    // Restaurar la última dirección usada en este navegador
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved && isFinite(saved.lat) && isFinite(saved.lng) && saved.formatted) {
        selection = { lat: Number(saved.lat), lng: Number(saved.lng), formatted: String(saved.formatted), distanceKm: kmFromLocal(Number(saved.lat), Number(saved.lng)) };
        $('#sr-guest-input').value = selection.formatted;
        if (saved.refs) $('#sr-guest-refs').value = String(saved.refs);
        renderStatus();
        notify();
      }
    } catch (_) {}

    ensureMap();
  }

  function unmount() {
    if (map) { try { map.remove(); } catch (_) {} }
    map = null;
    marker = null;
    if (root) root.remove();
    root = null;
  }

  // El mapa se crea con el carrito oculto: recalcular tamaño cuando se vuelve visible
  function refreshSize() {
    if (map) setTimeout(() => { try { map.invalidateSize(); } catch (_) {} }, 120);
  }

  // Al volver a elegir "Envío a domicilio", re-aplicar la dirección ya marcada
  function reapply() {
    refreshSize();
    if (root && selection) notify();
  }

  window.srGuestAddress = { mount, unmount, refreshSize, reapply };
})();
