/* Travel map front end: Leaflet map + panel with trips, stops and photos. */
(() => {
  "use strict";

  // Blip colours in the GTA 6 map palette: mission pink first, then yellow, green, teal, purple...
  const TRIP_COLORS = ["#f06fa4", "#f6c343", "#4fc985", "#2fc2c9", "#a77bf0", "#5b9cf2", "#ff9a4d", "#e2556b"];
  const LONG_KM = 800;             // legs longer than this are drawn dashed (long hops, usually flights)
  const CLUSTER_PX = 58;           // stops closer than this on screen merge into one marker
  // How close to zoom when opening a stop or place: regional, so you see where it sits among its
  // neighbours (street level was too close). A place whose stops are spread out fits them all.
  const STOP_ZOOM = { zoom: 9, maxZoom: 9 };
  const PLACE_ZOOM = { zoom: 9, maxZoom: 10 };

  // Published read-only copy (GitHub Pages): data comes from exported JSON files next to the page,
  // and nothing can be edited. scripts/publish_site.py sets this flag in the built index.html.
  const STATIC = !!window.TRAVEL_STATIC;
  if (STATIC) document.body.classList.add("static-site");

  // iPhone Safari tab: Safari only draws a page under its status bar (and lets the map show there)
  // once the page has scrolled. styles.css makes the page --edge-pad taller; keep it scrolled down by
  // exactly that, snapping back if it gets nudged. Not for the Home Screen app or other devices.
  const EDGE_SCROLL = /iPhone|iPod/.test(navigator.userAgent)
    && !(navigator.standalone || matchMedia("(display-mode: standalone)").matches);
  if (EDGE_SCROLL) {
    document.documentElement.classList.add("edge-scroll");
    const pad = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--edge-pad")) || 70;
    const pin = () => { if (Math.abs(window.scrollY - pad()) > 0.5) window.scrollTo(0, pad()); };
    pin();
    requestAnimationFrame(pin);
    window.addEventListener("load", pin);
    window.addEventListener("resize", pin);
    window.addEventListener("orientationchange", () => setTimeout(pin, 300));
    // Snap back on the next frame if anything moves it.
    let queued = false;
    window.addEventListener("scroll", () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; pin(); });
    }, { passive: true });
    // Stop touches from scrolling or zooming the page itself. Allowed: the map (Leaflet handles its
    // own drags and pinches) and anything that can genuinely scroll (the panel's list, dialogs,
    // photo details), which can't hand the scroll on to the page (overscroll-behavior: contain).
    const SCROLLERS = ".view, .lb-info, .results, dialog";
    document.addEventListener("touchmove", (e) => {
      if (e.target.closest(".leaflet-container")) return;
      if (e.touches.length === 1) {
        const box = e.target.closest(SCROLLERS);
        if (box && box.scrollHeight > box.clientHeight + 1) return;
      }
      e.preventDefault();
    }, { passive: false });
    document.addEventListener("gesturestart", (e) => { if (!e.target.closest?.(".leaflet-container")) e.preventDefault(); });
  }

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const state = {
    config: null,
    photos: new Map(),
    trips: [],
    tripColor: new Map(),
    stopIndex: new Map(),   // stopId -> {stop, trip, index}
    view: { name: "list" },
    placing: null,          // {ids: [...]}
    unplacedSelection: new Set(),
    lightbox: null,         // {ids, index}
    playing: null,
    photoSel: new Set(),    // All photos page: selected ids, select mode, last clicked (for shift-click ranges)
    selecting: false,
    lastPick: null,
    admin: false,           // owner mode: shows upload/edit controls (the server still checks the password)
  };

  // ------------------------------------------------------------------ API
  const pw = {
    get: () => { try { return localStorage.getItem("travel-pw") || ""; } catch { return ""; } },
    set: (v) => { try { localStorage.setItem("travel-pw", v); } catch { /* private mode */ } },
  };
  const adminFlag = {
    get: () => { try { return localStorage.getItem("travel-admin") === "1"; } catch { return false; } },
    set: (on) => { try { on ? localStorage.setItem("travel-admin", "1") : localStorage.removeItem("travel-admin"); } catch { /* private mode */ } },
  };

  async function api(method, url, body, { retry = true } = {}) {
    if (STATIC) {
      if (method !== "GET") throw new Error("This is the published copy of the site, so it can't be edited here.");
      const res = await fetch(`api/${url.replace(/^\/api\//, "")}.json`);
      if (!res.ok) throw new Error(`Couldn't load the site data (${res.status}).`);
      return res.json();
    }
    const headers = {};
    const p = pw.get();
    if (p) headers["X-Admin-Password"] = p;
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, { method, headers, body: payload });
    if (res.status === 401 && retry) {
      const ok = await askPassword();
      if (ok) return api(method, url, body, { retry: false });
      throw new Error("Editing is locked.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
    return data;
  }

  function uploadWithProgress(form, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/photos");
      const p = pw.get();
      if (p) xhr.setRequestHeader("X-Admin-Password", p);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status === 401) return reject(Object.assign(new Error("locked"), { locked: true }));
        if (xhr.status === 413 && !data.error) return reject(new Error("Too large to upload. Each request must be under 100 MB, so try this photo on its own or make it smaller."));
        if (xhr.status >= 400) return reject(new Error(data.error || `Upload failed (${xhr.status}).`));
        resolve(data);
      };
      xhr.onerror = () => reject(new Error("Upload failed. Check your connection and try again."));
      xhr.send(form);
    });
  }

  // ------------------------------------------------------------------ formatting
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parseLocal = (s) => (s ? new Date(s.replace(" ", "T")) : null);
  function fmtDate(s, { time = false, year = true } = {}) {
    const d = parseLocal(s);
    if (!d || isNaN(d)) return "";
    let out = `${d.getDate()} ${MONTHS[d.getMonth()]}${year ? " " + d.getFullYear() : ""}`;
    if (time) out += `, ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return out;
  }
  function fmtRange(a, b) {
    const da = parseLocal(a), db = parseLocal(b);
    if (!da) return "";
    if (!db || da.toDateString() === db.toDateString()) return fmtDate(a);
    if (da.getFullYear() === db.getFullYear()) {
      if (da.getMonth() === db.getMonth()) return `${da.getDate()}–${db.getDate()} ${MONTHS[db.getMonth()]} ${db.getFullYear()}`;
      return `${fmtDate(a, { year: false })} – ${fmtDate(b)}`;
    }
    return `${fmtDate(a)} – ${fmtDate(b)}`;
  }
  function days(a, b) {
    const da = parseLocal(a), db = parseLocal(b);
    if (!da || !db) return 0;
    const d0 = new Date(da.getFullYear(), da.getMonth(), da.getDate());
    const d1 = new Date(db.getFullYear(), db.getMonth(), db.getDate());
    return Math.round((d1 - d0) / 864e5) + 1;
  }
  const fmtKm = (km) => (km >= 100 ? Math.round(km).toLocaleString() : km.toFixed(km < 10 ? 1 : 0)) + " km";
  const plural = (n, w, many) => `${n} ${n === 1 ? w : many || w + "s"}`;
  function fmtOffset(min) {
    if (min == null) return "";
    const s = min < 0 ? "−" : "+";
    const a = Math.abs(min);
    return `UTC${s}${Math.floor(a / 60)}${a % 60 ? ":" + String(a % 60).padStart(2, "0") : ""}`;
  }

  function haversine(a, b) {
    const R = 6371, r = Math.PI / 180;
    const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // Decode an encoded polyline (precision 5, as OSRM returns) into [lat, lon] pairs.
  function decodePolyline(str) {
    const pts = [];
    let i = 0, lat = 0, lon = 0;
    while (i < str.length) {
      for (const which of [0, 1]) {
        let shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        const d = result & 1 ? ~(result >> 1) : result >> 1;
        if (which === 0) lat += d; else lon += d;
      }
      pts.push([lat / 1e5, lon / 1e5]);
    }
    return pts;
  }
  // The points of a leg: the road route if there is one (joined to the stop centres at each end),
  // else a great circle. Longitudes are kept continuous across the date line.
  function legPoints(a, b, startLon) {
    if (!b.route) return geodesic(a, b, startLon);
    const pts = [[a.lat, a.lon], ...decodePolyline(b.route), [b.lat, b.lon]];
    let prev = startLon ?? a.lon;
    return pts.map(([la, lo]) => {
      while (lo - prev > 180) lo -= 360;
      while (lo - prev < -180) lo += 360;
      prev = lo;
      return [la, lo];
    });
  }
  const legKm = (a, b) => b.route_km ?? haversine(a, b);

  // Great-circle points between two stops, so long legs curve like flight paths.
  function geodesic(a, b, startLon) {
    const r = Math.PI / 180;
    const φ1 = a.lat * r, λ1 = a.lon * r, φ2 = b.lat * r, λ2 = b.lon * r;
    const d = 2 * Math.asin(Math.sqrt(Math.sin((φ2 - φ1) / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin((λ2 - λ1) / 2) ** 2));
    const n = Math.max(2, Math.min(64, Math.ceil(d / (2 * r))));
    const pts = [];
    let prevLon = startLon ?? a.lon;
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      let lat, lon;
      if (d < 1e-9) { lat = a.lat; lon = a.lon; } else {
        const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
        const x = A * Math.cos(φ1) * Math.cos(λ1) + B * Math.cos(φ2) * Math.cos(λ2);
        const y = A * Math.cos(φ1) * Math.sin(λ1) + B * Math.cos(φ2) * Math.sin(λ2);
        const z = A * Math.sin(φ1) + B * Math.sin(φ2);
        lat = Math.atan2(z, Math.hypot(x, y)) / r;
        lon = Math.atan2(y, x) / r;
      }
      while (lon - prevLon > 180) lon -= 360;   // keep the line continuous across the date line
      while (lon - prevLon < -180) lon += 360;
      prevLon = lon;
      pts.push([lat, lon]);
    }
    return pts;
  }

  // ------------------------------------------------------------------ map
  const map = L.map("map", { zoomControl: false, worldCopyJump: true, minZoom: 2, maxZoom: 19 }).setView([30, 10], 2);
  L.control.zoom({ position: "bottomleft" }).addTo(map);
  // Road routes come from FOSSGIS's OSRM server, whose usage policy asks for credit and a "fix the map" link.
  map.attributionControl.addAttribution('Routes <a href="https://routing.openstreetmap.de/" target="_blank" rel="noopener">FOSSGIS OSRM</a> · <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Fix the map</a>');
  // Base map: OpenFreeMap vector tiles drawn by MapLibre in a GTA-style palette (static/map-style.js),
  // bridged into Leaflet so markers, routes and clustering stay Leaflet code. Browsers without WebGL
  // get OSM raster tiles instead, tinted by CSS (.raster-fallback).
  const webgl = (() => { try { const c = document.createElement("canvas"); return !!(c.getContext("webgl2") || c.getContext("webgl")); } catch { return false; } })();
  if (webgl && window.maplibregl && L.maplibreGL) {
    L.maplibreGL({
      style: window.GTA_MAP_STYLE,
      attribution: '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    }).addTo(map);
  } else {
    document.body.classList.add("raster-fallback");
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
  }
  const routeLayer = L.layerGroup().addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const markerByStop = new Map();

  function drawRoutes({ animate = false } = {}) {
    routeLayer.clearLayers();
    const selected = currentTripId();
    // Draw the selected trip last so it sits on top.
    const ordered = [...state.trips].filter((t) => !t.undated)
      .sort((a, b) => (a.id === selected) - (b.id === selected));
    for (const trip of ordered) {
      const color = state.tripColor.get(trip.id);
      const isSel = trip.id === selected;
      const opacity = selected ? (isSel ? 0.95 : 0.18) : 0.75;
      let lonCursor = null;
      for (let i = 1; i < trip.stops.length; i++) {
        const a = trip.stops[i - 1], b = trip.stops[i];
        const km = haversine(a, b);   // straight-line: decides flight (dashed) vs ground
        const pts = legPoints(a, b, lonCursor);
        lonCursor = pts[pts.length - 1][1];
        if (isSel || !selected) {
          L.polyline(pts, { color: "#1b2038", weight: isSel ? 8 : 6, opacity: opacity * 0.35, lineCap: "round",
            dashArray: km > LONG_KM ? "2 9" : null, interactive: false, className: "route-casing" }).addTo(routeLayer);
        }
        const line = L.polyline(pts, {
          color, weight: isSel ? 5 : 3.5, opacity, lineCap: "round",
          dashArray: km > LONG_KM ? "2 9" : null,
          className: "route", interactive: true,
        }).addTo(routeLayer);
        line.bindTooltip(`${esc(a.title)} to ${esc(b.title)} · ${fmtKm(legKm(a, b))}${b.route ? " by road" : ""}`,
          { sticky: true, className: "stop-tip" });
        line.on("click", () => go(`#/trip/${trip.id}`));
        if (animate && isSel && km <= LONG_KM) {
          const el = line.getElement();
          if (el && el.getTotalLength) {
            const len = Math.ceil(el.getTotalLength());
            el.style.setProperty("--len", len);
            el.style.animationDelay = `${(i - 1) * 0.12}s`;
            el.classList.add("route-draw");
            el.addEventListener("animationend", () => el.classList.remove("route-draw"), { once: true });
          }
        }
      }
    }
  }

  // Two-letter code for a blip, like the mission givers' initials on the game map ("KL", "SY").
  function initials(text) {
    const words = String(text || "").replace(/[^\p{L}\p{N}\s-]/gu, "").split(/[\s-]+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    return (words[0] || "?").slice(0, 2).toUpperCase();
  }

  // Mission blip: a pin in the trip colour with a code inside. The selected one gets the broken
  // target rings and a label underneath (distance from the previous stop). The icon box is the
  // same size for every blip so the anchor (the pin's tip) never moves.
  const BLIP_W = 64, BLIP_H = 78, BLIP_TIP = [32, 51];
  function blipIcon({ code, color, selected, dim, cluster, label, under }) {
    return L.divIcon({
      className: `blip${cluster ? " cluster" : ""}${selected ? " sel" : ""}${dim ? " dim" : ""}`,
      iconSize: [BLIP_W, BLIP_H], iconAnchor: BLIP_TIP, tooltipAnchor: [16, -27],
      html: `<div class="blip-body" style="--c:${color}" aria-label="${esc(label)}">
        ${selected ? `<svg class="blip-rings" viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r="27" pathLength="100"/><circle class="outer" cx="32" cy="32" r="31" pathLength="100"/></svg>` : ""}
        <svg class="blip-pin" viewBox="0 0 40 48" aria-hidden="true">
          ${cluster ? `<path class="stack" d="M24 43C21 38 16.5 34.5 13.6 31A16 16 0 1 1 34.4 31C31.5 34.5 27 38 24 43Z"/>` : ""}
          <path d="M20 45C17 40 12.5 36.5 9.6 33A16 16 0 1 1 30.4 33C27.5 36.5 23 40 20 45Z"/>
        </svg>
        <span class="blip-code">${esc(code)}</span>
        ${under ? `<span class="blip-under">${esc(under)}</span>` : ""}
      </div>`,
    });
  }

  // The "MEET WITH ABE" card: dark, pink rule on top, square picture, uppercase title, a short brief.
  function missionCard({ thumb, title, brief, meta }) {
    return `<div class="mc">
      <div class="mc-head">${thumb ? `<img src="${thumb}" alt="">` : ""}<h4>${esc(title)}</h4></div>
      <p>${esc(brief)}</p>${meta ? `<p class="mc-meta">${esc(meta)}</p>` : ""}
    </div>`;
  }
  function stopBrief(s) {
    if (s.notes) return s.notes.length > 180 ? s.notes.slice(0, 177) + "…" : s.notes;
    const where = s.place ? `${s.place}${s.country ? `, ${s.country}` : ""}` : "this spot";
    return `Head to ${where} and take ${plural(s.photo_ids.length, "photo")}.`;
  }

  // Mission cards sit beside their blip, flipping to the left near the right edge. On phones there's
  // no room beside a blip, so the selected stop's card is shown at the top of the map instead
  // (#mission-card) and blips get no hover card (touch screens can't hover anyway).
  const CARD_W = 330;
  const isPhone = () => window.matchMedia("(max-width: 760px)").matches;
  function bindCard(marker, html, { permanent = false } = {}) {
    const opts = { direction: "right", offset: [12, 0], className: "mission-tip", permanent, opacity: 1 };
    // Before the tooltip opens (this listener is added first, so it runs first), pick the side with room.
    marker.on("mouseover", () => {
      const room = map.getSize().x - map.latLngToContainerPoint(marker.getLatLng()).x;
      const left = room < CARD_W + 60;
      const tip = marker.getTooltip();
      if (tip) { tip.options.direction = left ? "left" : "right"; tip.options.offset = left ? [-44, 0] : [12, 0]; }
    });
    if (permanent) {
      const room = map.getSize().x - map.latLngToContainerPoint(marker.getLatLng()).x;
      if (room < CARD_W + 60) { opts.direction = "left"; opts.offset = [-44, 0]; }
    }
    marker.bindTooltip(html, opts);
  }
  function showPhoneCard(html) {
    const el = $("#mission-card");
    el.innerHTML = html || "";
    el.hidden = !html;
  }

  function drawMarkers() {
    markerLayer.clearLayers();
    markerByStop.clear();
    let phoneCard = null;
    const selected = currentTripId();
    const selStop = state.view.name === "stop" ? state.view.stopId : null;
    // A place made of several stops (e.g. "Mount Cook") shows as one blip until you open it: on its
    // place page, or one of its stops, its stops appear separately. The stand-in sits at the middle
    // of its stops, and clicking it opens the place.
    const v = state.view;
    let openArea = v.name === "area" ? v.areaId : null;
    if (v.name === "stop") {
      const t = state.trips.find((x) => x.id === v.tripId);
      openArea = t && tripGroups(t).flatMap((c) => c.areas).find((a) => a.stops.some((st) => st.id === v.stopId))?.id;
    }
    const stops = [];
    for (const trip of state.trips) {
      for (const a of tripGroups(trip).flatMap((c) => c.areas)) {
        if (a.stops.length === 1 || a.id === openArea) { for (const st of a.stops) stops.push({ s: st, trip }); continue; }
        stops.push({ trip, s: {
          id: `area:${a.id}`, area: a, stopCount: a.stops.length,
          lat: a.stops.reduce((n, st) => n + st.lat, 0) / a.stops.length,
          lon: a.stops.reduce((n, st) => n + st.lon, 0) / a.stops.length,
          title: a.name, place: a.stops[0].place, country: a.country,
          notes: a.stops.find((st) => st.notes)?.notes || "",
          photo_ids: a.photoIds, start: a.start, end: a.end, cover_id: a.cover_id,
        } });
      }
    }
    // In a trip view, that trip's stops are never merged with other trips' stops, and the selected
    // stop is never merged at all, so its rings and card always show.
    const groups = [];
    const placed = stops.map(({ s, trip }) => ({ s, trip, pt: map.latLngToLayerPoint([s.lat, s.lon]) }));
    placed.sort((a, b) => (b.s.id === selStop) - (a.s.id === selStop) || (b.trip.id === selected) - (a.trip.id === selected) || b.s.photo_ids.length - a.s.photo_ids.length);
    // The selected stop, and the stops of the place you've opened, are never merged into a cluster.
    const openStops = new Set();
    if (openArea) for (const t of state.trips) for (const a of tripGroups(t).flatMap((c) => c.areas)) if (a.id === openArea) a.stops.forEach((st) => openStops.add(st.id));
    for (const item of placed) {
      const solo = item.s.id === selStop || openStops.has(item.s.id);
      const g = solo ? null
        : groups.find((g) => !g.solo && (g.sel === (item.trip.id === selected)) && g.pt.distanceTo(item.pt) < CLUSTER_PX);
      if (g) g.items.push(item); else groups.push({ pt: item.pt, items: [item], sel: item.trip.id === selected, solo });
    }
    for (const g of groups) {
      const head = g.items[0];
      const count = g.items.reduce((n, x) => n + x.s.photo_ids.length, 0);
      const color = state.tripColor.get(head.trip.id);
      const dim = selected && !g.sel;
      const cover = state.photos.get(head.s.cover_id);
      if (g.items.length === 1) {
        const s = head.s;
        const isSel = s.id === selStop;
        let under = "";
        if (isSel) {
          const i = head.trip.stops.indexOf(s);
          under = i > 0 ? fmtKm(legKm(head.trip.stops[i - 1], s)) : "Start";
        }
        const m = L.marker([s.lat, s.lon], {
          icon: blipIcon({ code: initials(s.custom_title ? s.title : (s.place || s.title)), color, selected: isSel, dim, label: s.title, under }),
          riseOnHover: true, zIndexOffset: isSel ? 2000 : g.sel ? 1000 : 0, keyboard: true, title: s.title,
        }).addTo(markerLayer);
        const meta = `${s.start ? fmtRange(s.start, s.end) : ""}${s.area ? `${s.start ? " · " : ""}${plural(s.stopCount, "stop")}` : ""}`;
        const card = missionCard({ thumb: cover?.thumb, title: s.title, brief: stopBrief(s), meta });
        if (isPhone()) { if (isSel) phoneCard = card; }
        else bindCard(m, card, { permanent: isSel });
        m.on("click", () => {
          if (state.placing) return;
          openSheetToMid();
          go(s.area ? areaHref(head.trip, s.area) : `#/trip/${head.trip.id}/stop/${s.id}`);
        });
        if (s.area) for (const st of s.area.stops) markerByStop.set(st.id, m);
        else markerByStop.set(s.id, m);
      } else {
        const bounds = L.latLngBounds(g.items.map((x) => [x.s.lat, x.s.lon]));
        const names = [...new Set(g.items.map((x) => x.s.place || x.s.title))];
        const m = L.marker(bounds.getCenter(), {
          icon: blipIcon({ code: String(g.items.length), color, cluster: true, dim, label: names.join(", ") }),
          riseOnHover: true, zIndexOffset: g.sel ? 1000 : 0,
        }).addTo(markerLayer);
        if (!isPhone()) bindCard(m, missionCard({
          thumb: cover?.thumb,
          title: names.length === 1 ? names[0] : `${names.length} places`,
          brief: `${names.slice(0, 4).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}.`,
          meta: `${plural(g.items.reduce((n, x) => n + (x.s.stopCount || 1), 0), "stop")} · ${plural(count, "photo")}`,
        }));
        m.on("click", () => {
          if (state.placing) return;
          const z = map.getBoundsZoom(bounds.pad(0.4));
          if (z <= map.getZoom()) map.setView(bounds.getCenter(), map.getZoom() + 2);
          else map.fitBounds(bounds.pad(0.4));
        });
        for (const x of g.items) for (const st of x.s.area ? x.s.area.stops : [x.s]) markerByStop.set(st.id, m);
      }
    }
    showPhoneCard(phoneCard);
  }
  map.on("zoomend", drawMarkers);
  // Path lengths change when zooming, so a running draw-in animation would leave gaps.
  map.on("zoomstart", () => document.querySelectorAll(".route-draw").forEach((el) => el.classList.remove("route-draw")));
  // Leaflet stretches the route lines while it zooms and only redraws them at the end, so on a big
  // zoom they balloon into pink blobs. Hide them during the zoom and fade them back afterwards.
  map.on("zoomstart", () => map.getContainer().classList.add("map-zooming"));
  map.on("zoomend", () => map.getContainer().classList.remove("map-zooming"));

  function fitTo(points, opts = {}) {
    if (!points.length) return;
    const b = L.latLngBounds(points);
    // Leave room for the top bar, rail, brief panel and the mission card to the right of a blip.
    const mapOnly = document.body.classList.contains("map-only");
    const pad = window.innerWidth <= 760
      ? { paddingTopLeft: [60, $(".topbar").offsetHeight + 20], paddingBottomRight: [30, mapOnly ? 40 : $("#panel").getBoundingClientRect().height + 20] }
      : (() => {
          // Scale the reserved space to the window so small windows still have room to fit.
          const w = map.getSize().x, h = map.getSize().y;
          const left = mapOnly ? 100 : Math.min(500, w * 0.45);
          const right = Math.min(360, Math.max(60, (w - left) * 0.3));
          return { paddingTopLeft: [left, Math.min(130, h * 0.2)], paddingBottomRight: [right, Math.min(80, h * 0.1)] };
        })();
    if (points.length === 1 || b.getNorthEast().equals(b.getSouthWest())) map.flyTo(b.getCenter(), opts.zoom ?? 14, { duration: 0.8 });
    else map.flyToBounds(b, { ...pad, maxZoom: opts.maxZoom ?? 15, duration: 0.8 });
  }

  // ------------------------------------------------------------------ pause-menu chrome
  const TABS = ["trips", "map", "progress", "photos"];
  function activeTab() {
    const n = state.view.name;
    return n === "map" ? "map" : n === "progress" ? "progress" : n === "photos" || n === "unplaced" ? "photos" : "trips";
  }
  function updateChrome() {
    const tab = activeTab();
    document.querySelectorAll(".tab").forEach((a) => a.classList.toggle("active", a.dataset.tab === tab));
    document.querySelectorAll(".rail [data-rail]").forEach((b) => b.classList.toggle("active", b.dataset.rail === tab));
    renderHints();
  }
  // Where "Back" goes from each view.
  function backHash() {
    const v = state.view;
    if (v.name === "stop") {
      const trip = state.trips.find((t) => t.id === v.tripId);
      const area = tripGroups(trip).flatMap((c) => c.areas).find((a) => a.stops.some((s) => s.id === v.stopId));
      return area && area.stops.length > 1 ? `#/trip/${trip.id}/area/${area.id}` : `#/trip/${v.tripId}`;
    }
    if (v.name === "area") return `#/trip/${v.tripId}`;
    return v.name === "list" ? null : "#/";
  }
  // Controller-style hints, bottom right. Each is a button and a keyboard shortcut.
  function hintList() {
    const v = state.view;
    const trip = state.trips.find((t) => t.id === v.tripId);
    const out = [{ key: "R", label: "Recenter", act: "recenter" }];
    if (v.name === "trip" && trip && trip.stops.length > 1 && !trip.undated) out.push({ key: "F", label: state.playing ? "Stop flythrough" : "Fly through", act: "play" });
    out.push({ key: "M", label: v.name === "map" ? "Show trips" : "Map only", act: "map" });
    if (state.admin) out.push({ key: "A", label: "Add photos", act: "upload" });
    if (backHash()) out.push({ key: "Esc", label: "Back", act: "back" });
    return out;
  }
  function renderHints() {
    $("#hints").innerHTML = hintList().map((h) => `<button type="button" class="hint" data-hint="${h.act}">${esc(h.label)} <kbd>${h.key}</kbd></button>`).join("");
  }
  function doAction(act) {
    if (act === "recenter") {
      const v = state.view, trip = state.trips.find((t) => t.id === v.tripId);
      if (v.name === "stop") { const s = state.stopIndex.get(v.stopId).stop; fitTo(s.photo_ids.map((id) => state.photos.get(id)).filter(Boolean).map((p) => [p.lat, p.lon]), STOP_ZOOM); }
      else if (v.name === "area") fitTo(findArea(trip, v.areaId).photoIds.map((id) => state.photos.get(id)).filter(Boolean).map((p) => [p.lat, p.lon]), PLACE_ZOOM);
      else if (trip) fitTo(trip.stops.map((s) => [s.lat, s.lon]));
      else fitAll();
    }
    if (act === "play") { if (state.playing) { stopPlaying(); render({ prev: state.view, keepMap: true }); } else playTrip(); renderHints(); }
    if (act === "map") go(state.view.name === "map" ? "#/" : "#/map");
    if (act === "upload" && state.admin) openUpload();
    if (act === "back") { const h = backHash(); if (h) go(h); }
    if (act === "trips") go("#/");
    if (act === "progress") go("#/progress");
    if (act === "photos" && state.admin) go("#/photos");
  }
  $("#hints").addEventListener("click", (e) => { const b = e.target.closest("[data-hint]"); if (b) doAction(b.dataset.hint); });
  document.querySelector(".rail").addEventListener("click", (e) => { const b = e.target.closest("[data-rail]"); if (b) doAction(b.dataset.rail); });

  function cycleTab(dir) {
    const tabs = TABS.filter((t) => t !== "photos" || state.admin);
    const i = tabs.indexOf(activeTab());
    const next = tabs[(i + dir + tabs.length) % tabs.length];
    go({ trips: "#/", map: "#/map", progress: "#/progress", photos: "#/photos" }[next]);
  }
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (state.lightbox || state.placing || document.querySelector("dialog[open]")) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
    const k = e.key.toLowerCase();
    const acts = { r: "recenter", f: "play", m: "map", a: "upload", escape: "back" };
    if (k === "q" || k === "e") { e.preventDefault(); cycleTab(k === "q" ? -1 : 1); return; }
    if (acts[k] && hintList().some((h) => h.act === acts[k])) { e.preventDefault(); doAction(acts[k]); }
  });

  // Big trip title over the map for a moment when a trip opens, like a mission title.
  function showTitleCard(trip) {
    if (!trip || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const card = $("#title-card");
    card.innerHTML = `<h2>${esc(trip.title)}</h2>${trip.start ? `<p>${esc(fmtRange(trip.start, trip.end))}</p>` : ""}`;
    card.hidden = false;
    card.style.animation = "none"; void card.offsetWidth; card.style.animation = "";
    clearTimeout(showTitleCard.t);
    showTitleCard.t = setTimeout(() => (card.hidden = true), 2700);
  }

  function tickClock() {
    $("#clock").textContent = new Date().toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", hour12: true }).replace(/\s?([ap])\.?m\.?/i, " $1m");
  }
  tickClock();
  setInterval(tickClock, 15000);

  // ------------------------------------------------------------------ data
  async function load() {
    const [config, photos, trips] = await Promise.all([api("GET", "/api/config"), api("GET", "/api/photos"), api("GET", "/api/trips")]);
    state.config = config;
    state.photos = new Map(photos.map((p) => [p.id, p]));
    state.trips = trips.trips;
    state.unplacedCount = trips.unplaced_count;
    // Colours follow chronological order so they stay stable as new trips are added.
    state.tripColor.clear();
    [...state.trips].reverse().forEach((t, i) => state.tripColor.set(t.id, t.undated ? "#5a6675" : TRIP_COLORS[i % TRIP_COLORS.length]));
    state.stopIndex.clear();
    for (const t of state.trips) t.stops.forEach((s, i) => state.stopIndex.set(s.id, { stop: s, trip: t, index: i }));
    document.title = config.settings.site_title;
    $("#site-title").textContent = config.settings.site_title;
    const km = state.trips.reduce((n, t) => n + (t.undated ? 0 : t.distance_km), 0);
    $("#total-km").textContent = `${Math.round(km).toLocaleString()} km`;
    $("#total-photos").textContent = state.photos.size.toLocaleString();
  }

  // Place names arrive from the geocoder a second or so after upload; refresh quietly once.
  let refreshTimer = null;
  function scheduleNameRefresh(tries = 0) {
    clearTimeout(refreshTimer);
    const missingNames = state.config?.geocoding && state.trips.some((t) => t.stops.some((s) => !s.place && !s.custom_title));
    const missingRoutes = state.config?.routing && state.trips.some((t) => t.stops.some((s) => s.route_pending));
    if (!(missingNames || missingRoutes) || tries >= 12) return;
    refreshTimer = setTimeout(async () => {
      const titles = () => JSON.stringify(state.trips.map((t) => [t.title, t.stops.map((s) => [s.title, !!s.route])]));
      const before = titles();
      await load();
      if (titles() !== before && !state.lightbox && !state.placing && !state.playing) render({ prev: state.view, keepMap: true });
      scheduleNameRefresh(tries + 1);
    }, 3000 + tries * 1500);
  }

  // ------------------------------------------------------------------ routing
  function currentTripId() {
    const v = state.view;
    return v.name === "trip" || v.name === "stop" || v.name === "area" ? v.tripId : null;
  }
  function go(hash) {
    if (location.hash === hash) route(); else location.hash = hash;
  }
  function route() {
    const parts = location.hash.replace(/^#\/?/, "").split("/");
    const prev = state.view;
    if (parts[0] === "trip" && state.trips.some((t) => t.id === parts[1])) {
      if (parts[2] === "stop" && state.stopIndex.has(parts[3])) state.view = { name: "stop", tripId: parts[1], stopId: parts[3] };
      else if (parts[2] === "area" && findArea(state.trips.find((t) => t.id === parts[1]), parts[3])) state.view = { name: "area", tripId: parts[1], areaId: parts[3] };
      else state.view = { name: "trip", tripId: parts[1] };
    } else if (parts[0] === "unplaced" && state.admin) state.view = { name: "unplaced" };
    else if (parts[0] === "photos" && state.admin) state.view = { name: "photos" };
    else if (parts[0] === "map") state.view = { name: "map" };
    else if (parts[0] === "progress") state.view = { name: "progress" };
    else state.view = { name: "list" };
    stopPlaying();
    render({ prev });
  }
  window.addEventListener("hashchange", route);

  // ------------------------------------------------------------------ rendering
  const view = $("#view");

  // The panel remembers how far down each page was scrolled (trip list, a trip, an area, a stop),
  // so going back returns to the same place. Collapsed countries on a trip page are remembered too.
  const scrollMemory = new Map();
  const closedCountries = new Set();   // "<tripId>|<country>"
  const viewKey = (v) => (v ? [v.name, v.tripId, v.areaId, v.stopId].join("|") : "");
  view.addEventListener("toggle", (e) => {
    const d = e.target;
    if (!d.matches?.("details.country")) return;
    const key = `${d.dataset.trip}|${d.dataset.country}`;
    if (d.open) closedCountries.delete(key); else closedCountries.add(key);
  }, true);

  function render({ prev, keepMap = false } = {}) {
    const v = state.view;
    if (prev && viewKey(prev) !== viewKey(v)) scrollMemory.set(viewKey(prev), view.scrollTop);
    const trip = state.trips.find((t) => t.id === v.tripId);
    document.documentElement.style.setProperty("--trip", trip ? state.tripColor.get(trip.id) : "#f06fa4");
    document.body.classList.toggle("map-only", v.name === "map");
    updateChrome();
    if (v.name === "list") renderList();
    else if (v.name === "map") view.innerHTML = "";
    else if (v.name === "progress") renderProgress();
    else if (v.name === "trip") renderTrip(trip);
    else if (v.name === "stop") renderStop(trip, state.stopIndex.get(v.stopId));
    else if (v.name === "area") renderArea(trip, findArea(trip, v.areaId));
    else if (v.name === "unplaced") renderUnplaced();
    else if (v.name === "photos") renderAllPhotos();

    const tripChanged = !prev || prev.tripId !== v.tripId || prev.name === "list" !== (v.name === "list");
    drawRoutes({ animate: tripChanged && v.name === "trip" });
    if (tripChanged && v.name === "trip" && prev) showTitleCard(trip);
    drawMarkers();
    // Going back up within a trip (stop to its place or the trip, place to the trip) leaves the map
    // where it is; jumping back out was disorienting. Recenter (R) still fits the current view.
    const goingUp = prev && prev.tripId === v.tripId
      && ((prev.name === "stop" && (v.name === "area" || v.name === "trip")) || (prev.name === "area" && v.name === "trip"));
    if (!keepMap && !goingUp) {
      if ((v.name === "list" || v.name === "map") && prev && !["list", "map", "unplaced", "progress", "photos"].includes(prev.name)) fitAll();
      else if (v.name === "trip" && tripChanged) fitTo(trip.stops.map((s) => [s.lat, s.lon]));
      else if (v.name === "area") fitTo(findArea(trip, v.areaId).photoIds.map((id) => state.photos.get(id)).filter(Boolean).map((p) => [p.lat, p.lon]), PLACE_ZOOM);
      else if (v.name === "stop") {
        const s = state.stopIndex.get(v.stopId).stop;
        fitTo(s.photo_ids.map((id) => state.photos.get(id)).filter(Boolean).map((p) => [p.lat, p.lon]), STOP_ZOOM);
      }
    }
    if (viewKey(v) !== viewKey(prev)) view.scrollTop = scrollMemory.get(viewKey(v)) ?? 0;
  }

  function fitAll() {
    const pts = [];
    for (const t of state.trips) for (const s of t.stops) pts.push([s.lat, s.lon]);
    if (pts.length) fitTo(pts, { maxZoom: 12 });
  }

  function renderList() {
    if (!state.photos.size) {
      view.innerHTML = `
        <div class="empty">
          <h2 data-admin>Start your map</h2>
          <p data-admin>Add photos from your trips. Each one is pinned where it was taken, and photos are joined into routes in the order you took them.</p>
          <button class="btn primary" data-act="upload" data-admin>Add photos</button>
          <h2 data-viewer>No trips yet</h2>
          <p data-viewer>Photos will appear on the map once they're added.</p>
        </div>`;
      return;
    }
    const totalStops = state.trips.reduce((n, t) => n + t.stops.length, 0);
    const countries = new Set(state.trips.flatMap((t) => t.countries));
    view.innerHTML = `
      <h2 class="section-title">Trips</h2>
      ${state.unplacedCount ? `<div class="notice" data-admin>${plural(state.unplacedCount, "photo")} ${state.unplacedCount === 1 ? "has" : "have"} no location. <button class="link-btn" data-go="#/unplaced">Place ${state.unplacedCount === 1 ? "it" : "them"} on the map</button></div>` : ""}
      <div class="list-meta">
        <p class="muted small">${plural(state.trips.filter((t) => !t.undated).length, "trip")}, ${plural(totalStops, "stop")}${countries.size ? `, ${plural(countries.size, "country", "countries")}` : ""}</p>
        <button class="link-btn small" data-go="#/photos" data-admin>All photos</button>
      </div>
      <ul class="trip-list">
        ${state.trips.map((t) => {
          const covers = t.stops.slice(0, 2).map((s) => state.photos.get(s.cover_id)).filter(Boolean);
          return `<li><button class="trip-row" data-go="#/trip/${t.id}" data-trip="${t.id}" style="--c:${state.tripColor.get(t.id)}">
            <span class="covers">${covers.map((p) => `<img src="${p.thumb}" alt="" loading="lazy">`).join("")}</span>
            <span>
              <h3><span class="swatch" style="background:${state.tripColor.get(t.id)}"></span>${esc(t.title)}</h3>
              <span class="meta">${t.undated ? "No date in photos" : esc(fmtRange(t.start, t.end))} · ${plural(t.photo_count, "photo")}</span>
            </span>
          </button></li>`;
        }).join("")}
      </ul>`;
  }

  // Progress: totals plus a per-country breakdown, like the game's completion screen.
  function renderProgress() {
    const dated = state.trips.filter((t) => !t.undated);
    const countries = new Map();
    for (const t of state.trips) for (const s of t.stops) {
      if (!s.country) continue;
      const c = countries.get(s.country) || { photos: 0, stops: 0, color: state.tripColor.get(t.id) };
      c.photos += s.photo_ids.length; c.stops += 1;
      countries.set(s.country, c);
    }
    const daysAway = dated.reduce((n, t) => n + days(t.start, t.end), 0);
    const km = dated.reduce((n, t) => n + t.distance_km, 0);
    const stops = state.trips.reduce((n, t) => n + t.stops.length, 0);
    const maxPhotos = Math.max(1, ...[...countries.values()].map((c) => c.photos));
    const pct = (countries.size / 195) * 100;
    view.innerHTML = `
      <h2 class="section-title">Progress</h2>
      <div class="progress-grid">
        <div><b>${dated.length}</b><span>${dated.length === 1 ? "Trip" : "Trips"}</span></div>
        <div><b>${countries.size}</b><span>${countries.size === 1 ? "Country" : "Countries"}</span></div>
        <div><b>${Math.round(km).toLocaleString()}</b><span>Km travelled</span></div>
        <div><b>${daysAway}</b><span>Days away</span></div>
        <div><b>${stops}</b><span>${stops === 1 ? "Stop" : "Stops"}</span></div>
        <div><b>${state.photos.size.toLocaleString()}</b><span>Photos</span></div>
      </div>
      <div class="explored">
        <div class="bar-row"><span>World explored</span><span>${pct < 1 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%</span></div>
        <div class="meter"><i style="width:${Math.min(100, pct)}%"></i></div>
        <p class="muted small" style="margin:6px 0 0">${plural(countries.size, "country", "countries")} of 195.</p>
      </div>
      <ul class="country-stats">
        ${[...countries.entries()].sort((a, b) => b[1].photos - a[1].photos).map(([name, c]) => `<li style="--c:${c.color}">
          <div class="bar-row"><h3>${esc(name)}</h3><span class="muted small">${plural(c.stops, "stop")} · ${plural(c.photos, "photo")}</span></div>
          <div class="meter"><i style="width:${(c.photos / maxPhotos) * 100}%"></i></div>
        </li>`).join("")}
      </ul>`;
  }

  function editBlock(kind, obj) {
    return `
      <div class="edit-area" hidden data-edit-area data-admin>
        <input name="title" value="${esc(obj.custom_title ? obj.title : "")}" placeholder="${esc(obj.title)}" maxlength="120" aria-label="${kind} name">
        <textarea name="notes" placeholder="${kind === "stop" ? "Description, shown on this stop's map card" : "Description of this trip"}" aria-label="Description">${esc(obj.notes)}</textarea>
        <div class="row-actions">
          <button class="btn primary small" data-act="save-group" data-id="${obj.id}">Save</button>
          <button class="btn small" data-act="cancel-edit">Cancel</button>
        </div>
      </div>`;
  }

  // Date + optional time inputs; the value is sent as local wall-clock time like EXIF dates.
  function dateForm(act, taken = "") {
    const [date = "", time = ""] = taken ? taken.split("T") : [];
    return `<div class="date-form" data-date-form>
        <input type="date" aria-label="Date taken" value="${esc(date)}" required>
        <input type="time" aria-label="Time taken (optional)" value="${esc(time.slice(0, 5))}">
        <button class="btn primary small" ${act}>Save date</button>
      </div>`;
  }
  function readDateForm(form) {
    const [d, t] = [...form.querySelectorAll("input")].map((i) => i.value);
    if (!d) { toast("Choose a date first."); return null; }
    return `${d}T${t || "12:00"}:00`;
  }

  // Inside a trip: countries in the order first visited, and within each country "areas":
  // stops sharing a place name (e.g. several stops around Sydney). An area's id is its first stop's id.
  function tripGroups(trip) {
    const countries = [];
    for (const s of trip.stops) {
      let c = countries.find((x) => x.name === (s.country || ""));
      if (!c) countries.push(c = { name: s.country || "", areas: [] });
      const key = s.place ? `place:${s.place}` : `stop:${s.id}`;
      let a = c.areas.find((x) => x.key === key);
      if (!a) c.areas.push(a = { key, id: s.id, country: c.name, stops: [] });
      a.stops.push(s);
    }
    for (const c of countries) {
      for (const a of c.areas) {
        // A single renamed stop keeps its custom name; merged stops are named after the place.
        a.name = a.stops.length === 1 ? a.stops[0].title : a.stops[0].place;
        a.photoIds = a.stops.flatMap((s) => s.photo_ids);
        a.start = a.stops[0].start;
        a.end = a.stops[a.stops.length - 1].end;
        a.cover_id = a.stops[0].cover_id;
      }
      c.photoCount = c.areas.reduce((n, a) => n + a.photoIds.length, 0);
      c.start = c.areas.map((a) => a.start).filter(Boolean).sort()[0];
      c.end = c.areas.map((a) => a.end).filter(Boolean).sort().pop();
    }
    return countries;
  }
  function findArea(trip, id) {
    return trip ? tripGroups(trip).flatMap((c) => c.areas).find((a) => a.id === id) : null;
  }
  function areaHref(trip, a) {
    return a.stops.length === 1 ? `#/trip/${trip.id}/stop/${a.stops[0].id}` : `#/trip/${trip.id}/area/${a.id}`;
  }

  function renderTrip(trip) {
    const d = trip.undated ? 0 : days(trip.start, trip.end);
    view.innerHTML = `
      <nav class="crumbs">
        <button class="icon-btn" data-go="#/" aria-label="All trips"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button>
        <span>All trips</span>
      </nav>
      <section class="detail-head">
        <div class="title-row">
          <h2>${esc(trip.title)}</h2>
          <button class="icon-btn" data-act="edit" data-admin aria-label="Rename trip or add a description" title="Rename or add a description"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8zm15.7-9.5a1 1 0 0 0 0-1.4l-2-2a1 1 0 0 0-1.4 0l-1.6 1.6 2.8 2.8z"/></svg></button>
        </div>
        <div class="dates">${trip.undated ? "These photos have a location but no date, so they aren't joined by a route." : esc(fmtRange(trip.start, trip.end))}</div>
        <ul class="stats">
          ${d ? `<li><b>${d}</b>${d === 1 ? "day" : "days"}</li>` : ""}
          <li><b>${trip.stops.length}</b>${trip.stops.length === 1 ? "stop" : "stops"}</li>
          <li><b>${trip.photo_count}</b>${trip.photo_count === 1 ? "photo" : "photos"}</li>
          ${trip.distance_km ? `<li><b>${fmtKm(trip.distance_km).replace(" km", "")}</b>km travelled</li>` : ""}
        </ul>
        ${trip.countries.length ? `<p class="muted small" style="margin:8px 0 0">${esc(trip.countries.join(", "))}</p>` : ""}
        ${trip.notes ? `<p class="notes">${esc(trip.notes)}</p>` : ""}
        ${editBlock("trip", trip)}
        ${trip.undated ? `<div class="field date-all" data-admin>Set a date for all ${plural(trip.photo_count, "photo")}${dateForm('data-act="date-all"')}<span class="muted small">Or open a photo to date it on its own.</span></div>` : ""}
        ${trip.stops.length > 1 && !trip.undated ? `<div class="row-actions"><button class="btn small" data-act="play">Fly through the stops</button></div>` : ""}
      </section>
      ${tripGroups(trip).map((c) => `
        <details class="country" data-trip="${trip.id}" data-country="${esc(c.name)}" ${closedCountries.has(`${trip.id}|${c.name}`) ? "" : "open"}>
          <summary>
            <span class="country-name">${esc(c.name || "Other places")}</span>
            <span class="meta">${c.start ? esc(fmtRange(c.start, c.end)) + " · " : ""}${plural(c.photoCount, "photo")}</span>
          </summary>
          <ul class="areas">
            ${c.areas.map((a) => {
              const cover = state.photos.get(a.cover_id);
              return `<li>
                <button class="stop-row area-row" data-go="${areaHref(trip, a)}" data-stop="${a.stops[0].id}" data-stops="${a.stops.map((s) => s.id).join(" ")}">
                  <span>
                    <h3>${esc(a.name)}</h3>
                    <span class="meta">${a.start ? esc(fmtRange(a.start, a.end)) + " · " : ""}${plural(a.photoIds.length, "photo")}${a.stops.length > 1 ? ` · ${plural(a.stops.length, "stop")}` : ""}</span>
                  </span>
                  ${cover ? `<img src="${cover.thumb}" alt="" loading="lazy">` : "<span></span>"}
                </button>
              </li>`;
            }).join("")}
          </ul>
        </details>`).join("")}`;
  }

  // Owner-only "Place" field. Stops are grouped into places by name, so choosing another place's
  // name merges them; typing a new name renames the place. Applies to every photo in those spots.
  // On a stop's page (stop given, in a place with other stops) it changes only that stop, so a stop
  // can be split out of a place that lumps distant spots together (e.g. a whole district).
  function placeForm(trip, area, stop = null) {
    const single = stop && area.stops.length > 1;
    // tripGroups() builds fresh objects each call, so match places by id.
    const country = tripGroups(trip).find((c) => c.areas.some((a) => a.id === area.id));
    const current = (single ? stop.place : area.stops[0].place) || "";
    const others = [...new Set((country?.areas || []).filter((a) => a.id !== area.id).map((a) => a.stops[0].place).filter(Boolean))]
      .filter((n) => n !== current);
    const listId = `places-${area.id}`;
    return `<div class="place-form" data-admin>
      <label class="field">Place
        <span class="inline-form">
          <input name="place" list="${listId}" value="${esc(current)}" maxlength="120" placeholder="Place name" aria-describedby="${listId}-help">
          <button class="btn small" data-act="save-place" data-area="${area.id}"${single ? ` data-stop="${stop.id}"` : ""}>Save</button>
        </span>
      </label>
      <datalist id="${listId}">${others.map((n) => `<option value="${esc(n)}">`).join("")}</datalist>
      <p class="muted small" id="${listId}-help">${single
        ? `Changes only this stop. Type a new name to give it its own place, or pick another place to group it with.`
        : others.length ? `Pick another place${country?.name ? ` in ${esc(country.name)}` : ""} to merge with it, or type a new name.` : "Type a new name for this place."}</p>
    </div>`;
  }

  function renderArea(trip, area) {
    let i = 0;
    view.innerHTML = `
      <nav class="crumbs">
        <button class="icon-btn" data-go="#/trip/${trip.id}" aria-label="Back to trip"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button>
        <span>${esc(trip.title)}${area.country ? ` · ${esc(area.country)}` : ""}</span>
      </nav>
      <section class="detail-head">
        <div class="title-row"><h2>${esc(area.name)}</h2></div>
        <div class="dates">${area.start ? esc(fmtRange(area.start, area.end)) + " · " : ""}${plural(area.photoIds.length, "photo")} · ${plural(area.stops.length, "stop")}</div>
        ${placeForm(trip, area)}
      </section>
      ${area.stops.map((s) => `
        <h3 class="sub-head">
          <button class="link-btn" data-go="#/trip/${trip.id}/stop/${s.id}" data-stop="${s.id}">${esc(s.title)}</button>
          <span class="meta">${s.start ? esc(fmtRange(s.start, s.end)) + " · " : ""}${plural(s.photo_ids.length, "photo")}</span>
        </h3>
        <div class="grid">
          ${s.photo_ids.map((id) => state.photos.get(id)).filter(Boolean).map((p) => `<button data-photo="${p.id}" data-i="${i++}" aria-label="Open photo ${i}">
            <img src="${p.thumb}" alt="${esc(p.caption || p.filename)}" loading="lazy">
          </button>`).join("")}
        </div>`).join("")}`;
  }

  function renderStop(trip, { stop, index }) {
    const photos = stop.photo_ids.map((id) => state.photos.get(id)).filter(Boolean);
    // Back goes to the stop's area when the area groups several stops, otherwise to the trip.
    const area = tripGroups(trip).flatMap((c) => c.areas).find((a) => a.stops.includes(stop));
    const inArea = area && area.stops.length > 1;
    view.innerHTML = `
      <nav class="crumbs">
        <button class="icon-btn" data-go="${inArea ? `#/trip/${trip.id}/area/${area.id}` : `#/trip/${trip.id}`}" aria-label="${inArea ? `Back to ${esc(area.name)}` : "Back to trip"}"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button>
        <span>${esc(trip.title)}${inArea ? ` · ${esc(area.name)}` : area?.country ? ` · ${esc(area.country)}` : ""} · stop ${index + 1} of ${trip.stops.length}</span>
      </nav>
      <section class="detail-head">
        <div class="title-row">
          <h2>${esc(stop.title)}</h2>
          <button class="icon-btn" data-act="edit" data-admin aria-label="Rename stop or add a description" title="Rename or add a description"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8zm15.7-9.5a1 1 0 0 0 0-1.4l-2-2a1 1 0 0 0-1.4 0l-1.6 1.6 2.8 2.8z"/></svg></button>
        </div>
        <div class="dates">${stop.start ? esc(fmtRange(stop.start, stop.end)) + " · " : ""}${plural(photos.length, "photo")}${stop.country && stop.place ? ` · ${esc(stop.country)}` : ""}</div>
        ${stop.notes ? `<p class="notes">${esc(stop.notes)}</p>` : ""}
        ${editBlock("stop", stop)}
        ${area ? placeForm(trip, area, stop) : ""}
        <div class="row-actions">
          ${index > 0 ? `<button class="btn small" data-go="#/trip/${trip.id}/stop/${trip.stops[index - 1].id}">Previous stop</button>` : ""}
          ${index < trip.stops.length - 1 ? `<button class="btn small" data-go="#/trip/${trip.id}/stop/${trip.stops[index + 1].id}">Next stop</button>` : ""}
        </div>
      </section>
      <div class="grid">
        ${photos.map((p, i) => `<button data-photo="${p.id}" data-i="${i}" aria-label="Open photo ${i + 1}">
          <img src="${p.thumb}" alt="${esc(p.caption || p.filename)}" loading="lazy">
          ${p.id === stop.cover_id && photos.length > 1 ? `<span class="cover-tag">Cover</span>` : ""}
        </button>`).join("")}
      </div>`;
  }

  // Every photo, oldest first, with undated ones at the end (the API sorts nulls first).
  function orderedPhotos() {
    const all = [...state.photos.values()];
    return [...all.filter((p) => p.taken_local), ...all.filter((p) => !p.taken_local)];
  }
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // Owner-only: all photos in date order, one section per day, with a select mode for bulk delete.
  function renderAllPhotos() {
    const all = orderedPhotos();
    const sel = state.photoSel;
    for (const id of [...sel]) if (!state.photos.has(id)) sel.delete(id);
    const where = new Map();
    for (const { stop } of state.stopIndex.values()) for (const id of stop.photo_ids) where.set(id, stop.place || stop.title);
    const days = [];
    for (const p of all) {
      const key = p.taken_local ? p.taken_local.slice(0, 10) : "";
      let d = days[days.length - 1];
      if (!d || d.key !== key) days.push(d = { key, photos: [] });
      d.photos.push(p);
    }
    const noLocation = all.filter((p) => p.lat == null).length;
    let i = 0;
    view.innerHTML = `
      <nav class="crumbs">
        <button class="icon-btn" data-go="#/" aria-label="All trips"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button>
        <span>All trips</span>
      </nav>
      <section class="detail-head">
        <h2 style="border:0;margin:0;padding:0">All photos</h2>
        <p class="muted" style="margin:6px 0 0">${plural(all.length, "photo")} in the order they were taken${noLocation ? `, ${noLocation} without a location` : ""}.</p>
        <div class="row-actions">
          ${state.selecting
            ? `<button class="btn small" data-act="select-done">Done</button>
               <button class="btn small" data-act="select-none" ${sel.size ? "" : "disabled"}>Clear selection</button>`
            : `<button class="btn small" data-act="select-start">Select photos</button>`}
        </div>
      </section>
      ${days.map((d) => {
        const places = [...new Set(d.photos.map((p) => where.get(p.id)).filter(Boolean))];
        const date = d.key && parseLocal(`${d.key}T12:00:00`);
        return `<section class="day">
          <h3 class="sub-head day-head">
            <span>${date ? `${WEEKDAYS[date.getDay()]} ${esc(fmtDate(`${d.key}T12:00:00`))}` : "No date"}</span>
            <span class="meta">${plural(d.photos.length, "photo")}${places.length ? ` · ${esc(places.slice(0, 3).join(", "))}${places.length > 3 ? ` and ${places.length - 3} more` : ""}` : ""}</span>
            ${state.selecting ? `<button class="link-btn small day-pick" data-act="pick-day" data-day="${d.key}">${d.photos.every((p) => sel.has(p.id)) ? "Unselect day" : "Select day"}</button>` : ""}
          </h3>
          <div class="grid${state.selecting ? " selecting" : ""}">
            ${d.photos.map((p) => `<button ${state.selecting ? `data-pick="${p.id}" aria-pressed="${sel.has(p.id)}"` : `data-photo="${p.id}"`} data-i="${i++}" class="${sel.has(p.id) ? "selected" : ""}" title="${esc(p.filename)}" aria-label="${esc(p.filename)}">
              <img src="${p.thumb}" alt="" loading="lazy">
              ${p.lat == null ? `<span class="cover-tag warn">No location</span>` : ""}
            </button>`).join("")}
          </div>
        </section>`;
      }).join("")}
      ${state.selecting ? `<div class="bulk-bar">
        <span>${sel.size ? `${plural(sel.size, "photo")} selected` : "Click photos to select them. Shift-click selects a range."}</span>
        <button class="btn small danger" data-act="delete-selected" ${sel.size ? "" : "disabled"}>Delete${sel.size ? ` ${plural(sel.size, "photo")}` : ""}</button>
      </div>` : ""}`;
  }
  function togglePick(id, range) {
    const sel = state.photoSel;
    const ids = orderedPhotos().map((p) => p.id);
    if (range && state.lastPick && ids.includes(state.lastPick)) {
      const [a, b] = [ids.indexOf(state.lastPick), ids.indexOf(id)].sort((x, y) => x - y);
      ids.slice(a, b + 1).forEach((x) => sel.add(x));
    } else if (sel.has(id)) sel.delete(id);
    else sel.add(id);
    state.lastPick = id;
  }

  function renderUnplaced() {
    const photos = [...state.photos.values()].filter((p) => p.lat == null);
    if (!photos.length) {
      view.innerHTML = `<nav class="crumbs"><button class="icon-btn" data-go="#/" aria-label="All trips"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button><span>All trips</span></nav>
        <div class="empty"><h2>Every photo is on the map</h2><p>Photos without location data will show up here.</p></div>`;
      return;
    }
    const sel = state.unplacedSelection;
    for (const id of [...sel]) if (!photos.some((p) => p.id === id)) sel.delete(id);
    view.innerHTML = `
      <nav class="crumbs">
        <button class="icon-btn" data-go="#/" aria-label="All trips"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" d="M15 5l-7 7 7 7"/></svg></button>
        <span>All trips</span>
      </nav>
      <section class="detail-head">
        <h2 style="border:0;margin:0;padding:0">Photos without a location</h2>
        <p class="muted" style="margin:6px 0 0">Select the photos taken in the same place, then click that spot on the map. Each photo joins a trip based on its date.</p>
        <div class="row-actions">
          <button class="btn primary small" data-act="place-selected" ${sel.size ? "" : "disabled"}>${sel.size ? `Place ${plural(sel.size, "photo")} on the map` : "Select photos to place"}</button>
          <button class="btn small" data-act="select-all">${sel.size === photos.length ? "Clear selection" : "Select all"}</button>
        </div>
      </section>
      <div class="grid">
        ${photos.map((p) => `<button data-select="${p.id}" class="${sel.has(p.id) ? "selected" : ""}" aria-pressed="${sel.has(p.id)}" aria-label="${esc(p.filename)}">
          <img src="${p.thumb}" alt="" loading="lazy">
          ${p.taken_local ? `<span class="cover-tag">${esc(fmtDate(p.taken_local))}</span>` : ""}
        </button>`).join("")}
      </div>`;
  }

  // ------------------------------------------------------------------ panel events
  view.addEventListener("click", async (e) => {
    const goEl = e.target.closest("[data-go]");
    if (goEl) return go(goEl.dataset.go);
    const pickEl = e.target.closest("[data-pick]");
    if (pickEl) { togglePick(pickEl.dataset.pick, e.shiftKey); return renderAllPhotos(); }
    const photoEl = e.target.closest("[data-photo]");
    if (photoEl && state.view.name === "photos") return openLightbox(orderedPhotos().map((p) => p.id), Number(photoEl.dataset.i));
    if (photoEl) {
      const ids = state.view.name === "area"
        ? findArea(state.trips.find((t) => t.id === state.view.tripId), state.view.areaId).photoIds.filter((id) => state.photos.has(id))
        : state.stopIndex.get(state.view.stopId).stop.photo_ids;
      return openLightbox(ids, Number(photoEl.dataset.i));
    }
    const selEl = e.target.closest("[data-select]");
    if (selEl) {
      const id = selEl.dataset.select;
      state.unplacedSelection.has(id) ? state.unplacedSelection.delete(id) : state.unplacedSelection.add(id);
      return renderUnplaced();
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    const area = $("[data-edit-area]", view);
    if (act === "upload") openUpload();
    if (act === "edit") { area.hidden = !area.hidden; if (!area.hidden) $("input", area).focus(); }
    if (act === "cancel-edit") area.hidden = true;
    if (act === "save-group") {
      const id = e.target.closest("[data-act]").dataset.id;
      try {
        await api("PATCH", `/api/groups/${id}`, { title: $("input", area).value, notes: $("textarea", area).value });
        await load(); render({ prev: state.view, keepMap: true }); toast("Saved");
      } catch (err) { toast(err.message); }
    }
    if (act === "play") playTrip();
    if (act === "save-place") {
      const btn = e.target.closest("[data-act]");
      const name = btn.closest(".place-form").querySelector("input").value.trim();
      const trip = state.trips.find((t) => t.id === state.view.tripId);
      const area = findArea(trip, btn.dataset.area);
      if (!area || !name) return toast("Enter a place name first.");
      // Just this stop (from a stop's page), or every stop in the place (from the place's page).
      const stop = btn.dataset.stop ? state.stopIndex.get(btn.dataset.stop)?.stop : null;
      const photoIds = stop ? stop.photo_ids : area.photoIds;
      if (name === ((stop || area.stops[0]).place || "")) return;
      const keys = [...new Set(photoIds.map((id) => state.photos.get(id)?.place_key).filter(Boolean))];
      if (!keys.length) return toast("These photos have no location to name.");
      const firstStop = (stop || area.stops[0]).id;
      try {
        await api("PATCH", "/api/places", { keys, name, country: area.country || null });
        await load();
        // Go to wherever those stops ended up: the merged place, or the stop if it now stands alone.
        const t2 = state.trips.find((t) => t.stops.some((s) => s.id === firstStop));
        const dest = t2 && tripGroups(t2).flatMap((c) => c.areas).find((a) => a.stops.some((s) => s.id === firstStop));
        if (dest) go(areaHref(t2, dest)); else route();
        toast(`Saved as ${name}`);
      } catch (err) { toast(err.message); }
    }
    if (act === "date-all") {
      const taken = readDateForm(e.target.closest("[data-date-form]"));
      const trip = state.trips.find((t) => t.id === state.view.tripId);
      if (!taken || !trip) return;
      const ids = trip.stops.flatMap((s) => s.photo_ids);
      try {
        for (const id of ids) await api("PATCH", `/api/photos/${id}`, { taken_local: taken });
        await load();
        // The photos now belong to a dated trip; go there.
        const dest = state.trips.find((t) => t.stops.some((s) => s.photo_ids.includes(ids[0])));
        location.hash = dest ? `#/trip/${dest.id}` : "#/";
        route();
        toast(`Date added to ${plural(ids.length, "photo")}`);
      } catch (err) { toast(err.message); }
    }
    if (act === "select-all") {
      const ids = [...state.photos.values()].filter((p) => p.lat == null).map((p) => p.id);
      if (state.unplacedSelection.size === ids.length) state.unplacedSelection.clear(); else ids.forEach((id) => state.unplacedSelection.add(id));
      renderUnplaced();
    }
    if (act === "place-selected") startPlacing([...state.unplacedSelection]);
    if (act === "select-start") { state.selecting = true; renderAllPhotos(); }
    if (act === "select-done") { state.selecting = false; state.photoSel.clear(); state.lastPick = null; renderAllPhotos(); }
    if (act === "select-none") { state.photoSel.clear(); state.lastPick = null; renderAllPhotos(); }
    if (act === "pick-day") {
      const day = e.target.closest("[data-act]").dataset.day;
      const ids = orderedPhotos().filter((p) => (p.taken_local || "").slice(0, 10) === day).map((p) => p.id);
      const on = !ids.every((id) => state.photoSel.has(id));
      ids.forEach((id) => (on ? state.photoSel.add(id) : state.photoSel.delete(id)));
      renderAllPhotos();
    }
    if (act === "delete-selected") {
      const ids = [...state.photoSel];
      if (!ids.length || !confirm(`Delete ${plural(ids.length, "photo")}? This removes the original files from the server and can't be undone.`)) return;
      try {
        const res = await api("POST", "/api/photos/delete", { ids });
        state.photoSel.clear();
        state.lastPick = null;
        await load();
        render({ prev: state.view, keepMap: true });
        toast(`Deleted ${plural(res.deleted, "photo")}`);
      } catch (err) { toast(err.message); }
    }
  });

  // Hovering a stop in the list lifts its marker on the map.
  view.addEventListener("mouseover", (e) => {
    const row = e.target.closest("[data-stop]");
    for (const m of markerByStop.values()) m.getElement()?.classList.remove("hover");
    if (row) (row.dataset.stops || row.dataset.stop).split(" ").forEach((id) => markerByStop.get(id)?.getElement()?.classList.add("hover"));
  });

  // ------------------------------------------------------------------ play a trip
  function stopPlaying() {
    if (state.playing) { clearTimeout(state.playing.timer); state.playing = null; }
  }
  function playTrip() {
    const trip = state.trips.find((t) => t.id === state.view.tripId);
    if (!trip) return;
    stopPlaying();
    const btn = $('[data-act="play"]', view);
    let i = 0;
    state.playing = { timer: null };
    if (btn) { btn.textContent = "Stop"; btn.dataset.act = "stop-play"; btn.onclick = (ev) => { ev.stopPropagation(); stopPlaying(); render({ prev: state.view, keepMap: true }); }; }
    const step = () => {
      if (!state.playing) return;
      const s = trip.stops[i];
      const rows = $$rows().filter((r) => (r.dataset.stops || r.dataset.stop).split(" ").includes(s.id));
      $$rows().forEach((r) => r.classList.toggle("hover", rows.includes(r)));
      rows[0]?.closest("details")?.setAttribute("open", "");
      rows[0]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      map.flyTo([s.lat, s.lon], Math.max(map.getZoom(), 11), { duration: 1.6 });
      i++;
      if (i < trip.stops.length) state.playing.timer = setTimeout(step, 3200);
      else state.playing.timer = setTimeout(() => { stopPlaying(); render({ prev: { name: "list" } }); }, 3200);
    };
    step();
  }
  const $$rows = () => [...view.querySelectorAll(".stop-row")];

  // ------------------------------------------------------------------ placing photos by clicking the map
  function startPlacing(ids) {
    if (!ids.length) return;
    state.placing = { ids };
    document.body.classList.add("placing");
    const hint = $("#place-hint");
    hint.innerHTML = `<span>Click the map where ${ids.length === 1 ? "this photo was" : "these photos were"} taken</span><button type="button">Cancel</button>`;
    hint.hidden = false;
    $("button", hint).onclick = endPlacing;
    closeLightbox();
  }
  function endPlacing() {
    state.placing = null;
    document.body.classList.remove("placing");
    $("#place-hint").hidden = true;
  }
  map.on("click", async (e) => {
    if (!state.placing) return;
    const { ids } = state.placing;
    const { lat, lng } = e.latlng.wrap();
    endPlacing();
    try {
      for (const id of ids) await api("PATCH", `/api/photos/${id}`, { lat, lon: lng });
      state.unplacedSelection.clear();
      await load();
      toast(`Placed ${plural(ids.length, "photo")}`);
      const stopEntry = [...state.stopIndex.values()].find((x) => x.stop.photo_ids.includes(ids[0]));
      if (stopEntry) go(`#/trip/${stopEntry.trip.id}/stop/${stopEntry.stop.id}`); else render({ prev: state.view, keepMap: true });
      scheduleNameRefresh();
    } catch (err) { toast(err.message); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.placing) endPlacing(); });

  // ------------------------------------------------------------------ lightbox
  const lb = $("#lightbox");
  function openLightbox(ids, index) {
    state.lightbox = { ids, index, opener: document.activeElement };
    lb.hidden = false;
    document.body.style.overflow = "hidden";
    showLightbox();
    $("#lb-close").focus();
  }
  function closeLightbox() {
    if (!state.lightbox) return;
    const opener = state.lightbox.opener;
    state.lightbox = null;
    lb.hidden = true;
    document.body.style.overflow = "";
    opener?.focus?.();
  }
  function showLightbox() {
    const { ids, index } = state.lightbox;
    const p = state.photos.get(ids[index]);
    if (!p) return closeLightbox();
    const img = $("#lb-img");
    img.src = p.display;
    img.alt = p.caption || p.filename;
    $("#lb-prev").disabled = index === 0;
    $("#lb-next").disabled = index === ids.length - 1;
    // Preload neighbours so arrowing through feels instant.
    [ids[index - 1], ids[index + 1]].forEach((id) => { if (id) new Image().src = state.photos.get(id).display; });
    const entry = [...state.stopIndex.values()].find((x) => x.stop.photo_ids.includes(p.id));
    $("#lb-info").innerHTML = `
      <div class="counter">${index + 1} of ${ids.length}${entry ? ` · ${esc(entry.stop.title)}` : ""}</div>
      <h3>${p.taken_local ? esc(fmtDate(p.taken_local, { time: true })) : "No date"}</h3>
      <div class="field lb-date" data-admin ${p.taken_local ? "hidden" : ""}>${p.taken_local ? "Change the date" : "Add the date this was taken"}${dateForm('data-lb="save-date"', p.taken_local || "")}</div>
      <label class="field" style="gap:4px" data-admin>Caption
        <textarea id="lb-caption" placeholder="Add a caption">${esc(p.caption)}</textarea>
      </label>
      ${p.caption ? `<p class="lb-caption-text" data-viewer>${esc(p.caption)}</p>` : ""}
      <dl>
        ${p.utc_offset != null ? `<dt>Time zone</dt><dd>${fmtOffset(p.utc_offset)}</dd>` : ""}
        ${p.lat != null ? `<dt>Location</dt><dd><a href="https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=15/${p.lat}/${p.lon}" target="_blank" rel="noopener">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</a>${p.location_source === "manual" ? " (set by hand)" : ""}</dd>` : `<dt>Location</dt><dd>None in this photo</dd>`}
        ${p.altitude != null ? `<dt>Altitude</dt><dd>${Math.round(p.altitude)} m</dd>` : ""}
        ${p.camera ? `<dt>Camera</dt><dd>${esc(p.camera)}</dd>` : ""}
        ${p.width ? `<dt>Size</dt><dd>${p.width} × ${p.height}</dd>` : ""}
        <dt>File</dt><dd>${esc(p.filename)}</dd>
      </dl>
      <div class="row-actions" data-admin>
        <a class="btn small" href="${p.original}" download="${esc(p.filename)}">Download original</a>
        ${entry && entry.stop.photo_ids.length > 1 && entry.stop.cover_id !== p.id ? `<button class="btn small" data-lb="cover">Use as stop cover</button>` : ""}
        ${p.taken_local ? `<button class="btn small" data-lb="change-date">Change date</button>` : ""}
        <button class="btn small" data-lb="move">${p.lat != null ? "Move on map" : "Place on map"}</button>
        <button class="btn small danger" data-lb="delete">Delete photo</button>
      </div>`;
  }
  $("#lb-prev").onclick = () => { if (state.lightbox.index > 0) { state.lightbox.index--; showLightbox(); } };
  $("#lb-next").onclick = () => { if (state.lightbox.index < state.lightbox.ids.length - 1) { state.lightbox.index++; showLightbox(); } };
  $("#lb-close").onclick = closeLightbox;
  lb.addEventListener("click", async (e) => {
    if (e.target === lb || e.target.classList.contains("lb-stage")) return closeLightbox();
    const act = e.target.closest("[data-lb]")?.dataset.lb;
    if (!act) return;
    const id = state.lightbox.ids[state.lightbox.index];
    const entry = [...state.stopIndex.values()].find((x) => x.stop.photo_ids.includes(id));
    try {
      if (act === "cover") {
        await api("PATCH", `/api/groups/${entry.stop.id}`, { cover_id: id });
        await load(); render({ prev: state.view, keepMap: true }); showLightbox(); toast("Cover updated");
      }
      if (act === "change-date") { const f = $(".lb-date", lb); f.hidden = !f.hidden; if (!f.hidden) $("input", f).focus(); }
      if (act === "save-date") {
        const taken = readDateForm(e.target.closest("[data-date-form]"));
        if (!taken) return;
        await api("PATCH", `/api/photos/${id}`, { taken_local: taken });
        await load(); route(); showLightbox(); toast("Date saved");
      }
      if (act === "move") startPlacing([id]);
      if (act === "delete") {
        if (!confirm("Delete this photo? This removes the original file from the server and can't be undone.")) return;
        await api("DELETE", `/api/photos/${id}`);
        state.lightbox.ids = state.lightbox.ids.filter((x) => x !== id);
        await load();
        toast("Photo deleted");
        if (!state.lightbox.ids.length) { closeLightbox(); route(); return; }
        state.lightbox.index = Math.min(state.lightbox.index, state.lightbox.ids.length - 1);
        route(); showLightbox();
      }
    } catch (err) { toast(err.message); }
  });
  lb.addEventListener("focusout", async (e) => {
    if (e.target.id !== "lb-caption" || !state.lightbox) return;
    const id = state.lightbox.ids[state.lightbox.index];
    const p = state.photos.get(id);
    if (p && e.target.value !== (p.caption || "")) {
      try { const updated = await api("PATCH", `/api/photos/${id}`, { caption: e.target.value }); state.photos.set(id, updated); toast("Caption saved"); }
      catch (err) { toast(err.message); }
    }
  });
  document.addEventListener("keydown", (e) => {
    if (!state.lightbox || e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT") return;
    if (e.key === "Escape") closeLightbox();
    if (e.key === "ArrowLeft") $("#lb-prev").click();
    if (e.key === "ArrowRight") $("#lb-next").click();
  });

  // ------------------------------------------------------------------ upload
  const uploadDlg = $("#upload-dlg");
  const fileInput = $("#file-input");
  const drop = $("#drop");
  function openUpload() {
    $("#upload-results").innerHTML = "";
    $("#upload-progress").hidden = true;
    uploadDlg.showModal();
  }
  $("#upload-btn").onclick = openUpload;
  fileInput.onchange = () => { if (fileInput.files.length) uploadFiles([...fileInput.files]); fileInput.value = ""; };
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("over")));
  // Dragging files anywhere opens the uploader, and a drop anywhere on the page counts, not just
  // on the drop zone (dropping beside it used to do nothing).
  document.addEventListener("dragover", (e) => { if (state.admin && e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); if (!uploadDlg.open) openUpload(); } });
  document.addEventListener("drop", async (e) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();  // even for viewers, so a dropped file doesn't replace the page
    if (!state.admin) return;
    if (!uploadDlg.open) openUpload();
    const files = await droppedFiles(e.dataTransfer);
    if (!files.length) {
      $("#upload-results").innerHTML = `<li class="bad">No files came through. If you dragged from the Photos app, export the photos to a folder first, then drop that folder here.</li>`;
      return;
    }
    uploadFiles(files);
  });

  // Files from a drop, including the contents of any dropped folders. Entries must be grabbed
  // synchronously, before the first await, or the browser empties the DataTransfer.
  async function droppedFiles(dt) {
    const entries = [...(dt.items || [])].map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) return [...dt.files];
    const out = [];
    const walk = async (entry) => {
      if (entry.isFile) {
        out.push(await new Promise((res, rej) => entry.file(res, rej)));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        // readEntries returns at most ~100 entries per call; keep reading until it returns none.
        for (;;) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          for (const child of batch) await walk(child);
        }
      }
    };
    for (const entry of entries) await walk(entry).catch(() => {});
    return out;
  }

  async function uploadFiles(files) {
    files = files.filter((f) => /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|tiff?|webp)$/i.test(f.name));
    if (!files.length) {
      $("#upload-results").innerHTML = `<li class="bad">Those files aren't photos. Add JPEG, HEIC, PNG, TIFF or WebP files.</li>`;
      return;
    }
    const bar = $("#upload-progress .bar");
    const list = $("#upload-results");
    $("#upload-progress").hidden = false;
    list.innerHTML = "";
    const all = [];
    // Send in batches of up to 10 photos and ~90 MB, so no request goes over Cloudflare's
    // 100 MB limit (a single bigger file is sent alone and may be refused).
    const BATCH = 10, BATCH_BYTES = 90 * 1024 * 1024;
    const batches = [];
    for (const f of files) {
      const b = batches[batches.length - 1];
      if (b && b.length < BATCH && b.reduce((n, x) => n + x.size, 0) + f.size <= BATCH_BYTES) b.push(f);
      else batches.push([f]);
    }
    let done = 0;
    for (let k = 0; k < batches.length; k++) {
      const batch = batches[k];
      const fd = new FormData();
      batch.forEach((f) => fd.append("photos", f, f.name));
      try {
        const res = await uploadWithProgress(fd, (frac) => { bar.style.width = `${((done + frac * batch.length) / files.length) * 100}%`; });
        all.push(...res.results);
      } catch (err) {
        if (err.locked) {
          const ok = await askPassword();
          if (ok) { k--; continue; }
          list.innerHTML = `<li class="bad">Uploading is locked. Enter the site password to add photos.</li>`;
          return;
        }
        batch.forEach((f) => all.push({ filename: f.name, status: "error", message: err.message }));
      }
      done += batch.length;
      renderResults(all);
    }
    bar.style.width = "100%";
    await load();
    route();
    scheduleNameRefresh();
    const newIds = all.filter((r) => r.status === "placed").map((r) => r.id);
    const pts = newIds.map((id) => state.photos.get(id)).filter(Boolean).map((p) => [p.lat, p.lon]);
    if (pts.length && state.view.name === "list") fitTo(pts, { maxZoom: 12 });
  }

  function renderResults(results) {
    const placed = results.filter((r) => r.status === "placed").length;
    const unplaced = results.filter((r) => r.status === "unplaced").length;
    const dups = results.filter((r) => r.status === "duplicate").length;
    const errs = results.filter((r) => r.status === "error").length;
    const summary = [placed && `${placed} added to the map`, unplaced && `${unplaced} need a location`, dups && `${dups} already uploaded`, errs && `${errs} couldn't be added`].filter(Boolean).join(", ");
    $("#upload-results").innerHTML = `<li class="summary">${summary}</li>` + results.map((r) => {
      const [cls, label] = {
        placed: ["ok", r.has_time ? "On the map" : "On the map, no date"],
        unplaced: ["warn", "No location: place it on the map"],
        duplicate: ["muted", "Already uploaded"],
        error: ["bad", r.message || "Couldn't add"],
      }[r.status];
      return `<li><span class="name">${esc(r.filename)}</span><span class="${cls}">${esc(label)}</span></li>`;
    }).join("");
  }

  // ------------------------------------------------------------------ password + settings
  const pwDlg = $("#pw-dlg");
  let pwResolve = null;
  function askPassword() {
    return new Promise((resolve) => {
      pwResolve = resolve;
      $("#pw-error").hidden = true;
      $("#pw-form").reset();
      pwDlg.showModal();
    });
  }
  $("#pw-form").onsubmit = async (e) => {
    e.preventDefault();
    const val = e.target.pw.value;
    const res = await fetch("/api/auth/check", { method: "POST", headers: { "X-Admin-Password": val } });
    if (!res.ok) { $("#pw-error").hidden = false; return; }
    pw.set(val);
    pwDlg.close();
    pwResolve?.(true); pwResolve = null;
  };
  $("#pw-cancel").onclick = () => { pwDlg.close(); };
  pwDlg.addEventListener("close", () => { pwResolve?.(false); pwResolve = null; });

  // ------------------------------------------------------------------ owner / viewer mode
  function setAdmin(on) {
    state.admin = on;
    adminFlag.set(on);
    document.body.classList.toggle("is-admin", on);
    renderHints();
    const link = $("#mode-btn");
    link.textContent = on ? "Sign out" : "Sign in to edit";
    $("#mode-note").textContent = on
      ? (state.config?.needs_password ? "You're signed in and can add and edit photos." : "Editing is open to anyone: no ADMIN_PASSWORD is set on the server.")
      : "";
  }
  $("#mode-btn").onclick = async () => {
    if (STATIC) return;
    if (state.admin) {
      pw.set("");
      setAdmin(false);
      if (uploadDlg.open) uploadDlg.close();
      if (state.placing) endPlacing();
      if (state.view.name === "unplaced" || state.view.name === "photos") location.hash = "#/";
      render({ prev: state.view, keepMap: true });
      if (state.lightbox) showLightbox();
      return;
    }
    if (state.config.needs_password && !(await askPassword())) return;
    setAdmin(true);
    render({ prev: state.view, keepMap: true });
    if (state.lightbox) showLightbox();
  };
  // Restore owner mode on reload only if the saved password still works.
  async function restoreAdmin() {
    if (STATIC || !adminFlag.get()) return setAdmin(false);
    if (!state.config.needs_password) return setAdmin(true);
    const res = await fetch("/api/auth/check", { method: "POST", headers: { "X-Admin-Password": pw.get() } }).catch(() => null);
    setAdmin(!!res?.ok);
  }

  const setDlg = $("#settings-dlg");
  $("#settings-btn").onclick = () => {
    const f = $("#settings-form");
    const s = state.config.settings;
    f.site_title.value = s.site_title;
    f.stop_radius_km.value = s.stop_radius_km;
    f.trip_gap_hours.value = s.trip_gap_hours;
    setDlg.showModal();
  };
  $("#settings-cancel").onclick = () => setDlg.close();
  $("#settings-form").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("PUT", "/api/settings", {
        site_title: f.site_title.value.trim() || "Where I've been",
        stop_radius_km: Number(f.stop_radius_km.value),
        trip_gap_hours: Number(f.trip_gap_hours.value),
      });
      setDlg.close();
      await load();
      route();
      toast("Settings saved");
    } catch (err) { toast(err.message); }
  };

  // ------------------------------------------------------------------ misc
  let toastTimer;
  function toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2600);
  }

  // Mobile bottom sheet: drag the handle up or down and it snaps to collapsed, half or full height.
  // A tap steps through them (collapsed → half → full → half). Arrow keys work when it's focused.
  const panelEl = $("#panel"), handle = $("#sheet-handle");
  const sheetSnaps = () => [76, Math.round(innerHeight * 0.42), Math.round(innerHeight * 0.82)];
  let sheetH = null, sheetDrag = null;
  function setSheet(px) {
    sheetH = px;
    document.documentElement.style.setProperty("--sheet-h", `${px}px`);
    const [min, , max] = sheetSnaps();
    handle.setAttribute("aria-label", px >= max - 4 ? "Shrink panel" : px <= min + 4 ? "Expand panel" : "Resize panel");
    setTimeout(() => map.invalidateSize(), 280);
  }
  // The sheet's own height (the panel itself is taller by the toolbar padding on iPhone).
  const currentSheet = () => sheetH ?? Math.round(innerHeight * 0.42);
  // Tapping a blip on a phone with the panel collapsed opens it to the middle height, so the stop you
  // opened is visible; at middle or full height it's left alone.
  function openSheetToMid() {
    if (!isPhone()) return;
    const mid = sheetSnaps()[1];
    if (currentSheet() < mid - 4) setSheet(mid);
  }
  handle.addEventListener("pointerdown", (e) => {
    if (innerWidth > 760) return;
    sheetDrag = { y: e.clientY, h: currentSheet(), moved: false };
    try { handle.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    panelEl.classList.add("dragging");
  });
  handle.addEventListener("pointermove", (e) => {
    if (!sheetDrag) return;
    const dy = sheetDrag.y - e.clientY;
    if (Math.abs(dy) > 5) sheetDrag.moved = true;
    const [min, , max] = sheetSnaps();
    const h = Math.max(min, Math.min(max, sheetDrag.h + dy));
    document.documentElement.style.setProperty("--sheet-h", `${h}px`);
    sheetDrag.last = h;
  });
  function endSheetDrag() {
    if (!sheetDrag) return;
    const snaps = sheetSnaps();
    const { moved, h: start, last = start } = sheetDrag;
    sheetDrag = null;
    panelEl.classList.remove("dragging");
    if (!moved) {
      // Tap: step to the next size.
      const i = snaps.reduce((best, s, k) => (Math.abs(s - start) < Math.abs(snaps[best] - start) ? k : best), 0);
      return setSheet(snaps[i === 0 ? 1 : i === 1 ? 2 : 1]);
    }
    // Drag: settle on the nearest size, leaning the way it was moving.
    const dir = Math.sign(last - start);
    const nearest = snaps.reduce((a, b) => (Math.abs(b - last) < Math.abs(a - last) ? b : a));
    const next = dir > 0 ? snaps.find((s) => s >= last - 24) : [...snaps].reverse().find((s) => s <= last + 24);
    setSheet(Math.abs(last - start) > 40 && next != null ? next : nearest);
  }
  // Enter/Space on the focused handle (detail 0 = not from a pointer, which endSheetDrag handles).
  handle.addEventListener("click", (e) => {
    if (e.detail !== 0) return;
    const snaps = sheetSnaps(), h = currentSheet();
    setSheet(h >= snaps[2] - 4 ? snaps[1] : snaps[2]);
  });
  handle.addEventListener("pointerup", endSheetDrag);
  handle.addEventListener("pointercancel", endSheetDrag);
  handle.addEventListener("keydown", (e) => {
    const snaps = sheetSnaps(), h = currentSheet();
    if (e.key === "ArrowUp") { e.preventDefault(); setSheet(snaps.find((s) => s > h + 4) ?? snaps[2]); }
    if (e.key === "ArrowDown") { e.preventDefault(); setSheet([...snaps].reverse().find((s) => s < h - 4) ?? snaps[0]); }
  });

  // ------------------------------------------------------------------ start
  (async () => {
    try {
      await load();
      await restoreAdmin();
      route();
      if (state.view.name === "list") fitAll();
      scheduleNameRefresh();
    } catch (err) {
      view.innerHTML = `<div class="empty"><h2>The map couldn't load</h2><p>${esc(err.message)} Check the server is running, then reload the page.</p></div>`;
    }
  })();
})();
