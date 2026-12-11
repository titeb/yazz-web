/**
 * Direction de la flèche du marqueur — mêmes règles que l'application
 * mobile (yazz lib/ui/common/map/vehicle_heading.dart et arrow_on_screen.dart).
 *
 * La flèche pointe dans le sens où le véhicule avance SUR LA CARTE :
 * - Déplacement d'au moins 15 m depuis le dernier point de référence → la
 *   direction de ce déplacement (exactement le chemin que suit le marqueur :
 *   la flèche ne peut plus pointer à droite pendant que le véhicule part à
 *   gauche, même si le cap envoyé par le boîtier est faux).
 * - Petits déplacements (< 15 m) : ils s'additionnent, la flèche ne bouge pas.
 * - Historique (points bruts) : à l'arrêt (< 5 km/h), les sauts GPS de moins
 *   de 40 m sont ignorés.
 * - Carte en direct (`VehicleHeading.live()`) : tout déplacement de 15 m
 *   compte, même annoncé à moins de 5 km/h (embouteillage : la Vitz du 9/12
 *   avançait à 8 km/h en annonçant 1 à 4 km/h). La position en direct est déjà
 *   nettoyée par le serveur : dérive à l'arrêt (< 25 m) et signal faible
 *   (< 8 satellites) n'y arrivent pas.
 * - Tant qu'aucun déplacement n'a été vu (ouverture de la page) : cap du
 *   boîtier s'il en envoie un (au repos, le serveur garde le dernier cap de
 *   marche), sinon le nord.
 */

export const MOVING_KMH = 5;
export const MIN_MOVE_M = 15;
export const PARKED_MOVE_M = 40;

const rad = (d: number) => (d * Math.PI) / 180;

/** Direction (0 = nord, sens horaire) de a vers b. */
export function bearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const p1 = rad(lat1);
  const p2 = rad(lat2);
  const dl = rad(lng2 - lng1);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(a));
}

type Last = { lat: number; lng: number; heading: number; fromMotion: boolean };

export class VehicleHeading {
  private last = new Map<string, Last>();

  /** `parkedMoveM` : déplacement minimal suivi quand le boîtier annonce l'arrêt. */
  constructor(private readonly parkedMoveM: number = PARKED_MOVE_M) {}

  /** Position en direct (déjà nettoyée par le serveur) : tout déplacement de 15 m compte. */
  static live(): VehicleHeading {
    return new VehicleHeading(MIN_MOVE_M);
  }

  /** Direction à afficher pour `id` à cette position. */
  update(id: string, lat: number, lng: number, deviceHeading: number | null | undefined, speedKmh: number | null | undefined): number {
    const prev = this.last.get(id);
    const moving = (speedKmh ?? 0) >= MOVING_KMH;
    const hasDevice = typeof deviceHeading === "number" && Number.isFinite(deviceHeading) && deviceHeading > 0;

    if (!prev) {
      const heading = hasDevice ? deviceHeading! % 360 : 0;
      this.last.set(id, { lat, lng, heading, fromMotion: false });
      return heading;
    }

    const moved = distanceMeters(prev.lat, prev.lng, lat, lng);
    if (moved >= MIN_MOVE_M && (moving || moved >= this.parkedMoveM)) {
      // Direction du déplacement visible sur la carte
      const heading = bearingDeg(prev.lat, prev.lng, lat, lng);
      this.last.set(id, { lat, lng, heading, fromMotion: true });
      return heading;
    }

    if (moving && hasDevice && !prev.fromMotion) {
      // Aucun déplacement encore mesuré : cap du boîtier en attendant
      const heading = deviceHeading! % 360;
      this.last.set(id, { lat: prev.lat, lng: prev.lng, heading, fromMotion: false });
      return heading;
    }

    // Trop peu de mouvement : même direction, même point de référence
    return prev.heading;
  }

  forget(id: string) {
    this.last.delete(id);
  }
}

/**
 * Angle (degrés, sens horaire depuis le haut de l'écran) pour qu'une flèche
 * dessinée pointe vers `heading` (0 = nord) sur le sol. `ex,ey` = pas vers
 * l'est à l'écran, `nx,ny` = pas vers le nord (x vers la droite, y vers le bas).
 */
export function rotationFor(heading: number, ex: number, ey: number, nx: number, ny: number): number {
  const h = rad(heading);
  const vx = Math.sin(h) * ex + Math.cos(h) * nx;
  const vy = Math.sin(h) * ey + Math.cos(h) * ny;
  if (Math.abs(vx) < 1e-9 && Math.abs(vy) < 1e-9) return ((heading % 360) + 360) % 360;
  return ((Math.atan2(vx, -vy) * 180) / Math.PI + 360) % 360;
}

type Projector = { project: (lngLat: [number, number]) => { x: number; y: number } };

/**
 * Angle de la flèche À L'ÉCRAN : on regarde où tombent, à l'écran, 10 m vers
 * l'est et 10 m vers le nord à l'endroit du marqueur. Exact quelle que soit
 * l'inclinaison (3D), la rotation ou la perspective de la carte.
 */
export function screenAngle(map: Projector, lngLat: [number, number], heading: number): number {
  const [lng, lat] = lngLat;
  const dLat = 10 / 111320;
  const dLng = 10 / (111320 * Math.cos(rad(lat)));
  const o = map.project([lng, lat]);
  const e = map.project([lng + dLng, lat]);
  const n = map.project([lng, lat + dLat]);
  const r = rotationFor(heading, e.x - o.x, e.y - o.y, n.x - o.x, n.y - o.y);
  return Number.isFinite(r) ? r : ((heading % 360) + 360) % 360;
}

/**
 * Flèche du marqueur : même icône qu'avant (« navigation »), mais cette icône
 * pointe déjà vers le nord-est (45°). Avant, elle était tournée du cap sans
 * enlever ces 45° : la flèche du site était toujours décalée de 45°.
 */
export const ARROW_ICON_OFFSET_DEG = -45;

/** Rotation CSS de l'icône pour qu'elle pointe vers `rotationDeg` à l'écran. */
export function arrowTransform(rotationDeg: number): string {
  return `rotate(${rotationDeg + ARROW_ICON_OFFSET_DEG}deg)`;
}

export function arrowSvg(size: number, rotationDeg: number): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="white" stroke="white" stroke-width="0.5" data-yazz-arrow="1" style="position:relative;z-index:1;transform:${arrowTransform(rotationDeg)}"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>`;
}

/** Même correction pour l'icône « Navigation » des listes de véhicules. */
export function navigationIconRotation(heading: number): number {
  return heading + ARROW_ICON_OFFSET_DEG;
}
