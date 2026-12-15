import { test, describe } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { parseGPX, parseKML, getMetricsForPoint, classifyGradient, computeSectorGradient, calculateWarnings, autoSegmentCourse, solveBackwardPacing, saveRunnerProfile, deleteRunnerProfile, getRunnerProfiles, isDefaultRunnerProfile, DEFAULT_RUNNER_PROFILES, solvePacingTriangle, computeActivityTelemetry, classifyActivityPace, getInterpolatedPointByTime, decodeXmlText, detectWaypointPasses, flattenWaypointPasses, recalculateRouteMetrics, isPacerAllowedForPass, syncStationPacerAccessibility, reconcileCourse, serializeGPX } from "../src/gpx-parser.js";
import { writeGPX } from "../src/gpx-writer.js";
import { GEMINI_RESPONSE_SCHEMA } from "../src/gemini-client.js";
import { getWeatherConditionStyle, getElapsedHoursAtDistance, getWeatherWindowDetails } from "../src/fetch-weather.js";
import { parseCalibrationTrack, deriveFatigueDecayLambda, buildEmpiricalProfile } from "../src/empirical-calibration.js";
import { classifyPace } from "../src/gradient-bars.js";
import { Map3DController, computeSwoopCameraRange, computeRangeScaledSpeed, slerpHeading, SWOOP_MIN_RANGE_M, SWOOP_MAX_RANGE_M, DEFAULT_SWOOP_RAMP_DIST_M, SWOOP_SPEED_REF_RANGE_M, METERS_PER_FOOT } from "../src/map-3d.js";

describe("GPX Parser & Writer Tests", () => {
  
  test("Fallback services inference from waypoint description", () => {
    const mockGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>Test Course</name>
  </metadata>
  <wpt lat="45.0" lon="6.0">
    <ele>1000.0</ele>
    <name>Aid Station Alpha</name>
    <desc>**Food, Water, Bathroom**</desc>
  </wpt>
  <wpt lat="45.1" lon="6.1">
    <ele>1200.0</ele>
    <name>Col de Test</name>
    <desc>A beautiful high mountain pass</desc>
  </wpt>
  <trk>
    <trkseg>
      <trkpt lat="45.0" lon="6.0"><ele>1000.0</ele></trkpt>
      <trkpt lat="45.1" lon="6.1"><ele>1200.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mockGpx, "imperial");
    
    assert.strictEqual(route.waypoints.length, 2);
    assert.strictEqual(route.minElevation, 1000.0);
    assert.strictEqual(route.maxElevation, 1200.0);
    
    // First waypoint (Aid Station)
    const wpt1 = route.waypoints[0];
    assert.strictEqual(wpt1.name, "Aid Station Alpha");
    assert.strictEqual(wpt1.sym, "icons/aid_station.svg");
    assert.ok(wpt1.extensions?.station);
    assert.strictEqual(wpt1.extensions.station.type, "segmenting");
    assert.strictEqual(wpt1.extensions.station.subtype, "aid_station");
    assert.strictEqual(wpt1.extensions.station.services.water, true);
    assert.strictEqual(wpt1.extensions.station.services.food, true);
    assert.strictEqual(wpt1.extensions.station.services.toilets, true);

    // Second waypoint (Summit)
    const wpt2 = route.waypoints[1];
    assert.strictEqual(wpt2.name, "Col de Test");
    assert.strictEqual(wpt2.sym, "icons/summit.svg");
    assert.ok(wpt2.extensions?.station);
    assert.strictEqual(wpt2.extensions.station.type, "informational");
    assert.strictEqual(wpt2.extensions.station.subtype, "summit");
    assert.strictEqual(wpt2.extensions.station.services.water, false);
  });

  test("Multiple tracks parsed as segments", () => {
    const mockMultiTrkGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Segment One</name>
    <desc>The warmup climb</desc>
    <trkseg>
      <trkpt lat="45.0" lon="6.0"><ele>1000.0</ele></trkpt>
      <trkpt lat="45.05" lon="6.05"><ele>1100.0</ele></trkpt>
    </trkseg>
  </trk>
  <trk>
    <name>Segment Two</name>
    <desc>The technical descent</desc>
    <trkseg>
      <trkpt lat="45.05" lon="6.05"><ele>1100.0</ele></trkpt>
      <trkpt lat="45.1" lon="6.1"><ele>1200.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mockMultiTrkGpx, "imperial");
    
    assert.strictEqual(route.segments.length, 2);
    
    // Segment 1
    assert.strictEqual(route.segments[0].name, "Segment One");
    assert.strictEqual(route.segments[0].desc, "The warmup climb");
    assert.strictEqual(route.segments[0].startIndex, 0);
    assert.strictEqual(route.segments[0].endIndex, 1);
    
    // Segment 2
    assert.strictEqual(route.segments[1].name, "Segment Two");
    assert.strictEqual(route.segments[1].desc, "The technical descent");
    assert.strictEqual(route.segments[1].startIndex, 2);
    assert.strictEqual(route.segments[1].endIndex, 3);
  });

  test("GPX Writer preserves multi-segment serialization", () => {
    const mockRoute = {
      name: "TMB Test",
      description: "TMB description",
      waypoints: [
        {
          lat: 45.0,
          lon: 6.0,
          ele: 1000.0,
          name: "Start Line",
          sym: "icons/start.svg",
          desc: "Start description",
          extensions: {
            station: {
              id: "start",
              type: "segmenting",
              subtype: "aid_station",
              passes: [{ num: 1, dist_m: 0, label: "Start" }]
            }
          }
        }
      ],
      trackpoints: [
        { lat: 45.0, lon: 6.0, ele: 1000.0 },
        { lat: 45.1, lon: 6.1, ele: 1100.0 }
      ],
      segments: [
        {
          name: "Segment One",
          desc: "Description One",
          startIndex: 0,
          endIndex: 1
        }
      ]
    };

    const xml = writeGPX(mockRoute);
    
    // Assert it contains trk with name Segment One and desc Description One
    assert.ok(xml.includes("<trk>"));
    assert.ok(xml.includes("<name>Segment One</name>"));
    assert.ok(xml.includes("<desc>Description One</desc>"));
  });

  test("Deduplicates/excludes <ca:passes> container matching in passRegex", () => {
    const mockGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1" xmlns:ca="http://coursearchitect.com/schema/v1">
  <wpt lat="45.0" lon="6.0">
    <name>Start</name>
    <extensions>
      <ca:station type="segmenting" id="start" subtype="aid_station">
        <ca:passes>
          <ca:pass num="1" dist_m="0.0" label="Start"/>
        </ca:passes>
      </ca:station>
    </extensions>
  </wpt>
  <trk>
    <trkseg>
      <trkpt lat="45.0" lon="6.0"><ele>1000.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mockGpx, "imperial");
    const wpt = route.waypoints[0];
    const passes = wpt.extensions.station.passes;
    assert.strictEqual(passes.length, 1);
    assert.strictEqual(passes[0].label, "Start");
  });

  test("Sorts waypoints by course distance chronologically", () => {
    const mockGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="45.2" lon="6.2">
    <name>Finish Line</name>
  </wpt>
  <wpt lat="45.0" lon="6.0">
    <name>Start Line</name>
  </wpt>
  <wpt lat="45.1" lon="6.1">
    <name>Midpoint Aid</name>
  </wpt>
  <trk>
    <trkseg>
      <trkpt lat="45.0" lon="6.0"><ele>1000.0</ele></trkpt>
      <trkpt lat="45.1" lon="6.1"><ele>1100.0</ele></trkpt>
      <trkpt lat="45.2" lon="6.2"><ele>1200.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mockGpx, "imperial");
    
    assert.strictEqual(route.waypoints.length, 3);
    assert.strictEqual(route.waypoints[0].name, "Start Line");
    assert.strictEqual(route.waypoints[1].name, "Midpoint Aid");
    assert.strictEqual(route.waypoints[2].name, "Finish Line");
  });

  test("Weather condition styles mappings", () => {
    const clearStyle = getWeatherConditionStyle("CLEAR");
    assert.strictEqual(clearStyle.emoji, "☀️");
    assert.strictEqual(clearStyle.label, "Clear");

    const cloudyStyle = getWeatherConditionStyle("CLOUDY");
    assert.strictEqual(cloudyStyle.emoji, "☁️");
    assert.strictEqual(cloudyStyle.label, "Cloudy");

    const rainStyle = getWeatherConditionStyle("RAIN");
    assert.strictEqual(rainStyle.emoji, "🌧️");
    assert.strictEqual(rainStyle.label, "Rain");

    const unknownStyle = getWeatherConditionStyle("UNKNOWN_WEATHER_TYPE");
    assert.strictEqual(unknownStyle.emoji, "🌡️");
    assert.strictEqual(unknownStyle.label, "UNKNOWN WEATHER TYPE");
  });

  test("getElapsedHoursAtDistance with linear fallback", () => {
    const route = {
      totalDistance: 10000 // 10km
    };
    
    // Progress at 0m (start) should be 0 hrs
    assert.strictEqual(getElapsedHoursAtDistance(route, 0, 4.0), 0);
    
    // Progress halfway (5000m) should be 2.0 hrs for a 4.0 hr duration
    assert.strictEqual(getElapsedHoursAtDistance(route, 5000, 4.0), 2.0);
    
    // Progress at end (10000m) should be 4.0 hrs
    assert.strictEqual(getElapsedHoursAtDistance(route, 10000, 4.0), 4.0);

    // Verify it handles custom durations (e.g. 14.5 hours) correctly
    assert.strictEqual(getElapsedHoursAtDistance(route, 5000, 14.5), 7.25);
    assert.strictEqual(getElapsedHoursAtDistance(route, 10000, 14.5), 14.5);
  });

  test("getElapsedHoursAtDistance with active execution plan", () => {
    const route = {
      totalDistance: 16093.44, // 10 miles in meters
      executionPlan: {
        startTime: "06:00",
        targetDurationHrs: 2.0,
        sectors: [
          {
            start_dist_m: 0,
            end_dist_m: 8046.72, // Mile 0 to 5
            target_pace_min: 10 // 10 min/mi
          },
          {
            start_dist_m: 8046.72,
            end_dist_m: 16093.44, // Mile 5 to 10
            target_pace_min: 12 // 12 min/mi
          }
        ]
      }
    };

    // At 0m (start), should be 0 hrs
    assert.strictEqual(getElapsedHoursAtDistance(route, 0, 4.0), 0);

    // At Mile 5 (8046.72m), should be 5 miles * (10 min/mi) = 50 mins = 0.8333 hrs
    const halfHrs = getElapsedHoursAtDistance(route, 8046.72, 4.0);
    assert.ok(Math.abs(halfHrs - (50 / 60)) < 0.001);

    // At Mile 10 (16093.44m), should be 50 mins + 5 miles * (12 min/mi) = 50 + 60 = 110 mins = 1.8333 hrs
    const totalHrs = getElapsedHoursAtDistance(route, 16093.44, 4.0);
    assert.ok(Math.abs(totalHrs - (110 / 60)) < 0.001);
  });

  test("getElapsedHoursAtDistance with distance overflow beyond final sector", () => {
    const route = {
      totalDistance: 16093.44, // 10 miles in meters
      executionPlan: {
        startTime: "06:00",
        targetDurationHrs: 2.0,
        sectors: [
          {
            start_dist_m: 0,
            end_dist_m: 8046.72, // Mile 0 to 5
            target_pace_min: 10 // 10 min/mi
          },
          {
            start_dist_m: 8046.72,
            end_dist_m: 16093.44, // Mile 5 to 10
            target_pace_min: 12 // 12 min/mi
          }
        ]
      }
    };

    // Cumulative time at the end of the last sector (16093.44m, 10 miles) is 110 mins.
    // If we request time at Mile 11 (17702.78m), which is 1 mile past the last sector's end,
    // it should add 1 mile * (12 min/mi) = 12 mins.
    // Total should be 110 + 12 = 122 mins = 2.0333 hrs.
    const distMile11 = 16093.44 + 1609.344;
    const elapsedHrs = getElapsedHoursAtDistance(route, distMile11, 4.0);
    assert.ok(Math.abs(elapsedHrs - (122 / 60)) < 0.001);
  });

  test("getWeatherWindowDetails scaling and range calculations", () => {
    const route = {
      totalDistance: 10000
    };
    const now = Date.now();
    const forecastData = {
      forecastHours: [
        { time: new Date(now - 3600000 * 2).toISOString(), temperature: { degrees: 10 } }, // -2h
        { time: new Date(now - 3600000).toISOString(), temperature: { degrees: 12 } },     // -1h
        { time: new Date(now).toISOString(), temperature: { degrees: 15 } },               // 0h (closest)
        { time: new Date(now + 3600000).toISOString(), temperature: { degrees: 18 } },     // +1h
        { time: new Date(now + 3600000 * 2).toISOString(), temperature: { degrees: 20 } }, // +2h
        { time: new Date(now + 3600000 * 3).toISOString(), temperature: { degrees: 22 } }  // +3h
      ]
    };

    // 1. Waypoint at the start of the course (dist = 0): should yield a 2-hour window
    // Center at index 2 (now). halfBefore for W=2 is Math.floor(1/2) = 0.
    // Window starts at index 2 (now) and has length 2: indexes [2, 3] (now, +1h).
    // Min temperature: 15, Max: 18. Window size: 2.
    const startDetails = getWeatherWindowDetails(route, 0, forecastData, now);
    assert.ok(startDetails);
    assert.strictEqual(startDetails.windowSize, 2);
    assert.strictEqual(startDetails.displayHours.length, 2);
    assert.strictEqual(startDetails.minTemp, 15);
    assert.strictEqual(startDetails.maxTemp, 18);

    // 2. Waypoint at the end of the course (dist = 10000): should yield a 5-hour window
    // Center at index 2 (now). halfBefore for W=5 is Math.floor(4/2) = 2.
    // Window starts at index 2-2=0 (-2h) and has length 5: indexes [0, 1, 2, 3, 4] (-2h, -1h, now, +1h, +2h).
    // Min temperature: 10, Max: 20. Window size: 5.
    const endDetails = getWeatherWindowDetails(route, 10000, forecastData, now);
    assert.ok(endDetails);
    assert.strictEqual(endDetails.windowSize, 5);
    assert.strictEqual(endDetails.displayHours.length, 5);
    assert.strictEqual(endDetails.minTemp, 10);
    assert.strictEqual(endDetails.maxTemp, 20);
  });

  test("getElapsedHoursAtDistance with scaled pacing sectors (simulating bumpArrivalTime)", () => {
    const route = {
      totalDistance: 16093.44, // 10 miles in meters
      executionPlan: {
        startTime: "06:00",
        targetDurationHrs: 2.0,
        sectors: [
          {
            start_dist_m: 0,
            end_dist_m: 8046.72, // Mile 0 to 5
            target_pace_min: 10 // 10 min/mi
          },
          {
            start_dist_m: 8046.72,
            end_dist_m: 16093.44, // Mile 5 to 10
            target_pace_min: 12 // 12 min/mi
          }
        ]
      }
    };

    // Simulate bumping the arrival time at Mile 5 (8046.72m) by +10 minutes:
    // Original elapsed hours at Mile 5 is 50 mins = 0.8333 hrs.
    // New elapsed hours at Mile 5 is 60 mins = 1.0 hr.
    // Scale factor is 60 / 50 = 1.2.
    // Preceding sectors (only Sector 0: start_dist_m < 8046.72) have target_pace_min scaled by 1.2.
    route.executionPlan.sectors[0].target_pace_min *= 1.2; // New pace = 12 min/mi

    // New elapsed hours at Mile 5: should be 5 miles * (12 min/mi) = 60 mins = 1.0 hr.
    const newHalfHrs = getElapsedHoursAtDistance(route, 8046.72, 4.0);
    assert.ok(Math.abs(newHalfHrs - 1.0) < 0.001);

    // Elapsed hours at Mile 10 (16093.44m) should be:
    // 60 mins (sector 1) + 5 miles * (12 min/mi) (sector 2) = 120 mins = 2.0 hrs.
    const newTotalHrs = getElapsedHoursAtDistance(route, 16093.44, 4.0);
    assert.ok(Math.abs(newTotalHrs - 2.0) < 0.001);
  });

  test("GPX Writer and Parser preserve weather and ETA arrival time ranges", () => {
    const mockRoute = {
      name: "Weather Pacing Course",
      description: "Test Course",
      waypoints: [{
        lat: 40.0,
        lon: -105.0,
        ele: 1500,
        name: "Aid Station 1",
        sym: "Aid",
        desc: "Water station",
        extensions: {
          station: {
            type: "segmenting",
            id: "as-1",
            subtype: "aid_station",
            passes: [{
              num: 1,
              dist_m: 5000,
              label: "AS1",
              target_arrival: "10:15",
              eta_earliest: "10:05",
              eta_latest: "10:30",
              weather_cond: "Partly Cloudy",
              weather_temp_c: 18.5
            }]
          }
        }
      }],
      trackpoints: [{ lat: 40.0, lon: -105.0, ele: 1500 }]
    };

    const xml = writeGPX(mockRoute);
    assert.ok(xml.includes('eta_earliest="10:05"'));
    assert.ok(xml.includes('eta_latest="10:30"'));
    assert.ok(xml.includes('weather_cond="Partly Cloudy"'));
    assert.ok(xml.includes('weather_temp_c="18.5"'));

    const restored = parseGPX(xml, "imperial");
    const pass = restored.waypoints[0].extensions.station.passes[0];
    assert.strictEqual(pass.target_arrival, "10:15");
    assert.strictEqual(pass.eta_earliest, "10:05");
    assert.strictEqual(pass.eta_latest, "10:30");
    assert.strictEqual(pass.weather_cond, "Partly Cloudy");
    assert.strictEqual(pass.weather_temp_c, 18.5);
  });

  test("Authoritative ETA calculation for HUD, Waypoint List, and Printed Plan", () => {
    const mockGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="45.1" lon="6.1">
    <ele>1200.0</ele>
    <name>Twin Lakes Aid</name>
    <sym>icons/aid_station.svg</sym>
  </wpt>
  <trk>
    <trkseg>
      <trkpt lat="45.0" lon="6.0"><ele>1000.0</ele></trkpt>
      <trkpt lat="45.1" lon="6.1"><ele>1200.0</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;
    const route = parseGPX(mockGpx, "imperial");
    const metrics = getMetricsForPoint(route, 0);
    assert.ok(metrics.nextAid);
    assert.strictEqual(metrics.nextAid.name, "Twin Lakes Aid");
    assert.strictEqual(typeof metrics.nextAid.absolute_dist_m, "number");
    
    // Verify elapsed hours calculation at aid station
    const elHrs = getElapsedHoursAtDistance(route, metrics.nextAid.absolute_dist_m, 12);
    assert.ok(elHrs >= 0);
  });

  test("Sector terrain serialization and heuristic inference", () => {
    const mockRoute = {
      waypoints: [],
      trackpoints: [{ lat: 40.0, lon: -105.0, ele: 1500 }],
      executionPlan: {
        targetDurationHrs: 12,
        sectors: [{
          start_dist_m: 0,
          end_dist_m: 5000,
          name: "Sugar Loaf Climb",
          terrain: "climb",
          target_pace_min: 15,
          strategy: "Power hike steep climb"
        }, {
          start_dist_m: 5000,
          end_dist_m: 10000,
          name: "Downhill Rush",
          target_pace_min: 8,
          strategy: "Smooth downhill jog"
        }]
      }
    };

    const xml = writeGPX(mockRoute);
    assert.ok(xml.includes('terrain="climb"'));

    const restored = parseGPX(xml, "imperial");
    assert.strictEqual(restored.executionPlan.sectors[0].terrain, "climb");
    assert.strictEqual(restored.executionPlan.sectors[1].terrain, "descend");
  });

  test("User-settable climb gradient classification scale and coloring", () => {
    // Test default classification thresholds
    assert.strictEqual(classifyGradient(1.5).key, "flat");
    assert.strictEqual(classifyGradient(4.0).key, "moderate");
    assert.strictEqual(classifyGradient(6.5).key, "steep");
    assert.strictEqual(classifyGradient(9.0).key, "verysteep");
    assert.strictEqual(classifyGradient(12.0).key, "extreme");
    assert.strictEqual(classifyGradient(-3.0).key, "descent");

    // Test computeSectorGradient
    const mockRoute = {
      trackpoints: [
        { dist_m: 0, ele: 1000 },
        { dist_m: 1000, ele: 1080 } // +80m over 1000m = 8.0% grade
      ]
    };
    const grade = computeSectorGradient(mockRoute, { start_dist_m: 0, end_dist_m: 1000 });
    assert.strictEqual(grade, 8);
    assert.strictEqual(classifyGradient(grade).key, "steep");
  });

  test("Steep descent warnings and unified alert coloring properties", () => {
    const mockRoute = {
      totalDistance: 2000,
      trackpoints: [
        { dist_m: 0, ele: 2000, grade: -10 },
        { dist_m: 500, ele: 1950, grade: -10 },
        { dist_m: 1000, ele: 1850, grade: -10 }
      ]
    };
    calculateWarnings(mockRoute, [], "metric", 8.0);
    assert.ok(mockRoute.warnings);
    const descWarn = mockRoute.warnings.find(w => w.type === "STEEP_DESCENT");
    assert.ok(descWarn);
    assert.strictEqual(descWarn.colorHex, "#10b981");
  });

  test("Day Architect automated course slicer and descent-protected deadline solver", () => {
    const mockRoute = {
      totalDistance: 16093.44,
      waypoints: [{ name: "Aid Alpha", dist_m: 8046.72 }],
      trackpoints: [
        { dist_m: 0, ele: 1000, grade: 8 },
        { dist_m: 8046.72, ele: 1643.7, grade: 8 },
        { dist_m: 16093.44, ele: 1000, grade: -8 }
      ],
      executionPlan: { sectors: [] }
    };

    const sectors = autoSegmentCourse(mockRoute);
    assert.ok(sectors.length >= 2);
    mockRoute.executionPlan.sectors = sectors;

    solveBackwardPacing(2.5, mockRoute, "imperial");
    assert.strictEqual(mockRoute.executionPlan.targetDurationHrs, 2.5);
  });

  test("Granular 6-tier gradient taxonomy differentiates extreme vs moderate climb paces", () => {
    const mockRoute = {
      totalDistance: 12000,
      trackpoints: [
        { dist_m: 0, ele: 0, grade: 3 },
        { dist_m: 5000, ele: 150, grade: 3 },
        { dist_m: 6000, ele: 300, grade: 15 },
        { dist_m: 12000, ele: 1200, grade: 15 }
      ],
      executionPlan: { sectors: [] }
    };
    const sectors = autoSegmentCourse(mockRoute);
    assert.strictEqual(sectors.length, 2);
    assert.ok(sectors[1].target_pace_min > sectors[0].target_pace_min);
  });

  test("Empirical Athlete Calibration parses multi-run telemetry, derives fatigue decay lambda, and extracts brake factor beta", () => {
    const mockGpx1 = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="RuffTerrain">
  <trk><trkseg>
    <trkpt lat="40.0" lon="-105.0"><ele>2000</ele><time>2026-06-22T10:00:00Z</time></trkpt>
    <trkpt lat="40.01" lon="-105.01"><ele>2010</ele><time>2026-06-22T10:05:00Z</time></trkpt>
    <trkpt lat="40.02" lon="-105.02"><ele>2050</ele><time>2026-06-22T10:11:00Z</time></trkpt>
    <trkpt lat="40.03" lon="-105.03"><ele>2100</ele><time>2026-06-22T10:18:00Z</time></trkpt>
    <trkpt lat="40.04" lon="-105.04"><ele>2150</ele><time>2026-06-22T10:26:00Z</time></trkpt>
    <trkpt lat="40.05" lon="-105.05"><ele>2200</ele><time>2026-06-22T10:35:00Z</time></trkpt>
    <trkpt lat="40.06" lon="-105.06"><ele>2250</ele><time>2026-06-22T10:45:00Z</time></trkpt>
    <trkpt lat="40.07" lon="-105.07"><ele>2300</ele><time>2026-06-22T10:56:00Z</time></trkpt>
    <trkpt lat="40.08" lon="-105.08"><ele>2350</ele><time>2026-06-22T11:08:00Z</time></trkpt>
    <trkpt lat="40.09" lon="-105.09"><ele>2400</ele><time>2026-06-22T11:21:00Z</time></trkpt>
    <trkpt lat="40.10" lon="-105.10"><ele>2450</ele><time>2026-06-22T11:35:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;

    const telemetry = parseCalibrationTrack(mockGpx1, "training_run");
    assert.ok(telemetry);
    assert.ok(telemetry.cumulativeVertGainM > 0);

    const profile = buildEmpiricalProfile([telemetry, telemetry], "Dan Hawk Calibrated");
    assert.strictEqual(profile.name, "Dan Hawk Calibrated");
    assert.ok(profile.basePaces.flat > 0);
    assert.ok(profile.enduranceMetrics.fatigueDecayLambda > 0);
  });

  test("Runner profile CRUD operations save new profiles and delete custom profiles", () => {
    const customProfile = {
      id: "profile_test_crud",
      name: "Test CRUD Athlete",
      basePaces: { descent: 8.0, flat: 9.0, moderate: 12.0, steep: 15.0, verysteep: 19.0, extreme: 25.0 },
      restDurationMin: 10
    };
    saveRunnerProfile(customProfile);
    const profilesAfterSave = getRunnerProfiles();
    assert.ok(profilesAfterSave.some(p => p.id === "profile_test_crud"));

    const editedProfile = {
      id: "profile_test_crud",
      name: "Test CRUD Athlete Edited",
      basePaces: { descent: 7.5, flat: 8.5, moderate: 11.0, steep: 14.0, verysteep: 18.0, extreme: 24.0 },
      restDurationMin: 12
    };
    saveRunnerProfile(editedProfile);
    assert.strictEqual(getRunnerProfiles().find(p => p.id === "profile_test_crud").name, "Test CRUD Athlete Edited");

    const descProfile = {
      id: "profile_test_desc",
      name: "Test Desc Athlete",
      description: "High altitude mountain pace tuned for UTMB with heavy pack",
      basePaces: { descent: 8.0, flat: 9.0, moderate: 12.0, steep: 15.0, verysteep: 19.0, extreme: 25.0 },
      restDurationMin: 10
    };
    saveRunnerProfile(descProfile);
    const foundDesc = getRunnerProfiles().find(p => p.id === "profile_test_desc");
    assert.strictEqual(foundDesc.description, "High altitude mountain pace tuned for UTMB with heavy pack");
    deleteRunnerProfile("profile_test_desc");

    deleteRunnerProfile("profile_test_crud");
    const profilesAfterDelete = getRunnerProfiles();
    assert.ok(!profilesAfterDelete.some(p => p.id === "profile_test_crud"));
  });

  test("Diurnal Pacing Triangle deterministically solves finish, start, or proportional terrain pacing", () => {
    const mockRoute = {
      totalDistance: 10000,
      trackpoints: [
        { dist_m: 0, ele: 0, grade: 0 },
        { dist_m: 5000, ele: 0, grade: 0 },
        { dist_m: 10000, ele: 0, grade: -5 }
      ],
      executionPlan: { sectors: [] }
    };

    const now = Date.now();
    const res1 = solvePacingTriangle(["start", "pacing"], now, null, mockRoute, "metric");
    assert.ok(res1);
    assert.ok(res1.finishMs > now);
    assert.strictEqual(res1.proportionalFactor, 1.0);

    const finish = now + 10 * 3600 * 1000;
    const res2 = solvePacingTriangle(["finish", "pacing"], null, finish, mockRoute, "metric");
    assert.ok(res2);
    assert.ok(res2.startMs < finish);

    const start3 = now;
    const finish3 = now + 2.0 * 3600 * 1000;
    const res3 = solvePacingTriangle(["start", "finish"], start3, finish3, mockRoute, "metric");
    assert.ok(res3);
    assert.strictEqual(res3.durationHrs, 2.0);
    assert.ok(res3.proportionalFactor > 0);
  });

  test("GPX course parsing and automated segmentation handle standard GPX files without runtime exceptions", () => {
    const sampleGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Kokopelli">
  <metadata><name>Resilience Test Trail</name><desc>Testing null safe loading</desc></metadata>
  <trk><name>Trail 1</name><trkseg>
    <trkpt lat="39.5" lon="-106.0"><ele>2800</ele><time>2026-07-01T06:00:00Z</time></trkpt>
    <trkpt lat="39.51" lon="-106.01"><ele>2950</ele><time>2026-07-01T06:15:00Z</time></trkpt>
    <trkpt lat="39.52" lon="-106.02"><ele>3100</ele><time>2026-07-01T06:30:00Z</time></trkpt>
  </trkseg></trk>
</gpx>`;
    const route = parseGPX(sampleGpx, "imperial");
    assert.ok(route);
    assert.strictEqual(route.name, "Resilience Test Trail");
    assert.strictEqual(route.description, "Testing null safe loading");
    const segs = autoSegmentCourse(route);
    assert.ok(Array.isArray(segs));
  });

  test("GPX Parser and Writer preserve waypoint photo_url extensions", () => {
    const photoGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Kokopelli">
  <wpt lat="39.5" lon="-106.0">
    <name>Turn Marker</name>
    <extensions>
      <ca:station type="informational" id="wpt-turn">
        <ca:photo_url>data:image/png;base64,iVBORw0KGgo=</ca:photo_url>
      </ca:station>
    </extensions>
  </wpt>
  <trk><name>Track 1</name><trkseg><trkpt lat="39.5" lon="-106.0"><ele>2800</ele></trkpt></trkseg></trk>
</gpx>`;
    const route = parseGPX(photoGpx, "imperial");
    assert.ok(route.waypoints[0].extensions?.station?.photo_url);
    assert.strictEqual(route.waypoints[0].extensions.station.photo_url, "data:image/png;base64,iVBORw0KGgo=");

    const outXml = writeGPX(route);
    assert.ok(outXml.includes("<ca:photo_url>data:image/png;base64,iVBORw0KGgo=</ca:photo_url>"));
  });

  test("Retro stereo volume bar graph indicates zero and negative gradient classification tiers aligned with alert color scheme", () => {
    // Why test classification tiers?
    // The retro graphic equalizer / VU volume bar graph maps continuous gradient percentages
    // to 40 discrete illuminated LED blocks. Verifying negative (descent < -2%), flat/zero (-2%..+2%),
    // and climb tiers (> +2%) ensures colors align 1-to-1 with route hazard alerts and 3D map segments.
    const descentTier = classifyGradient(-6.5);
    assert.strictEqual(descentTier.key, "descent");
    assert.strictEqual(descentTier.hex, "#10b981"); // Emerald Green

    const zeroTier = classifyGradient(0.0);
    assert.strictEqual(zeroTier.key, "flat");
    assert.strictEqual(zeroTier.hex, "#3b82f6"); // Level Blue

    const steepTier = classifyGradient(7.5);
    assert.strictEqual(steepTier.key, "steep");
    assert.strictEqual(steepTier.hex, "#f97316"); // Steep Orange
  });

  test("Target pace classification aligns colors with alert and color-coded segments color scheme", () => {
    // Why classify pace?
    // The vertical target pace retro stereo volume bar graph floating on the side of the map
    // displays pacing severity using the same color tokens as terrain grade and warnings.
    const fastPace = classifyPace(7.0, "imperial");
    assert.strictEqual(fastPace.label, "FAST CRUISE");
    assert.strictEqual(fastPace.hex, "#10b981"); // Emerald Green

    const modHike = classifyPace(13.5, "imperial");
    assert.strictEqual(modHike.label, "MODERATE HIKE");
    assert.strictEqual(modHike.hex, "#f59e0b"); // Amber

    const powerHike = classifyPace(22.0, "imperial");
    assert.strictEqual(powerHike.label, "POWER HIKE");
    assert.strictEqual(powerHike.hex, "#ef4444"); // Red
  });

  test("Parses GaiaGPS self-closing trkpt tags with ele attributes", () => {
    const mockGaiaGpx = `<?xml version="1.0" ?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" creator="GaiaGPS" version="1.1">
  <trk>
    <name>The Keyhole via Longs Peak Trail</name>
    <type>knownroute</type>
    <trkseg>
      <trkpt lat="40.272247" lon="-105.556603" ele="2869.0"/>
      <trkpt lat="40.272155" lon="-105.556832" ele="2874.0"/>
      <trkpt lat="40.271759" lon="-105.557015" ele="2879.0"/>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mockGaiaGpx, "imperial");
    assert.ok(route);
    assert.strictEqual(route.name, "The Keyhole via Longs Peak Trail");
    assert.strictEqual(route.trackpoints.length, 3);
    assert.strictEqual(route.trackpoints[0].lat, 40.272247);
    assert.strictEqual(route.trackpoints[0].lon, -105.556603);
    // parseGPX runs an 11-point moving-average elevation smoothing pass when >= 3 points exist:
    // (2869.0 + 2874.0 + 2879.0) / 3 = 2874.0.
    assert.strictEqual(route.trackpoints[0].ele, 2874.0);
    assert.ok(route.totalDistance > 0);
  });

  test("Preserves all points and metadata when mixing self-closing and paired GPX tags", () => {
    const mixedTrkAndWptGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="MixedTest">
  <wpt lat="40.0" lon="-105.0" ele="2800"/>
  <wpt lat="40.1" lon="-105.1"><name>Summit</name><ele>4345</ele></wpt>
  <trk>
    <name>Mixed Track</name>
    <trkseg>
      <trkpt lat="40.0" lon="-105.0" ele="2800"/>
      <trkpt lat="40.05" lon="-105.05" ele="2850"/>
      <trkpt lat="40.1" lon="-105.1"><ele>2900</ele><time>2026-08-01T10:00:00Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(mixedTrkAndWptGpx, "imperial");
    assert.strictEqual(route.trackpoints.length, 3);
    assert.strictEqual(route.trackpoints[0].time, null);
    assert.strictEqual(route.trackpoints[1].lat, 40.05);
    assert.strictEqual(route.trackpoints[2].lat, 40.1);
    assert.strictEqual(route.trackpoints[2].time, "2026-08-01T10:00:00Z");

    const summitWpt = route.waypoints.find(w => w.name === "Summit");
    assert.ok(summitWpt, "Paired waypoint following a self-closing waypoint must not be dropped");
    assert.strictEqual(summitWpt.lat, 40.1);
    const firstWpt = route.waypoints.find(w => w.lat === 40.0 && w.name !== "Course Start");
    assert.ok(firstWpt, "Self-closing waypoint must be preserved");
    assert.notStrictEqual(firstWpt.name, "Summit");

    // Also verify fallback <rtept> parsing with mixed self-closing and paired tags
    const mixedRteGpx = `<?xml version="1.0"?>
<gpx version="1.1">
  <rte>
    <name>Mixed Route</name>
    <rtept lat="40.0" lon="-105.0" ele="3000"/>
    <rtept lat="40.1" lon="-105.1"><ele>3100</ele></rtept>
  </rte>
</gpx>`;
    const rte = parseGPX(mixedRteGpx, "imperial");
    assert.strictEqual(rte.trackpoints.length, 2);
    assert.strictEqual(rte.trackpoints[0].ele, 3000);
    assert.strictEqual(rte.trackpoints[1].ele, 3100);
  });

  test("Handles GPX attribute ordering, quoting, namespace collisions, and malformed coordinates safely", () => {
    const edgeCaseGpx = `<?xml version="1.0"?>
<gpx version="1.1">
  <trk>
    <trkseg>
      <trkpt lon = '-105.0' lat = '40.0' data-ele="9999" ns:time="bad"><ele>2800</ele><time> 2026-08-01T09:00:00Z </time></trkpt>
      <trkpt lat="abc" lon="-105.05" ele="2850"/>
      <trkpt lat=40.1 lon=-105.1 ele=2900 time=2026-08-01T10:00:00Z/>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(edgeCaseGpx, "imperial");
    // Malformed lat="abc" point is dropped, leaving 2 valid points (no smoothing triggered since length < 3)
    assert.strictEqual(route.trackpoints.length, 2);
    assert.ok(Number.isFinite(route.totalDistance) && route.totalDistance > 0);
    assert.strictEqual(route.trackpoints[0].lat, 40.0);
    assert.strictEqual(route.trackpoints[0].lon, -105.0);
    assert.strictEqual(route.trackpoints[0].ele, 2800);
    assert.strictEqual(route.trackpoints[0].time, "2026-08-01T09:00:00Z");
    assert.strictEqual(route.trackpoints[1].ele, 2900);
    assert.strictEqual(route.trackpoints[1].time, "2026-08-01T10:00:00Z");

    // Blank <ele> child element must fall back to 0 rather than NaN
    const blankEleGpx = `<gpx><trk><trkseg><trkpt lat="40.0" lon="-105.0"><ele>   </ele></trkpt></trkseg></trk></gpx>`;
    const blankEleRoute = parseGPX(blankEleGpx, "imperial");
    assert.strictEqual(blankEleRoute.trackpoints[0].ele, 0);
  });

  test("Technical 14er Hiker factory profile is protected from deletion and backfilled into legacy localStorage", () => {
    const hiker = DEFAULT_RUNNER_PROFILES.find(p => p.id === "profile_14er_hiker");
    assert.ok(hiker);
    assert.strictEqual(hiker.basePaces.extreme, 65.0);
    assert.strictEqual(hiker.restDurationMin, 25);
    assert.strictEqual(isDefaultRunnerProfile("profile_14er_hiker"), true);
    assert.strictEqual(isDefaultRunnerProfile("profile_custom_123"), false);

    // Deleting a factory profile must be a no-op
    deleteRunnerProfile("profile_14er_hiker");
    assert.ok(getRunnerProfiles().some(p => p.id === "profile_14er_hiker"));

    // Simulate an existing user whose localStorage predates profile_14er_hiker
    const originalLocalStorage = globalThis.localStorage;
    const store = new Map();
    const legacyProfiles = [
      {
        id: "profile_hawk_pro",
        name: "Dan Hawk (Edited)",
        basePaces: { descent: 8.0, flat: 9.0, moderate: 12.0, steep: 15.0, verysteep: 19.0, extreme: 25.0 },
        restDurationMin: 15
      },
      {
        id: "profile_legacy_custom",
        name: "Custom Trail Profile",
        basePaces: { descent: 10.0, flat: 11.0, moderate: 14.0, steep: 18.0, verysteep: 23.0, extreme: 30.0 },
        restDurationMin: 15
      }
    ];
    store.set("kokopelli_runner_profiles", JSON.stringify(legacyProfiles));

    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k)
    };

    try {
      const merged = getRunnerProfiles();
      assert.strictEqual(merged.find(p => p.id === "profile_hawk_pro").name, "Dan Hawk (Edited)");
      assert.ok(merged.some(p => p.id === "profile_legacy_custom"), "Existing custom profiles must be preserved");
      assert.ok(merged.some(p => p.id === "profile_casual"), "Missing factory profiles must be backfilled");
      assert.ok(merged.some(p => p.id === "profile_14er_hiker"), "New 14er profile must be backfilled for existing users");

      // Backfilled list should also be persisted so subsequent loads keep it
      const persisted = JSON.parse(store.get("kokopelli_runner_profiles"));
      assert.ok(persisted.some(p => p.id === "profile_14er_hiker"));
    } finally {
      if (originalLocalStorage === undefined) {
        delete globalThis.localStorage;
      } else {
        globalThis.localStorage = originalLocalStorage;
      }
    }
  });

  test("Classify activity pace categories and thresholds", () => {
    // Average moving speed = 3.0 m/s (~8:56 min/mi)
    const avgMovingSpeed = 3.0;

    // Fast cruise (>= 120% of avg = 3.6 m/s)
    const fast = classifyActivityPace(3.8, avgMovingSpeed, "imperial");
    assert.strictEqual(fast.key, "fast");
    assert.strictEqual(fast.emoji, "⚡");
    assert.strictEqual(fast.hex, "#10b981");
    assert.strictEqual(fast.isStopped, false);

    // Steady pace (80% to 120% of avg = 2.4 - 3.6 m/s)
    const steady = classifyActivityPace(3.0, avgMovingSpeed, "imperial");
    assert.strictEqual(steady.key, "steady");
    assert.strictEqual(steady.emoji, "🏃");
    assert.strictEqual(steady.hex, "#3b82f6");
    assert.strictEqual(steady.isStopped, false);

    // Slow / hike (< 80% of avg, but >= 0.3 m/s)
    const slow = classifyActivityPace(1.5, avgMovingSpeed, "imperial");
    assert.strictEqual(slow.key, "slow");
    assert.strictEqual(slow.emoji, "🚶");
    assert.strictEqual(slow.hex, "#f59e0b");
    assert.strictEqual(slow.isStopped, false);

    // Stopped / rest (< 0.3 m/s or non-finite)
    const stopped = classifyActivityPace(0.1, avgMovingSpeed, "imperial");
    assert.strictEqual(stopped.key, "stopped");
    assert.strictEqual(stopped.emoji, "⏸️");
    assert.strictEqual(stopped.hex, "#ef4444");
    assert.strictEqual(stopped.isStopped, true);

    assert.strictEqual(classifyActivityPace(NaN, avgMovingSpeed).key, "stopped");
    assert.strictEqual(classifyActivityPace(null, avgMovingSpeed).key, "stopped");
  });

  test("Activity Telemetry computes smoothed speed, pace, and time breakdowns from synthetic GPX", () => {
    const activityGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TestActivity">
  <trk>
    <name>Morning Run</name>
    <trkseg>
      <!-- Point 0: Start at t=0s -->
      <trkpt lat="40.0000" lon="-105.2500"><ele>1600.0</ele><time>2026-08-10T10:00:00Z</time></trkpt>
      <!-- Point 1: 100m in 20s = 5.0 m/s (Fast) at t=20s -->
      <trkpt lat="40.0009" lon="-105.2500"><ele>1600.0</ele><time>2026-08-10T10:00:20Z</time></trkpt>
      <!-- Point 2: 100m in 35s = 2.85 m/s (Steady) at t=55s -->
      <trkpt lat="40.0018" lon="-105.2500"><ele>1600.0</ele><time>2026-08-10T10:00:55Z</time></trkpt>
      <!-- Point 3: 20m in 60s = 0.33 m/s (Slow / Hike) at t=115s -->
      <trkpt lat="40.0020" lon="-105.2500"><ele>1605.0</ele><time>2026-08-10T10:01:55Z</time></trkpt>
      <!-- Point 4: 0m in 30s = 0 m/s (Stopped) at t=145s -->
      <trkpt lat="40.0020" lon="-105.2500"><ele>1605.0</ele><time>2026-08-10T10:02:25Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const route = parseGPX(activityGpx, "imperial");
    assert.strictEqual(route.hasTimestamps, true);
    assert.strictEqual(route.totalDurationSec, 145);
    assert.ok(route.movingTimeSec > 0);
    assert.ok(route.stoppedTimeSec >= 30);
    assert.ok(route.avgMovingSpeedMps > 0);
    assert.ok(route.avgMovingPaceMinMi > 0);

    const pts = route.trackpoints;
    assert.strictEqual(pts[0].elapsedSec, 0);
    assert.strictEqual(pts[4].elapsedSec, 145);
    assert.strictEqual(pts[4].isStopped, true);
    assert.strictEqual(pts[4].paceCategory, "stopped");

    // Non-timestamped route must explicitly report hasTimestamps = false
    const staticRoute = {
      trackpoints: [
        { lat: 40.0, lon: -105.25, ele: 1600, dist_m: 0, time: null },
        { lat: 40.001, lon: -105.25, ele: 1610, dist_m: 111, time: null }
      ],
      totalDistance: 111,
      hasTimestamps: true
    };
    computeActivityTelemetry(staticRoute, "imperial");
    assert.strictEqual(staticRoute.hasTimestamps, false);
  });

  test("getInterpolatedPointByTime binary searches and smoothly interpolates coordinates and telemetry", () => {
    // 1. Direct synthetic route verifies exact linear interpolation of lat, lon, ele, dist_m, and index
    const syntheticRoute = {
      totalDurationSec: 120,
      trackpoints: [
        { lat: 40.0000, lon: -105.2000, ele: 1600.0, dist_m: 0, elapsedSec: 0, grade: 2.0 },
        { lat: 40.0010, lon: -105.2000, ele: 1620.0, dist_m: 111.0, elapsedSec: 60, grade: 4.0 },
        { lat: 40.0020, lon: -105.2000, ele: 1640.0, dist_m: 222.0, elapsedSec: 120, grade: 6.0 }
      ]
    };

    const pStart = getInterpolatedPointByTime(syntheticRoute, 0);
    assert.strictEqual(pStart.lat, 40.0000);
    assert.strictEqual(pStart.ele, 1600.0);
    assert.strictEqual(pStart.index, 0);

    // Exact midpoint at t=30s (halfway between pt0 and pt1)
    const pMid = getInterpolatedPointByTime(syntheticRoute, 30);
    assert.ok(Math.abs(pMid.lat - 40.0005) < 0.00001);
    assert.ok(Math.abs(pMid.ele - 1610.0) < 0.00001);
    assert.strictEqual(pMid.index, 0.5);

    // Quarter into second segment at t=75s (15s into pt1->pt2 which is 60s total)
    const pSeg2 = getInterpolatedPointByTime(syntheticRoute, 75);
    assert.ok(Math.abs(pSeg2.lat - 40.00125) < 0.00001);
    assert.ok(Math.abs(pSeg2.ele - 1625.0) < 0.00001);
    assert.strictEqual(pSeg2.index, 1.25);

    // Beyond max elapsed duration (t=200s, max=120s) clamps to final point
    const pEnd = getInterpolatedPointByTime(syntheticRoute, 200);
    assert.strictEqual(pEnd.lat, 40.0020);
    assert.strictEqual(pEnd.ele, 1640.0);
    assert.strictEqual(pEnd.index, 2);

    // 2. End-to-end check on GPX parsed via parseGPX
    const activityGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="TestActivity">
  <trk>
    <name>Replay Interpolation Test</name>
    <trkseg>
      <trkpt lat="40.0000" lon="-105.2000"><ele>1600.0</ele><time>2026-08-10T08:00:00Z</time></trkpt>
      <trkpt lat="40.0010" lon="-105.2000"><ele>1620.0</ele><time>2026-08-10T08:01:00Z</time></trkpt>
      <trkpt lat="40.0020" lon="-105.2000"><ele>1640.0</ele><time>2026-08-10T08:02:00Z</time></trkpt>
    </trkseg>
  </trk>
</gpx>`;
    const parsed = parseGPX(activityGpx, "imperial");
    const parsedMid = getInterpolatedPointByTime(parsed, 30);
    assert.ok(Math.abs(parsedMid.lat - 40.0005) < 0.00001);
    assert.strictEqual(parsedMid.index, 0.5);
    assert.strictEqual(parsedMid.elapsedSec, 30);
  });

  test("Parses real-world Dirty Bismark and Leadville Marathon activity GPX telemetry", () => {
    const dirtyBismarkPath = path.resolve("samples/dirty-bismark.gpx");
    if (fs.existsSync(dirtyBismarkPath)) {
      const gpxContent = fs.readFileSync(dirtyBismarkPath, "utf-8");
      const route = parseGPX(gpxContent, "imperial");

      assert.strictEqual(route.hasTimestamps, true);
      assert.ok(route.totalDurationSec > 3000, "Dirty Bismark total duration should be > 50 mins");
      assert.ok(route.movingTimeSec > 2500, "Moving time should be > 40 mins");
      assert.ok(route.timeFastSec > 0, "Should have time spent in fast zone");
      assert.ok(route.timeSteadySec > 0, "Should have time spent in steady zone");
      assert.ok(route.timeSlowSec > 0, "Should have time spent in slow zone");
      assert.ok(route.avgMovingSpeedMps > 0.8 && route.avgMovingSpeedMps < 5.0, "Average speed should be in human running/hiking range");

      // Verify trackpoints have pace categories and colors assigned
      const samplePt = route.trackpoints[100];
      assert.ok(["fast", "steady", "slow", "stopped"].includes(samplePt.paceCategory));
      assert.ok(samplePt.paceColor.startsWith("#"));
      assert.ok(samplePt.speedMph >= 0);
    }

    const leadvilleMarathonPath = path.resolve("samples/LeadvilleMarathon.gpx");
    if (fs.existsSync(leadvilleMarathonPath)) {
      const gpxContent = fs.readFileSync(leadvilleMarathonPath, "utf-8");
      const route = parseGPX(gpxContent, "imperial");

      assert.strictEqual(route.hasTimestamps, true);
      assert.ok(route.totalDurationSec > 0);
      assert.ok(route.avgMovingSpeedMps > 0.5 && route.avgMovingSpeedMps < 6.0);
      assert.strictEqual(route.name, "2024 Leadville Marathon");
    }
  });

  test("Decodes XML/HTML entities and unwraps CDATA without double-decoding across GPX/KML round-trips", () => {
    assert.strictEqual(decodeXmlText("AS#3 &amp; 7Jarosa "), "AS#3 & 7Jarosa");
    assert.strictEqual(decodeXmlText("<![CDATA[Creede 100 2025]]>"), "Creede 100 2025");
    assert.strictEqual(decodeXmlText("Mike&apos;s &quot;A&amp;B&quot; &#39;Run&#x26;Climb&#39;"), `Mike's "A&B" 'Run&Climb'`);
    // Single-pass decoding must not recursively decode double-escaped text
    assert.strictEqual(decodeXmlText("&amp;lt;script&amp;gt;"), "&lt;script&gt;");

    const entityGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name><![CDATA[Creede 100 &amp; Beyond]]></name>
    <desc>Course &amp; Notes &lt;High Altitude&gt;</desc>
  </metadata>
  <wpt lat="37.9285" lon="-107.2503">
    <name>AS#3 &amp; 7Jarosa </name>
    <desc>Water &amp; Hot Food</desc>
  </wpt>
  <trk>
    <name><![CDATA[Main Loop &amp; Spur]]></name>
    <trkseg>
      <trkpt lat="37.9285" lon="-107.2503"><ele>3000</ele></trkpt>
      <trkpt lat="37.9385" lon="-107.2503"><ele>3100</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const parsed = parseGPX(entityGpx, "imperial");
    assert.strictEqual(parsed.name, "Creede 100 & Beyond");
    assert.strictEqual(parsed.description, "Course & Notes <High Altitude>");
    assert.strictEqual(parsed.segments[0].name, "Main Loop & Spur");
    assert.strictEqual(parsed.waypoints[0].name, "AS#3 & 7Jarosa");
    assert.strictEqual(parsed.waypoints[0].desc, "Water & Hot Food");

    // Round-trip through writeGPX -> parseGPX must stay idempotent (no &amp;amp;)
    const serialized = writeGPX(parsed);
    assert.ok(serialized.includes("<name>AS#3 &amp; 7Jarosa</name>"));
    assert.ok(!serialized.includes("&amp;amp;"));
    const reparsed = parseGPX(serialized, "imperial");
    assert.strictEqual(reparsed.waypoints[0].name, "AS#3 & 7Jarosa");
    assert.strictEqual(reparsed.name, "Creede 100 & Beyond");

    // KML entity & CDATA decoding
    const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name><![CDATA[Trail &amp; Ridge]]></name>
    <Placemark><name>Aid &amp; Water</name><Point><coordinates>-107.2503,37.9285,3000</coordinates></Point></Placemark>
    <Placemark><LineString><coordinates>-107.2503,37.9285,3000 -107.2503,37.9385,3100</coordinates></LineString></Placemark>
  </Document>
</kml>`;
    const parsedKml = parseKML(kml, "imperial");
    assert.strictEqual(parsedKml.name, "Trail & Ridge");
    assert.strictEqual(parsedKml.waypoints[0].name, "Aid & Water");
  });

  test("Detects both outbound and inbound passes for multi-pass aid stations even when inbound passes closer", () => {
    // Build a 12 km out-and-back course along lon=-107.0 (each 0.01 deg lat ≈ 1111 m):
    // Start/Finish at lat=37.80 -> Jarosa at 37.82 -> Bent at 37.84 (outbound offset ~65m west, inbound ~10m) -> Turnaround Lost Trail at 37.86 -> back to 37.80
    const pts = [];
    // Outbound 37.80 to 37.86 in 0.005 steps (13 pts)
    for (let i = 0; i <= 12; i++) {
      const lat = 37.80 + i * 0.005;
      // Offset outbound track ~65m west near Bent (lat=37.84) to mirror Creede 100 geometry
      const lon = Math.abs(lat - 37.84) < 0.001 ? -107.00074 : -107.0000;
      const ele = 3000 + i * 40;
      pts.push({ lat, lon, ele });
    }
    // Inbound 37.855 back to 37.80 (12 pts) passing right next to Bent (~10m)
    for (let i = 11; i >= 0; i--) {
      const lat = 37.80 + i * 0.005;
      const lon = Math.abs(lat - 37.84) < 0.001 ? -107.00011 : -107.0000;
      const ele = 3000 + i * 40;
      pts.push({ lat, lon, ele });
    }

    const trkXml = pts.map(p => `      <trkpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><ele>${p.ele}</ele></trkpt>`).join("\n");
    const outAndBackGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name><![CDATA[Out &amp; Back 100]]></name></metadata>
  <wpt lat="37.8000" lon="-107.0000"><name>Start/Finish</name></wpt>
  <wpt lat="37.8200" lon="-107.0000"><name>AS#3 &amp; 7 Jarosa</name></wpt>
  <wpt lat="37.8400" lon="-107.0000"><name>AS#4 &amp; 6 Bent</name></wpt>
  <wpt lat="37.8600" lon="-107.0000"><name>AS#5 Lost Trail</name></wpt>
  <wpt lat="37.8100" lon="-107.0000"><name>Bender Creek</name></wpt>
  <trk><trkseg>\n${trkXml}\n  </trkseg></trk>
</gpx>`;

    const route = parseGPX(outAndBackGpx, "imperial");
    const bent = route.waypoints.find(w => w.name === "AS#4 & 6 Bent");
    assert.ok(bent, "Bent waypoint should exist with decoded ampersand");
    assert.strictEqual(bent.extensions.station.type, "segmenting");
    assert.strictEqual(bent.extensions.station.subtype, "aid_station");
    assert.strictEqual(bent.sym, "icons/aid_station.svg");
    assert.strictEqual(bent.extensions.station.passes.length, 2, "Bent must have both outbound and inbound passes");
    assert.strictEqual(bent.extensions.station.passes[0].label, "Outbound");
    assert.strictEqual(bent.extensions.station.passes[1].label, "Inbound");
    assert.ok(bent.extensions.station.passes[0].dist_m < bent.extensions.station.passes[1].dist_m);

    // Start/Finish must have both Start (0 m) and Finish (end of course) passes
    const sf = route.waypoints.find(w => w.name === "Start/Finish");
    assert.strictEqual(sf.extensions.station.passes.length, 2);
    assert.strictEqual(sf.extensions.station.passes[0].label, "Start");
    assert.strictEqual(sf.extensions.station.passes[1].label, "Finish");

    // "Bender Creek" contains "end" substring but must NOT be treated as a finish-only waypoint
    const bender = route.waypoints.find(w => w.name === "Bender Creek");
    assert.strictEqual(bender.extensions.station.passes.length, 2);

    // Verify chronological flattened passes order: Jarosa Outbound -> Bent Outbound -> Lost Trail -> Bent Inbound -> Jarosa Inbound
    const aidOrder = flattenWaypointPasses(route)
      .filter(p => p.wpt.extensions?.station?.subtype === "aid_station")
      .map(p => p.displayName);
    assert.deepStrictEqual(aidOrder, [
      "AS#3 & 7 Jarosa (Outbound)",
      "AS#4 & 6 Bent (Outbound)",
      "AS#5 Lost Trail",
      "AS#4 & 6 Bent (Inbound)",
      "AS#3 & 7 Jarosa (Inbound)",
    ]);

    // Verify HUD NEXT AS sees Bent (Outbound) right after Jarosa Outbound, then Lost Trail, then Bent (Inbound)
    const afterJarosaOutIdx = 5; // lat 37.825 (between Jarosa 37.82 and Bent 37.84)
    const metricsOut = getMetricsForPoint(route, afterJarosaOutIdx);
    assert.strictEqual(metricsOut.nextAid.name, "AS#4 & 6 Bent (Outbound)");
    assert.ok(metricsOut.nextAid.gain_m > 0, "Gain to Bent Outbound must be positive");

    const afterLostTrailIdx = 14; // lat 37.850 heading inbound toward Bent 37.84
    const metricsIn = getMetricsForPoint(route, afterLostTrailIdx);
    assert.strictEqual(metricsIn.nextAid.name, "AS#4 & 6 Bent (Inbound)");
    assert.ok(metricsIn.nextAid.loss_m > 0, "Loss descending to Bent Inbound must be positive");

    // Recalculating route metrics must preserve both Bent passes
    recalculateRouteMetrics(route);
    const bentAfterRecalc = route.waypoints.find(w => w.name === "AS#4 & 6 Bent");
    assert.strictEqual(bentAfterRecalc.extensions.station.passes.length, 2);
  });

  test("Single-ended Start Line and Finish Line waypoints on a closed loop stay pinned to start and finish", () => {
    const loopPts = [
      { lat: 40.00, lon: -105.00, ele: 1600 },
      { lat: 40.02, lon: -105.00, ele: 1700 },
      { lat: 40.02, lon: -105.02, ele: 1750 },
      { lat: 40.00, lon: -105.02, ele: 1650 },
      { lat: 40.00, lon: -105.00, ele: 1600 },
    ];
    const trkXml = loopPts.map(p => `<trkpt lat="${p.lat}" lon="${p.lon}"><ele>${p.ele}</ele></trkpt>`).join("\n");
    const loopGpx = `<?xml version="1.0" encoding="utf-8"?>
<gpx version="1.1" creator="Test" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="40.00" lon="-105.00"><name>Start Line</name></wpt>
  <wpt lat="40.00" lon="-105.00"><name>Finish Line</name></wpt>
  <trk><trkseg>${trkXml}</trkseg></trk>
</gpx>`;

    const route = parseGPX(loopGpx, "imperial");
    const startWpt = route.waypoints.find(w => w.name === "Start Line");
    const finishWpt = route.waypoints.find(w => w.name === "Finish Line");
    assert.strictEqual(startWpt.extensions.station.passes.length, 1);
    assert.strictEqual(startWpt.dist_m, 0);
    assert.strictEqual(finishWpt.extensions.station.passes.length, 1);
    assert.ok(Math.abs(finishWpt.dist_m - route.totalDistance) < 1);
  });

  test("Creede_100_Enhanced.gpx preserves all 12 passes, per-pass pacer rules, stretch strategies, and 40h race plan", () => {
    const creedePath = path.resolve("samples/Creede_100_Enhanced.gpx");
    assert.ok(fs.existsSync(creedePath), "samples/Creede_100_Enhanced.gpx should exist");
    const route = parseGPX(fs.readFileSync(creedePath, "utf-8"), "imperial");

    assert.strictEqual(route.name, "Creede 100");
    assert.strictEqual(route.trackpoints.length, 6167);
    assert.strictEqual(route.waypoints.length, 8);
    assert.strictEqual(route.executionPlan.startTime, "2027-07-24T08:00");
    assert.strictEqual(route.executionPlan.targetDurationHrs, 40);

    const flat = flattenWaypointPasses(route);
    assert.strictEqual(flat.length, 12);
    assert.deepStrictEqual(flat.map(p => p.displayName), [
      "Start/Finish – Creede (Start)",
      "AS #1 – Oso Creek (AS #1)",
      "AS #2 & #8 – Spring Creek (AS #2 Outbound)",
      "AS #3 & #7 – Jarosa (AS #3 Outbound)",
      "AS #4 & #6 – Bent (AS #4 Outbound)",
      "AS #5 – Lost Trail (AS #5 Turnaround)",
      "AS #4 & #6 – Bent (AS #6 Inbound)",
      "AS #3 & #7 – Jarosa (AS #7 Inbound)",
      "AS #2 & #8 – Spring Creek (AS #8 Inbound)",
      "AS #9 – Willow Creek (AS #9)",
      "AS #10 – McKenzie (AS #10)",
      "Start/Finish – Creede (Finish)",
    ]);

    // Spring Creek allows pacers ONLY on inbound pass #8, NOT outbound pass #2, and has separate cutoffs per pass
    const spring = route.waypoints.find(w => w.id === "as-2-8-spring-creek");
    assert.strictEqual(spring.extensions.station.accessibility.crew_allowed, true);
    assert.strictEqual(spring.extensions.station.accessibility.drop_bag_allowed, true);
    assert.strictEqual(spring.extensions.station.services.toilets, true);
    assert.strictEqual(spring.extensions.station.passes[0].pacer_allowed, false);
    assert.strictEqual(spring.extensions.station.passes[0].cutoff_clock, "3:00 PM Sat");
    assert.strictEqual(spring.extensions.station.passes[0].cutoff_elapsed, "7 hrs");
    assert.strictEqual(spring.extensions.station.passes[1].pacer_allowed, true);
    assert.strictEqual(spring.extensions.station.passes[1].cutoff_clock, "12:00 PM Sun");
    assert.strictEqual(spring.extensions.station.passes[1].cutoff_elapsed, "28 hrs");
    assert.ok(spring.extensions.station.passes[0].stretch_strategy.includes("24.8 mi"));
    assert.ok(spring.extensions.station.passes[1].stretch_strategy.includes("80.45 mi"));

    // Lost Trail & Finish cutoffs
    const lost = route.waypoints.find(w => w.id === "as-5-lost-trail");
    assert.strictEqual(lost.extensions.station.passes[0].cutoff_clock, "3:00 AM Sun");
    assert.strictEqual(lost.extensions.station.passes[0].cutoff_elapsed, "19 hrs");
    assert.strictEqual(lost.extensions.station.services.toilets, true);

    const sf = route.waypoints.find(w => w.id === "creede-start-finish");
    assert.strictEqual(sf.extensions.station.services.toilets, true);
    assert.strictEqual(sf.extensions.station.passes[1].cutoff_elapsed, "40 hrs");
    assert.strictEqual(sf.extensions.station.passes[1].cutoff_clock, "11:59:59 PM Sun");

    // Porta potty availability matches table (Yes: Start/Finish, Spring Creek, Lost Trail, Willow Creek; No: Oso, Jarosa, Bent, McKenzie)
    const willow = route.waypoints.find(w => w.id === "as-9-willow-creek");
    const oso = route.waypoints.find(w => w.id === "as-1-oso-creek");
    const jarosa = route.waypoints.find(w => w.id === "as-3-7-jarosa");
    const bent = route.waypoints.find(w => w.id === "as-4-6-bent");
    const mckenzie = route.waypoints.find(w => w.id === "as-10-mckenzie");
    assert.strictEqual(willow.extensions.station.services.toilets, true);
    assert.strictEqual(oso.extensions.station.services.toilets, false);
    assert.strictEqual(jarosa.extensions.station.services.toilets, false);
    assert.strictEqual(bent.extensions.station.services.toilets, false);
    assert.strictEqual(mckenzie.extensions.station.services.toilets, false);
    assert.ok(jarosa.extensions.station.navigation_alert?.prompt.includes("No drops unless absolutely necessary"));
    assert.ok(bent.extensions.station.navigation_alert?.prompt.includes("No drops unless absolutely necessary"));

    // Verify per-pass pacer_allowed and stretch_strategy survive a writeGPX -> parseGPX round-trip
    const roundTripped = parseGPX(writeGPX(route), "imperial");
    const springRt = roundTripped.waypoints.find(w => w.id === "as-2-8-spring-creek");
    assert.strictEqual(springRt.extensions.station.passes[0].pacer_allowed, false);
    assert.strictEqual(springRt.extensions.station.passes[1].pacer_allowed, true);
    assert.strictEqual(springRt.extensions.station.passes[1].stretch_strategy, spring.extensions.station.passes[1].stretch_strategy);
  });

  test("computeSwoopCameraRange swoops smoothly between 3,000 ft and 20,000 ft around paused aid stations", () => {
    assert.ok(Math.abs(SWOOP_MIN_RANGE_M - 3000 * METERS_PER_FOOT) < 1e-6);
    assert.ok(Math.abs(SWOOP_MAX_RANGE_M - 20000 * METERS_PER_FOOT) < 1e-6);

    const stops = [0, 15000, 30000];
    const ramp = DEFAULT_SWOOP_RAMP_DIST_M; // 2400 m

    // Exact 3,000 ft at start, intermediate aid station, and finish
    assert.strictEqual(computeSwoopCameraRange(0, { pauseDistancesM: stops }), SWOOP_MIN_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(15000, { pauseDistancesM: stops }), SWOOP_MIN_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(30000, { pauseDistancesM: stops }), SWOOP_MIN_RANGE_M);

    // Exact 20,000 ft throughout cruise portion
    assert.strictEqual(computeSwoopCameraRange(ramp, { pauseDistancesM: stops }), SWOOP_MAX_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(7500, { pauseDistancesM: stops }), SWOOP_MAX_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(15000 - ramp, { pauseDistancesM: stops }), SWOOP_MAX_RANGE_M);

    // S-curve properties: gentle initial slope, steepest at midpoint, gentle flare into cruise
    const r0 = computeSwoopCameraRange(0, { pauseDistancesM: stops });
    const rStart = computeSwoopCameraRange(240, { pauseDistancesM: stops });
    const rMidBefore = computeSwoopCameraRange(1080, { pauseDistancesM: stops });
    const rMid = computeSwoopCameraRange(1200, { pauseDistancesM: stops });
    const rMidAfter = computeSwoopCameraRange(1320, { pauseDistancesM: stops });
    const rEndBefore = computeSwoopCameraRange(2160, { pauseDistancesM: stops });
    const rEnd = computeSwoopCameraRange(2400, { pauseDistancesM: stops });

    assert.ok(Math.abs(rMid - (SWOOP_MIN_RANGE_M + SWOOP_MAX_RANGE_M) / 2) < 1e-6);
    const slopeStart = rStart - r0;
    const slopeMid = rMidAfter - rMidBefore;
    const slopeEnd = rEnd - rEndBefore;
    assert.ok(slopeStart > 0 && slopeStart < slopeMid * 0.25, "Ramp-up should start gently");
    assert.ok(slopeEnd > 0 && slopeEnd < slopeMid * 0.25, "Transition into 20,000 ft should flare smoothly");

    // Exact mirror-image swoop-in approaching next stop
    const out600 = computeSwoopCameraRange(600, { pauseDistancesM: stops });
    const in600 = computeSwoopCameraRange(15000 - 600, { pauseDistancesM: stops });
    assert.ok(Math.abs(out600 - in600) < 1e-6);

    // When not pausing at stops ("No Aid Pause"), swoop out once and hold 20,000 ft past intermediate stations
    assert.strictEqual(computeSwoopCameraRange(0, { pauseDistancesM: stops, willPauseAtStops: false, departureDistM: 0 }), SWOOP_MIN_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(15000, { pauseDistancesM: stops, willPauseAtStops: false, departureDistM: 0 }), SWOOP_MAX_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(7500, { pauseDistancesM: stops, willPauseAtStops: false, departureDistM: null }), SWOOP_MAX_RANGE_M);

    // Short leg (< rampDistM): symmetric, 3,000 ft at both ends, scaled peak height below 20,000 ft
    const shortStops = [0, 1200];
    const shortMid = computeSwoopCameraRange(600, { pauseDistancesM: shortStops });
    assert.strictEqual(computeSwoopCameraRange(0, { pauseDistancesM: shortStops }), SWOOP_MIN_RANGE_M);
    assert.strictEqual(computeSwoopCameraRange(1200, { pauseDistancesM: shortStops }), SWOOP_MIN_RANGE_M);
    assert.ok(Math.abs(shortMid - (SWOOP_MIN_RANGE_M + (SWOOP_MAX_RANGE_M - SWOOP_MIN_RANGE_M) * 0.5)) < 1e-6);
  });

  test("Map3DController smoothly aligns heading on departure (180-deg turnaround & 360 wrap) and updates swoop range", () => {
    // Shortest-arc wrap check
    const wrapped = slerpHeading(350, 10, 0.5);
    assert.ok(Math.abs(wrapped - 0) < 1e-6 || Math.abs(wrapped - 360) < 1e-6);

    let stopAnimCalls = 0;
    const ctrl = new Map3DController({});
    ctrl.map = {
      center: { lat: 37.77, lng: -107.35, altitude: 0 },
      heading: 180,
      range: SWOOP_MIN_RANGE_M,
      tilt: 65,
      stopCameraAnimation() { stopAnimCalls++; },
    };
    ctrl.activeRoute = { avgSpacing: 15, trackpoints: [] };

    // Sea-level departure with 180-degree turnaround (180 -> 0)
    const pt = { index: 0, lat: 37.77, lon: -107.35, ele: 0 };
    ctrl.prepareForDeparture(pt, 0, SWOOP_MIN_RANGE_M);
    assert.strictEqual(stopAnimCalls, 1);

    // Step 1 frame (1/60s): should begin turning smoothly, not snap instantly to 0
    ctrl.updateCamera(pt, 0, 5, { targetRange: SWOOP_MAX_RANGE_M, dt: 1 / 60 });
    const diffAfter1Frame = Math.min(ctrl.map.heading, 360 - ctrl.map.heading);
    assert.ok(diffAfter1Frame > 140 && diffAfter1Frame < 175, `Expected smooth initial turn, got heading=${ctrl.map.heading}`);

    // Step 1.5s total: heading should align closely with 0 deg departure direction and range should approach 20,000 ft
    for (let i = 0; i < 89; i++) {
      ctrl.updateCamera(pt, 0, 5, { targetRange: SWOOP_MAX_RANGE_M, dt: 1 / 60 });
    }
    const diffAfter1500ms = Math.min(ctrl.map.heading, 360 - ctrl.map.heading);
    assert.ok(diffAfter1500ms < 8, `Expected departure alignment within 8 deg, got diff=${diffAfter1500ms}`);
    assert.ok(Math.abs(ctrl.map.range - SWOOP_MAX_RANGE_M) < 50, `Expected range near 20,000 ft, got ${ctrl.map.range}`);
    assert.ok(ctrl.headingAlignRemainingSec < 1e-12, `Expected alignment timer elapsed, got ${ctrl.headingAlignRemainingSec}`);
  });

  test("computeRangeScaledSpeed scales linearly with camera range and clamps extremes safely", () => {
    const base = 500;
    assert.strictEqual(computeRangeScaledSpeed(base, SWOOP_SPEED_REF_RANGE_M), 500);

    const atClose = computeRangeScaledSpeed(base, SWOOP_MIN_RANGE_M);
    const atCruise = computeRangeScaledSpeed(base, SWOOP_MAX_RANGE_M);
    assert.ok(atClose < base, "Speed should slow down when zoomed in to 3,000 ft");
    assert.ok(atCruise > base, "Speed should increase when zoomed out to 20,000 ft");
    assert.ok(Math.abs(atCruise / atClose - 20000 / 3000) < 1e-9, "Speed ratio should match range ratio");

    // Clamping and invalid inputs
    assert.strictEqual(computeRangeScaledSpeed(base, 1), base * 0.2);
    assert.strictEqual(computeRangeScaledSpeed(base, 1e6), base * 8.0);
    assert.strictEqual(computeRangeScaledSpeed(base, 0), base);
    assert.strictEqual(computeRangeScaledSpeed(base, NaN), base);
    assert.strictEqual(computeRangeScaledSpeed(0, SWOOP_MAX_RANGE_M), 0);
  });

  test("Per-pass pacer resolution, sync, reconciliation, serialization, and Gemini schema support second-visit-only rules", () => {
    // 1. Explicit per-pass booleans override station-level accessibility; omitted passes inherit it
    const wpt = {
      extensions: {
        station: {
          accessibility: { pacer_allowed: true },
          passes: [
            { num: 1, dist_m: 10000, label: "Outbound", pacer_allowed: false },
            { num: 2, dist_m: 40000, label: "Inbound", pacer_allowed: true },
          ],
        },
      },
    };
    assert.strictEqual(isPacerAllowedForPass(wpt, wpt.extensions.station.passes[0]), false);
    assert.strictEqual(isPacerAllowedForPass(wpt, wpt.extensions.station.passes[1]), true);
    assert.strictEqual(isPacerAllowedForPass(wpt, { num: 3, dist_m: 50000 }), true);

    // 2. syncStationPacerAccessibility materializes omitted sibling defaults before flipping station-level true
    const partialStation = {
      accessibility: { pacer_allowed: false },
      passes: [
        { num: 1, dist_m: 10000 },
        { num: 2, dist_m: 40000, pacer_allowed: true },
      ],
    };
    syncStationPacerAccessibility(partialStation);
    assert.strictEqual(partialStation.passes[0].pacer_allowed, false);
    assert.strictEqual(partialStation.passes[1].pacer_allowed, true);
    assert.strictEqual(partialStation.accessibility.pacer_allowed, true);

    // All-false passes clear station-level summary; legacy stations without per-pass flags stay intact
    partialStation.passes[1].pacer_allowed = false;
    syncStationPacerAccessibility(partialStation);
    assert.strictEqual(partialStation.accessibility.pacer_allowed, false);

    const legacyStation = { accessibility: { pacer_allowed: true }, passes: [{ num: 1, dist_m: 1000 }] };
    syncStationPacerAccessibility(legacyStation);
    assert.strictEqual(legacyStation.passes[0].pacer_allowed, undefined);
    assert.strictEqual(legacyStation.accessibility.pacer_allowed, true);

    // 3. flattenWaypointPasses reflects Creede 100 Spring Creek outbound=false, inbound=true
    const creede = parseGPX(fs.readFileSync(path.resolve("samples/Creede_100_Enhanced.gpx"), "utf-8"), "imperial");
    const flatCreede = flattenWaypointPasses(creede);
    const as2 = flatCreede.find((e) => e.label === "AS #2 Outbound");
    const as8 = flatCreede.find((e) => e.label === "AS #8 Inbound");
    assert.strictEqual(as2.pacer_allowed, false);
    assert.strictEqual(as8.pacer_allowed, true);

    // 4. reconcileCourse preserves per-pass pacer_allowed across dedup, unsorted input, and coordinate_override
    const outAndBackTrack = [];
    const latStep = 0.005; // ~556 m per step
    for (let i = 0; i <= 10; i++) outAndBackTrack.push({ lat: 38.0 + i * latStep, lon: -107.0, ele: 3000 });
    for (let i = 9; i >= 0; i--) outAndBackTrack.push({ lat: 38.0 + i * latStep, lon: -107.0, ele: 3000 });
    const mockRoute = { name: "OutAndBack", trackpoints: outAndBackTrack, waypoints: [], warnings: [] };
    recalculateRouteMetrics(mockRoute);

    reconcileCourse(mockRoute, {
      stations: [
        {
          id: "mid-aid",
          name: "Mid Aid",
          type: "segmenting",
          subtype: "aid_station",
          coordinate_override: { lat: 38.0 + 3 * latStep, lon: -107.0 },
          accessibility: { crew_allowed: true, pacer_allowed: false },
          passes: [
            { num: 2, dist_m: 9400, label: "Inbound", pacer_allowed: true, stretch_strategy: "Pick up pacer" },
            { num: 1, dist_m: 1670, label: "Outbound" },
            { num: 1, dist_m: 1672, pacer_allowed: false, stretch_strategy: "No pacer yet" },
          ],
        },
      ],
    }, "imperial");

    const midWpt = mockRoute.waypoints.find((w) => w.id === "mid-aid");
    assert.ok(midWpt, "Reconciled station should exist");
    assert.strictEqual(midWpt.extensions.station.passes.length, 2);
    assert.strictEqual(midWpt.extensions.station.passes[0].pacer_allowed, false);
    assert.strictEqual(midWpt.extensions.station.passes[0].stretch_strategy, "No pacer yet");
    assert.strictEqual(midWpt.extensions.station.passes[1].pacer_allowed, true);
    assert.strictEqual(midWpt.extensions.station.passes[1].stretch_strategy, "Pick up pacer");
    assert.strictEqual(midWpt.extensions.station.accessibility.pacer_allowed, true);

    // 5. serializeGPX preserves per-pass pacer_allowed and stretch_strategy
    const reparsed = parseGPX(serializeGPX(mockRoute), "imperial");
    const midReparsed = reparsed.waypoints.find((w) => w.id === "mid-aid");
    assert.strictEqual(midReparsed.extensions.station.passes[0].pacer_allowed, false);
    assert.strictEqual(midReparsed.extensions.station.passes[1].pacer_allowed, true);
    assert.strictEqual(midReparsed.extensions.station.passes[1].stretch_strategy, "Pick up pacer");

    // 6. Gemini response schema supports per-pass pacer_allowed
    assert.deepStrictEqual(
      GEMINI_RESPONSE_SCHEMA.properties.stations.items.properties.passes.items.properties.pacer_allowed,
      { type: "BOOLEAN" }
    );
  });

});
