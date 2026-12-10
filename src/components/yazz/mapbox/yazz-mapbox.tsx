"use client";

import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { cn } from "@/lib/utils";
import type { Vehicle, VehicleStatus } from "@/lib/yazz/mock-data";
import { isMoving } from "@/lib/yazz/motion";
import { distanceM, ease, glideDurationMs, lerpHeading, lerpLngLat, shouldGlide, type LngLat } from "@/lib/yazz/glide";
import { arrowSvg, arrowTransform, screenAngle } from "@/lib/yazz/heading";

// Glissement en cours d'un marqueur (voir lib/yazz/glide.ts)
type Glide = { from: LngLat; to: LngLat; fromHeading: number; toHeading: number; heading: number; start: number; dur: number };

type YazzMapboxProps = {
  vehicles: Vehicle[];
  selectedId?: string;
  onSelect?: (id: string) => void;
};

const statusConfig: Record<VehicleStatus, { color: string; label: string }> = {
  // Flutter yazz user : TOUS les markers sont bleu primary (#2B44EE)
  // Sauf engine_cut_state=true → rouge (#F44336)
  // L'opacité distingue online (1.0) vs offline (0.3)
  moving: { color: "#2B44EE", label: "En mouvement" },
  idle: { color: "#2B44EE", label: "À l'arrêt" },
  offline: { color: "#2B44EE", label: "Hors-ligne" },
  // Connecté, mais pas de position GPS récente alors qu'il roulait
  weak_gps: { color: "#2B44EE", label: "Signal GPS faible" },
  alert: { color: "#F44336", label: "Alerte" },
};

// Kinshasa center — matches Flutter yazz user (lib/ui/features/base/dashboard/dashbord.dart:108)
const KINSHASA_CENTER: [number, number] = [15.31, -4.32];
// Zoom limites — Flutter yazz user (dashbord.dart:894-896)
const MIN_ZOOM = 10;
const MAX_ZOOM = 18;
const INITIAL_ZOOM = 13;
// Animation flyTo — Flutter yazz user (dashbord.dart:786, 500ms duration)
const FLYTO_ZOOM = 16.6; // +2 niveaux par rapport au Flutter (15.6) pour voir plus près
const FLYTO_PITCH = 45; // inclinaison 3D
const FLYTO_DURATION = 500; // ms (Flutter: 500ms, throttle 1500ms)

export function YazzMapbox({ vehicles, selectedId, onSelect }: YazzMapboxProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<mapboxgl.Map | null>(null);
  const markersRef = useRef<Map<string, mapboxgl.Marker>>(new Map());
  // Glissement des marqueurs vers leur nouvelle position
  const glidesRef = useRef<Map<string, Glide>>(new Map());
  // Direction réelle (0 = nord) affichée par chaque flèche ; l'angle À L'ÉCRAN
  // en est déduit (carte inclinée en 3D ou tournée) — voir screenAngle
  const headingsRef = useRef<Map<string, number>>(new Map());
  const fixTimesRef = useRef<Map<string, string | null>>(new Map()); // heure GPS affichée
  const rafRef = useRef<number | null>(null);
  const [mapReady, setMapReady] = useState(false);
  // Carte qui ne charge pas : raison affichée + bouton « Réessayer »
  // (avant, l'écran restait sur « Chargement de la carte… » sans fin).
  const [mapError, setMapError] = useState<string | null>(null);
  const [mapAttempt, setMapAttempt] = useState(0);
  const [filter, setFilter] = useState<VehicleStatus | "all">("all");

  // FIX 2026-10-31 : snap-to-road retiré — on utilise la position GPS brute.
  // Avec le filtre strict (sat < 8), les positions affichées sont déjà précises.

  // Fit bounds sur tous les markers visibles
  const fitAllMarkers = useCallback(() => {
    if (!map.current) return;
    const filtered = filter === "all" ? vehicles : vehicles.filter((v) => v.status === filter);
    if (filtered.length === 0) return;

    const coords = filtered.map(toLngLat);
    if (coords.length === 1) {
      map.current.flyTo({
        center: coords[0],
        zoom: FLYTO_ZOOM,
        pitch: FLYTO_PITCH,
        duration: FLYTO_DURATION,
      });
    } else {
      const bounds = coords.reduce((b, c) => b.extend(c), new mapboxgl.LngLatBounds(coords[0], coords[0]));
      map.current.fitBounds(bounds, {
        padding: { top: 80, bottom: 80, left: 80, right: 380 }, // 380 = laisse place pour le panneau détail
        pitch: 0,
        bearing: 0,
        duration: 800,
      });
    }
  }, [vehicles, filter]);

  // Initialize Mapbox
  useEffect(() => {
    if (!mapContainer.current || map.current) return;

    const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
    if (!token) {
      console.error("❌ NEXT_PUBLIC_MAPBOX_TOKEN manquant dans .env.local");
      return;
    }

    mapboxgl.accessToken = token;

    let loaded = false;
    let failed = false;
    try {
    map.current = new mapboxgl.Map({
      container: mapContainer.current,
      // Style Mapbox — fallback sur streets-v12 si le custom style est inaccessible
      style: process.env.NEXT_PUBLIC_MAPBOX_STYLE_URL && process.env.NEXT_PUBLIC_MAPBOX_STYLE_URL !== "mapbox://styles/devzak/cmkwzy0w5001b01qx7653fjne"
        ? process.env.NEXT_PUBLIC_MAPBOX_STYLE_URL
        : "mapbox://styles/mapbox/streets-v12",
      center: KINSHASA_CENTER,
      zoom: INITIAL_ZOOM,
      minZoom: MIN_ZOOM,
      maxZoom: MAX_ZOOM,
      pitch: 0,
      maxPitch: 85,
      bearing: 0,
      attributionControl: false, // désactiver l'attribution Mapbox par défaut
      dragRotate: false,
      touchPitch: true,
      pitchWithRotate: true,
    });
    } catch (e) {
      // WebGL indisponible (navigateur, mode économie d'énergie…)
      console.error("[carte] création impossible", e);
      setMapError(mapErrorText(e));
      return;
    }
    // Expose map instance for debugging
    (window as any).__yazzMap = map.current;

    // Pas de réponse au bout de 15 s : on le dit au lieu d'attendre sans fin
    const slowTimer = window.setTimeout(() => {
      if (!loaded && !failed) setMapError("La carte met trop de temps à charger. La connexion internet est peut-être trop faible.");
    }, 15000);
    map.current.on("error", (ev: { error?: unknown }) => {
      if (loaded) return; // une tuile ratée plus tard ne bloque pas la carte
      failed = true;
      console.error("[carte] erreur de chargement", ev?.error);
      setMapError(mapErrorText(ev?.error));
    });

    map.current.on("load", () => {
      loaded = true;
      window.clearTimeout(slowTimer);
      setMapError(null);
      setMapReady(true);
      // Force resize after load — sometimes Mapbox needs a kick
      setTimeout(() => {
        map.current?.resize();
        // Fit bounds pour voir tous les markers au chargement
        fitAllMarkers();
      }, 200);
    });

    // Navigation controls — déplacés en BAS à droite (pas coincés derrière la card)
    map.current.addControl(
      new mapboxgl.NavigationControl({ visualizePitch: false, showCompass: false }),
      "bottom-right"
    );

    // Carte inclinée (3D), tournée (deux doigts sur mobile) ou déplacée :
    // chaque flèche garde le sens de la marche à l'écran (1 calcul par image).
    let arrowRaf: number | null = null;
    map.current.on("move", () => {
      if (arrowRaf != null) return;
      arrowRaf = requestAnimationFrame(() => {
        arrowRaf = null;
        const m = map.current;
        if (!m) return;
        markersRef.current.forEach((marker, id) => {
          if (glidesRef.current.has(id)) return; // l'image du glissement s'en charge
          const heading = headingsRef.current.get(id);
          if (heading == null) return;
          const arrow = marker.getElement().querySelector<SVGElement>("[data-yazz-arrow]");
          if (!arrow) return;
          const p = marker.getLngLat();
          arrow.style.transform = arrowTransform(screenAngle(m, [p.lng, p.lat], heading));
        });
      });
    });

    // Resize on window resize
    const handleResize = () => map.current?.resize();
    window.addEventListener("resize", handleResize);
    return () => {
      window.clearTimeout(slowTimer);
      window.removeEventListener("resize", handleResize);
      if (arrowRaf != null) cancelAnimationFrame(arrowRaf);
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      glidesRef.current.clear();
      markersRef.current.forEach((m) => m.remove());
      markersRef.current.clear();
      map.current?.remove();
      map.current = null;
    };
  }, [mapAttempt]);

  // Re-fit bounds au chargement, quand la liste des véhicules ou le filtre
  // change, ou quand on désélectionne un véhicule — PAS à chaque nouvelle
  // position (avant, la carte se recadrait toute seule toutes les quelques
  // secondes et annulait le zoom / déplacement de l'utilisateur).
  // ⚠️ Ne pas fit si un véhicule est sélectionné (sinon reset pitch/zoom)
  const vehicleIdsKey = useMemo(() => vehicles.map((v) => v.id).join(","), [vehicles]);
  const fitRef = useRef(fitAllMarkers);
  useEffect(() => {
    fitRef.current = fitAllMarkers;
  }, [fitAllMarkers]);
  useEffect(() => {
    if (!mapReady || !map.current || !vehicleIdsKey || selectedId) return;
    // Petit délai pour que les markers soient créés
    const t = setTimeout(() => fitRef.current(), 300);
    return () => clearTimeout(t);
  }, [mapReady, vehicleIdsKey, filter, selectedId]);

  // Convert vehicle position to [lng, lat]
  // FIX 2026-10-31 : snap-to-road retiré — utilise directement la position GPS brute.
  const toLngLat = (v: Vehicle): [number, number] => {
    // Use real lat/lng if available (from Supabase)
    const lat = (v as any).lat;
    const lng = (v as any).lng;
    if (typeof lat === "number" && typeof lng === "number" && (lat !== -4.325 || lng !== 15.313)) {
      return [lng, lat];
    }
    // Fallback: project x/y around Kinshasa
    return [
      KINSHASA_CENTER[0] + (v.position.x - 50) * 0.01,
      KINSHASA_CENTER[1] + (v.position.y - 50) * -0.01,
    ];
  };

  // FIX 2026-10-31 : snap-to-road useEffect retiré — on utilise la position GPS brute.

  // Une image de glissement : avance chaque marqueur en mouvement.
  const stepGlides = useCallback(function step() {
    const now = performance.now();
    glidesRef.current.forEach((g, id) => {
      const t = Math.min(1, (now - g.start) / g.dur);
      const e = ease(t);
      const pos = t >= 1 ? g.to : lerpLngLat(g.from, g.to, e);
      // La flèche se tourne vite (0,4 s) vers le sens de la marche, puis le
      // garde pendant tout le glissement (avant : elle tournait lentement et
      // pointait un moment dans l'ancien sens).
      const tTurn = Math.min(1, (now - g.start) / Math.min(400, g.dur));
      g.heading = t >= 1 ? g.toHeading : lerpHeading(g.fromHeading, g.toHeading, ease(tTurn));
      headingsRef.current.set(id, g.heading);
      const m = markersRef.current.get(id);
      if (m) {
        m.setLngLat(pos);
        const arrow = m.getElement().querySelector<SVGElement>("[data-yazz-arrow]");
        if (arrow && map.current) arrow.style.transform = arrowTransform(screenAngle(map.current, pos, g.heading));
      }
      if (t >= 1) glidesRef.current.delete(id);
    });
    rafRef.current = glidesRef.current.size > 0 ? requestAnimationFrame(step) : null;
  }, []);

  // Update markers
  useEffect(() => {
    if (!mapReady || !map.current) return;
    const mapInst = map.current;

    const filtered = filter === "all" ? vehicles : vehicles.filter((v) => v.status === filter);
    const reduceMotion =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    // Remove markers not in filtered list
    markersRef.current.forEach((marker, id) => {
      if (!filtered.find((v) => v.id === id)) {
        marker.remove();
        markersRef.current.delete(id);
        glidesRef.current.delete(id);
      }
    });

    // Add or update markers
    filtered.forEach((v) => {
      const lngLat = toLngLat(v);
      const cfg = statusConfig[v.status];
      const isSelected = v.id === selectedId;
      // Flutter dashbord.dart:537 — opacité 1.0 si online, 0.3 si offline
      const isOffline = v.status === "offline";
      const markerOpacity = isOffline ? 0.3 : 1.0;

      // Build marker DOM element — style YAZZ Flutter
      // ⚠️ IMPORTANT : ne jamais modifier el.style.transform — Mapbox l'utilise
      // pour positionner le marker à chaque frame (surtout avec pitch 3D).
      // On wrappe le contenu dans un inner div qui gère le hover via CSS.
      const el = document.createElement("div");
      el.style.cursor = "pointer";
      el.style.display = "flex";
      el.style.flexDirection = "column";
      el.style.alignItems = "center";
      el.style.lineHeight = "0"; // éviter espace sous la tige

      // Inner wrapper — gère le hover SANS toucher au transform de el
      const inner = document.createElement("div");
      inner.style.display = "flex";
      inner.style.flexDirection = "column";
      inner.style.alignItems = "center";
      inner.style.transition = "transform 0.2s ease, filter 0.2s ease";
      inner.style.transformOrigin = "bottom center"; // le pin grandit depuis le bas

      // Tige du pin (petit trait vertical pour effet 3D)
      const stem = document.createElement("div");
      stem.style.width = "2px";
      stem.style.height = `${isSelected ? 10 : 7}px`;
      stem.style.backgroundColor = cfg.color;
      stem.style.opacity = "0.6";
      stem.style.borderRadius = "1px";
      inner.appendChild(stem);

      // Cercle du marker
      const circle = document.createElement("div");
      circle.style.display = "flex";
      circle.style.alignItems = "center";
      circle.style.justifyContent = "center";
      circle.style.width = `${isSelected ? 32 : 26}px`;
      circle.style.height = `${isSelected ? 32 : 26}px`;
      circle.style.borderRadius = "50%";
      circle.style.backgroundColor = cfg.color;
      circle.style.boxShadow = `0 2px 6px rgba(0,0,0,0.3), 0 0 0 3px ${cfg.color}33`;
      circle.style.position = "relative";
      circle.style.opacity = String(markerOpacity); // Flutter: 0.3 si offline

      // Pulse ring — visible pour : moving, alert, ET le marker sélectionné
      // (Flutter : pulse autour du marker actif / en mouvement)
      const showPulse = v.status === "moving" || v.status === "alert" || isSelected;
      if (showPulse) {
        const pulse = document.createElement("div");
        pulse.style.position = "absolute";
        pulse.style.inset = isSelected ? "-10px" : "-4px";
        pulse.style.borderRadius = "50%";
        pulse.style.border = `2px solid ${cfg.color}`;
        pulse.style.backgroundColor = cfg.color;
        pulse.style.opacity = "0.4";
        pulse.style.animation = "yazz-pulse-ring 2.4s ease-out infinite";
        pulse.style.pointerEvents = "none";
        pulse.style.zIndex = "0";
        circle.appendChild(pulse);
      }

      // Icon inside marker
      const iconSize = isSelected ? 16 : 13;
      const iconHtml =
        v.status === "alert"
          ? `<svg width="${iconSize}" height="${iconSize}" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="position:relative;z-index:1"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`
          : arrowSvg(iconSize, screenAngle(mapInst, lngLat, v.heading || 0));
      circle.insertAdjacentHTML("beforeend", iconHtml);
      inner.appendChild(circle);
      el.appendChild(inner);

      // Hover : on modifie inner.style.transform (pas el.style.transform !)
      // Utilisation de listeners pour éviter les conflits avec Mapbox
      let hoverScale = 1;
      const applyTransform = () => {
        inner.style.transform = hoverScale > 1 ? `scale(${hoverScale}) translateY(-3px)` : "scale(1)";
      };
      el.addEventListener("mouseenter", () => {
        hoverScale = 1.15;
        applyTransform();
      });
      el.addEventListener("mouseleave", () => {
        hoverScale = 1;
        applyTransform();
      });
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        onSelect?.(v.id);
        // flyTo style Flutter yazz user — zoom 15.6, pitch 45°, 500ms
        map.current?.flyTo({
          center: lngLat,
          zoom: FLYTO_ZOOM,
          pitch: FLYTO_PITCH,
          bearing: 0,
          duration: FLYTO_DURATION,
          essential: true,
        });
      });

      // Popup
      const popup = new mapboxgl.Popup({
        offset: 22,
        closeButton: false,
        className: "yazz-mapbox-popup",
      }).setHTML(`
        <div style="padding:8px;min-width:180px;font-family:var(--font-inter),sans-serif">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
            <p style="font-family:var(--font-outfit),sans-serif;font-weight:600;font-size:12px;color:#1a1a2e;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:130px">${escapeHtml(v.name)}</p>
            <span style="background-color:${cfg.color};color:white;border-radius:999px;padding:2px 6px;font-size:9px;font-weight:700;flex-shrink:0">${cfg.label}</span>
          </div>
          <p style="font-size:10px;color:#5a5f8a;margin:2px 0 0 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(v.address || "—")}</p>
          <div style="display:flex;justify-content:space-between;margin-top:6px;font-size:10px">
            <span style="font-family:var(--font-outfit),sans-serif;font-weight:600;color:#2b44ee">${v.status === "weak_gps" ? "Signal GPS faible" : isMoving(v.speed) ? `${v.speed} km/h` : "À l'arrêt"}</span>
            <span style="color:#888ca8">Batt: ${v.battery ?? "—"}%</span>
          </div>
        </div>
      `);

      // Le marqueur GLISSE depuis l'endroit où il est affiché jusqu'à la
      // nouvelle position exacte (même règle que l'app mobile).
      const old = markersRef.current.get(v.id);
      const targetHeading = v.heading || 0;
      const fixTime = v.fixTime ?? null;
      let start: LngLat = lngLat;
      let startHeading = targetHeading;
      if (old) {
        const shown = old.getLngLat();
        const here: LngLat = [shown.lng, shown.lat];
        const current = glidesRef.current.get(v.id);
        const sameTarget = current && current.to[0] === lngLat[0] && current.to[1] === lngLat[1];
        if (sameTarget) {
          // Simple rafraîchissement (sélection, filtre) : le glissement continue
          start = here;
          startHeading = current.heading;
        } else {
          const d = distanceM(here, lngLat);
          if (!reduceMotion && shouldGlide(d)) {
            start = here;
            startHeading = current ? current.heading : headingsRef.current.get(v.id) ?? targetHeading;
            glidesRef.current.set(v.id, {
              from: here,
              to: lngLat,
              fromHeading: startHeading,
              toHeading: targetHeading,
              heading: startHeading,
              start: performance.now(),
              dur: glideDurationMs(fixTimesRef.current.get(v.id), fixTime),
            });
          } else {
            glidesRef.current.delete(v.id);
          }
        }
        // Retirer vraiment l'ancien marqueur (avant, il restait attaché à la
        // carte, caché : ils s'accumulaient et ralentissaient la carte).
        old.remove();
      }
      fixTimesRef.current.set(v.id, fixTime);
      if (!glidesRef.current.has(v.id)) headingsRef.current.set(v.id, targetHeading);
      const arrow = el.querySelector<SVGElement>("[data-yazz-arrow]");
      if (arrow) arrow.style.transform = arrowTransform(screenAngle(mapInst, start, startHeading));

      const marker = new mapboxgl.Marker(el)
        .setLngLat(start)
        .setPopup(popup)
        .addTo(map.current);
      markersRef.current.set(v.id, marker);
    });

    if (glidesRef.current.size > 0 && rafRef.current == null) {
      rafRef.current = requestAnimationFrame(stepGlides);
    }
  }, [vehicles, filter, selectedId, mapReady, onSelect, stepGlides]);

  // Throttle pour le follow Realtime (Flutter: 1500ms)
  const lastFollowRef = useRef<number>(0);
  const userInteractingRef = useRef<boolean>(false);

  // Détecter quand l'utilisateur manipule la carte manuellement
  useEffect(() => {
    if (!map.current) return;
    const onDragStart = () => { userInteractingRef.current = true; };
    const onDragEnd = () => {
      // Petit délai avant de réautoriser le follow (évite re-center immédiat)
      setTimeout(() => { userInteractingRef.current = false; }, 3000);
    };
    const onZoomStart = () => { userInteractingRef.current = true; };
    const onZoomEnd = () => {
      setTimeout(() => { userInteractingRef.current = false; }, 3000);
    };
    map.current.on("dragstart", onDragStart);
    map.current.on("dragend", onDragEnd);
    map.current.on("zoomstart", onZoomStart);
    map.current.on("zoomend", onZoomEnd);
    return () => {
      map.current?.off("dragstart", onDragStart);
      map.current?.off("dragend", onDragEnd);
      map.current?.off("zoomstart", onZoomStart);
      map.current?.off("zoomend", onZoomEnd);
    };
  }, [mapReady]);

  // Suivi du véhicule sélectionné
  // - Au clic (selectedId change) → flyTo immédiat (agressif)
  // - Position update (vehicles change mais selectedId identique) → easeTo fluide avec throttle
  const prevSelectedRef = useRef<string | undefined>(undefined);
  const prevPositionRef = useRef<string>("");

  useEffect(() => {
    if (!mapReady || !map.current || !selectedId) {
      prevSelectedRef.current = selectedId;
      return;
    }

    const v = vehicles.find((x) => x.id === selectedId);
    if (!v) {
      prevSelectedRef.current = selectedId;
      return;
    }

    const lngLat = toLngLat(v);
    const posKey = `${lngLat[0].toFixed(5)},${lngLat[1].toFixed(5)}`;
    const isNewSelection = prevSelectedRef.current !== selectedId;
    const positionChanged = prevPositionRef.current !== posKey;

    // Ne rien faire si l'utilisateur est en train de manipuler la carte
    // ET que ce n'est pas une nouvelle sélection
    if (userInteractingRef.current && !isNewSelection) {
      prevSelectedRef.current = selectedId;
      return;
    }

    if (isNewSelection) {
      // Nouvelle sélection → flyTo agressif (comme Flutter ligne 969)
      map.current.flyTo({
        center: lngLat,
        zoom: FLYTO_ZOOM,
        pitch: FLYTO_PITCH,
        bearing: 0,
        duration: FLYTO_DURATION,
        essential: true,
      });
      // Force le pitch après l'animation (parfois flyTo ne l'applique pas)
      setTimeout(() => {
        if (map.current && map.current.getPitch() < 1) {
          map.current.setPitch(FLYTO_PITCH);
        }
      }, FLYTO_DURATION + 100);
    } else if (positionChanged) {
      // Position mise à jour via Realtime → easeTo fluide avec throttle 1.5s
      const now = Date.now();
      if (now - lastFollowRef.current >= 1500) {
        lastFollowRef.current = now;
        // Pendant un glissement, la caméra suit au même rythme que le marqueur
        const g = glidesRef.current.get(selectedId);
        const followMs = g ? Math.max(300, Math.round(g.start + g.dur - performance.now())) : 800;
        map.current.easeTo({
          center: lngLat,
          duration: followMs,
          essential: true,
        });
      }
    }

    prevSelectedRef.current = selectedId;
    prevPositionRef.current = posKey;
  }, [selectedId, mapReady, vehicles]);

  const counts = useMemo(() => ({
    all: vehicles.length,
    moving: vehicles.filter((v) => v.status === "moving").length,
    idle: vehicles.filter((v) => v.status === "idle").length,
    alert: vehicles.filter((v) => v.status === "alert").length,
    offline: vehicles.filter((v) => v.status === "offline").length,
  }), [vehicles]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      {/* Mapbox container — fixed dimensions via style to ensure proper rendering */}
      <div
        ref={mapContainer}
        className="absolute inset-0"
        style={{ width: "100%", height: "100%" }}
      />

      {/* Loading state / carte qui ne charge pas */}
      {!mapReady && (
        <div className="absolute inset-0 z-30 grid place-items-center bg-yazz-background">
          {mapError ? (
            <div className="max-w-[280px] px-4 text-center">
              <p className="font-inter text-[13px] font-semibold text-yazz-text-dark">La carte ne s’affiche pas</p>
              <p className="mt-1 font-inter text-[12px] text-yazz-text-muted">{mapError}</p>
              <button
                type="button"
                onClick={() => {
                  setMapError(null);
                  setMapReady(false);
                  setMapAttempt((n) => n + 1);
                }}
                className="mt-3 rounded-lg bg-yazz-primary px-4 py-2 font-inter text-[12px] font-semibold text-white"
              >
                Réessayer
              </button>
            </div>
          ) : (
            <div className="text-center">
              <div className="mx-auto mb-3 h-8 w-8 animate-spin rounded-full border-2 border-yazz-border-light border-t-yazz-primary" />
              <p className="font-inter text-[12px] font-medium text-yazz-text-muted">
                Chargement de la carte…
              </p>
            </div>
          )}
        </div>
      )}

      {/* Filter pills (overlay top-left) */}
      <div className="no-scrollbar absolute left-3 top-3 z-20 flex max-w-[calc(100%-1.5rem)] items-center gap-0.5 overflow-x-auto rounded-yazz-md bg-yazz-surface/95 p-1 shadow-yazz-medium backdrop-blur-md yazz-enter">
        {([
          { id: "all", label: "Tous", count: counts.all },
          { id: "moving", label: "Mouvement", count: counts.moving },
          { id: "idle", label: "Arrêt", count: counts.idle },
          { id: "alert", label: "Alerte", count: counts.alert },
          { id: "offline", label: "Hors-ligne", count: counts.offline },
        ] as const).map((f) => {
          const active = filter === f.id;
          return (
            <button
              key={f.id}
              onClick={() => setFilter(f.id as VehicleStatus | "all")}
              className={cn(
                "font-inter shrink-0 whitespace-nowrap rounded-yazz-sm px-3 py-1.5 text-[12px] font-semibold transition-colors duration-150",
                active
                  ? "bg-yazz-primary text-white"
                  : "text-yazz-text-muted hover:bg-yazz-accent hover:text-yazz-text-dark"
              )}
            >
              {f.label}
              <span className={cn("ml-1.5 tabular-nums", active ? "text-white/75" : "text-yazz-text-caption")}>{f.count}</span>
            </button>
          );
        })}
      </div>

      {/* Mapbox CSS overrides */}
      <style jsx global>{`
        .yazz-mapbox-popup .mapboxgl-popup-content {
          border-radius: 14px;
          background: white;
          box-shadow: 0 12px 32px rgba(16, 24, 40, 0.14), 0 2px 6px rgba(16, 24, 40, 0.06);
          border: none;
          padding: 0;
        }
        .yazz-mapbox-popup .mapboxgl-popup-tip {
          border-top-color: white;
        }
        /* Navigation controls en bas à droite */
        .mapboxgl-ctrl-bottom-right {
          bottom: 12px !important;
          right: 12px !important;
          margin-bottom: 0 !important;
        }
        .mapboxgl-ctrl-top-right {
          display: none !important;
        }
        .mapboxgl-ctrl-group {
          border-radius: 9px !important;
          box-shadow: 0 4px 14px rgba(16, 24, 40, 0.1), 0 1px 3px rgba(16, 24, 40, 0.06) !important;
          overflow: hidden;
          border: none !important;
        }
        .mapboxgl-ctrl-group button {
          width: 36px !important;
          height: 36px !important;
          transition: background-color 0.15s ease;
        }
        .mapboxgl-ctrl-group button + button {
          border-top: 1px solid #eef0f4 !important;
        }
        .mapboxgl-ctrl-group button:hover {
          background-color: #f3f4f7 !important;
        }
        .dark .mapboxgl-ctrl-group {
          background: #1a1a2e !important;
        }
        .dark .mapboxgl-ctrl-group button + button {
          border-top-color: rgba(255, 255, 255, 0.08) !important;
        }
        .dark .mapboxgl-ctrl-group button .mapboxgl-ctrl-icon {
          filter: invert(1);
        }
        .dark .mapboxgl-ctrl-group button:hover {
          background-color: #252542 !important;
        }
        /* Attribution Mapbox — masquée complètement */
        .mapboxgl-ctrl-attrib,
        .mapboxgl-ctrl-attrib.mapboxgl-compact,
        .mapboxgl-ctrl-bottom-left {
          display: none !important;
        }
        /* Cacher le scale control par défaut de Mapbox */
        .mapboxgl-ctrl-scale {
          display: none !important;
        }
      `}</style>
    </div>
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c] as string));
}

/** Raison lisible d'un échec de chargement de la carte (sans détail technique). */
function mapErrorText(err: unknown): string {
  const e = err as { status?: number; message?: string } | undefined;
  const msg = String(e?.message ?? err ?? "");
  if (e?.status === 401 || e?.status === 403 || /401|403|forbidden|unauthorized|access token/i.test(msg)) {
    return "Le service de carte refuse l’accès (clé de carte). Nous sommes prévenus, réessayez plus tard.";
  }
  if (/webgl/i.test(msg)) {
    return "Ce navigateur ne peut pas afficher la carte. Essayez de désactiver le mode économie d’énergie ou d’utiliser Chrome à jour.";
  }
  if (/failed to fetch|network|load failed|timeout/i.test(msg)) {
    return "Connexion internet trop faible pour charger la carte.";
  }
  return "Un problème empêche la carte de se charger.";
}
