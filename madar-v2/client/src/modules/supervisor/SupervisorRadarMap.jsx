import { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { smoothPolyline } from './trajectory-smoothing.js';

const STATUS = {
  active: { label: 'إشارة حديثة', color: '#10b981', bg: '#ecfdf5', text: '#065f46' },
  stationary: { label: 'إشارة متأخرة', color: '#3b82f6', bg: '#eff6ff', text: '#1e40af' },
  offline: { label: 'خارج الوردية / أوفلاين', color: '#6b7280', bg: '#f3f4f6', text: '#374151' },
};

const TILE_PRESETS = {
  streets: {
    id: 'streets',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
    maxZoom: 19,
  },
  localMadar: {
    id: 'localMadar',
    url: '/api/supervisor/map/tiles/{z}/{x}/{y}',
    attribution: '&copy; OpenStreetMap contributors · MADAR',
    maxZoom: 20,
  },
};

function formatTime(value) {
  if (!value) return 'لا توجد إشارة مسجلة';
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return 'غير معروف';
  return new Intl.DateTimeFormat('ar-EG-u-nu-latn', { dateStyle: 'short', timeStyle: 'short' }).format(date);
}

function timeSince(dateString) {
  if (!dateString) return '';
  const seconds = Math.floor((Date.now() - new Date(dateString).getTime()) / 1000);
  if (seconds < 60) return 'الآن';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `منذ ${minutes} دقيقة`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `منذ ${hours} ساعة`;
  return `منذ ${Math.floor(hours / 24)} يوم`;
}

function formatSpeed(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} كم/س` : 'غير متاحة';
}


/**
 * Creates high-precision HTML marker with a razor-sharp target needle and reticle
 */
function createPrecisionRepMarkerHtml(rep, isSelected, offsetIndex = 0) {
  const status = STATUS[rep.status] ?? STATUS.offline;
  const pulseClass = rep.status === 'active' ? 'radar-pulse-anim' : '';
  const selectedClass = isSelected ? 'is-selected' : '';

  // Stagger horizontally and vertically so multiple reps at the exact same location never overlap
  const lateralShift = offsetIndex === 0
    ? 0
    : offsetIndex % 2 === 1
      ? (Math.ceil(offsetIndex / 2) * 75)
      : (-Math.ceil(offsetIndex / 2) * 75);
  const verticalShift = offsetIndex * 24;

  return `
    <div class="radar-precision-rep-marker ${pulseClass} ${selectedClass}" style="--rep-color: ${status.color};">
      <!-- Target Reticle & Crosshair (Exact Coordinate Point) -->
      <div class="radar-reticle-center">
        <div class="reticle-pulse"></div>
        <div class="reticle-dot"></div>
      </div>

      <!-- Needle Pointer Stem (Connects target to badge with staggered offset) -->
      <div class="radar-needle-stem" style="transform: translate(calc(-50% + ${lateralShift}px), -${verticalShift}px);">
        <div class="needle-line" style="height: ${16 + verticalShift}px;"></div>
        <div class="radar-rep-pin-body">
          <div class="radar-rep-avatar">${(rep.fullName || 'م').slice(0, 1)}</div>
          <div class="radar-rep-pill">
            <span class="rep-name">${(rep.fullName || 'مندوب').slice(0, 16)}</span>
            <span class="rep-badge" style="background: ${status.bg}; color: ${status.text};">${status.label}</span>
          </div>
        </div>
      </div>
    </div>
  `;
}

function createStopMarkerHtml(stop) {
  const isLoitering = Number(stop.durationMinutes) >= 30;
  return `
    <div class="radar-leaflet-stop-marker ${isLoitering ? 'is-loitering' : ''}">
      <div class="radar-stop-pin-dot"></div>
      <div class="radar-stop-pin-badge">${isLoitering ? 'توقف طويل · ' : ''}${stop.durationMinutes || 0} د</div>
    </div>
  `;
}

function formatMachineLabel(code) {
  if (!code) return 'ماكينة';
  if (code.length > 8) {
    return `#${code.slice(0, 6)}…`;
  }
  return code;
}

function createMachineMarkerHtml(machine) {
  const isApproved = machine.reviewStatus === 'approved';
  const badgeColor = isApproved ? '#10b981' : '#f59e0b';
  return `
    <div class="radar-leaflet-machine-marker" style="--machine-color: ${badgeColor};" title="ماكينة: ${machine.machineCode}">
      <div class="radar-machine-icon" aria-hidden="true">م</div>
      <div class="radar-machine-code">${formatMachineLabel(machine.machineCode)}</div>
    </div>
  `;
}

export default function SupervisorRadarMap({
  representatives = [],
  selectedId = null,
  onSelect = () => {},
  selectedRoute = null,
  showHeatmap = false,
  showMaintenanceSites = false,
  focusEvent = null,
  mapSettings = null,
}) {
  const mapContainerRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const tileLayerRef = useRef(null);
  const tileModeRef = useRef('streets');
  const markersLayerRef = useRef(null);
  const routeLayerRef = useRef(null);
  const stopsLayerRef = useRef(null);
  const heatmapLayerRef = useRef(null);
  const replayLayerRef = useRef(null);
  const isFirstFitRef = useRef(true);
  const addressCacheRef = useRef({});

  const [tileStatus, setTileStatus] = useState('loading');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [selectedAddress, setSelectedAddress] = useState(null);
  const [addressLoading, setAddressLoading] = useState(false);
  const [replayIndex, setReplayIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState(1);

  // Extract all valid rep locations with spatial clustering keys
  const activeRepLocations = useMemo(() => {
    const list = representatives
      .filter((rep) => rep.lastLocation && Number.isFinite(rep.lastLocation.latitude) && Number.isFinite(rep.lastLocation.longitude))
      .map((rep) => ({
        ...rep,
        lat: Number(rep.lastLocation.latitude),
        lng: Number(rep.lastLocation.longitude),
        accuracy: Number(rep.lastLocation.accuracy) || 20,
      }));

    // Detect overlapping points (within ~15 meters) and assign offsetIndex
    const groups = new Map();
    list.forEach((item) => {
      const key = `${item.lat.toFixed(4)},${item.lng.toFixed(4)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });

    list.forEach((item) => {
      const key = `${item.lat.toFixed(4)},${item.lng.toFixed(4)}`;
      const cluster = groups.get(key) || [];
      item.clusterIndex = cluster.indexOf(item);
      item.clusterSize = cluster.length;
    });

    return list;
  }, [representatives]);

  // Copy coordinates helper
  const handleCopyCoords = useCallback((lat, lng) => {
    const text = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
    navigator.clipboard?.writeText(text).then(() => {
      setCopyFeedback(`تم نسخ الإحداثيات: ${text}`);
      window.setTimeout(() => setCopyFeedback(''), 3500);
    }).catch(() => {
      setCopyFeedback(text);
    });
  }, []);

  // Reverse geocode to get exact Arabic street and neighborhood name
  const fetchAddress = useCallback(async (lat, lng) => {
    const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    if (addressCacheRef.current[key]) {
      setSelectedAddress(addressCacheRef.current[key]);
      return;
    }

    setAddressLoading(true);
    try {
      const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&accept-language=ar`, {
        headers: { 'Accept': 'application/json' },
      });
      if (!res.ok) throw new Error('Geocoding failed');
      const data = await res.json();
      const addr = data.address || {};
      const road = addr.road || addr.pedestrian || addr.suburb || data.name || '';
      const district = addr.neighbourhood || addr.suburb || addr.city_district || '';
      const city = addr.city || addr.town || addr.state || '';
      const full = [road, district, city].filter(Boolean).join('، ');

      const resolved = {
        road: road || 'شارع بدون اسم مسجل',
        district: district || city || 'القاهرة',
        display: full || data.display_name || 'موقع محدد بالإحداثيات',
      };
      addressCacheRef.current[key] = resolved;
      setSelectedAddress(resolved);
    } catch {
      setSelectedAddress({ road: 'شارع محدد بالإحداثيات', district: '', display: `${lat.toFixed(5)}, ${lng.toFixed(5)}` });
    } finally {
      setAddressLoading(false);
    }
  }, []);

  // Initialize Leaflet Map Instance
  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const defaultCenter = [30.0444, 31.2357];
    const map = L.map(mapContainerRef.current, {
      center: defaultCenter,
      zoom: 14,
      maxZoom: 20,
      zoomControl: false,
      attributionControl: false,
    });

    L.control.zoom({ position: 'bottomleft' }).addTo(map);
    L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);

    markersLayerRef.current = L.layerGroup().addTo(map);
    routeLayerRef.current = L.layerGroup().addTo(map);
    stopsLayerRef.current = L.layerGroup().addTo(map);
    heatmapLayerRef.current = L.layerGroup().addTo(map);
    replayLayerRef.current = L.layerGroup().addTo(map);

    mapInstanceRef.current = map;

    // Invalidate size immediately and after mount/layout paint to prevent blank/white maps
    map.invalidateSize();
    const timer = setTimeout(() => {
      map.invalidateSize();
    }, 150);

    let resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined' && mapContainerRef.current) {
      resizeObserver = new ResizeObserver(() => {
        map.invalidateSize();
      });
      resizeObserver.observe(mapContainerRef.current);
    }

    return () => {
      clearTimeout(timer);
      if (resizeObserver) resizeObserver.disconnect();
      map.remove();
      mapInstanceRef.current = null;
    };
  }, []);

  // Keep a single Leaflet map and switch only its tile layer if streets fail.
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;
    let disposed = false;
    let activeLayer = null;
    let fallbackStarted = false;
    let localTilesLoaded = false;
    let localTileErrors = false;
    const activate = (mode) => {
      if (disposed) return;
      if (activeLayer) {
        activeLayer.off();
        map.removeLayer(activeLayer);
      }
      tileModeRef.current = mode;
      setTileStatus(mode === 'streets' ? 'loading' : 'fallback');
      const preset = TILE_PRESETS[mode === 'streets' ? 'streets' : 'localMadar'];
      activeLayer = L.tileLayer(preset.url, {
        maxZoom: preset.maxZoom,
        attribution: preset.attribution,
        subdomains: 'abc',
        crossOrigin: false,
      });
      activeLayer.on('tileload', () => {
        if (disposed || tileModeRef.current !== mode) return;
        if (mode === 'streets') setTileStatus('streets');
        else {
          localTilesLoaded = true;
          setTileStatus(localTileErrors ? 'partial' : 'fallback');
        }
      });
      activeLayer.on('tileerror', () => {
        if (disposed || tileModeRef.current !== mode) return;
        if (mode === 'streets' && !fallbackStarted) {
          fallbackStarted = true;
          activate('local');
          return;
        }
        if (mode === 'local') {
          localTileErrors = true;
          setTileStatus(localTilesLoaded ? 'partial' : 'failed');
        }
      });
      activeLayer.addTo(map);
      tileLayerRef.current = activeLayer;
    };
    activate('streets');
    return () => {
      disposed = true;
      if (activeLayer) {
        activeLayer.off();
        if (map.hasLayer(activeLayer)) map.removeLayer(activeLayer);
      }
      tileLayerRef.current = null;
    };
  }, []);

  // Fit Bounds
  const fitAllReps = useCallback(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    if (activeRepLocations.length > 0) {
      const bounds = L.latLngBounds(activeRepLocations.map((r) => [r.lat, r.lng]));
      map.fitBounds(bounds, { padding: [60, 60], maxZoom: 16 });
    } else {
      map.setView([30.0444, 31.2357], 11);
    }
  }, [activeRepLocations]);

  useEffect(() => {
    if (isFirstFitRef.current && activeRepLocations.length > 0 && mapInstanceRef.current) {
      fitAllReps();
      isFirstFitRef.current = false;
    }
  }, [activeRepLocations, fitAllReps]);

  // Render Representative Precision Markers
  useEffect(() => {
    const map = mapInstanceRef.current;
    const markersLayer = markersLayerRef.current;
    if (!map || !markersLayer) return;

    markersLayer.clearLayers();

    activeRepLocations.forEach((rep) => {
      const isSelected = selectedId !== null && Number(rep.id) === Number(selectedId);
      const status = STATUS[rep.status] ?? STATUS.offline;

      // Subtle, non-intrusive Accuracy Ring (max 25m, hairline border)
      const displayRadius = Math.min(25, Math.max(8, rep.accuracy));
      const accuracyCircle = L.circle([rep.lat, rep.lng], {
        radius: displayRadius,
        color: status.color,
        fillColor: status.color,
        fillOpacity: isSelected ? 0.08 : 0.03,
        weight: 1,
        dashArray: '3, 4',
      });
      accuracyCircle.addTo(markersLayer);

      // Precision Reticle DivIcon (Laser Needle pointing to exact pixel)
      const icon = L.divIcon({
        className: 'custom-precision-rep-icon',
        html: createPrecisionRepMarkerHtml(rep, isSelected, rep.clusterIndex),
        iconSize: [24, 24],
        iconAnchor: [12, 12], // Centered right on the crosshair dot!
        popupAnchor: [0, -38],
      });

      const marker = L.marker([rep.lat, rep.lng], { icon, zIndexOffset: isSelected ? 2000 : 200 });

      // Rich Interactive Popup
      const googleMapsUrl = `https://www.google.com/maps?q=${rep.lat.toFixed(6)},${rep.lng.toFixed(6)}`;
      const streetViewUrl = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${rep.lat.toFixed(6)},${rep.lng.toFixed(6)}`;

      const popupHtml = `
        <div class="radar-popup-content" dir="rtl">
          <div class="radar-popup-head">
            <span class="radar-popup-avatar">${(rep.fullName || 'م').slice(0, 1)}</span>
            <div>
              <strong>${rep.fullName}</strong>
              <span class="radar-popup-badge" style="background: ${status.bg}; color: ${status.text};">${status.label}</span>
            </div>
          </div>
          <div class="radar-popup-grid">
            <div class="address-row">
              <small>الموقع الحالي:</small>
              <b id="popup-addr-val">${selectedAddress?.display || 'جارٍ تحديد اسم الشارع...'}</b>
            </div>
            <div><small>آخر إشارة GPS:</small> <b>${formatTime(rep.lastSignal)} (${timeSince(rep.lastSignal)})</b></div>
            <div><small>حالة الوردية:</small> <b>${rep.onDuty ? 'في الوردية' : 'خارج الوردية'}</b></div>
            <div><small>حالة الإشارة:</small> <b>${rep.signalStatus === 'fresh' ? 'حديثة' : rep.signalStatus === 'delayed' ? 'متأخرة' : rep.signalStatus === 'stale' ? 'قديمة' : 'لا توجد'}</b></div>
            <div><small>الحركة:</small> <b>${rep.motionStatus === 'moving' ? 'متحرك' : rep.motionStatus === 'stationary' ? 'متوقف' : 'غير معروفة'}</b></div>
            <div><small>السرعة اللحظية:</small> <b>${formatSpeed(rep.speedKmh)}</b></div>
            <div><small>دقة الـ GPS:</small> <b>±${Math.round(rep.accuracy)} متر (دقة عالية)</b></div>
            <div class="coords-line"><small>الإحداثيات الدقيقة:</small> <code dir="ltr">${rep.lat.toFixed(6)}, ${rep.lng.toFixed(6)}</code></div>
          </div>
          <div class="radar-popup-actions">
            <a href="${googleMapsUrl}" target="_blank" rel="noopener noreferrer" class="btn-popup-gmaps">
              فتح الموقع على Google Maps ↗
            </a>
            <a href="${streetViewUrl}" target="_blank" rel="noopener noreferrer" class="btn-popup-streetview">
              عرض Street View ↗
            </a>
            <div class="popup-sub-actions">
              <button type="button" class="btn-popup-copy" onclick="window.__madar_copy_coords(${rep.lat}, ${rep.lng})">
                نسخ الإحداثيات
              </button>
              <button type="button" class="btn-popup-focus" onclick="window.__madar_focus_rep(${rep.lat}, ${rep.lng})">
                تكبير الشارع (19)
              </button>
            </div>
          </div>
        </div>
      `;

      marker.bindPopup(popupHtml, { maxWidth: 340, className: 'radar-leaflet-popup' });

      marker.on('click', () => {
        onSelect(rep.id);
        fetchAddress(rep.lat, rep.lng);
      });

      marker.addTo(markersLayer);

      if (isSelected) {
        marker.openPopup();
      }
    });
  }, [activeRepLocations, selectedId, onSelect, selectedAddress, fetchAddress]);

  // Expose global callbacks
  useEffect(() => {
    window.__madar_copy_coords = (lat, lng) => handleCopyCoords(lat, lng);
    window.__madar_focus_rep = (lat, lng) => {
      mapInstanceRef.current?.flyTo([lat, lng], 19, { duration: 1.2 });
    };
    return () => {
      delete window.__madar_copy_coords;
      delete window.__madar_focus_rep;
    };
  }, [handleCopyCoords]);

  // Smooth FlyTo and fetch address on rep selection
  useEffect(() => {
    if (!selectedId || !mapInstanceRef.current) {
      setSelectedAddress(null);
      return;
    }
    const target = activeRepLocations.find((r) => Number(r.id) === Number(selectedId));
    if (target) {
      mapInstanceRef.current.flyTo([target.lat, target.lng], 18, { duration: 1.2 });
      fetchAddress(target.lat, target.lng);
    }
  }, [selectedId, activeRepLocations, fetchAddress]);

  const routeDays = useMemo(() => {
    if (!selectedRoute) return [];
    if (Array.isArray(selectedRoute.days)) return selectedRoute.days;
    return [{
      date: selectedRoute.date,
      polyline: selectedRoute.polyline ?? [],
      segments: selectedRoute.segments ?? [],
      gaps: selectedRoute.gaps ?? [],
      stops: selectedRoute.stops ?? [],
      visitedMachines: selectedRoute.visitedMachines ?? [],
    }];
  }, [selectedRoute]);

  const cleanedPolylinePoints = useMemo(() => (
    routeDays.flatMap((day) => {
      const groups = day.segments?.length ? day.segments.map((segment) => segment.points ?? []) : [day.polyline ?? []];
      return groups.flatMap((points) => smoothPolyline(points, day.stops || []).map((point) => ({
        ...point,
        dayDate: day.date,
      })));
    })
  ), [routeDays]);

  // Render Clean Polyline (No jitter, split by day and long gaps), Start/End, Clickable Points, Stops, and Visited Machines
  useEffect(() => {
    const map = mapInstanceRef.current;
    const routeLayer = routeLayerRef.current;
    const stopsLayer = stopsLayerRef.current;
    const heatmapLayer = heatmapLayerRef.current;
    if (!map || !routeLayer || !stopsLayer || !heatmapLayer) return;

    routeLayer.clearLayers();
    stopsLayer.clearLayers();
    heatmapLayer.clearLayers();

    if (!selectedRoute) return;

    const allCoords = [];
    const allOrderedPoints = [];

    for (const day of routeDays) {
      let sourceSegments = day.segments?.length ? day.segments.map((segment) => segment.points ?? []) : [];
      if (!sourceSegments.length) {
        let current = [];
        for (const point of day.polyline ?? []) {
          const previous = current.at(-1);
          if (previous && Date.parse(point.recordedAt) - Date.parse(previous.recordedAt) > 15 * 60 * 1000) {
            sourceSegments.push(current);
            current = [];
          }
          current.push(point);
        }
        if (current.length) sourceSegments.push(current);
      }

      for (const rawSegment of sourceSegments) {
        const segment = smoothPolyline(rawSegment, day.stops || [])
          .filter((point) => Number.isFinite(point.latitude) && Number.isFinite(point.longitude));
        if (!segment.length) continue;
        allOrderedPoints.push(...segment.map((point) => ({ ...point, dayDate: day.date })));
        const coords = segment.map((p) => [Number(p.latitude), Number(p.longitude)]);
        allCoords.push(...coords);
        if (coords.length > 1) {
          L.polyline(coords, {
            color: '#1e40af',
            weight: 6,
            opacity: 0.35,
            lineCap: 'round',
            lineJoin: 'round',
            smoothFactor: 2.0,
          }).addTo(routeLayer);

          L.polyline(coords, {
            color: '#38bdf8',
            weight: 3.5,
            opacity: 0.95,
            lineCap: 'round',
            lineJoin: 'round',
            smoothFactor: 2.0,
          }).addTo(routeLayer);
        }

        if (coords.length > 1) {
          const endIndex = coords.length - 1;
          const from = coords[endIndex - 1];
          const to = coords[endIndex];
          const angle = Math.atan2((to[1] - from[1]) * Math.cos(to[0] * Math.PI / 180), to[0] - from[0]) * 180 / Math.PI;
          L.marker(to, {
            interactive: false,
            icon: L.divIcon({ className: 'radar-direction-icon', html: `<span style="transform:rotate(${angle - 90}deg)">➤</span>`, iconSize: [20, 20], iconAnchor: [10, 10] }),
            zIndexOffset: 250,
          }).addTo(routeLayer);
        }

        // Clickable GPS points showing timestamp on click
        for (const point of segment) {
          const lat = Number(point.latitude);
          const lng = Number(point.longitude);
          const dot = L.circleMarker([lat, lng], {
            radius: 4,
            color: '#0284c7',
            fillColor: '#38bdf8',
            fillOpacity: 0.9,
            weight: 1.5,
          });
          dot.bindPopup(`
            <div dir="rtl" style="font-size:12px;">
              <strong>نقطة GPS (${day.date || '—'})</strong>
              <div>الوقت: <b>${formatTime(point.recordedAt)}</b></div>
              ${Number.isFinite(point.speedKmh) ? `<div>السرعة: <b>${Number(point.speedKmh).toFixed(1)} كم/س</b></div>` : ''}
            </div>
          `);
          dot.addTo(routeLayer);
        }
      }
    }

    // Start & End markers
    if (allOrderedPoints.length > 0) {
      const startPt = allOrderedPoints[0];
      const endPt = allOrderedPoints[allOrderedPoints.length - 1];
      const startIcon = L.divIcon({
        className: 'custom-route-endpoint-icon',
        html: '<div style="background:#16a34a;color:#fff;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:700;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.35);white-space:nowrap;">البداية</div>',
        iconSize: [52, 24],
        iconAnchor: [26, 12],
      });
      L.marker([Number(startPt.latitude), Number(startPt.longitude)], { icon: startIcon, zIndexOffset: 650 })
        .bindPopup(`<div dir="rtl"><strong>بداية المسار</strong><div>${formatTime(startPt.recordedAt)}</div></div>`)
        .addTo(routeLayer);

      if (allOrderedPoints.length > 1) {
        const endIcon = L.divIcon({
          className: 'custom-route-endpoint-icon',
          html: '<div style="background:#dc2626;color:#fff;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:700;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.35);white-space:nowrap;">النهاية</div>',
          iconSize: [52, 24],
          iconAnchor: [26, 12],
        });
        L.marker([Number(endPt.latitude), Number(endPt.longitude)], { icon: endIcon, zIndexOffset: 650 })
          .bindPopup(`<div dir="rtl"><strong>نهاية المسار</strong><div>${formatTime(endPt.recordedAt)}</div></div>`)
          .addTo(routeLayer);
      }
    }

    if (allCoords.length > 0) {
      map.fitBounds(L.latLngBounds(allCoords), { padding: [40, 40], maxZoom: 16 });
    }

    // 2. Stop Points
    const stops = routeDays.flatMap((day) => day.stops || []);
    stops.forEach((stop) => {
      if (!Number.isFinite(stop.latitude) || !Number.isFinite(stop.longitude)) return;
      const lat = Number(stop.latitude);
      const lng = Number(stop.longitude);
      const duration = Number(stop.durationMinutes) || 0;

      const stopIcon = L.divIcon({
        className: 'custom-stop-div-icon',
        html: createStopMarkerHtml(stop),
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });
      const stopMarker = L.marker([lat, lng], { icon: stopIcon, zIndexOffset: 400 });
      stopMarker.bindTooltip(`توقف لمدة ${duration} دقيقة<br/>من ${formatTime(stop.arrivedAt)} إلى ${formatTime(stop.departedAt)}`, {
        direction: 'top',
        className: 'radar-stop-tooltip',
      });
      stopMarker.addTo(stopsLayer);
    });

    // 3. Visited Machines
    const visitedMachines = showMaintenanceSites ? routeDays
      .flatMap((day) => day.visitedMachines || [])
      .filter((m) => Number.isFinite(m.latitude) && Number.isFinite(m.longitude)) : [];
    visitedMachines.forEach((machine) => {
      const lat = Number(machine.latitude);
      const lng = Number(machine.longitude);
      const machineIcon = L.divIcon({
        className: 'custom-machine-div-icon',
        html: createMachineMarkerHtml(machine),
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });
      const machineMarker = L.marker([lat, lng], { icon: machineIcon, zIndexOffset: 500 });
      machineMarker.bindPopup(`
        <div class="radar-machine-popup" dir="rtl">
          <strong>ماكينة ${machine.machineCode}</strong>
          <div>${machine.machineName || 'ماكينة صراف'}</div>
          <div>المنطقة: <b>${machine.regionName || '—'}</b></div>
          <div>التوقيت: <b>${formatTime(machine.capturedAt)}</b></div>
          <div>حالة الزيارة: <b>${machine.reviewStatus === 'approved' ? 'معتمدة ✓' : 'بانتظار المراجعة'}</b></div>
        </div>
      `);
      machineMarker.addTo(stopsLayer);
    });
  }, [routeDays, selectedRoute, showMaintenanceSites]);

  const replayPoints = useMemo(() => cleanedPolylinePoints, [cleanedPolylinePoints]);

  // Reset replay when selected route changes
  useEffect(() => {
    setReplayIndex(0);
    setIsPlaying(false);
    if (replayLayerRef.current) replayLayerRef.current.clearLayers();
  }, [selectedRoute]);

  // Replay animation loop
  useEffect(() => {
    if (!isPlaying || replayPoints.length <= 1) return;
    const interval = Math.max(30, Math.floor(350 / replaySpeed));
    const timer = setInterval(() => {
      setReplayIndex((prev) => {
        if (prev >= replayPoints.length - 1) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, interval);
    return () => clearInterval(timer);
  }, [isPlaying, replaySpeed, replayPoints.length]);

  // Render Replay Runner on map
  useEffect(() => {
    const replayLayer = replayLayerRef.current;
    if (!replayLayer) return;
    replayLayer.clearLayers();
    if (!selectedRoute || !replayPoints.length) return;

    const currentPoint = replayPoints[Math.min(replayIndex, replayPoints.length - 1)];
    if (!currentPoint || !Number.isFinite(currentPoint.latitude) || !Number.isFinite(currentPoint.longitude)) return;

    const runnerIcon = L.divIcon({
      className: 'custom-replay-runner-icon',
      html: `
        <div class="radar-replay-runner">
          <div class="runner-dot" aria-label="المندوب">م</div>
          <div class="runner-tag">${formatTime(currentPoint.recordedAt)} · ${Math.round(currentPoint.speed || 0)} كم/س</div>
        </div>
      `,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
    });

    const marker = L.marker([currentPoint.latitude, currentPoint.longitude], {
      icon: runnerIcon,
      zIndexOffset: 3000,
    });
    marker.addTo(replayLayer);
  }, [selectedRoute, replayPoints, replayIndex]);

  const toggleFullscreen = () => {
    if (!mapContainerRef.current) return;
    const elem = mapContainerRef.current.parentElement;
    if (!document.fullscreenElement) {
      elem?.requestFullscreen?.().then(() => setIsFullscreen(true)).catch(() => {});
    } else {
      document.exitFullscreen?.().then(() => setIsFullscreen(false)).catch(() => {});
    }
  };

  const selectedRepObj = activeRepLocations.find((r) => Number(r.id) === Number(selectedId));

  useEffect(() => {
    if (!focusEvent || !Number.isFinite(Number(focusEvent.latitude)) || !Number.isFinite(Number(focusEvent.longitude))) return;
    mapInstanceRef.current?.flyTo([Number(focusEvent.latitude), Number(focusEvent.longitude)], 17, { duration: 0.7 });
  }, [focusEvent]);

  return (
    <div className={`radar-interactive-map-wrapper ${isFullscreen ? 'is-fullscreen' : ''}`}>
      {/* Top Floating Controls Bar */}
      <div className="radar-map-floating-bar" dir="rtl">
        <div className={`radar-tile-status ${tileStatus}`} role="status" aria-live="polite">
          {tileStatus === 'loading' ? 'جارٍ تحميل خريطة الشوارع…'
            : tileStatus === 'streets' ? 'خريطة الشوارع · OpenStreetMap'
              : tileStatus === 'fallback' ? 'تعذرت الشوارع؛ خريطة MADAR المحلية نشطة'
                : tileStatus === 'partial' ? 'بعض مربعات MADAR المحلية لم تُحمّل'
                  : mapSettings?.available === false
                    ? 'تعذر تحميل الشوارع وخريطة MADAR المحلية غير متاحة'
                    : 'تعذر تحميل خرائط الشوارع ومربعات MADAR'}
        </div>

        {/* Action Tools */}
        <div className="radar-map-actions-group">
          <button
            type="button"
            className="radar-map-tool-btn"
            onClick={fitAllReps}
            title="إظهار كل المناديب وتوسيط الخريطة"
          >
            إظهار كل المناديب
          </button>
          <button
            type="button"
            className="radar-map-tool-btn"
            onClick={toggleFullscreen}
            title={isFullscreen ? 'إلغاء ملء الشاشة' : 'ملء الشاشة'}
          >
            {isFullscreen ? 'تصغير' : 'ملء الشاشة'}
          </button>
        </div>
      </div>

      {/* Prominent Address Banner (Answers 'هو واقف فين بظبط') */}
      {selectedRepObj && (
        <div className="radar-map-address-banner" dir="rtl">
          <div className="address-banner-content">
            <span className="address-pin-icon" aria-hidden="true" />
            <div className="address-text-block">
              <strong>{selectedRepObj.fullName} واقف في:</strong>
              <span className="street-highlight">
                {addressLoading ? 'جارٍ تحديد الشارع بدقة من القمر الصناعي...' : (selectedAddress?.display || 'موقع محدد بالإحداثيات')}
              </span>
              <code dir="ltr" className="coords-tag">
                {selectedRepObj.lat.toFixed(6)}, {selectedRepObj.lng.toFixed(6)}
              </code>
            </div>
          </div>
          <div className="address-banner-actions">
            <a
              href={`https://www.google.com/maps?q=${selectedRepObj.lat.toFixed(6)},${selectedRepObj.lng.toFixed(6)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-banner-gmaps"
              title="عرض الموقع على Google Maps"
            >
              فتح Google Maps ↗
            </a>
            <a
              href={`https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${selectedRepObj.lat.toFixed(6)},${selectedRepObj.lng.toFixed(6)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-banner-streetview"
              title="فتح رؤية الشارع البانورامية ثلاثية الأبعاد (Google Street View)"
            >
              عرض Street View ↗
            </a>
            <button
              type="button"
              className="btn-banner-copy"
              onClick={() => handleCopyCoords(selectedRepObj.lat, selectedRepObj.lng)}
              title="نسخ الإحداثيات للحافظة"
            >
              نسخ الإحداثيات
            </button>
            <button
              type="button"
              className="btn-banner-zoom"
              onClick={() => mapInstanceRef.current?.flyTo([selectedRepObj.lat, selectedRepObj.lng], 19, { duration: 1.0 })}
              title="تكبير لأقصى دقة شارع ومبنى"
            >
              أقصى تكبير (19)
            </button>
          </div>
        </div>
      )}

      {/* Copy Feedback Toast */}
      {copyFeedback && (
        <div className="radar-map-copy-toast" role="status">
          ✓ {copyFeedback}
        </div>
      )}

      {/* Route Timeline Replay Control Bar */}
      {selectedRoute && replayPoints.length > 1 && (
        <div className="radar-replay-bar" dir="rtl">
          <button
            type="button"
            className="btn-replay-play"
            onClick={() => setIsPlaying(!isPlaying)}
            title={isPlaying ? 'إيقاف مؤقت' : 'تشغيل مسار اليوم'}
          >
            {isPlaying ? 'إيقاف مؤقت' : 'تشغيل اليوم'}
          </button>
          <input
            type="range"
            min={0}
            max={replayPoints.length - 1}
            value={replayIndex}
            onChange={(e) => setReplayIndex(Number(e.target.value))}
            className="replay-slider"
            aria-label="شريط تتبع اليوم"
          />
          <div className="replay-stats">
            <span className="replay-time">
              الوقت · {formatTime(replayPoints[Math.min(replayIndex, replayPoints.length - 1)]?.recordedAt)}
            </span>
            <span className="replay-speed">
              السرعة · {formatSpeed(replayPoints[Math.min(replayIndex, replayPoints.length - 1)]?.speedKmh)}
            </span>
            <span className="replay-progress">
              {Math.round(((replayIndex + 1) / replayPoints.length) * 100)}%
            </span>
          </div>
          <button
            type="button"
            className="btn-replay-speed"
            onClick={() => setReplaySpeed((s) => (s === 1 ? 2 : s === 2 ? 5 : 1))}
            title="مضاعف سرعة العرض"
          >
            {replaySpeed}x
          </button>
        </div>
      )}

      {/* Leaflet Map Div */}
      <div ref={mapContainerRef} className="radar-leaflet-container" />
    </div>
  );
}
