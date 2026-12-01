// Ubicación de entrega en "Mi cuenta" (cliente.html).
// Flujo: "Usar mi ubicación" (GPS) o escribir con sugerencias → pin en el mapa
// → costo de envío al instante → etiqueta + referencias → Guardar.
//
// Mapa: Leaflet + teselas de OpenStreetMap (gratis; CARTO ya exige API key). Google Maps no se usa aquí porque el proyecto
// de Google tiene la facturación desactivada (BillingNotEnabledMapError, oct 2026).
// Sugerencias: Photon (photon.komoot.io, OSM). Dirección del pin: /api/reverse-geocode (Nominatim).
(function () {
  const RESTAURANT_LOCATION = { lat: 18.022398, lng: -94.546974 };
  const MAX_DELIVERY_DISTANCE_KM = 12;
  const SUGGEST_RADIUS_KM = 18;
  const GPS_LOW_ACCURACY_M = 80;
  const AVG_SPEED_KMH = 25; // para estimar el trayecto

  let uiWired = false;
  let map = null;
  let marker = null;
  let selectionSeq = 0; // descarta respuestas viejas si el usuario mueve el pin rápido
  let suggestSeq = 0;
  let suggestTimer = null;
  let suggestions = [];
  let activeSuggestion = -1;

  // { lat, lng, formattedAddress, sourceQuery, distanceKm, durationMin, fee }
  let currentSelection = null;

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ── Estado visual ──────────────────────────────────────────────────────────
  function setResultState(state) {
    const card = $('client-location-result');
    if (card) card.dataset.state = state;
  }

  function setAddressText(text) {
    const el = $('client-selected-address');
    if (el) el.textContent = text;
  }

  function setStats(html) {
    const el = $('client-distance-result');
    if (!el) return;
    el.innerHTML = html || '';
    el.classList.toggle('hidden', !html);
  }

  function setSaveMessage(text, kind) {
    const el = $('client-save-msg');
    if (!el) return;
    el.className =
      'text-xs min-h-[1rem] ' +
      (kind === 'error' ? 'text-red-400' : kind === 'ok' ? 'text-emerald-400 font-semibold' : 'text-slate-500');
    el.textContent = text || '';
  }

  function showDetails(show) {
    const el = $('client-location-details');
    if (el) el.classList.toggle('hidden', !show);
  }

  function hasAuth() {
    return !!(
      window.firebaseClientManager &&
      typeof window.firebaseClientManager.getCurrentUser === 'function' &&
      window.firebaseClientManager.getCurrentUser()
    );
  }

  function isInCoverage(sel) {
    return !!(sel && sel.fee != null);
  }

  function updateSaveButtonState() {
    const btn = $('client-add-address-btn');
    if (btn) btn.disabled = !(isInCoverage(currentSelection) && hasAuth());
  }

  // ── Distancia y costo ──────────────────────────────────────────────────────
  function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function distanceFromRestaurant(lat, lng) {
    return haversineKm(RESTAURANT_LOCATION.lat, RESTAURANT_LOCATION.lng, lat, lng);
  }

  // Tarifa por tramos (igual que js/script.js.backup → srDeliveryFee):
  // <1 km gratis · 1-2 km $20 · 2-3 km $40 · >3 km $40 + $7.50 por km extra (redondeado al peso) · máx 12 km
  function kmToFee(distanceKm) {
    if (typeof distanceKm !== 'number' || !isFinite(distanceKm)) return null;
    if (distanceKm < 0) distanceKm = 0;
    if (distanceKm > MAX_DELIVERY_DISTANCE_KM) return null;
    if (distanceKm < 1) return 0;
    if (distanceKm < 2) return 20;
    if (distanceKm <= 3) return 40;
    return Math.ceil(40 + 7.5 * Math.max(0, Math.round(distanceKm) - 3));
  }

  // ── Direcciones (OpenStreetMap) ────────────────────────────────────────────
  function formatOsmAddress(a, fallback) {
    if (!a) return fallback || '';
    const calle = [a.road || a.pedestrian || a.street, a.house_number || a.housenumber].filter(Boolean).join(' ');
    const colonia = a.neighbourhood || a.suburb || a.quarter || a.district || a.residential;
    const ciudad = a.city || a.town || a.village || a.municipality;
    const parts = [calle, colonia, ciudad].filter(Boolean);
    return parts.length ? parts.join(', ') : fallback || '';
  }

  async function reverseGeocode(lat, lng) {
    const resp = await fetch(`/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    const json = await resp.json().catch(() => null);
    const data = json && json.ok && json.data;
    if (!data) return '';
    return formatOsmAddress(data.address, data.display_name);
  }

  function photonUrl(query, limit) {
    const d = SUGGEST_RADIUS_KM / 111; // grados aprox.
    const bbox = [
      RESTAURANT_LOCATION.lng - d,
      RESTAURANT_LOCATION.lat - d,
      RESTAURANT_LOCATION.lng + d,
      RESTAURANT_LOCATION.lat + d,
    ].map((n) => n.toFixed(4)).join(',');
    return (
      `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}` +
      `&lat=${RESTAURANT_LOCATION.lat}&lon=${RESTAURANT_LOCATION.lng}&limit=${limit}&bbox=${bbox}`
    );
  }

  function photonFeatureToSuggestion(f) {
    const p = f.properties || {};
    const [lng, lat] = (f.geometry && f.geometry.coordinates) || [];
    const calle = p.street ? [p.street, p.housenumber].filter(Boolean).join(' ') : '';
    const titulo = calle && p.name && p.name !== p.street ? `${p.name} · ${calle}` : calle || p.name || '';
    const zona = [p.district || p.locality, p.city || p.county].filter(Boolean).join(', ');
    return {
      lat: Number(lat),
      lng: Number(lng),
      title: titulo,
      subtitle: zona,
      formatted: [titulo, zona].filter(Boolean).join(', '),
      exact: !!p.housenumber || p.type === 'house',
    };
  }

  async function fetchSuggestions(query) {
    const resp = await fetch(photonUrl(query, 8));
    const json = await resp.json().catch(() => null);
    const feats = (json && Array.isArray(json.features) && json.features) || [];
    const seen = new Set();
    return feats
      .map(photonFeatureToSuggestion)
      .filter((s) => {
        if (!s.title || !isFinite(s.lat) || !isFinite(s.lng)) return false;
        if (distanceFromRestaurant(s.lat, s.lng) > SUGGEST_RADIUS_KM) return false;
        const key = s.formatted.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5);
  }

  async function geocodeAddress(qRaw) {
    // 1) Photon (entiende mejor nombres parciales) 2) Nominatim vía servidor
    try {
      const list = await fetchSuggestions(qRaw);
      if (list.length) return list[0];
    } catch (_) {}
    const q = /minatitl[aá]n/i.test(qRaw) ? qRaw : `${qRaw}, Minatitlán, Veracruz`;
    const resp = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
    const json = await resp.json().catch(() => null);
    const first = json && json.ok && json.data && json.data[0];
    if (!first) throw new Error('Sin resultados');
    return {
      lat: Number(first.lat),
      lng: Number(first.lon),
      formatted: formatOsmAddress(first.address, first.display_name || qRaw),
      exact: false,
    };
  }

  // ── Mapa ───────────────────────────────────────────────────────────────────
  function pinIcon(color, size) {
    return window.L.divIcon({
      className: '',
      html:
        `<div style="width:${size}px;height:${size}px;border-radius:50% 50% 50% 0;background:${color};` +
        `transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 6px 16px rgba(0,0,0,.45)"></div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size],
    });
  }

  function ensureMap() {
    if (map) return true;
    const mapDiv = $('client-mini-map');
    if (!mapDiv || !window.L) {
      if (mapDiv) {
        mapDiv.innerHTML =
          '<div class="w-full h-full flex flex-col items-center justify-center gap-2 text-center text-xs text-slate-500 p-6">' +
          '<i class="fas fa-map text-2xl text-slate-600"></i>El mapa no cargó, pero puedes buscar tu dirección o usar tu ubicación.</div>';
      }
      return false;
    }

    map = window.L.map(mapDiv, { zoomControl: true, attributionControl: true }).setView(
      [RESTAURANT_LOCATION.lat, RESTAURANT_LOCATION.lng],
      14
    );
    window.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);

    // Referencia: el local
    window.L.marker([RESTAURANT_LOCATION.lat, RESTAURANT_LOCATION.lng], {
      icon: pinIcon('#f59e0b', 22),
      keyboard: false,
      title: 'SR & SRA BURGER',
    })
      .addTo(map)
      .bindTooltip('SR & SRA BURGER', { direction: 'top', offset: [0, -20] });

    map.on('click', (e) => {
      if (e && e.latlng) selectPoint(e.latlng.lat, e.latlng.lng, { reverse: true, keepZoom: true });
    });

    // El mapa puede crearse con el panel oculto (antes de iniciar sesión): recalcular tamaño al mostrarse
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => map && map.invalidateSize()).observe(mapDiv);
    }
    return true;
  }

  function placeMarker(lat, lng) {
    if (!ensureMap()) return;
    if (!marker) {
      marker = window.L.marker([lat, lng], { draggable: true, icon: pinIcon('#16a34a', 30), title: 'Tu ubicación' }).addTo(map);
      marker.on('dragend', () => {
        const p = marker.getLatLng();
        selectPoint(p.lat, p.lng, { reverse: true, keepZoom: true });
      });
    } else {
      marker.setLatLng([lat, lng]);
    }
    const hint = $('client-map-hint');
    if (hint) hint.classList.remove('hidden');
  }

  // ── Selección ──────────────────────────────────────────────────────────────
  // Punto único de entrada: GPS, sugerencia, búsqueda, clic o arrastre del pin.
  async function selectPoint(lat, lng, opts) {
    opts = opts || {};
    const seq = ++selectionSeq;

    placeMarker(lat, lng);
    if (map) {
      if (opts.keepZoom) map.panTo([lat, lng]);
      else map.setView([lat, lng], opts.exact === false ? 16 : 17);
    }

    const distanceKm = distanceFromRestaurant(lat, lng);
    const fee = kmToFee(distanceKm);
    currentSelection = {
      lat,
      lng,
      formattedAddress: opts.formattedAddress || null,
      sourceQuery: opts.sourceQuery || null,
      distanceKm,
      durationMin: Math.max(5, Math.round((distanceKm / AVG_SPEED_KMH) * 60)),
      fee,
    };
    renderSelection(opts);
    updateSaveButtonState();

    if (opts.reverse && !opts.formattedAddress) {
      setAddressText('Detectando dirección…');
      let address = '';
      try {
        address = await reverseGeocode(lat, lng);
      } catch (e) {
        console.warn('[cliente-location] reverse geocode falló:', e);
      }
      if (seq !== selectionSeq) return; // el usuario ya eligió otro punto
      const formatted = address || 'Ubicación marcada en el mapa';
      currentSelection.formattedAddress = formatted;
      currentSelection.sourceQuery = currentSelection.sourceQuery || formatted;
      setAddressText(formatted);
      const input = $('client-address-input');
      if (input) input.value = address;
    }
  }

  function renderSelection(opts) {
    const sel = currentSelection;
    setSaveMessage('', 'info');
    if (sel.formattedAddress) setAddressText(sel.formattedAddress);

    if (sel.fee == null) {
      setResultState('error');
      setStats(
        `<div class="loc-stat"><b>${sel.distanceKm.toFixed(1)} km</b><span>Distancia</span></div>` +
          `<div class="loc-stats-msg" style="grid-column:span 2 / span 2;align-self:center">Fuera de cobertura (máx. ${MAX_DELIVERY_DISTANCE_KM} km). Puedes recoger en el local.</div>`
      );
      showDetails(false);
      return;
    }

    setResultState('ok');
    setStats(
      `<div class="loc-stat"><b>${sel.fee === 0 ? 'GRATIS' : '$' + sel.fee}</b><span>Envío</span></div>` +
        `<div class="loc-stat"><b>${sel.distanceKm.toFixed(1)} km</b><span>Distancia</span></div>` +
        `<div class="loc-stat"><b>~${sel.durationMin} min</b><span>Trayecto</span></div>`
    );
    showDetails(true);
    if (opts.lowAccuracy) {
      setSaveMessage('Tu GPS no es muy preciso aquí: revisa que el pin esté en tu puerta.', 'info');
    } else if (opts.exact === false) {
      setSaveMessage('Encontramos la calle. Arrastra el pin verde hasta tu casa para que el repartidor llegue directo.', 'info');
    }
  }

  // ── Sugerencias ────────────────────────────────────────────────────────────
  function getSuggestBox() {
    let box = $('client-address-suggestions');
    if (box) return box;
    const input = $('client-address-input');
    if (!input) return null;
    box = document.createElement('ul');
    box.id = 'client-address-suggestions';
    box.className = 'loc-suggest hidden';
    box.setAttribute('role', 'listbox');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', box.id);
    input.parentElement.appendChild(box);
    box.addEventListener('mousedown', (e) => e.preventDefault()); // no perder el foco del input
    box.addEventListener('click', (e) => {
      const li = e.target.closest('li[data-i]');
      if (li) chooseSuggestion(Number(li.dataset.i));
    });
    return box;
  }

  function renderSuggestions() {
    const box = getSuggestBox();
    if (!box) return;
    if (!suggestions.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.innerHTML = suggestions
      .map(
        (s, i) =>
          `<li role="option" data-i="${i}" aria-selected="${i === activeSuggestion}" class="${i === activeSuggestion ? 'is-active' : ''}">` +
          `<i class="fas fa-location-dot"></i><span><b>${escapeHtml(s.title)}</b>` +
          `${s.subtitle ? `<small>${escapeHtml(s.subtitle)}</small>` : ''}</span></li>`
      )
      .join('');
    box.classList.remove('hidden');
  }

  function closeSuggestions() {
    suggestions = [];
    activeSuggestion = -1;
    renderSuggestions();
  }

  function chooseSuggestion(i) {
    const s = suggestions[i];
    if (!s) return;
    const input = $('client-address-input');
    if (input) input.value = s.formatted;
    closeSuggestions();
    selectPoint(s.lat, s.lng, { formattedAddress: s.formatted, sourceQuery: s.formatted, exact: s.exact });
  }

  function onAddressInput() {
    const input = $('client-address-input');
    const q = String((input && input.value) || '').trim();
    clearTimeout(suggestTimer);
    if (q.length < 3) {
      closeSuggestions();
      return;
    }
    suggestTimer = setTimeout(async () => {
      const seq = ++suggestSeq;
      try {
        const list = await fetchSuggestions(q);
        if (seq !== suggestSeq) return;
        suggestions = list;
        activeSuggestion = -1;
        renderSuggestions();
      } catch (e) {
        console.warn('[cliente-location] sugerencias no disponibles:', e);
      }
    }, 300);
  }

  function onAddressKeydown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!suggestions.length) return;
      e.preventDefault();
      const n = suggestions.length;
      activeSuggestion = (activeSuggestion + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      renderSuggestions();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeSuggestion >= 0) chooseSuggestion(activeSuggestion);
      else handleSearch();
    } else if (e.key === 'Escape') {
      closeSuggestions();
    }
  }

  // ── Acciones ───────────────────────────────────────────────────────────────
  function handleUseMyLocation() {
    const btn = $('client-geo-btn');
    if (!('geolocation' in navigator)) {
      setSaveMessage('Tu navegador no permite obtener la ubicación. Escribe tu dirección.', 'error');
      return;
    }
    const done = () => {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('is-loading');
      }
    };
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-loading');
    }
    setSaveMessage('Buscando tu ubicación…', 'info');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        done();
        const { latitude, longitude, accuracy } = pos.coords;
        selectPoint(latitude, longitude, {
          reverse: true,
          lowAccuracy: typeof accuracy === 'number' && accuracy > GPS_LOW_ACCURACY_M,
        });
      },
      (err) => {
        done();
        setSaveMessage(
          err && err.code === 1
            ? 'No diste permiso de ubicación. Actívalo en tu navegador o escribe tu dirección.'
            : 'No pudimos obtener tu ubicación. Escribe tu dirección o toca el mapa.',
          'error'
        );
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  }

  async function handleSearch() {
    const input = $('client-address-input');
    const qRaw = String((input && input.value) || '').trim();
    closeSuggestions();
    if (!qRaw) {
      setSaveMessage('Escribe tu calle, número y colonia.', 'error');
      if (input) input.focus();
      return;
    }
    setResultState('loading');
    setAddressText('Buscando…');
    try {
      const geo = await geocodeAddress(qRaw);
      await selectPoint(geo.lat, geo.lng, { formattedAddress: geo.formatted, sourceQuery: qRaw, exact: geo.exact });
    } catch (e) {
      console.warn('[cliente-location] búsqueda falló:', e);
      setResultState('error');
      setAddressText('No encontramos esa dirección');
      setStats('');
      setSaveMessage('Prueba solo con el nombre de la calle o toca tu casa en el mapa.', 'error');
    }
  }

  function getSelectedLabel() {
    const checked = document.querySelector('input[name="client-address-label"]:checked');
    return checked ? checked.value : 'Casa';
  }

  async function handleSave() {
    const btn = $('client-add-address-btn');
    if (!currentSelection) {
      setSaveMessage('Primero elige tu ubicación.', 'error');
      return;
    }
    if (!isInCoverage(currentSelection)) {
      setSaveMessage(`Esa ubicación está fuera de cobertura (máx. ${MAX_DELIVERY_DISTANCE_KM} km).`, 'error');
      return;
    }
    const manager = window.firebaseClientManager;
    if (!manager || typeof manager.saveClientLocation !== 'function') {
      setSaveMessage('No se pudo conectar con tu cuenta. Recarga la página.', 'error');
      return;
    }

    const referencias = String(($('client-address-refs') && $('client-address-refs').value) || '')
      .replace(/<[^>]*>/g, '')
      .trim()
      .slice(0, 160);
    const etiqueta = getSelectedLabel();

    if (btn) btn.disabled = true;
    setSaveMessage('Guardando…', 'info');

    try {
      const sel = currentSelection;
      const baseAddress = sel.formattedAddress || 'Ubicación marcada en el mapa';
      // Las referencias van dentro del texto de la dirección para que lleguen al repartidor en el pedido.
      const formattedWithRefs = referencias ? `${baseAddress} · Ref: ${referencias}` : baseAddress;

      await manager.saveClientLocation({
        formattedAddress: formattedWithRefs,
        lat: sel.lat,
        lng: sel.lng,
        sourceQuery: sel.sourceQuery,
        distanceKm: sel.distanceKm,
        deliveryPrice: sel.fee,
        durationMin: sel.durationMin,
        etiqueta,
        referencias,
      });

      try {
        localStorage.setItem(
          'clientDeliveryInfo',
          JSON.stringify({
            formatted_address: formattedWithRefs,
            lat: sel.lat,
            lng: sel.lng,
            distance: sel.distanceKm,
            deliveryPrice: sel.fee,
            savedAt: Date.now(),
          })
        );
      } catch (_) {}

      setSaveMessage(`✓ ${etiqueta} guardada como tu dirección principal. Envío: ${sel.fee === 0 ? 'GRATIS' : '$' + sel.fee}.`, 'ok');
      const refs = $('client-address-refs');
      if (refs) refs.value = '';
      try {
        document.dispatchEvent(new CustomEvent('sr:clientLocationSaved'));
      } catch (_) {}
    } catch (e) {
      console.error('[cliente-location] error al guardar:', e);
      setSaveMessage(e && e.message ? e.message : 'No se pudo guardar. Intenta de nuevo.', 'error');
    } finally {
      updateSaveButtonState();
    }
  }

  function wireUi() {
    if (uiWired) return;
    uiWired = true;
    const geoBtn = $('client-geo-btn');
    const searchBtn = $('client-verify-btn');
    const input = $('client-address-input');
    const saveBtn = $('client-add-address-btn');
    if (geoBtn) geoBtn.addEventListener('click', handleUseMyLocation);
    if (searchBtn) searchBtn.addEventListener('click', handleSearch);
    if (saveBtn) saveBtn.addEventListener('click', handleSave);
    if (input) {
      input.addEventListener('input', onAddressInput);
      input.addEventListener('keydown', onAddressKeydown);
      input.addEventListener('blur', () => setTimeout(closeSuggestions, 150));
    }
    ensureMap();
    updateSaveButtonState();
  }

  // Precargar la dirección principal guardada (lo dispara cliente.html al cargar el perfil)
  document.addEventListener('sr:clientLoaded', (e) => {
    try {
      const d = (e && e.detail && e.detail.direccion) || {};
      const lat = d.lat != null ? Number(d.lat) : NaN;
      const lng = d.lng != null ? Number(d.lng) : NaN;
      if (!currentSelection && isFinite(lat) && isFinite(lng)) {
        const text = (d.formatted || '').trim() || [d.calle, d.numero, d.colonia].filter(Boolean).join(' ');
        selectPoint(lat, lng, { formattedAddress: text || null, reverse: !text });
      }
    } catch (_) {
      // ignorar
    } finally {
      updateSaveButtonState();
    }
  });

  // La sesión puede llegar después de elegir la ubicación: re-evaluar el botón Guardar
  setInterval(updateSaveButtonState, 1500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireUi);
  } else {
    wireUi();
  }
})();
