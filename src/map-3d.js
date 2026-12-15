/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { classifyGradient } from "./gpx-parser.js";

/**
 * Dynamically loads the Google Maps JavaScript API.
 * @param {string} apiKey Google Maps API Key
 * @returns {Promise<Object>} Resolves with the google.maps namespace
 */
export function loadGoogleMaps(apiKey) {
  return new Promise((resolve, reject) => {
    if (window.google && window.google.maps && window.google.maps.maps3d) {
      resolve(window.google.maps);
      return;
    }

    // Clean up any existing scripts
    const existingScript = document.getElementById("gmaps-api-script");
    if (existingScript) existingScript.remove();

    const script = document.createElement("script");
    script.id = "gmaps-api-script";
    script.src = `https://maps.googleapis.com/maps/api/js?key=${apiKey}&libraries=maps3d&v=alpha`;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      // Check if maps3d was loaded
      if (window.google && window.google.maps) {
        resolve(window.google.maps);
      } else {
        reject(new Error("Google Maps JavaScript API namespace failed to initialize."));
      }
    };
    script.onerror = (err) => reject(new Error("Failed to load Google Maps script: network error."));
    document.head.appendChild(script);
  });
}

/**
 * Calculates the bearing between two GPS coordinates
 */
export function calculateBearing(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const toDeg = 180 / Math.PI;
  const phi1 = lat1 * toRad;
  const phi2 = lat2 * toRad;
  const deltaLambda = (lon2 - lon1) * toRad;
  const y = Math.sin(deltaLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLambda);
  return (Math.atan2(y, x) * toDeg + 360) % 360;
}

export const METERS_PER_FOOT = 0.3048;
export const SWOOP_MIN_RANGE_M = 3000 * METERS_PER_FOOT; // 914.4 m (3,000 ft) close to aid stations
export const SWOOP_MAX_RANGE_M = 20000 * METERS_PER_FOOT; // 6,096 m (20,000 ft) cruising follow height
export const DEFAULT_SWOOP_RAMP_DIST_M = 2400; // ~1.5 miles smooth ramp-out and ramp-in
export const SWOOP_SPEED_REF_RANGE_M = 1500; // Baseline camera range (m) where slider speeds were calibrated
const DEPARTURE_HEADING_ALIGN_SEC = 1.5;

/**
 * Scales playback speed linearly with active camera distance so apparent ground
 * speed stays consistent across zoom levels (slower when zoomed in tight near an
 * aid station, faster when zoomed out to show a wider valley).
 *
 * Clamps the multiplier to `[minFactor, maxFactor]` so extreme ranges or invalid
 * readings cannot stall playback or cause runaway leaps.
 *
 * @param {number} baseSpeed Unscaled speed (m/s) or timestamp replay multiplier
 * @param {number} cameraRangeM Active camera distance from target in meters
 * @param {Object} [options]
 * @param {number} [options.referenceRangeM=SWOOP_SPEED_REF_RANGE_M] Range where multiplier equals 1.0
 * @param {number} [options.minFactor=0.2] Minimum multiplier clamp
 * @param {number} [options.maxFactor=8.0] Maximum multiplier clamp
 * @returns {number} Range-scaled speed
 */
export function computeRangeScaledSpeed(baseSpeed, cameraRangeM, options = {}) {
  const {
    referenceRangeM = SWOOP_SPEED_REF_RANGE_M,
    minFactor = 0.2,
    maxFactor = 8.0,
  } = options;
  if (!Number.isFinite(baseSpeed) || baseSpeed <= 0) return 0;
  if (
    !Number.isFinite(cameraRangeM) ||
    cameraRangeM <= 0 ||
    !Number.isFinite(referenceRangeM) ||
    referenceRangeM <= 0
  ) {
    return baseSpeed;
  }
  const factor = Math.max(minFactor, Math.min(maxFactor, cameraRangeM / referenceRangeM));
  return baseSpeed * factor;
}

/**
 * Quintic smootherstep easing with zero first and second derivatives at both
 * endpoints so camera swoops accelerate and level off without abrupt jerk.
 * @param {number} t Normalized progress (clamped to [0, 1])
 * @returns {number} Eased progress in [0, 1]
 */
function smootherstep(t) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
}

/**
 * Computes the target camera follow range (in meters) along a route so playback
 * starts close to a paused aid station (`minRangeM`, default 3,000 ft), smoothly
 * swoops out to cruising follow height (`maxRangeM`, default 20,000 ft), and
 * mirrors the curve back down to `minRangeM` when nearing the next pause stop.
 *
 * When `willPauseAtStops` is false (e.g., "No Aid Pause" enabled), the camera only
 * swoops out from `departureDistM` (when departing near a stop) and stays at
 * `maxRangeM` past intermediate stops. On legs shorter than `2 * rampDistM`, the
 * ramp compresses symmetrically to half the leg and scales peak height linearly
 * below `rampDistM` so tight gaps stay smooth instead of spiking abruptly.
 *
 * @param {number} currentDistM Current cumulative distance along the route (meters)
 * @param {Object} [options]
 * @param {Array<number>} [options.pauseDistancesM=[]] Sorted cumulative distances where playback pauses
 * @param {boolean} [options.willPauseAtStops=true] Whether playback will pause at intermediate stops
 * @param {number|null} [options.departureDistM=null] Distance where playback started near a stop (used when not pausing)
 * @param {number} [options.minRangeM=SWOOP_MIN_RANGE_M] Closest range at aid stations (meters)
 * @param {number} [options.maxRangeM=SWOOP_MAX_RANGE_M] Cruising range between aid stations (meters)
 * @param {number} [options.rampDistM=DEFAULT_SWOOP_RAMP_DIST_M] Distance over which to swoop out or in (meters)
 * @returns {number} Target camera range in meters
 */
export function computeSwoopCameraRange(currentDistM, options = {}) {
  const {
    pauseDistancesM = [],
    willPauseAtStops = true,
    departureDistM = null,
    minRangeM = SWOOP_MIN_RANGE_M,
    maxRangeM = SWOOP_MAX_RANGE_M,
    rampDistM = DEFAULT_SWOOP_RAMP_DIST_M,
  } = options;

  const dist = Number.isFinite(currentDistM) ? Math.max(0, currentDistM) : 0;
  const span = Math.max(0, maxRangeM - minRangeM);
  if (span === 0 || rampDistM <= 0) return maxRangeM;

  if (!willPauseAtStops) {
    if (departureDistM === null || !Number.isFinite(departureDistM)) {
      return maxRangeM;
    }
    return minRangeM + span * smootherstep(Math.max(0, dist - departureDistM) / rampDistM);
  }

  let prevStop = null;
  let nextStop = null;
  for (let i = 0; i < pauseDistancesM.length; i++) {
    const stopDist = pauseDistancesM[i];
    if (!Number.isFinite(stopDist)) continue;
    if (stopDist <= dist) {
      prevStop = stopDist;
    } else {
      nextStop = stopDist;
      break;
    }
  }

  if (prevStop === null && nextStop === null) {
    if (departureDistM !== null && Number.isFinite(departureDistM)) {
      return minRangeM + span * smootherstep(Math.max(0, dist - departureDistM) / rampDistM);
    }
    return maxRangeM;
  }

  if (prevStop === null) {
    return minRangeM + span * smootherstep((nextStop - dist) / rampDistM);
  }
  if (nextStop === null) {
    return minRangeM + span * smootherstep((dist - prevStop) / rampDistM);
  }

  const legLength = nextStop - prevStop;
  if (legLength <= 0) return minRangeM;

  const effectiveRamp = Math.min(rampDistM, legLength / 2);
  const legPeakFactor = Math.min(1, legLength / rampDistM);
  const outEase = smootherstep((dist - prevStop) / effectiveRamp);
  const inEase = smootherstep((nextStop - dist) / effectiveRamp);
  return minRangeM + span * legPeakFactor * outEase * inEase;
}

/**
 * Spherical linear interpolation for heading (handles 360 wrap)
 */
export function slerpHeading(current, target, factor) {
  let diff = target - current;
  while (diff < -180) diff += 360;
  while (diff > 180) diff -= 360;
  let newHeading = current + diff * factor;
  while (newHeading < 0) newHeading += 360;
  return newHeading % 360;
}

/**
 * Helper to generate a valid SVGElement (circle/dot) for AdvancedMarkerElement content wrappers.
 */
function createSvgDot(color, size = 24) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.style.display = "block";
  svg.style.filter = "drop-shadow(0px 4px 6px rgba(0, 0, 0, 0.6))";

  const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  circle.setAttribute("cx", size / 2);
  circle.setAttribute("cy", size / 2);
  circle.setAttribute("r", size / 2 - 4); // leaving a 4px padding/border margin
  circle.setAttribute("fill", color);
  circle.setAttribute("stroke", "#1e293b");
  circle.setAttribute("stroke-width", "3");

  svg.appendChild(circle);
  return svg;
}

/**
 * Helper to parse an SVG string into a valid SVGElement.
 */
function parseSvgStringToElement(svgString) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgString, "image/svg+xml");
  return doc.documentElement;
}

/**
 * Visual controller that wraps the Google Maps 3D Element.
 */
export class Map3DController {
  /**
   * @param {HTMLElement} container Parent element to inject the map into
   */
  constructor(container) {
    this.container = container;
    this.map = null;
    this.polylines = [];
    this.markers = [];
    this.activeRoute = null;
    this.currentTrackMarker = null; // moving marker when scrubbing elevation profile
    this.currentTrackpointIndex = 0;
    this.activeWarningPolyline = null;
    
    // Configurable Camera Properties
    this.cameraRange = 1500;
    this.cameraTilt = 65;
    this.colorCodeClimbs = false;
    this.colorCodeSpeed = false;
    this.isEditLocked = true;
    this.turnRateFactor = 0.015;

    // Simulation State
    this.hasInitializedCamera = false;
    this.currentCameraLat = 0;
    this.currentCameraLng = 0;
    this.currentCameraAltitude = 0;
    this.currentCameraHeading = 0;
    this.currentCameraRange = null;
    this.headingAlignRemainingSec = 0;
    this.headingAlignDurationSec = DEPARTURE_HEADING_ALIGN_SEC;

    // Callbacks
    this.onHeadingChange = null;
    this.onCameraChange = null;
    this.onWaypointDragEnd = null;
    this.onMapClick = null;
    this.onTempMarkerDragEnd = null;
    this.tempMarker = null;
  }

  /**
   * Initializes the 3D Map element.
   * @param {Object} mapsNamespace Google Maps namespace
   * @param {Object} center Initial center coordinate { lat, lng, altitude }
   */
  async initialize(mapsNamespace, center = { lat: 40.0150, lng: -105.2705, altitude: 1624 }) {
    this.container.innerHTML = ""; // Clear loader message

    const { Map3DElement, Polyline3DElement, Marker3DElement, Marker3DInteractiveElement } = await google.maps.importLibrary("maps3d");
    this.Map3DElement = Map3DElement;
    this.Polyline3DElement = Polyline3DElement;
    this.Marker3DElement = Marker3DElement;
    this.Marker3DInteractiveElement = Marker3DInteractiveElement;

    this.cameraTilt = 45;
    this.map = new Map3DElement({
      center: { lat: center.lat, lng: center.lng, altitude: center.altitude + 2000 },
      range: this.cameraRange,
      tilt: this.cameraTilt,
      heading: 235,
      mode: "HYBRID"
    });

    this.map.style.width = "100%";
    this.map.style.height = "100%";
    this.map.style.display = "block";

    this.container.appendChild(this.map);

    // Setup Event Listeners for camera/orientation change to drive the compass
    this.map.addEventListener("gmp-headingchange", () => {
      if (this.onHeadingChange && this.map) {
        this.onHeadingChange(this.map.heading);
      }
    });

    this.map.addEventListener("gmp-camerapositionchange", () => {
      if (this.onCameraChange && this.map) {
        this.onCameraChange({
          heading: this.map.heading,
          tilt: this.map.tilt,
        });
      }
    });

    this.map.addEventListener("gmp-click", (e) => {
      if (this.onMapClick && e.position && !this.mapClickListener) {
        this.onMapClick(e.position);
      }
    });

    this.currentTrackMarker = null;
  }

  /**
   * Updates camera configuration parameters dynamically.
   */
  setCameraConfig(range, tilt) {
    this.cameraRange = range;
    this.cameraTilt = tilt;
    
    // Update map immediately if initialized and not in fly-through playback
    if (this.map) {
      this.map.range = range;
      this.map.tilt = tilt;
    }
  }

  /**
   * Toggles the edit lock on all current and future markers.
   */
  setEditLock(isLocked) {
    this.isEditLocked = isLocked;
    this.markers.forEach(marker => {
      marker.gmpDraggable = false;
    });
  }

  /**
   * Clears the current route overlays and markers.
   */
  clear() {
    if (!this.map) return;
    
    // Remove polylines
    this.polylines.forEach((poly) => {
      try {
        this.map.removeChild(poly);
      } catch (e) {
        poly.remove();
      }
    });
    this.polylines = [];

    // Remove markers
    this.markers.forEach((marker) => {
      try {
        this.map.removeChild(marker);
      } catch (e) {
        marker.remove();
      }
    });
    this.markers = [];

    if (this.currentTrackMarker) {
      try {
        this.map.removeChild(this.currentTrackMarker);
      } catch (e) {
        this.currentTrackMarker.remove();
      }
      this.currentTrackMarker = null;
    }

    if (this.activeWarningPolyline) {
      try {
        this.map.removeChild(this.activeWarningPolyline);
      } catch (e) {
        this.activeWarningPolyline.remove();
      }
      this.activeWarningPolyline = null;
    }
    if (this.progressPolyline) {
      try {
        this.map.removeChild(this.progressPolyline);
      } catch (e) {
        this.progressPolyline.remove();
      }
      this.progressPolyline = null;
    }
    this.activeRoute = null;
  }

  /**
   * Clears all layers and resets camera back to the default Boulder view.
   */
  resetToBoulder() {
    this.clear();
    if (this.map) {
      this.map.flyCameraTo({
        endCamera: {
          center: { lat: 40.0150, lng: -105.2705, altitude: 1624 + 2000 },
          range: 1500,
          tilt: 45,
          heading: 235
        },
        durationMillis: 1500
      });
    }
  }

  /**
   * Renders a route's tracks and waypoints on the 3D map.
   * @param {Object} route Route object parsed by gpx-parser
   * @param {boolean} colorCodeClimbs Override settings to toggle climb color code on/off
   * @param {boolean} colorCodeSpeed Override settings to toggle activity speed color code on/off
   */
  async drawRoute(route, colorCodeClimbs = this.colorCodeClimbs, colorCodeSpeed = this.colorCodeSpeed) {
    if (!this.map) return;
    this.clear();
    this.activeRoute = route;
    this.colorCodeClimbs = colorCodeClimbs;
    this.colorCodeSpeed = colorCodeSpeed;

    const { Polyline3DElement, Marker3DElement, Marker3DInteractiveElement } = await google.maps.importLibrary("maps3d");
    this.Polyline3DElement = Polyline3DElement;
    this.Marker3DElement = Marker3DElement;
    this.Marker3DInteractiveElement = Marker3DInteractiveElement;

    const trackpoints = route.trackpoints;
    if (trackpoints.length < 2) return;

    // Calculate bounds to show the full course overhead
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    trackpoints.forEach(pt => {
      if (pt.lat < minLat) minLat = pt.lat;
      if (pt.lat > maxLat) maxLat = pt.lat;
      if (pt.lon < minLon) minLon = pt.lon;
      if (pt.lon > maxLon) maxLon = pt.lon;
    });

    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;
    const latDiff = maxLat - minLat;
    const lngDiff = maxLon - minLon;

    // Convert degree differences to physical meters
    const H = latDiff * 111000;
    const W = lngDiff * 111000 * Math.cos(centerLat * Math.PI / 180);

    let mapWidth = window.innerWidth;
    let mapHeight = window.innerHeight;
    if (this.map) {
      const rect = this.map.getBoundingClientRect();
      if (rect.width && rect.height) {
        mapWidth = rect.width;
        mapHeight = rect.height;
      }
    }

    // 3D Camera FOV vertical constant (safely calibrated to 30 degrees)
    const tanHalfFov = Math.tan((30 / 2) * Math.PI / 180);
    
    // Required camera range to fit height vertically
    const rangeH = H / (2 * tanHalfFov);
    
    // Required camera range to fit width horizontally
    const aspectRatio = mapWidth / mapHeight;
    const rangeW = W / (2 * tanHalfFov * aspectRatio);
    
    // Select largest bounding dimension constraint and add a 50% safety padding margin
    const idealRange = Math.max(5000, Math.max(rangeH, rangeW) * 1.5);

    this.map.center = { lat: centerLat, lng: centerLon, altitude: 0 };
    this.map.range = idealRange;
    this.map.tilt = 0; // Look straight down
    this.map.heading = 0; // North up

    // Downsample trackpoints for 3D rendering to prevent WebGL/Browser hangs on massive files
    // 1000 points is enough for visual fidelity at the macro scale without crashing
    const maxPoints = 1500;
    const step = Math.max(1, Math.floor(trackpoints.length / maxPoints));
    const renderPts = [];
    for (let i = 0; i < trackpoints.length; i += step) {
      renderPts.push(trackpoints[i]);
    }
    // Always include the last point
    if (renderPts[renderPts.length - 1] !== trackpoints[trackpoints.length - 1]) {
      renderPts.push(trackpoints[trackpoints.length - 1]);
    }

    if (colorCodeSpeed && route.hasTimestamps) {
      // Color-code 3D route segments by instantaneous activity speed / pace category
      let currentSegment = [];
      let currentColor = renderPts[0].paceColor || "#3b82f6";

      for (let i = 0; i < renderPts.length; i++) {
        const pt = renderPts[i];
        const ptColor = pt.paceColor || "#3b82f6";

        if (ptColor !== currentColor && currentSegment.length > 0) {
          currentSegment.push({ lat: pt.lat, lng: pt.lon, altitude: 15 });
          this.addPolylineSegment(currentSegment, currentColor);
          currentSegment = [{ lat: pt.lat, lng: pt.lon, altitude: 15 }];
          currentColor = ptColor;
        } else {
          currentSegment.push({ lat: pt.lat, lng: pt.lon, altitude: 15 });
        }
      }

      if (currentSegment.length > 0) {
        this.addPolylineSegment(currentSegment, currentColor);
      }
    } else if (colorCodeClimbs) {
      // Smooth grades using a 10-point moving average to filter GPS wiggles.
      const windowSize = 10;
      const smoothedGrades = new Array(renderPts.length);
      for (let i = 0; i < renderPts.length; i++) {
        let sum = 0;
        let count = 0;
        const start = Math.max(0, i - windowSize / 2);
        const end = Math.min(renderPts.length - 1, i + windowSize / 2);
        for (let j = start; j <= end; j++) {
          sum += renderPts[j].grade || 0;
          count++;
        }
        smoothedGrades[i] = sum / count;
      }

      let currentSegment = [];
      let currentInfo = classifyGradient(smoothedGrades[0]);

      for (let i = 0; i < renderPts.length; i++) {
        const pt = renderPts[i];
        const info = classifyGradient(smoothedGrades[i]);

        if (info.key !== currentInfo.key && currentSegment.length > 0) {
          currentSegment.push({ lat: pt.lat, lng: pt.lon, altitude: 15 });
          this.addPolylineSegment(currentSegment, currentInfo.hex);
          
          currentSegment = [{ lat: pt.lat, lng: pt.lon, altitude: 15 }];
          currentInfo = info;
        } else {
          currentSegment.push({ lat: pt.lat, lng: pt.lon, altitude: 15 });
        }
      }

      if (currentSegment.length > 0) {
        this.addPolylineSegment(currentSegment, currentInfo.hex);
      }
    } else {
      // Standard visualizer: single solid blue/cyan line
      const coords = renderPts.map(pt => ({ lat: pt.lat, lng: pt.lon, altitude: 15 }));
      this.addPolylineSegment(coords, "#00d2ff");
    }

    route.waypoints.forEach((wpt) => {
      const marker = document.createElement("gmp-marker-3d-interactive");
      marker.position = { lat: wpt.lat, lng: wpt.lon, altitude: 5 };
      marker.altitudeMode = "RELATIVE_TO_GROUND";
      marker.extruded = true;
      marker.drawsWhenOccluded = true;
      marker.label = wpt.name;
      marker.waypoint = wpt;
      marker.gmpDraggable = false;

      const svgElement = parseSvgStringToElement(getWaypointSvgString(wpt));
      svgElement.style.cursor = "pointer";
      svgElement.style.pointerEvents = "auto";

      const template = document.createElement("template");
      template.content.appendChild(svgElement);
      marker.appendChild(template);

      // Click trigger handler
      const triggerClick = (e) => {
        console.log("[map-3d] MARKER CLICK TRIGGERED:", wpt.name, "Event:", e?.type);
        if (e) e.stopPropagation(); // prevent triggering map clicks
        const event = new CustomEvent("waypoint-click", { detail: wpt });
        window.dispatchEvent(event);
      };

      svgElement.addEventListener("click", triggerClick);
      marker.addEventListener("click", triggerClick);
      marker.addEventListener("gmp-click", triggerClick);

      this.map.append(marker);
      this.markers.push(marker);
    });

    // Setup delegated click listeners on the map element to catch clicks on 3D markers
    if (this.mapClickListener) {
      this.map.removeEventListener("click", this.mapClickListener);
      this.map.removeEventListener("gmp-click", this.mapClickListener);
    }
    
    this.mapClickListener = (e) => {
      if (this.tempMarker && (this.tempMarker === e.target || this.tempMarker.contains(e.target))) return;
      const clickedMarker = this.markers.find(m => m === e.target || m.contains(e.target));
      if (clickedMarker && clickedMarker.waypoint) {
        const evt = new CustomEvent("waypoint-click", { detail: clickedMarker.waypoint });
        window.dispatchEvent(evt);
      } else if (e.position) {
        if (this.onMapClick) this.onMapClick(e.position);
      }
    };

    this.map.addEventListener("gmp-click", this.mapClickListener);

    // Create scrubbing tracker cursor at the last known trackpoint progress index
    const cursorIdx = Math.min(Math.max(0, this.currentTrackpointIndex || 0), trackpoints.length - 1);
    const cursorPt = trackpoints[cursorIdx] || trackpoints[0];
    this.currentTrackMarker = new this.Marker3DElement({
      position: { lat: cursorPt.lat, lng: cursorPt.lng !== undefined ? cursorPt.lng : cursorPt.lon, altitude: 35 },
      altitudeMode: "RELATIVE_TO_GROUND",
      extruded: true,
      drawsWhenOccluded: true
    });

    const cursorSvg = createSvgDot("#ffeb3b", 28);
    const template = document.createElement("template");
    template.content.appendChild(cursorSvg);
    this.map.append(this.currentTrackMarker);
    this.updateProgressPolyline(cursorIdx);
  }

  /**
   * Helper to draw a single 3D polyline segment.
   */
  addPolylineSegment(coordinates, strokeColor) {
    if (!this.Polyline3DElement || !coordinates || coordinates.length < 2) return;
    const poly = new this.Polyline3DElement({
      strokeColor: strokeColor,
      strokeWidth: 4,
      altitudeMode: "CLAMP_TO_GROUND",
      path: coordinates
    });
    poly.originalColor = strokeColor;
    this.map.append(poly);
    this.polylines.push(poly);
  }

  /**
   * Updates the wide progress polyline underneath the route up to the current trackpoint.
   * Handles multi-loop courses cleanly by rendering progress from the start of the current loop,
   * with lap-specific distinct coloring so overlapping laps are unmistakable.
   */
  updateProgressPolyline(trkptIndex) {
    // Suppressed: multi-lap progress line rendering disabled for now per user feedback
    if (this.progressPolyline && this.map) {
      try {
        this.map.removeChild(this.progressPolyline);
      } catch (e) {
        if (typeof this.progressPolyline.remove === "function") this.progressPolyline.remove();
      }
      this.progressPolyline = null;
    }
    return;
    if (!this.Polyline3DElement || !this.map || !this.activeRoute || !this.activeRoute.trackpoints) return;
    const pts = this.activeRoute.trackpoints;
    const currentPt = pts[trkptIndex] || pts[0];
    if (!currentPt) return;

    const currentDist = currentPt.dist_m || 0;

    let loopStartIdx = 0;
    let loopEndIdx = trkptIndex;
    let loopIndex = 0;

    // Detect multi-loop crossing (e.g. total distance > 30km or explicit passes)
    if (this.activeRoute.totalDistance > 30000) {
      // Loop length for Ruff Terrain 50-miler / dirty bismark laps (~24,115 meters or ~14.98 miles)
      const loopLen = 24115.72;
      loopIndex = Math.floor(currentDist / (loopLen - 50));
      const loopStartDist = loopIndex * loopLen;

      for (let i = 0; i <= trkptIndex; i++) {
        if (pts[i].dist_m >= loopStartDist) {
          loopStartIdx = i;
          break;
        }
      }
    }

    // Distinct vibrant progress color per lap to cleanly handle multiple crossings of the same course
    const loopColors = ["#f59e0b", "#10b981", "#ec4899", "#a855f7", "#3b82f6"];
    const activeColor = loopColors[loopIndex % loopColors.length];

    // Downsample points for high-performance 3D rendering
    const step = Math.max(1, Math.floor((loopEndIdx - loopStartIdx) / 120));
    const pathCoords = [];
    for (let i = loopStartIdx; i <= loopEndIdx; i += step) {
      const pt = pts[i];
      if (pt && typeof pt.lat === "number" && (typeof pt.lon === "number" || typeof pt.lng === "number")) {
        pathCoords.push({ lat: pt.lat, lng: pt.lon !== undefined ? pt.lon : pt.lng, altitude: 12 });
      }
    }
    if (loopEndIdx > loopStartIdx && pts[loopEndIdx]) {
      const pt = pts[loopEndIdx];
      if (pt && typeof pt.lat === "number" && (typeof pt.lon === "number" || typeof pt.lng === "number")) {
        pathCoords.push({ lat: pt.lat, lng: pt.lon !== undefined ? pt.lon : pt.lng, altitude: 12 });
      }
    }

    // Google Maps 3D WebGL requires at least 2 coordinates in a Polyline3DElement path
    if (pathCoords.length < 2) {
      if (pathCoords.length === 1) {
        pathCoords.push(pathCoords[0]);
      } else {
        return;
      }
    }

    if (!this.progressPolyline) {
      this.progressPolyline = new this.Polyline3DElement({
        strokeColor: activeColor,
        strokeWidth: 14,
        altitudeMode: "CLAMP_TO_GROUND",
        path: pathCoords
      });
      this.map.append(this.progressPolyline);
    } else {
      if (this.progressPolyline.strokeColor !== activeColor) {
        this.progressPolyline.strokeColor = activeColor;
      }
      this.progressPolyline.path = pathCoords;
    }
  }

  /**
   * Updates an individual waypoint marker and progress indicator without resetting map camera or range.
   */
  updateWaypointMarkerPosition(wpt, newPos, trkptIndex = null) {
    if (!this.markers) return;
    const marker = this.markers.find(m => m.waypoint === wpt);
    if (marker) {
      marker.position = { lat: newPos.lat, lng: newPos.lon || newPos.lng, altitude: 5 };
    }
    if (trkptIndex !== null && this.activeRoute && this.activeRoute.trackpoints[trkptIndex]) {
      const pt = this.activeRoute.trackpoints[trkptIndex];
      if (this.currentTrackMarker) {
        this.currentTrackMarker.position = { lat: pt.lat, lng: pt.lon, altitude: 35 };
      }
      this.currentTrackpointIndex = trkptIndex;
      this.updateProgressPolyline(trkptIndex);
    }
  }

  /**
   * Synchronizes map view / camera target to a specific trackpoint by index.
   * @param {number} trkptIndex Trackpoint index to snap to
   * @param {boolean} smooth True if using camera flyTo animation, false for instantaneous jump
   * @param {Object} [options] Optional camera overrides `{ range, heading }`
   */
  syncToTrackpoint(trkptIndex, smooth = false, options = {}) {
    if (!this.map || !this.activeRoute) return;
    const pt = this.activeRoute.trackpoints[trkptIndex];
    if (!pt) return;

    this.currentTrackpointIndex = trkptIndex;
    this.updateProgressPolyline(trkptIndex);

    if (this.currentTrackMarker) {
      this.currentTrackMarker.position = { lat: pt.lat, lng: pt.lon, altitude: 35 };
    }

    const resolvedRange = Number.isFinite(options.range) ? options.range : this.cameraRange;
    const resolvedHeading = Number.isFinite(options.heading) ? options.heading : (Number.isFinite(this.map.heading) ? this.map.heading : 0);

    this.hasInitializedCamera = true;
    this.currentCameraLat = pt.lat;
    this.currentCameraLng = pt.lon;
    this.currentCameraAltitude = pt.ele;
    this.currentCameraRange = resolvedRange;
    this.currentCameraHeading = resolvedHeading;
    this.headingAlignRemainingSec = 0;

    const targetCamera = {
      center: { lat: pt.lat, lng: pt.lon, altitude: pt.ele },
      range: resolvedRange,
      tilt: this.cameraTilt,
      heading: resolvedHeading,
    };

    if (smooth) {
      this.map.flyCameraTo({
        endCamera: targetCamera,
        durationMillis: 800,
      });
    } else {
      this.map.center = targetCamera.center;
      this.map.range = targetCamera.range;
      this.map.tilt = targetCamera.tilt;
      this.map.heading = targetCamera.heading;
    }
  }

  /**
   * Primes the follow camera when starting or resuming playback so any active
   * flyTo finishes cleanly, heading rapidly but smoothly aligns with the
   * departing trail direction (including 180-degree turnarounds), and range
   * picks up seamlessly without an abrupt jump.
   *
   * @param {Object} pt Starting trackpoint `{lat, lon, ele}`
   * @param {number} targetHeading Departing bearing in degrees [0, 360)
   * @param {number} [targetRange=SWOOP_MIN_RANGE_M] Initial target range in meters
   */
  prepareForDeparture(pt, targetHeading, targetRange = SWOOP_MIN_RANGE_M) {
    if (!this.map || !pt) return;
    if (typeof this.map.stopCameraAnimation === "function") {
      this.map.stopCameraAnimation();
    }

    this.hasInitializedCamera = true;
    this.currentCameraLat = pt.lat;
    this.currentCameraLng = pt.lon;
    this.currentCameraAltitude = pt.ele;
    this.currentCameraHeading = Number.isFinite(this.map.heading) ? this.map.heading : targetHeading;
    this.currentCameraRange = (Number.isFinite(this.map.range) && this.map.range > 0)
      ? this.map.range
      : targetRange;
    this.headingAlignDurationSec = DEPARTURE_HEADING_ALIGN_SEC;
    this.headingAlignRemainingSec = DEPARTURE_HEADING_ALIGN_SEC;
  }

  /**
   * Smoothly animates map camera along the route for fly-through showcase using bungee physics.
   * @param {Object} pt Trackpoint coordinate `{lat, lon, ele}`
   * @param {number} targetHeading Math heading angle looking forward
   * @param {number} [speedScale=1] Playback speed slider multiplier
   * @param {Object} [options] Optional per-frame overrides `{ targetRange, dt }`
   * @returns {number|undefined} The camera range (meters) applied on this frame
   */
  updateCamera(pt, targetHeading, speedScale = 1, options = {}) {
    if (!this.map || !pt) return undefined;

    if (pt && typeof pt.index === "number") {
      this.currentTrackpointIndex = Math.floor(pt.index);
    }

    if (this.currentTrackMarker) {
      this.currentTrackMarker.position = { lat: pt.lat, lng: pt.lon, altitude: 35 };
    }
    this.updateProgressPolyline(this.currentTrackpointIndex);

    const safeDt = Number.isFinite(options.dt) ? Math.max(0.001, Math.min(0.1, options.dt)) : (1 / 60);
    const desiredRange = Number.isFinite(options.targetRange) ? options.targetRange : this.cameraRange;

    if (!this.hasInitializedCamera) {
      this.hasInitializedCamera = true;
      this.currentCameraLat = pt.lat;
      this.currentCameraLng = pt.lon;
      this.currentCameraAltitude = pt.ele;
      this.currentCameraHeading = targetHeading;
      this.currentCameraRange = desiredRange;
    }

    // Apply a loose "bungee" lerp to the camera's focal point.
    // This creates a soft deadzone/hysteresis so the camera isn't jerked around 
    // by every tiny GPS deviation, giving the marker room to move.
    const avgSpacing = this.activeRoute?.avgSpacing || 10;
    // Scale tracking speed based on average spacing to handle sparse routes gracefully
    const centerFactor = Math.min(0.25, 0.05 + (avgSpacing > 30 ? 0.10 : 0));
    
    // Scale down the turn rate factor in inverse proportion to the square root of the playback speed scale
    const baseTurnFactor = Math.min(0.12, this.turnRateFactor + (avgSpacing > 30 ? 0.05 : 0));
    const cruiseTurnFactor = baseTurnFactor / Math.sqrt(Math.max(1, speedScale));

    // Temporarily boost heading alignment right after departing a stop so the camera
    // rotates smoothly into the outbound bearing, then eases back into cruise damping.
    let turnFactor = cruiseTurnFactor;
    if (this.headingAlignRemainingSec > 0) {
      const alignWeight = smootherstep(this.headingAlignRemainingSec / this.headingAlignDurationSec);
      const fastAlignFactor = 1 - Math.exp(-6.0 * safeDt);
      turnFactor = cruiseTurnFactor + (Math.max(cruiseTurnFactor, fastAlignFactor) - cruiseTurnFactor) * alignWeight;
      this.headingAlignRemainingSec = Math.max(0, this.headingAlignRemainingSec - safeDt);
    }

    this.currentCameraLat += (pt.lat - this.currentCameraLat) * centerFactor;
    this.currentCameraLng += (pt.lon - this.currentCameraLng) * centerFactor;
    this.currentCameraAltitude += (pt.ele - this.currentCameraAltitude) * centerFactor;

    this.currentCameraHeading = slerpHeading(this.currentCameraHeading, targetHeading, turnFactor);

    if (this.currentCameraRange === null || !Number.isFinite(this.currentCameraRange)) {
      this.currentCameraRange = desiredRange;
    } else {
      const rangeFactor = 1 - Math.exp(-10.0 * safeDt);
      this.currentCameraRange += (desiredRange - this.currentCameraRange) * rangeFactor;
    }

    this.map.center = { lat: this.currentCameraLat, lng: this.currentCameraLng, altitude: this.currentCameraAltitude };
    this.map.range = this.currentCameraRange;
    this.map.tilt = this.cameraTilt;
    this.map.heading = this.currentCameraHeading;
    return this.currentCameraRange;
  }

  /**
   * Clears any active safety warning highlight polyline from the 3D map.
   */
  clearWarningHighlight() {
    if (this.activeWarningPolyline) {
      try {
        this.map.removeChild(this.activeWarningPolyline);
      } catch (e) {
        try {
          this.activeWarningPolyline.remove();
        } catch (err) {}
      }
      this.activeWarningPolyline = null;
    }
  }

  /**
   * Highlights a safety warning segment with a thicker polyline outline on the 3D map
   * and smoothly pans/zooms the camera to focus on it.
   * @param {Object} warn Warning object from activeRoute.warnings
   */
  highlightWarning(warn) {
    if (!this.map || !this.activeRoute) return;

    // 1. Clear previous warning highlight
    if (this.activeWarningPolyline) {
      try {
        this.map.removeChild(this.activeWarningPolyline);
      } catch (e) {
        this.activeWarningPolyline.remove();
      }
      this.activeWarningPolyline = null;
    }

    const trackpoints = this.activeRoute.trackpoints;
    // Extract points within the warning range
    const warnPts = trackpoints.filter(pt => pt.dist_m >= warn.startDist && pt.dist_m <= warn.endDist);
    if (warnPts.length === 0) return;

    // 2. Select color matching the alert warning
    const strokeColor = warn.colorHex || "rgba(245, 158, 11, 0.8)";

    // 3. Create a thick highlight polyline
    if (!this.Polyline3DElement) return;
    this.activeWarningPolyline = new this.Polyline3DElement({
      strokeColor: strokeColor,
      strokeWidth: 6,
      altitudeMode: "CLAMP_TO_GROUND",
      path: warnPts.map(pt => ({ lat: pt.lat, lng: pt.lon, altitude: 10 }))
    });
    
    this.map.append(this.activeWarningPolyline);

    // 4. Calculate bounds of the warning segment to fit the camera
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    warnPts.forEach(pt => {
      if (pt.lat < minLat) minLat = pt.lat;
      if (pt.lat > maxLat) maxLat = pt.lat;
      if (pt.lon < minLon) minLon = pt.lon;
      if (pt.lon > maxLon) maxLon = pt.lon;
    });

    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon) / 2;
    const latDiff = maxLat - minLat;
    const lngDiff = maxLon - minLon;

    // Convert degree differences to physical meters
    const H = latDiff * 111000;
    const W = lngDiff * 111000 * Math.cos(centerLat * Math.PI / 180);

    let mapWidth = window.innerWidth;
    let mapHeight = window.innerHeight;
    const rect = this.map.getBoundingClientRect();
    if (rect.width && rect.height) {
      mapWidth = rect.width;
      mapHeight = rect.height;
    }

    const tanHalfFov = Math.tan((30 / 2) * Math.PI / 180);
    const rangeH = H / (2 * tanHalfFov);
    const aspectRatio = mapWidth / mapHeight;
    const rangeW = W / (2 * tanHalfFov * aspectRatio);
    
    // Safety margin 1.5x, but clamp minimum range to 1000m for viewability
    const idealRange = Math.max(1000, Math.max(rangeH, rangeW) * 1.5);

    // Compute average elevation of the warning segment to prevent underground camera positioning
    let sumEle = 0;
    warnPts.forEach(pt => {
      sumEle += pt.ele;
    });
    const avgEle = sumEle / warnPts.length;

    let targetHeading = this.map.heading || 0;
    if (warnPts.length >= 2) {
      const firstPt = warnPts[0];
      const lastPt = warnPts[warnPts.length - 1];
      if (firstPt && lastPt && (firstPt.lat !== lastPt.lat || firstPt.lon !== lastPt.lon)) {
        targetHeading = calculateBearing(firstPt.lat, firstPt.lon, lastPt.lat, lastPt.lon);
      }
    }

    // Smoothly fly camera to show the warning segment oriented along direction of travel
    this.map.flyCameraTo({
      endCamera: {
        center: { lat: centerLat, lng: centerLon, altitude: avgEle },
        range: idealRange,
        tilt: 55, // Cinematic tilt to show route pointing away into horizon
        heading: targetHeading
      },
      durationMillis: 1500
    });
  }

  /**
   * Displays a temporary draggable marker at the specified coordinate for new waypoint placement.
   */
  showTemporaryMarker(pos) {
    this.removeTemporaryMarker();

    this.tempMarker = new this.Marker3DInteractiveElement({
      position: { lat: pos.lat, lng: pos.lng !== undefined ? pos.lng : pos.lon, altitude: 5 },
      altitudeMode: "RELATIVE_TO_GROUND",
      extruded: true,
      drawsWhenOccluded: true
    });
    this.tempMarker.gmpDraggable = true;

    const svgElement = parseSvgStringToElement(getTempMarkerSvg());
    const template = document.createElement("template");
    template.content.appendChild(svgElement);
    this.tempMarker.appendChild(template);

    this.tempMarker.addEventListener("gmp-dragend", () => {
      const newPos = { lat: this.tempMarker.position.lat, lng: this.tempMarker.position.lng };
      if (this.onTempMarkerDragEnd) {
        this.onTempMarkerDragEnd(newPos);
      }
    });

    this.map.append(this.tempMarker);
  }

  /**
   * Removes the temporary placement marker from the map.
   */
  removeTemporaryMarker() {
    if (this.tempMarker) {
      try {
        this.map.removeChild(this.tempMarker);
      } catch (e) {
        // ignore
      }
      this.tempMarker = null;
    }
  }


}

/**
 * Helper to generate the temporary orange placement pin SVG.
 */
function getTempMarkerSvg() {
  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24">
      <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z" fill="#f97316" stroke="#ffffff" stroke-width="1.5" />
    </svg>
  `;
}

/**
 * Generates a premium custom vector SVG string representing the type of waypoint.
 * Supports Start, Finish, First Aid/Medical, Water, Food/Aid Station, and Default markers.
 * @param {Object} wpt Waypoint details
 * @returns {string} SVG XML string
 */
function getWaypointSvgString(wpt) {
  const sym = (wpt.sym || "").toLowerCase();
  const name = (wpt.name || "").toLowerCase();
  const station = wpt.extensions?.station;
  const services = station?.services || {};

  let type = "waypoint"; // Default

  if (name === "start" || sym.includes("start")) {
    type = "start";
  } else if (name === "finish" || sym.includes("finish") || sym.includes("checkered")) {
    type = "finish";
  } else if (services.medical || sym.includes("medical") || sym.includes("first aid") || sym.includes("hospital") || sym.includes("aid")) {
    type = "medical";
  } else if (services.food || services.hot_food || sym.includes("food") || sym.includes("restaurant")) {
    type = "food";
  } else if (services.water || services.unmanaged_water || sym.includes("water") || sym.includes("drop") || sym.includes("spring")) {
    type = "water";
  } else if (station?.type === "aid-station" || sym.includes("station") || sym.includes("aid")) {
    type = "aid-station";
  }

  let bg = "#ffb834"; // default orange-yellow
  let icon = "";

  if (type === "start") {
    bg = "#10b981"; // Emerald Green
    icon = `<path d="M15 12l9 6-9 6z" fill="white" />`;
  } else if (type === "finish") {
    bg = "#ef4444"; // Red
    icon = `
      <path d="M12 10h12v10H12z" fill="white" />
      <path d="M12 10h3v3h-3zm6 0h3v3h-3zm-3 3h3v3h-3zm6 0h3v3h-3zm-6 3h3v3h-3zm6 0h3v3h-3z" fill="black" />
      <path d="M11 9h1v18h-1z" fill="white" />
    `;
  } else if (type === "medical") {
    bg = "#f43f5e"; // Rose Red
    icon = `<path d="M16 11h4v5h5v4h-5v5h-4v-5h-5v-4h5z" fill="white" />`;
  } else if (type === "food" || type === "aid-station") {
    bg = "#8b5cf6"; // Royal Purple
    icon = `
      <path d="M12 11v6h2v-6h-2zm3-2v8h1.5v-8H15zm4 2v6h2v-6h-2zm-8-3h11a1 1 0 0 1 1 1v12a2 2 0 0 1-2 2H11a2 2 0 0 1-2-2V10a1 1 0 0 1 1-1z" fill="none" stroke="white" stroke-width="2" />
      <path d="M13 13v4m5-4v4" stroke="white" stroke-width="1.5" stroke-linecap="round" />
    `;
  } else if (type === "water") {
    bg = "#06b6d4"; // Cyan
    icon = `<path d="M18 11c0 0-5 5.5-5 8.5a5 5 0 0 0 10 0c0-3-5-8.5-5-8.5z" fill="white" />`;
  } else {
    bg = "#3b82f6"; // Blue
    icon = `<circle cx="18" cy="18" r="4.5" fill="white" />`;
  }

  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">
      <defs>
        <filter id="marker-shadow" x="-20%" y="-20%" width="140%" height="140%">
          <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#000000" flood-opacity="0.4"/>
        </filter>
      </defs>
      <circle cx="18" cy="18" r="14" fill="${bg}" stroke="#ffffff" stroke-width="2.5" filter="url(#marker-shadow)" />
      ${icon}
    </svg>
  `;
}
