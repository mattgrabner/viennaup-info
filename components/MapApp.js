"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { toDateLabel, toTimeRange } from "@/lib/date";
import styles from "./MapApp.module.css";
import ConnectAgentModal from "./ConnectAgentModal";

const VIENNA_CENTER = { lat: 48.2082, lng: 16.3738 };
const MAX_USER_LOCATION_DISTANCE_M = 100000;
const FAVORITES_STORAGE_KEY = "viennaup:favorites";
const TIME_FILTER_OPTIONS = [
  { value: "all", label: "All" },
  { value: "today", label: "Today" },
  { value: "now", label: "Now" },
  { value: "upcoming", label: "Upcoming" }
];

/** Native ES `Map` (avoid name clash with `google.maps.Map` in some bundles). */
const NativeMap = globalThis.Map;

/**
 * Load `viennamapstyle.json` over HTTP so rules are plain JSON (not bundler proxies), then deep-clone for the Maps API.
 */
async function fetchMapStyleRules() {
  const res = await fetch("/api/map-style");
  if (!res.ok) throw new Error(`Map style fetch failed: ${res.status}`);
  const data = await res.json();
  const arr = Array.isArray(data) ? data : [];
  return JSON.parse(JSON.stringify(arr));
}

/**
 * Basemap styling: either cloud Map Styles (`mapId` from env, no `styles` option — see Google docs) or
 * legacy JSON from `/api/map-style` as `styles`. Do not pass both; that conflicts with vector Map + styling.
 */

/**
 * Load the modern async Google Maps bootstrap. Exposes `google.maps.importLibrary`, which callers
 * must use to pull in specific libraries (e.g. `maps`, `marker`).
 *
 * With `loading=async`, the plain `script.onload` event fires BEFORE `google.maps.importLibrary`
 * is attached, so we use the `callback` query parameter (the documented async-ready signal) and
 * cache the promise on `window` to survive React Strict Mode's double-invoked effects in dev.
 */
function loadGoogleMaps(key) {
  if (!key) throw new Error("Missing Google Maps API key");

  if (window.google?.maps?.importLibrary) {
    return Promise.resolve(window.google);
  }

  if (window.__viennaUpGmapsPromise) {
    return window.__viennaUpGmapsPromise;
  }

  window.__viennaUpGmapsPromise = new Promise((resolve, reject) => {
    window.__viennaUpGmapsReady = () => {
      resolve(window.google);
    };

    const existing = document.querySelector('script[data-gmaps-loader="1"]');
    if (existing) {
      existing.addEventListener(
        "error",
        () => reject(new Error("Failed to load Google Maps script")),
        { once: true }
      );
      return;
    }

    const script = document.createElement("script");
    script.dataset.gmapsLoader = "1";
    const params = new URLSearchParams({
      key,
      v: "weekly",
      loading: "async",
      libraries: "maps,marker",
      callback: "__viennaUpGmapsReady"
    });
    script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
    script.async = true;
    script.defer = true;
    script.onerror = () => reject(new Error("Failed to load Google Maps script"));
    document.head.appendChild(script);
  });

  return window.__viennaUpGmapsPromise;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function stripHtml(text) {
  return (text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function getSearchableText(event) {
  if (event.searchableText) return event.searchableText;

  return [
    event.title,
    event.location,
    event.companyName,
    event.website,
    event.ticketUrl,
    stripHtml(event.descriptionFull),
    ...(event.type || []),
    ...(event.format || []),
    ...(event.tracks || []),
    ...(event.targetGroups || []),
    ...(event.admission || []),
    ...(event.registrationType || []),
    ...(event.accessibility || [])
  ]
    .filter(Boolean)
    .join(" ");
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function termMatches(haystack, term) {
  if (term.length <= 3) {
    const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}(?=$|[^a-z0-9])`, "i");
    return re.test(haystack);
  }
  return haystack.includes(term);
}

function searchMatches(event, query) {
  const terms = String(query || "")
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);

  if (terms.length === 0) return true;

  const haystack = getSearchableText(event).toLowerCase();
  return terms.every((term) => termMatches(haystack, term));
}

function getGoogleMapsUrl(event) {
  const hasGeo = Number.isFinite(event?.geo?.lat) && Number.isFinite(event?.geo?.lng);
  const query = hasGeo
    ? `${event.geo.lat},${event.geo.lng} (${event.location || event.title || "Event location"})`
    : event?.location || event?.title;

  if (!query) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

function getRouteUrl(event, userLocation) {
  const hasGeo = Number.isFinite(event?.geo?.lat) && Number.isFinite(event?.geo?.lng);
  const destination = hasGeo
    ? `${event.geo.lat},${event.geo.lng}`
    : event?.location || event?.title || "";

  if (!destination) return null;

  const params = new URLSearchParams({
    api: "1",
    destination,
    travelmode: "walking"
  });

  if (userLocation) {
    params.set("origin", `${userLocation.lat},${userLocation.lng}`);
  }

  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

function geoGroupKey(event) {
  return `${event.geo.lat.toFixed(5)}::${event.geo.lng.toFixed(5)}`;
}

const EARTH_RADIUS_M = 6371000;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/** Haversine great-circle distance in meters between two {lat, lng} points. */
function haversineMeters(a, b) {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function formatDistance(meters) {
  if (!Number.isFinite(meters)) return "";
  if (meters < 950) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(meters < 9500 ? 1 : 0)} km`;
}

function toLocalDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseEventDateTime(date, time, fallbackTime) {
  const rawTime = time || fallbackTime;
  if (!date || !rawTime) return null;
  const normalizedTime = rawTime.length === 5 ? `${rawTime}:00` : rawTime;
  const parsed = new Date(`${date}T${normalizedTime}`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function eventMatchesTimeFilter(event, timeFilter, now = new Date()) {
  if (timeFilter === "all") return true;
  if (timeFilter === "today") return event.date === toLocalDateKey(now);

  const start = parseEventDateTime(event.date, event.starttime, "00:00:00");
  const end = parseEventDateTime(event.date, event.endtime, "23:59:59") || start;

  if (!start || !end) return false;
  if (timeFilter === "now") return start <= now && now <= end;
  if (timeFilter === "upcoming") return end >= now;
  return true;
}

/** Brand yellow → cyan interpolation for marker density. `t` is clamped to [0, 1]. */
const MARKER_COLOR_LOW = { r: 0xe8, g: 0xd8, b: 0x40 };
const MARKER_COLOR_HIGH = { r: 0x40, g: 0xd8, b: 0xe8 };

function mixMarkerColor(t) {
  const k = Math.max(0, Math.min(1, t));
  const r = Math.round(MARKER_COLOR_LOW.r + (MARKER_COLOR_HIGH.r - MARKER_COLOR_LOW.r) * k);
  const g = Math.round(MARKER_COLOR_LOW.g + (MARKER_COLOR_HIGH.g - MARKER_COLOR_LOW.g) * k);
  const b = Math.round(MARKER_COLOR_LOW.b + (MARKER_COLOR_HIGH.b - MARKER_COLOR_LOW.b) * k);
  return { r, g, b };
}

function rgbString({ r, g, b }, a = 1) {
  return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** Same venue often appears with different spelling in source data; pick a stable label. */
function pickMostCommonString(values) {
  const counts = new NativeMap();
  for (const raw of values) {
    const value = (raw || "").trim();
    if (!value) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [value, c] of counts) {
    if (c > bestCount || (c === bestCount && value.length > best.length)) {
      best = value;
      bestCount = c;
    }
  }
  return best;
}

function pickRepresentativeLocation(events) {
  return pickMostCommonString(events.map((e) => e.location)) || events[0]?.location || "";
}

function pickRepresentativeAddress(events) {
  return pickMostCommonString(events.map((e) => e.geo?.formattedAddress));
}

export default function MapApp({ initialEvents }) {
  const events = initialEvents;
  const [selectedDate, setSelectedDate] = useState("all");
  const [selectedTimeFilter, setSelectedTimeFilter] = useState("all");
  const [selectedType, setSelectedType] = useState("all");
  const [selectedFormat, setSelectedFormat] = useState("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [favoriteEventIds, setFavoriteEventIds] = useState(() => new Set());
  const [currentTime, setCurrentTime] = useState(() => new Date());
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [selectedEventUid, setSelectedEventUid] = useState(null);
  const [searchText, setSearchText] = useState("");
  const [connectOpen, setConnectOpen] = useState(false);
  const [userLocation, setUserLocation] = useState(null);
  const [locationStatus, setLocationStatus] = useState("idle");
  const [locationMessage, setLocationMessage] = useState("");
  const [mapState, setMapState] = useState({ map: null, markers: [], initialized: false });
  const markersRef = useRef([]);
  const userMarkerRef = useRef(null);
  const eventRefs = useRef(new NativeMap());

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
      const ids = raw ? JSON.parse(raw) : [];
      if (Array.isArray(ids)) {
        setFavoriteEventIds(new Set(ids.map(String)));
      }
    } catch {
      setFavoriteEventIds(new Set());
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setCurrentTime(new Date());
    }, 60000);

    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const filters = useMemo(() => {
    const dates = unique(events.map((event) => event.date));
    const types = unique(events.flatMap((event) => event.type || []));
    const formats = unique(events.flatMap((event) => event.format || []));
    return { dates, types, formats };
  }, [events]);

  const filteredEvents = useMemo(() => {
    const query = searchText.trim();

    const matches = events.filter((event) => {
      if (!event.geo) return false;
      if (selectedDate !== "all" && event.date !== selectedDate) return false;
      if (!eventMatchesTimeFilter(event, selectedTimeFilter, currentTime)) return false;
      if (selectedType !== "all" && !(event.type || []).includes(selectedType)) return false;
      if (selectedFormat !== "all" && !(event.format || []).includes(selectedFormat)) return false;
      if (favoritesOnly && !favoriteEventIds.has(String(event.uid))) return false;

      return searchMatches(event, query);
    });

    return matches.slice().sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return (a.starttime || "").localeCompare(b.starttime || "");
    });
  }, [
    events,
    currentTime,
    favoriteEventIds,
    favoritesOnly,
    searchText,
    selectedDate,
    selectedFormat,
    selectedTimeFilter,
    selectedType
  ]);

  const groupedByLocation = useMemo(() => {
    const grouped = new NativeMap();
    for (const event of filteredEvents) {
      const key = geoGroupKey(event);
      if (!grouped.has(key)) {
        grouped.set(key, {
          key,
          geo: event.geo,
          events: []
        });
      }
      grouped.get(key).events.push(event);
    }
    return [...grouped.values()].map((group) => ({
      ...group,
      location: pickRepresentativeLocation(group.events),
      address: pickRepresentativeAddress(group.events)
    }));
  }, [filteredEvents]);

  const selectedGroup = useMemo(() => {
    if (!selectedLocation) return null;
    return groupedByLocation.find((group) => group.key === selectedLocation) || null;
  }, [selectedLocation, groupedByLocation]);

  const orderedEvents = useMemo(() => {
    if (selectedGroup) {
      const atLocation = [];
      const elsewhere = [];
      for (const event of filteredEvents) {
        if (geoGroupKey(event) === selectedGroup.key) {
          atLocation.push({ event, distance: 0, atLocation: true });
        } else {
          elsewhere.push({
            event,
            distance: haversineMeters(selectedGroup.geo, event.geo),
            atLocation: false
          });
        }
      }

      elsewhere.sort((a, b) => {
        if (a.distance !== b.distance) return a.distance - b.distance;
        if (a.event.date !== b.event.date) return a.event.date.localeCompare(b.event.date);
        return (a.event.starttime || "").localeCompare(b.event.starttime || "");
      });

      return [...atLocation, ...elsewhere];
    }

    if (userLocation) {
      return filteredEvents
        .map((event) => ({
          event,
          distance: haversineMeters(userLocation, event.geo),
          atLocation: false
        }))
        .sort((a, b) => {
          if (a.distance !== b.distance) return a.distance - b.distance;
          if (a.event.date !== b.event.date) return a.event.date.localeCompare(b.event.date);
          return (a.event.starttime || "").localeCompare(b.event.starttime || "");
        });
    }

    return filteredEvents.map((event) => ({ event, distance: null, atLocation: false }));
  }, [filteredEvents, selectedGroup, userLocation]);

  const atLocationCount = useMemo(
    () => orderedEvents.filter((entry) => entry.atLocation).length,
    [orderedEvents]
  );

  const selectedEvent = useMemo(() => {
    if (!selectedEventUid) return null;
    return filteredEvents.find((event) => event.uid === selectedEventUid) || null;
  }, [filteredEvents, selectedEventUid]);

  const dateLockedByTimeFilter = selectedTimeFilter === "today" || selectedTimeFilter === "now";

  function changeTimeFilter(nextTimeFilter) {
    setSelectedTimeFilter(nextTimeFilter);
    if (nextTimeFilter === "today" || nextTimeFilter === "now") {
      setSelectedDate("all");
    }
  }

  function requestUserLocation() {
    if (!navigator.geolocation) {
      setLocationStatus("unsupported");
      setLocationMessage("Location is not supported by this browser.");
      return;
    }

    setLocationStatus("loading");
    setLocationMessage("Requesting your device location...");

    navigator.geolocation.getCurrentPosition(
      (position) => {
        const nextLocation = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy
        };
        const distanceFromVienna = haversineMeters(VIENNA_CENTER, nextLocation);
        if (distanceFromVienna > MAX_USER_LOCATION_DISTANCE_M) {
          setUserLocation(null);
          setLocationStatus("outside");
          setLocationMessage(
            `You're about ${formatDistance(distanceFromVienna)} from Vienna, so your location is not shown on this ViennaUP map.`
          );
          return;
        }

        setUserLocation(nextLocation);
        setSelectedLocation(null);
        setSelectedEventUid(null);
        setLocationStatus("granted");
        setLocationMessage(
          `Using your location${Number.isFinite(nextLocation.accuracy) ? ` (about ${formatDistance(nextLocation.accuracy)} accuracy)` : ""}.`
        );
        mapState.map?.panTo({ lat: nextLocation.lat, lng: nextLocation.lng });
      },
      (error) => {
        setLocationStatus("error");
        setLocationMessage(error?.message || "Could not get your location.");
      },
      {
        enableHighAccuracy: true,
        timeout: 10000,
        maximumAge: 60000
      }
    );
  }

  function toggleFavorite(eventUid) {
    setFavoriteEventIds((current) => {
      const next = new Set(current);
      const key = String(eventUid);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }

      try {
        window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Favorites still work for the current session if storage is unavailable.
      }

      return next;
    });
  }

  useEffect(() => {
    let mounted = true;

    async function initMap() {
      if (mapState.initialized) return;

      const keyResponse = await fetch("/api/maps-key");
      const { key, mapId } = await keyResponse.json();
      const useCloudStyle = Boolean(mapId && String(mapId).trim());
      const styleRules = useCloudStyle ? null : await fetchMapStyleRules();
      await loadGoogleMaps(key);

      const el = document.getElementById("viennaup-map");
      if (!el) return;

      const { Map: MapCtor } = await window.google.maps.importLibrary("maps");
      // Preload the marker library too so the later effect can instantiate AdvancedMarkerElement without a race.
      await window.google.maps.importLibrary("marker");

      const mapOptions = {
        center: VIENNA_CENTER,
        zoom: 12,
        disableDefaultUI: true,
        zoomControl: true,
        streetViewControl: false,
        mapTypeControl: false,
        fullscreenControl: false
      };
      if (useCloudStyle) {
        mapOptions.mapId = String(mapId).trim();
      } else {
        // AdvancedMarkerElement requires a mapId; DEMO_MAP_ID keeps local dev working without a real one.
        mapOptions.mapId = "DEMO_MAP_ID";
        mapOptions.styles = styleRules;
      }

      const map = new MapCtor(el, mapOptions);

      if (mounted) {
        setMapState({ map, markers: [], initialized: true });
      }
    }

    initMap().catch(console.error);

    return () => {
      mounted = false;
    };
  }, [mapState.initialized]);

  useEffect(() => {
    if (!mapState.map || !window.google?.maps?.importLibrary) return;
    let cancelled = false;

    async function renderMarkers() {
      const { AdvancedMarkerElement } = await window.google.maps.importLibrary("marker");
      if (cancelled) return;

      markersRef.current.forEach((marker) => {
        marker.map = null;
      });
      markersRef.current = [];
      if (userMarkerRef.current) {
        userMarkerRef.current.map = null;
        userMarkerRef.current = null;
      }

      const maxEventsAtLocation = groupedByLocation.reduce(
        (acc, group) => Math.max(acc, group.events.length),
        1
      );
      // Log-scale the ramp so a handful of mega-venues don't flatten everything else to yellow.
      const denom = Math.log2(maxEventsAtLocation + 1) || 1;

      const markers = groupedByLocation.map((group) => {
        const count = group.events.length;
        const t = maxEventsAtLocation > 1 ? Math.log2(count + 1) / denom : 0;
        const color = mixMarkerColor(t);
        const size = Math.round(44 + t * 36); // 44px (few) → 80px (many)
        const fontSize = Math.max(0.95, 0.95 + t * 0.45); // rem

        const circle = document.createElement("div");
        circle.className = styles.mapMarker;
        circle.textContent = String(count);
        circle.style.width = `${size}px`;
        circle.style.height = `${size}px`;
        circle.style.minWidth = `${size}px`;
        circle.style.fontSize = `${fontSize}rem`;
        circle.style.background = rgbString(color);
        circle.style.boxShadow = [
          "0 0 0 2px rgba(12, 12, 30, 0.9)",
          `0 2px 14px ${rgbString(color, 0.55)}`,
          "0 8px 20px rgba(0, 0, 0, 0.55)"
        ].join(", ");

        const marker = new AdvancedMarkerElement({
          position: group.geo,
          map: mapState.map,
          title: `${group.location} (${group.events.length})`,
          content: circle,
          gmpClickable: true
        });

        marker.addListener("click", () => {
          setSelectedLocation(group.key);
          setSelectedEventUid(group.events[0]?.uid ?? null);
        });

        return marker;
      });

      markersRef.current = markers;

      if (userLocation) {
        const userLatLng = { lat: userLocation.lat, lng: userLocation.lng };
        const dot = document.createElement("div");
        dot.className = styles.userLocationMarker;
        dot.title = "Your current location";

        userMarkerRef.current = new AdvancedMarkerElement({
          position: userLatLng,
          map: mapState.map,
          title: "Your current location",
          content: dot
        });
      }

      if (markers.length > 0 || userLocation) {
        const bounds = new window.google.maps.LatLngBounds();
        groupedByLocation.forEach((group) => bounds.extend(group.geo));
        if (userLocation) bounds.extend({ lat: userLocation.lat, lng: userLocation.lng });

        const mapDiv = mapState.map.getDiv();
        const runFit = () => {
          mapState.map.fitBounds(bounds, 70);
        };

        if (mapDiv && mapDiv.offsetWidth > 0 && mapDiv.offsetHeight > 0) {
          runFit();
        } else {
          window.google.maps.event.addListenerOnce(mapState.map, "idle", runFit);
        }
      }

      setMapState((prev) => ({ ...prev, markers }));

    }

    renderMarkers().catch(console.error);

    return () => {
      cancelled = true;
      markersRef.current.forEach((marker) => {
        marker.map = null;
      });
      markersRef.current = [];
      if (userMarkerRef.current) {
        userMarkerRef.current.map = null;
        userMarkerRef.current = null;
      }
    };
  }, [groupedByLocation, mapState.map, userLocation]);

  useEffect(() => {
    if (selectedLocation && !groupedByLocation.find((group) => group.key === selectedLocation)) {
      setSelectedLocation(null);
    }
    if (selectedEventUid && !filteredEvents.find((event) => event.uid === selectedEventUid)) {
      setSelectedEventUid(null);
    }
  }, [filteredEvents, groupedByLocation, selectedEventUid, selectedLocation]);

  useEffect(() => {
    if (!selectedEvent) return;
    const node = eventRefs.current.get(selectedEvent.uid);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [selectedEvent]);

  return (
    <main className={styles.page}>
      <aside className={styles.sidebar}>
        <section className={styles.sidebarTop}>
          <div className={styles.brandWrap}>
            <div className={styles.logo}>V↑</div>
            <div className={styles.brandText}>
              <h1>ViennaUP 2027</h1>
              <p>Unofficial festival map · 10–14 May · WarmUP 7–9 May</p>
            </div>
            <button
              type="button"
              className={styles.connectBtn}
              onClick={() => setConnectOpen(true)}
              title="Connect an AI assistant to the ViennaUP events MCP server"
            >
              <span aria-hidden="true" className={styles.connectBtnIcon}>
                ⚡
              </span>
              Connect your Agent
            </button>
          </div>

          <div className={styles.editionNotice}>
            {events.some((event) => event.listingStatus === "preliminary") ? (
              <p>Early listings from the organizer’s feed are provisional. Ticket links have not been published. The full programme is expected in February 2027.</p>
            ) : events.length === 0 && (
              <p>The full programme is expected in February 2027. No individual listings are published on this map yet.</p>
            )}
            <a href="https://viennaup.com/">Official festival information</a>
            <a href="/archive/2026">2026 archive</a>
          </div>
          {events.length > 0 && <>
          <div className={styles.filters}>
            <div className={styles.timeFilter} role="group" aria-label="Time filter">
              <span>When</span>
              <div className={styles.timeFilterOptions}>
                {TIME_FILTER_OPTIONS.map((option) => (
                  <button
                    type="button"
                    key={option.value}
                    className={[
                      styles.timeFilterButton,
                      selectedTimeFilter === option.value ? styles.timeFilterButtonActive : ""
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    aria-pressed={selectedTimeFilter === option.value}
                    onClick={() => changeTimeFilter(option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <label>
              Day
              <select
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                disabled={dateLockedByTimeFilter}
              >
                <option value="all">All days</option>
                {filters.dates.map((date) => (
                  <option value={date} key={date}>
                    {toDateLabel(date)} ({date})
                  </option>
                ))}
              </select>
              {dateLockedByTimeFilter ? (
                <span className={styles.filterHint}>
                  {selectedTimeFilter === "now" ? "Now always means today." : "Today sets the day automatically."}
                </span>
              ) : null}
            </label>

            <label>
              Event type
              <select value={selectedType} onChange={(e) => setSelectedType(e.target.value)}>
                <option value="all">All types</option>
                {filters.types.map((type) => (
                  <option value={type} key={type}>
                    {type}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Format
              <select value={selectedFormat} onChange={(e) => setSelectedFormat(e.target.value)}>
                <option value="all">All formats</option>
                {filters.formats.map((format) => (
                  <option value={format} key={format}>
                    {format}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Search
              <input
                type="text"
                placeholder="Title, host, keyword..."
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </label>

            <label className={styles.checkboxControl}>
              <input
                type="checkbox"
                checked={favoritesOnly}
                onChange={(e) => setFavoritesOnly(e.target.checked)}
              />
              Favorites only
            </label>

            <div className={styles.locationControls}>
              <button
                type="button"
                onClick={requestUserLocation}
                disabled={locationStatus === "loading"}
              >
                {locationStatus === "granted" ? "Update my location" : "Use my location"}
              </button>
              {locationMessage ? (
                <span
                  className={
                    locationStatus === "error" || locationStatus === "unsupported"
                      ? styles.locationError
                      : styles.locationHint
                  }
                >
                  {locationMessage}
                </span>
              ) : null}
            </div>
          </div>

          <div className={styles.resultMeta}>
            <strong>{filteredEvents.length}</strong> filtered events across <strong>{groupedByLocation.length}</strong> locations
          </div>
          </>}

          {selectedGroup ? (
            (() => {
              const mapsQuery = selectedGroup.address
                ? selectedGroup.address
                : `${selectedGroup.geo.lat},${selectedGroup.geo.lng} (${selectedGroup.location || "Selected location"})`;
              const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapsQuery)}`;
              return (
                <div className={styles.selectedLocationBar}>
                  <div className={styles.selectedLocationInfo}>
                    <span className={styles.selectedLocationLabel}>Selected location</span>
                    <strong>{selectedGroup.location || "Unnamed venue"}</strong>
                    {selectedGroup.address ? (
                      <span className={styles.selectedLocationAddress}>{selectedGroup.address}</span>
                    ) : null}
                    <span className={styles.selectedLocationCount}>
                      {atLocationCount} event{atLocationCount === 1 ? "" : "s"} here ·{" "}
                      <a
                        href={mapsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className={styles.selectedLocationMapLink}
                      >
                        Open in Google Maps
                      </a>
                    </span>
                  </div>
                  <button
                    type="button"
                    className={styles.clearSelection}
                    onClick={() => {
                      setSelectedLocation(null);
                      setSelectedEventUid(null);
                    }}
                  >
                    Clear
                  </button>
                </div>
              );
            })()
          ) : null}
        </section>

        <section className={styles.sidebarList}>
          <div className={styles.listSection}>
            {orderedEvents.length === 0 ? (
              events.length > 0 && <p className={styles.hint}>No events match the current filters.</p>
            ) : (
              <>
                {userLocation && !selectedGroup ? (
                  <div className={styles.nearbyListHeader}>
                    <strong>Events nearby</strong>
                    <span>Sorted by distance from your device location.</span>
                  </div>
                ) : null}
                <ul className={styles.eventList}>
                  {orderedEvents.map((entry, index) => {
                    const { event, distance, atLocation } = entry;
                    const googleMapsUrl = getGoogleMapsUrl(event);
                    const routeUrl = getRouteUrl(event, userLocation);
                    const isFavorite = favoriteEventIds.has(String(event.uid));
                    const isSelected = event.uid === selectedEventUid;
                    const isInSelectedLocation =
                      selectedLocation && geoGroupKey(event) === selectedLocation;
                    const itemClass = [
                      styles.eventItem,
                      isSelected ? styles.eventItemActive : "",
                      !isSelected && isInSelectedLocation ? styles.eventItemLocationActive : ""
                    ]
                      .filter(Boolean)
                      .join(" ");

                    const showNearbyDivider =
                      selectedGroup && !atLocation && index === atLocationCount;

                    return (
                      <Fragment key={event.uid}>
                        {showNearbyDivider ? (
                          <li className={styles.nearbyDivider} aria-hidden="true">
                            Nearby events
                          </li>
                        ) : null}
                        <li
                          ref={(node) => {
                            if (node) eventRefs.current.set(event.uid, node);
                            else eventRefs.current.delete(event.uid);
                          }}
                          className={itemClass}
                          onClick={() => {
                            setSelectedLocation(geoGroupKey(event));
                            setSelectedEventUid(event.uid);
                          }}
                        >
                          <div className={styles.eventHeader}>
                            <h3>{event.title}</h3>
                            <button
                              type="button"
                              className={[
                                styles.favoriteButton,
                                isFavorite ? styles.favoriteButtonActive : ""
                              ]
                                .filter(Boolean)
                                .join(" ")}
                              aria-pressed={isFavorite}
                              aria-label={
                                isFavorite
                                  ? `Remove ${event.title} from favorites`
                                  : `Save ${event.title} to favorites`
                              }
                              title={isFavorite ? "Remove from favorites" : "Save event"}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFavorite(event.uid);
                              }}
                            >
                              {isFavorite ? "Saved" : "Save"}
                            </button>
                          </div>
                          <p>
                            {toDateLabel(event.date)} | {toTimeRange(event.starttime, event.endtime)}
                          </p>
                          <p>
                            {event.location}
                            {Number.isFinite(distance) && !atLocation ? (
                              <span className={styles.distanceBadge}>{formatDistance(distance)}</span>
                            ) : null}
                          </p>
                          <p>{event.companyName}</p>
                          <div className={styles.links}>
                            {event.website ? (
                              <a href={event.website} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                                Event page
                              </a>
                            ) : null}
                            {event.ticketUrl ? (
                              <a href={event.ticketUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                                Tickets
                              </a>
                            ) : null}
                            {googleMapsUrl ? (
                              <a href={googleMapsUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                                Google Maps
                              </a>
                            ) : null}
                            {routeUrl ? (
                              <a href={routeUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                                Route to
                              </a>
                            ) : null}
                          </div>
                        </li>
                      </Fragment>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        </section>
      </aside>

      <section className={styles.mapSection}>
        <div id="viennaup-map" className={styles.map} />
      </section>

      <ConnectAgentModal open={connectOpen} onClose={() => setConnectOpen(false)} />

      <footer className={styles.footer}>
        <p>
          Created with 💛 in Vienna by Matthias Grabner
          <br />
          Matthias Grabner e.U -{" "}
          <a href="mailto:office@grabner.tech">office@grabner.tech</a>
        </p>
      </footer>
    </main>
  );
}
