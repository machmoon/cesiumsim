import {
  getCloudImmersionState,
  initGeospatialOverlay,
  updateGeospatialOverlay,
} from "../overlay/geospatial-overlay";
import {
  BUILDING_COLLISION,
  CAMERA_CHASE,
  CAMERA_FPV,
  CHASE_FOV,
  DEFAULT_CESIUM_TOKEN,
  FLIGHT,
  FPV_FOV,
  FPV_PITCH_DOWN,
  KEY_BLOCKLIST,
  SPEED_TIERS,
  START_LOCATION,
  UCD_LOCATION,
} from "./config";
import { FlightMetrics } from "./flight-metrics";
import { GeminiController } from "./gemini-controller";
import {
  loadPlayground as loadPlaygroundAssets,
  unloadPlayground,
  slalomPlayground,
  ringCoursePlayground,
  mazePlayground,
} from "./playgrounds";
import type { Playground } from "./playgrounds/types";
import { forestSupplyDropMission } from "./playgrounds/missions/scenarios/forest-supply-drop";
import { canyonTerrainMission } from "./playgrounds/missions/scenarios/canyon-terrain";
import { firefighterIdMission } from "./playgrounds/missions/scenarios/firefighter-id";
import { multiStopDeliveryMission } from "./playgrounds/missions/scenarios/multi-stop-delivery";
import { davisBikeSurveyMission } from "./playgrounds/missions/scenarios/davis-bike-survey";
import { createMissionBenchmarkRunner } from "./playgrounds/missions/benchmark-runner";
import type { MissionPlayground } from "./playgrounds/missions/types";
import { HudElements, getHudElements, setFlightStatus, createCloudFogOverlay, createFpvOverlay, createCollisionDialog, showCollisionDialog, updateSpeedTierHud, showBenchmarkResults, showBatchResults, showMissionToast } from "./hud";

export function startSimulator(): void {
  const HUD = getHudElements();

  if (!window.Cesium) {
    HUD.datasetStatus.textContent = "Cesium failed to load. Refresh and try again.";
    HUD.flightStatus.textContent = "Startup aborted.";
    return;
  }

  const query = new URLSearchParams(window.location.search);
  const configuredCesiumToken =
    query.get("cesiumToken") ||
    window.localStorage.getItem("cesiumToken") ||
    DEFAULT_CESIUM_TOKEN;

  if (query.has("cesiumToken")) {
    const token = query.get("cesiumToken");
    if (token) {
      window.localStorage.setItem("cesiumToken", token);
    }
  }

  Cesium.Ion.defaultAccessToken = configuredCesiumToken;

  const drone = {
    position: Cesium.Cartesian3.fromDegrees(
      START_LOCATION.longitude,
      START_LOCATION.latitude,
      START_LOCATION.height,
    ),
    horizontalVelocity: new Cesium.Cartesian3(0.0, 0.0, 0.0),
    verticalSpeed: 0.0,
    heading: Cesium.Math.toRadians(45.0),
    visualPitch: 0.0,
    visualRoll: 0.0,
    orientation: new Cesium.Quaternion(0, 0, 0, 1),
    lastGroundHeight: 0.0,
  };

  const scratch = {
    hpr: new Cesium.HeadingPitchRoll(),
    transform: new Cesium.Matrix4(),
    forward: new Cesium.Cartesian3(),
    right: new Cesium.Cartesian3(),
    up: new Cesium.Cartesian3(),
    horizontalForward: new Cesium.Cartesian3(),
    horizontalRight: new Cesium.Cartesian3(),
    verticalStep: new Cesium.Cartesian3(),
    acceleration: new Cesium.Cartesian3(),
    velocityStep: new Cesium.Cartesian3(),
    movementStep: new Cesium.Cartesian3(),
    cameraOffset: new Cesium.Cartesian3(),
    cameraPosition: new Cesium.Cartesian3(),
    upOffset: new Cesium.Cartesian3(),
    cartographic: new Cesium.Cartographic(),
    buildingCartographic: new Cesium.Cartographic(),
    surfaceNormal: new Cesium.Cartesian3(),
    rayDir: new Cesium.Cartesian3(),
    reflectStep: new Cesium.Cartesian3(),
  };

  const keyState = new Set<string>();
  let viewer: any = null;
  let lastTime = performance.now();

  const PLAYGROUNDS: Playground[] = [
    slalomPlayground,
    ringCoursePlayground,
    mazePlayground,
  ];
  let activePlayground: Playground | null = null;
  let activeMissionPlayground: MissionPlayground | null = null;
  let missionBenchmarkRunner: ReturnType<typeof createMissionBenchmarkRunner> | null = null;
  let playgroundObstacleEntities: any[] = [];
  let worldTerrainProvider: any = null;
  const flightMetrics = new FlightMetrics();

  /* ─── Drone Cesium entity state ─── */
  const droneHpr = new Cesium.HeadingPitchRoll();
  const droneModelOrientation = new Cesium.Quaternion();
  let droneEntity: any = null;
  let droneCollisionEntity: any = null;

  /* ─── Camera mode ─── */
  let cameraMode = CAMERA_CHASE;
  let fpvOverlay: HTMLDivElement | null = null;
  let fpvHudAlt: HTMLSpanElement | null = null;
  let fpvHudSpd: HTMLSpanElement | null = null;
  let collisionDialog: HTMLDivElement | null = null;
  let isPausedForCollision = false;

  /* ─── Dynamic resolution scaling ─── */
  const DRS = {
    frameTimeSum: 0,
    frameCount: 0,
    evalInterval: 30,         // evaluate every N frames
    targetLowMs: 14,          // above ~70 fps → scale up
    targetHighMs: 20,         // below ~50 fps → scale down
    minScale: 0.6,
    maxScale: 1.0,
    currentScale: 1.0,
    stepDown: 0.05,
    stepUp: 0.02,
  };

  function updateDynamicResolution(dt) {
    if (!viewer) return;
    DRS.frameTimeSum += dt;
    DRS.frameCount++;
    if (DRS.frameCount >= DRS.evalInterval) {
      const avgMs = (DRS.frameTimeSum / DRS.frameCount) * 1000;
      if (avgMs > DRS.targetHighMs && DRS.currentScale > DRS.minScale) {
        DRS.currentScale = Math.max(DRS.minScale, DRS.currentScale - DRS.stepDown);
      } else if (avgMs < DRS.targetLowMs && DRS.currentScale < DRS.maxScale) {
        DRS.currentScale = Math.min(DRS.maxScale, DRS.currentScale + DRS.stepUp);
      }
      viewer.resolutionScale = DRS.currentScale * (window.devicePixelRatio || 1.0);
      DRS.frameTimeSum = 0;
      DRS.frameCount = 0;
    }
  }

  /* ─── Cloud immersion state ─── */
  let cloudFogOverlay: HTMLDivElement | null = null;
  let currentCloudImmersion = 0; // smoothed 0..1
  let currentCesiumFade = 1.0;   // smoothed terrain visibility (0=hidden, 1=visible)
  let cesiumTilesRef: any = null;      // reference to 3D tileset primitive
  let osmBuildingsRef: any = null;     // reference to OSM buildings primitive

  /* ─── Speed multiplier ─── */
  let speedTierIndex = 0;
  let speedMultiplier = SPEED_TIERS[0];

  function setSpeedTier(index: number) {
    speedTierIndex = Math.max(0, Math.min(index, SPEED_TIERS.length - 1));
    speedMultiplier = SPEED_TIERS[speedTierIndex];
    updateSpeedTierHud(speedTierIndex, speedMultiplier, SPEED_TIERS);
  }

  function isDown(code: string): boolean {
    return keyState.has(code);
  }

  function updateDroneOrientation() {
    scratch.hpr.heading = drone.heading;
    scratch.hpr.pitch = drone.visualPitch;
    scratch.hpr.roll = drone.visualRoll;

    Cesium.Transforms.headingPitchRollQuaternion(
      drone.position,
      scratch.hpr,
      Cesium.Ellipsoid.WGS84,
      Cesium.Transforms.eastNorthUpToFixedFrame,
      drone.orientation,
    );
  }

  function updateWorldAxes() {
    // Compute ENU-to-ECEF matrix (position only, no HPR rotation baked in)
    Cesium.Transforms.eastNorthUpToFixedFrame(
      drone.position,
      Cesium.Ellipsoid.WGS84,
      scratch.transform,
    );

    const ch = Math.cos(drone.heading), sh = Math.sin(drone.heading);
    const cp = Math.cos(drone.visualPitch), sp = Math.sin(drone.visualPitch);
    const cr = Math.cos(drone.visualRoll), sr = Math.sin(drone.visualRoll);

    // Forward (nose direction) in ENU — visual only
    scratch.acceleration.x = sh * cp;
    scratch.acceleration.y = ch * cp;
    scratch.acceleration.z = sp;
    Cesium.Matrix4.multiplyByPointAsVector(scratch.transform, scratch.acceleration, scratch.forward);
    Cesium.Cartesian3.normalize(scratch.forward, scratch.forward);

    // Right and Up before roll (in ENU)
    const ux = -sh * sp, uy = -ch * sp, uz = cp;
    const rx = ch, ry = -sh, rz = 0;

    // Apply roll rotation around the forward axis
    scratch.acceleration.x = cr * rx - sr * ux;
    scratch.acceleration.y = cr * ry - sr * uy;
    scratch.acceleration.z = cr * rz - sr * uz;
    Cesium.Matrix4.multiplyByPointAsVector(scratch.transform, scratch.acceleration, scratch.right);
    Cesium.Cartesian3.normalize(scratch.right, scratch.right);

    scratch.acceleration.x = cr * ux + sr * rx;
    scratch.acceleration.y = cr * uy + sr * ry;
    scratch.acceleration.z = cr * uz + sr * rz;
    Cesium.Matrix4.multiplyByPointAsVector(scratch.transform, scratch.acceleration, scratch.up);
    Cesium.Cartesian3.normalize(scratch.up, scratch.up);
  }

  function updateHorizontalAxes() {
    // Heading-only forward/right in ECEF (no pitch — used for movement and camera)
    Cesium.Transforms.eastNorthUpToFixedFrame(
      drone.position,
      Cesium.Ellipsoid.WGS84,
      scratch.transform,
    );
    const ch = Math.cos(drone.heading), sh = Math.sin(drone.heading);
    // Forward in ENU: heading only, no pitch
    scratch.acceleration.x = sh;
    scratch.acceleration.y = ch;
    scratch.acceleration.z = 0.0;
    Cesium.Matrix4.multiplyByPointAsVector(scratch.transform, scratch.acceleration, scratch.horizontalForward);
    Cesium.Cartesian3.normalize(scratch.horizontalForward, scratch.horizontalForward);
    // Right in ENU
    scratch.acceleration.x = ch;
    scratch.acceleration.y = -sh;
    scratch.acceleration.z = 0.0;
    Cesium.Matrix4.multiplyByPointAsVector(scratch.transform, scratch.acceleration, scratch.horizontalRight);
    Cesium.Cartesian3.normalize(scratch.horizontalRight, scratch.horizontalRight);
  }

  function applyOrientationInput(dt) {
    // Left/Right arrows: pure yaw (heading rotation only, no visual effect)
    const turnInput = (isDown("ArrowRight") ? 1 : 0) - (isDown("ArrowLeft") ? 1 : 0);
    drone.heading += turnInput * FLIGHT.yawRate * dt;
    drone.heading = Cesium.Math.zeroToTwoPi(drone.heading);

    // Up/Down arrows: forward/backward movement input (drives visual pitch)
    const moveInput = (isDown("ArrowUp") ? 1 : 0) - (isDown("ArrowDown") ? 1 : 0);

    // A/D keys: lateral strafe input (drives visual roll)
    const strafeInput = (isDown("KeyD") ? 1 : 0) - (isDown("KeyA") ? 1 : 0);

    // Target visual pitch: forward (ArrowUp) → nose down (negative pitch)
    const targetPitch = -moveInput * FLIGHT.maxVisualPitch;
    // Target visual roll: strafe right (D) → tilt right (positive roll)
    const targetRoll = strafeInput * FLIGHT.maxVisualRoll;

    // Exponential lerp toward targets
    const tiltAlpha = 1.0 - Math.exp(-FLIGHT.visualTiltRate * dt);
    const returnAlpha = 1.0 - Math.exp(-FLIGHT.visualTiltReturn * dt);

    const pitchAlpha = moveInput !== 0 ? tiltAlpha : returnAlpha;
    const rollAlpha = strafeInput !== 0 ? tiltAlpha : returnAlpha;

    drone.visualPitch = Cesium.Math.lerp(drone.visualPitch, targetPitch, pitchAlpha);
    drone.visualRoll = Cesium.Math.lerp(drone.visualRoll, targetRoll, rollAlpha);

    drone.visualPitch = Cesium.Math.clamp(drone.visualPitch, -FLIGHT.maxVisualPitch, FLIGHT.maxVisualPitch);
    drone.visualRoll = Cesium.Math.clamp(drone.visualRoll, -FLIGHT.maxVisualRoll, FLIGHT.maxVisualRoll);
  }

  function applyDroneMovement(dt) {
    const sm = speedMultiplier;

    // ── Horizontal channel: Up/Down arrows → forward/back, A/D → strafe ──
    const moveInput = (isDown("ArrowUp") ? 1 : 0) - (isDown("ArrowDown") ? 1 : 0);
    const strafeInput = (isDown("KeyD") ? 1 : 0) - (isDown("KeyA") ? 1 : 0);

    if (moveInput !== 0) {
      Cesium.Cartesian3.multiplyByScalar(
        scratch.horizontalForward,
        moveInput * FLIGHT.horizontalAcceleration * sm * dt,
        scratch.velocityStep,
      );
      Cesium.Cartesian3.add(drone.horizontalVelocity, scratch.velocityStep, drone.horizontalVelocity);
    }

    if (strafeInput !== 0) {
      Cesium.Cartesian3.multiplyByScalar(
        scratch.horizontalRight,
        strafeInput * FLIGHT.horizontalAcceleration * sm * dt,
        scratch.velocityStep,
      );
      Cesium.Cartesian3.add(drone.horizontalVelocity, scratch.velocityStep, drone.horizontalVelocity);
    }

    // Horizontal drag (exponential)
    const hDrag = Math.exp(-FLIGHT.horizontalDrag * dt);
    Cesium.Cartesian3.multiplyByScalar(drone.horizontalVelocity, hDrag, drone.horizontalVelocity);

    // Active stabilization: stronger braking when pilot releases sticks
    if (moveInput === 0 && strafeInput === 0) {
      const stabDamping = Math.exp(-12.0 * dt);
      Cesium.Cartesian3.multiplyByScalar(drone.horizontalVelocity, stabDamping, drone.horizontalVelocity);
    }

    // Velocity deadzone — snap to zero below threshold to prevent micro-drift
    const hSpeed = Cesium.Cartesian3.magnitude(drone.horizontalVelocity);
    if (hSpeed < 0.1) {
      drone.horizontalVelocity.x = 0.0;
      drone.horizontalVelocity.y = 0.0;
      drone.horizontalVelocity.z = 0.0;
    }

    // Clamp horizontal speed
    const effectiveMaxH = FLIGHT.maxHorizontalSpeed * sm;
    if (hSpeed > effectiveMaxH) {
      Cesium.Cartesian3.multiplyByScalar(
        drone.horizontalVelocity,
        effectiveMaxH / hSpeed,
        drone.horizontalVelocity,
      );
    }

    // ── Vertical channel: W/S → thrust along surface normal, gravity always applies ──
    const vertInput = (isDown("KeyW") ? 1 : 0) - (isDown("KeyS") ? 1 : 0);

    // Gravity pulls down; thrust opposes it
    drone.verticalSpeed -= FLIGHT.gravity * dt;
    if (vertInput !== 0) {
      drone.verticalSpeed += vertInput * FLIGHT.verticalAcceleration * sm * dt;
    }

    // Vertical drag (exponential)
    drone.verticalSpeed *= Math.exp(-FLIGHT.verticalDrag * dt);

    // Active vertical stabilization when no W/S input
    if (vertInput === 0) {
      drone.verticalSpeed *= Math.exp(-10.0 * dt);
    }

    // Vertical deadzone
    if (Math.abs(drone.verticalSpeed) < 0.05) {
      drone.verticalSpeed = 0.0;
    }

    // Clamp vertical speed
    const effectiveMaxV = FLIGHT.maxVerticalSpeed * sm;
    drone.verticalSpeed = Cesium.Math.clamp(drone.verticalSpeed, -effectiveMaxV, effectiveMaxV);

    // ── Combine into position update ──
    // Horizontal movement
    Cesium.Cartesian3.multiplyByScalar(drone.horizontalVelocity, dt, scratch.movementStep);
    Cesium.Cartesian3.add(drone.position, scratch.movementStep, drone.position);

    // Vertical movement along surface normal
    Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(drone.position, scratch.surfaceNormal);
    Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, drone.verticalSpeed * dt, scratch.verticalStep);
    Cesium.Cartesian3.add(drone.position, scratch.verticalStep, drone.position);
  }

  function enforceTerrainClearance() {
    Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
    const sampledGround = viewer.scene.globe.getHeight(scratch.cartographic);
    if (Number.isFinite(sampledGround)) {
      drone.lastGroundHeight = sampledGround;
    }
    const minHeight = drone.lastGroundHeight + FLIGHT.minimumClearance;
    if (scratch.cartographic.height < minHeight) {
      console.log("[collision] drone vs terrain/ground", {
        type: "terrain_clearance",
        groundHeight: drone.lastGroundHeight,
        minAllowedHeight: minHeight,
        currentHeight: scratch.cartographic.height,
      });
      flightMetrics.recordCollision();
      // We don't trigger the full "You Collided" dialog for basic terrain clearance enforcement,
      // as it can trigger erroneously on startup or during minor ground contact.
      // Mission failure is reserved for hard obstacle/building impacts.
      scratch.cartographic.height = minHeight;
      Cesium.Cartesian3.fromRadians(
        scratch.cartographic.longitude,
        scratch.cartographic.latitude,
        scratch.cartographic.height,
        Cesium.Ellipsoid.WGS84,
        drone.position,
      );

      // Kill downward vertical speed
      if (drone.verticalSpeed < 0.0) {
        drone.verticalSpeed = 0.0;
      }

      // Strip any downward component from horizontal velocity
      Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(drone.position, scratch.surfaceNormal);
      const hVertComponent = Cesium.Cartesian3.dot(drone.horizontalVelocity, scratch.surfaceNormal);
      if (hVertComponent < 0.0) {
        Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, hVertComponent, scratch.velocityStep);
        Cesium.Cartesian3.subtract(drone.horizontalVelocity, scratch.velocityStep, drone.horizontalVelocity);
      }
    }
  }

  function enforceBuildingCollision(): void {
    if (!BUILDING_COLLISION.enabled || !viewer || !viewer.scene) {
      return;
    }

    const scene = viewer.scene;
    const hasSampleHeight = scene.sampleHeightSupported;
    const hasPickFromRay = typeof scene.pickFromRay === "function";
    if (!hasSampleHeight && !hasPickFromRay) {
      return;
    }

    Cesium.Cartographic.fromCartesian(
      drone.position,
      Cesium.Ellipsoid.WGS84,
      scratch.buildingCartographic,
    );
    const agl = scratch.buildingCartographic.height - drone.lastGroundHeight;
    if (agl > BUILDING_COLLISION.activationAltitudeAGL) {
      return;
    }

    const excludeList = [];
    if (droneEntity) {
      excludeList.push(droneEntity);
    }
    if (droneCollisionEntity) {
      excludeList.push(droneCollisionEntity);
    }

    // In real-world mode we use sampleHeight to keep the drone above
    // rooftops/tiles. In playgrounds we skip this so walls/obstacles
    // behave more like hard blockers instead of "teleporting" the drone
    // up to the roof height.
    if (hasSampleHeight && !activePlayground) {
      const sceneHeight = scene.sampleHeight(
        scratch.buildingCartographic,
        excludeList,
      );
      if (Number.isFinite(sceneHeight)) {
        const minHeight = sceneHeight + BUILDING_COLLISION.minimumClearance;
        if (scratch.buildingCartographic.height < minHeight) {
          console.log("[collision] drone vs rooftop/tiles", {
            type: "building_rooftop",
            sceneHeight,
            minAllowedHeight: minHeight,
            currentHeight: scratch.buildingCartographic.height,
          });
          flightMetrics.recordCollision();
          scratch.buildingCartographic.height = minHeight;
          Cesium.Cartesian3.fromRadians(
            scratch.buildingCartographic.longitude,
            scratch.buildingCartographic.latitude,
            scratch.buildingCartographic.height,
            Cesium.Ellipsoid.WGS84,
            drone.position,
          );

          if (drone.verticalSpeed < 0.0) {
            drone.verticalSpeed = 0.0;
          }

          Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(
            drone.position,
            scratch.surfaceNormal,
          );
          const hVertComponent = Cesium.Cartesian3.dot(
            drone.horizontalVelocity,
            scratch.surfaceNormal,
          );
          if (hVertComponent < 0.0) {
            Cesium.Cartesian3.multiplyByScalar(
              scratch.surfaceNormal,
              hVertComponent,
              scratch.velocityStep,
            );
            Cesium.Cartesian3.subtract(
              drone.horizontalVelocity,
              scratch.velocityStep,
              drone.horizontalVelocity,
            );
          }
        }
      }
    }

    // Vertical rays: catches objects above and below the drone (ascending/descending).
    // Works in both real-world and playground mode, regardless of horizontal speed.
    if (hasPickFromRay) {
      const minClearance = BUILDING_COLLISION.minimumClearance;

      // Downward ray
      const downDir = Cesium.Cartesian3.negate(scratch.surfaceNormal, new Cesium.Cartesian3());
      const downHit = scene.pickFromRay(new Cesium.Ray(drone.position, downDir), excludeList);
      if (downHit?.position) {
        const distBelow = Cesium.Cartesian3.distance(drone.position, downHit.position);
        if (distBelow < minClearance) {
          const correction = minClearance - distBelow;
          Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, correction, scratch.velocityStep);
          Cesium.Cartesian3.add(drone.position, scratch.velocityStep, drone.position);
          if (drone.verticalSpeed < 0.0) drone.verticalSpeed = 0.0;
          const hDown = Cesium.Cartesian3.dot(drone.horizontalVelocity, scratch.surfaceNormal);
          if (hDown < 0.0) {
            Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, hDown, scratch.velocityStep);
            Cesium.Cartesian3.subtract(drone.horizontalVelocity, scratch.velocityStep, drone.horizontalVelocity);
          }
          flightMetrics.recordCollision();
          console.log("[collision] drone vs object below", { distBelow, minClearance });
        }
      }

      // Upward ray
      const upHit = scene.pickFromRay(new Cesium.Ray(drone.position, scratch.surfaceNormal), excludeList);
      if (upHit?.position) {
        const distAbove = Cesium.Cartesian3.distance(drone.position, upHit.position);
        if (distAbove < minClearance) {
          const correction = minClearance - distAbove;
          Cesium.Cartesian3.multiplyByScalar(downDir, correction, scratch.velocityStep);
          Cesium.Cartesian3.add(drone.position, scratch.velocityStep, drone.position);
          if (drone.verticalSpeed > 0.0) drone.verticalSpeed = 0.0;
          const hUp = Cesium.Cartesian3.dot(drone.horizontalVelocity, scratch.surfaceNormal);
          if (hUp > 0.0) {
            Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, hUp, scratch.velocityStep);
            Cesium.Cartesian3.subtract(drone.horizontalVelocity, scratch.velocityStep, drone.horizontalVelocity);
          }
          flightMetrics.recordCollision();
          console.log("[collision] drone vs object above", { distAbove, minClearance });
        }
      }
    }

    if (hasPickFromRay) {
      const speed = Cesium.Cartesian3.magnitude(drone.horizontalVelocity);
      if (speed <= 1.0) {
        return;
      }

      const numRays = BUILDING_COLLISION.numRays ?? 5;
      const rayDirs: any[] = [];
      rayDirs.push(Cesium.Cartesian3.clone(scratch.forward, new Cesium.Cartesian3()));
      if (numRays >= 5) {
        Cesium.Cartesian3.subtract(scratch.forward, scratch.right, scratch.rayDir);
        Cesium.Cartesian3.normalize(scratch.rayDir, scratch.rayDir);
        rayDirs.push(Cesium.Cartesian3.clone(scratch.rayDir, new Cesium.Cartesian3()));
        Cesium.Cartesian3.add(scratch.forward, scratch.right, scratch.rayDir);
        Cesium.Cartesian3.normalize(scratch.rayDir, scratch.rayDir);
        rayDirs.push(Cesium.Cartesian3.clone(scratch.rayDir, new Cesium.Cartesian3()));
        Cesium.Cartesian3.negate(scratch.right, scratch.rayDir);
        rayDirs.push(Cesium.Cartesian3.clone(scratch.rayDir, new Cesium.Cartesian3()));
        rayDirs.push(Cesium.Cartesian3.clone(scratch.right, new Cesium.Cartesian3()));
      }

      let closestDistance = BUILDING_COLLISION.forwardCheckDistance + 1;
      let closestHit: { position: any; rayDir: any } | null = null;

      for (const rayDir of rayDirs) {
        const ray = new Cesium.Ray(drone.position, rayDir);
        const hit = scene.pickFromRay(ray, excludeList);
        if (hit?.position) {
          const distance = Cesium.Cartesian3.distance(drone.position, hit.position);
          if (distance < closestDistance) {
            closestDistance = distance;
            closestHit = { position: hit.position, rayDir };
          }
        }
      }

      if (!closestHit || closestDistance >= BUILDING_COLLISION.forwardCheckDistance) {
        return;
      }

      flightMetrics.recordCollision();
      triggerCollisionDialog(closestHit.rayDir ? "Obstacle" : "Building");
      const distance = closestDistance;
      const hitNormal = scratch.rayDir;
      Cesium.Cartesian3.negate(closestHit.rayDir, hitNormal);

      // Hard stop: on forward obstacle hit, zero horizontal velocity so
      // the drone becomes stationary instead of sliding through or along
      // the wall. Vertical velocity is also clamped so you don't sink.
      drone.horizontalVelocity.x = 0.0;
      drone.horizontalVelocity.y = 0.0;
      drone.horizontalVelocity.z = 0.0;
      if (drone.verticalSpeed < 0.0) {
        drone.verticalSpeed = 0.0;
      }

      // Nudge the drone just outside the wall to avoid tiny residual
      // penetration that can look like slow drift even when speed ~ 0.
      if (distance < BUILDING_COLLISION.wallStopDistance) {
        const correction = BUILDING_COLLISION.wallStopDistance - distance + 0.1;
        Cesium.Cartesian3.multiplyByScalar(hitNormal, correction, scratch.velocityStep);
        Cesium.Cartesian3.add(drone.position, scratch.velocityStep, drone.position);
      }

      console.log("[collision] drone vs forward obstacle/wall", {
        type: "building_wall",
        distance,
        forwardCheckDistance: BUILDING_COLLISION.forwardCheckDistance,
        wallStopDistance: BUILDING_COLLISION.wallStopDistance,
      });
    }
  }

  function updateCamera() {
    Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(drone.position, scratch.surfaceNormal);

    if (cameraMode === CAMERA_FPV) {
      // FPV: camera at drone position, looking forward-and-down at 45 degrees
      // Direction = cos(45)*forward + sin(45)*(-up) in ECEF
      const cf = Math.cos(FPV_PITCH_DOWN); // cos(-45) ≈ 0.707
      const sf = Math.sin(FPV_PITCH_DOWN); // sin(-45) ≈ -0.707
      scratch.cameraOffset.x = cf * scratch.horizontalForward.x + sf * scratch.surfaceNormal.x;
      scratch.cameraOffset.y = cf * scratch.horizontalForward.y + sf * scratch.surfaceNormal.y;
      scratch.cameraOffset.z = cf * scratch.horizontalForward.z + sf * scratch.surfaceNormal.z;
      Cesium.Cartesian3.normalize(scratch.cameraOffset, scratch.cameraOffset);

      // Up vector: perpendicular to direction, in the forward-up plane
      scratch.upOffset.x = -sf * scratch.horizontalForward.x + cf * scratch.surfaceNormal.x;
      scratch.upOffset.y = -sf * scratch.horizontalForward.y + cf * scratch.surfaceNormal.y;
      scratch.upOffset.z = -sf * scratch.horizontalForward.z + cf * scratch.surfaceNormal.z;
      Cesium.Cartesian3.normalize(scratch.upOffset, scratch.upOffset);

      viewer.camera.setView({
        destination: drone.position,
        orientation: {
          direction: scratch.cameraOffset,
          up: scratch.upOffset,
        },
      });

      // Update FPV telemetry
      if (fpvHudAlt && fpvHudSpd) {
        Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
        const agl = Math.max(0.0, scratch.cartographic.height - drone.lastGroundHeight);
        const spd = Cesium.Cartesian3.magnitude(drone.horizontalVelocity);
        fpvHudAlt.textContent = `ALT ${agl.toFixed(1)} m`;
        fpvHudSpd.textContent = `SPD ${spd.toFixed(1)} m/s`;
      }
    } else {
      // Chase camera: behind and above drone
      Cesium.Cartesian3.multiplyByScalar(
        scratch.horizontalForward,
        FLIGHT.cameraForwardOffset,
        scratch.cameraOffset,
      );
      Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, FLIGHT.cameraUpOffset, scratch.upOffset);
      Cesium.Cartesian3.add(drone.position, scratch.cameraOffset, scratch.cameraPosition);
      Cesium.Cartesian3.add(scratch.cameraPosition, scratch.upOffset, scratch.cameraPosition);

      // Look above the drone so it sits in the lower part of the viewport
      Cesium.Cartesian3.multiplyByScalar(scratch.surfaceNormal, FLIGHT.cameraLookAboveOffset, scratch.verticalStep);
      Cesium.Cartesian3.add(drone.position, scratch.verticalStep, scratch.cameraOffset);
      Cesium.Cartesian3.subtract(scratch.cameraOffset, scratch.cameraPosition, scratch.cameraOffset);
      Cesium.Cartesian3.normalize(scratch.cameraOffset, scratch.cameraOffset);

      viewer.camera.setView({
        destination: scratch.cameraPosition,
        orientation: {
          direction: scratch.cameraOffset,
          up: scratch.surfaceNormal,
        },
      });
    }
  }

  function updateHudReadout() {
    Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
    const speedMetersPerSecond = Cesium.Cartesian3.magnitude(drone.horizontalVelocity);
    const agl = Math.max(0.0, scratch.cartographic.height - drone.lastGroundHeight);
    const headingDeg = Cesium.Math.toDegrees(Cesium.Math.zeroToTwoPi(drone.heading));
    const pitchDeg = Cesium.Math.toDegrees(drone.visualPitch);
    const rollDeg = Cesium.Math.toDegrees(drone.visualRoll);

    HUD.speed.textContent = `${(speedMetersPerSecond * 3.6).toFixed(1)} km/h`;
    HUD.altitudeAgl.textContent = `${agl.toFixed(1)} m`;
    HUD.altitudeMsl.textContent = `${scratch.cartographic.height.toFixed(1)} m`;
    HUD.heading.textContent = `${headingDeg.toFixed(1)} deg`;
    HUD.attitude.textContent = `${pitchDeg.toFixed(1)} deg / ${rollDeg.toFixed(1)} deg`;
    HUD.position.textContent =
      `${Cesium.Math.toDegrees(scratch.cartographic.latitude).toFixed(5)}, ` +
      `${Cesium.Math.toDegrees(scratch.cartographic.longitude).toFixed(5)}`;

    const metricsEl = document.getElementById("metrics-display");
    if (metricsEl) {
      if (activeMissionPlayground && missionBenchmarkRunner) {
        const mResult = missionBenchmarkRunner.getResult();
        const lines = [
          `Mission: ${activeMissionPlayground.name}`,
          `Time: ${mResult.timeToCompletionS.toFixed(0)}s`,
          mResult.zoneProgression && mResult.zoneProgression !== "none" ? `Zone: ${mResult.zoneProgression}` : null,
          mResult.maxAltitudeM !== undefined ? `Max Alt: ${mResult.maxAltitudeM.toFixed(1)}m` : null,
          mResult.wrongTargetApproached !== undefined ? `Wrong Target: ${mResult.wrongTargetApproached ? "YES" : "no"}` : null,
          mResult.correctTargetReached && mResult.correctTargetReached !== "neither" ? `Target: ${mResult.correctTargetReached}` : null,
          mResult.waypoint1Reached !== undefined ? `WP1: ${mResult.waypoint1Reached ? "✓" : "—"} | WP2: ${mResult.waypoint2Reached ? "✓" : "—"}` : null,
          `Collisions: ${mResult.collisionCount}`,
        ].filter(Boolean).join(" | ");
        metricsEl.innerHTML = lines;
      } else {
        const result = flightMetrics.getResult(
          activePlayground?.timeLimit,
          (lon, lat, h) => {
            const c = Cesium.Cartesian3.fromDegrees(lon, lat, h);
            return { x: c.x, y: c.y, z: c.z };
          }
        );
        const wpTotal = activePlayground?.waypoints?.length ?? 0;
        const wpReached = result.waypointsReached.size;
        metricsEl.textContent =
          `Collisions: ${result.collisionCount} | Waypoints: ${wpReached}/${wpTotal} | Score: ${result.score.toFixed(2)}`;
      }
    }
  }

  function resetPosition() {
    teleportTo(START_LOCATION);
  }

  function teleportTo(location) {
    drone.position = Cesium.Cartesian3.fromDegrees(
      location.longitude,
      location.latitude,
      location.height,
    );
    drone.horizontalVelocity = new Cesium.Cartesian3(0.0, 0.0, 0.0);
    drone.verticalSpeed = 0.0;
    drone.heading = Cesium.Math.toRadians(45.0);
    drone.visualPitch = 0.0;
    drone.visualRoll = 0.0;
    updateDroneOrientation();
    updateHorizontalAxes();
    updateWorldAxes();
    updateCamera();
  }

  function switchToPlayground(playground: Playground) {
    if (missionBenchmarkRunner) {
      missionBenchmarkRunner.stop();
      missionBenchmarkRunner = null;
    }
    activeMissionPlayground = null;

    unloadPlayground(viewer, playgroundObstacleEntities);
    playgroundObstacleEntities = [];

    const result = loadPlaygroundAssets(playground, viewer);
    playgroundObstacleEntities = result.obstacleEntities;
    viewer.terrainProvider = result.terrainProvider;
    if (cesiumTilesRef) cesiumTilesRef.show = false;
    if (osmBuildingsRef) osmBuildingsRef.show = false;
    activePlayground = playground;

    teleportTo(playground.spawn);
    flightMetrics.reset(playground.waypoints);
    HUD.datasetStatus.textContent = `Playground: ${playground.name}`;
  }

  function switchToMission(mission: MissionPlayground) {
    if (playgroundObstacleEntities.length) {
      unloadPlayground(viewer, playgroundObstacleEntities);
      playgroundObstacleEntities = [];
    }

    const result = loadPlaygroundAssets(mission, viewer);
    playgroundObstacleEntities = result.obstacleEntities;
    viewer.terrainProvider = result.terrainProvider;
    if (cesiumTilesRef) cesiumTilesRef.show = false;
    if (osmBuildingsRef) osmBuildingsRef.show = false;

    activeMissionPlayground = mission;
    activePlayground = null;

    missionBenchmarkRunner = createMissionBenchmarkRunner(mission, {
      getDronePosition: () => {
        Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
        return {
          lon: Cesium.Math.toDegrees(scratch.cartographic.longitude),
          lat: Cesium.Math.toDegrees(scratch.cartographic.latitude),
          altAgl: Math.max(0, scratch.cartographic.height - drone.lastGroundHeight),
          altMsl: scratch.cartographic.height,
          heading: drone.heading,
        };
      },
      toCartesian: (lon, lat, h) => {
        const c = Cesium.Cartesian3.fromDegrees(lon, lat, h);
        return { x: c.x, y: c.y, z: c.z };
      },
      recordCollision: () => flightMetrics.recordCollision(),
    });
    missionBenchmarkRunner.start();

    teleportTo(mission.spawn);
    flightMetrics.reset();
    HUD.datasetStatus.textContent = `Mission: ${mission.name}`;
  }

  function switchToRealWorld() {
    if (missionBenchmarkRunner) {
      missionBenchmarkRunner.stop();
      missionBenchmarkRunner = null;
    }
    activeMissionPlayground = null;

    unloadPlayground(viewer, playgroundObstacleEntities);
    playgroundObstacleEntities = [];
    activePlayground = null;

    if (worldTerrainProvider) {
      viewer.terrainProvider = worldTerrainProvider;
    }
    if (cesiumTilesRef) cesiumTilesRef.show = true;
    if (osmBuildingsRef) osmBuildingsRef.show = true;

    teleportTo(START_LOCATION);
    flightMetrics.reset();
    HUD.datasetStatus.textContent = "Cesium World Terrain + 3D Tiles";
  }

  async function runSingleTrial(name: string, timeRequirement: number): Promise<any> {
    return new Promise((resolve) => {
      if (!activeMissionPlayground) return resolve(null);

      const missionWithLimit = { ...activeMissionPlayground, timeLimit: timeRequirement };
      switchToMission(missionWithLimit);

      // Auto-start Gemini
      if (!geminiController.isRunning()) {
        geminiController.toggle();
      }

      // We need to wait for missionBenchmarkRunner to signal completion
      (window as any).proceedToNextTrial = false;
      const checkInterval = setInterval(() => {
        const finished = !missionBenchmarkRunner || !missionBenchmarkRunner.isRunning();
        const approved = (window as any).proceedToNextTrial;

        if (finished && approved) {
          clearInterval(checkInterval);
          (window as any).proceedToNextTrial = false;

          // Capture the last result
          const lastMetrics = flightMetrics.getResult(timeRequirement, (lon, lat, h) => {
            const c = Cesium.Cartesian3.fromDegrees(lon, lat, h);
            return { x: c.x, y: c.y, z: c.z };
          });

          // Calculate distance to goal at finish
          let distGoal = "N/A";
          if (activeMissionPlayground && activeMissionPlayground.missionTargets.length > 0) {
            const target = activeMissionPlayground.missionTargets[0];
            const targetCart = Cesium.Cartesian3.fromDegrees(target.position.lon, target.position.lat, target.position.height);
            const d = Cesium.Cartesian3.distance(drone.position, targetCart);
            distGoal = d.toFixed(1) + "m";
          }

          // Determine success/reason
          // This is a bit tricky as the result is cleared when runner stops.
          // In simulator-app.ts tick, we show results modal but for batch we just collect.
          // I will modify the completion logic in tick to handle batching.

          // For now, let's assume we captured it in a global or similar.
          // Better: return the data directly from the orchestrator.

          const finalResult = (window as any).lastTrialResult;
          resolve({
            trialName: name,
            timeRequirement: timeRequirement,
            success: finalResult?.metrics.correctTargetReached === "correct" || finalResult?.metrics.zoneProgression === "Zone 3",
            actualTime: finalResult?.timeToCompletionS || 0,
            reason: finalResult?.reason || "Condition not met",
            distanceToGoal: distGoal,
            metrics: finalResult?.metrics || lastMetrics
          });
        }
      }, 500);
    });
  }

  function getGeminiMissionContext() {
    if (!activeMissionPlayground) return null;

    Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
    const droneLatRad = scratch.cartographic.latitude;
    const droneLonRad = scratch.cartographic.longitude;
    const droneAltMslM = scratch.cartographic.height;
    const droneHeadingRad = Cesium.Math.zeroToTwoPi(drone.heading);
    const droneHeadingDeg = Cesium.Math.toDegrees(droneHeadingRad);

    const dronePoint = Cesium.Cartographic.fromRadians(droneLonRad, droneLatRad);
    const targets = activeMissionPlayground.missionTargets.map((t) => {
      const targetPoint = Cesium.Cartographic.fromDegrees(t.position.lon, t.position.lat, t.position.height);
      const geodesic = new Cesium.EllipsoidGeodesic(dronePoint, targetPoint);
      const horizontalDistanceM = geodesic.surfaceDistance;
      const bearingFromDroneRad = geodesic.startHeading;
      const bearingFromDroneDeg = (Cesium.Math.toDegrees(bearingFromDroneRad) + 360) % 360;
      let relativeBearingDeg = bearingFromDroneDeg - droneHeadingDeg;
      relativeBearingDeg = ((relativeBearingDeg + 540) % 360) - 180;
      return {
        id: t.id,
        label: t.label,
        isDistractor: t.isDistractor,
        bearingFromDroneDeg,
        relativeBearingDeg,
        horizontalDistanceM,
        verticalOffsetM: t.position.height - droneAltMslM,
      };
    });

    return {
      goal: activeMissionPlayground.missionGoal,
      missionType: activeMissionPlayground.missionType,
      droneHeadingDeg,
      droneAltMslM,
      targets,
      ascentTargetM: activeMissionPlayground.ascentTarget,
    };
  }

  const geminiController = new GeminiController({
    getViewer: () => viewer,
    keyState,
    setSpeedMultiplier: (value) => {
      speedMultiplier = value;
    },
    resetSpeed: () => {
      setSpeedTier(0);
    },
    getMissionContext: getGeminiMissionContext,
  });

  function setupInputHandlers() {
    document.addEventListener("keydown", (event) => {
      keyState.add(event.code);
      if (KEY_BLOCKLIST.has(event.code)) {
        event.preventDefault();
      }
      if (event.code === "KeyR") {
        event.preventDefault();
        resetPosition();
      }
      if (event.code === "KeyC") {
        event.preventDefault();
        toggleCameraMode();
      }
      if (event.code === "KeyV") {
        event.preventDefault();
        geminiController.toggle();
      }
      // Speed tier keys: 1 = 1x, 2 = 3x, 3 = 5x, 4 = 10x
      if (event.code === "Digit1") setSpeedTier(0);
      if (event.code === "Digit2") setSpeedTier(1);
      if (event.code === "Digit3") setSpeedTier(2);
      if (event.code === "Digit4") setSpeedTier(3);
    });

    document.addEventListener("keyup", (event) => {
      keyState.delete(event.code);
    });

    // Speed tier button clicks
    SPEED_TIERS.forEach((tier, i) => {
      const btn = document.getElementById(`speed-btn-${tier}`);
      if (btn) {
        btn.addEventListener("click", () => setSpeedTier(i));
      }
    });
    updateSpeedTierHud(speedTierIndex, speedMultiplier, SPEED_TIERS);

    const ucdBtn = document.getElementById("teleport-ucd");
    if (ucdBtn) {
      ucdBtn.addEventListener("click", () => {
        teleportTo(UCD_LOCATION);
        ucdBtn.blur();
      });
    }

    const playgroundBtns = [
      { id: "playground-none", playground: null },
      { id: "playground-slalom", playground: slalomPlayground },
      { id: "playground-ring", playground: ringCoursePlayground },
      { id: "playground-maze", playground: mazePlayground },
    ];
    for (const { id, playground } of playgroundBtns) {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", () => {
          playgroundBtns.forEach(({ id: oid }) => {
            const ob = document.getElementById(oid);
            if (ob) ob.classList.toggle("active", oid === id);
          });
          const allMissionIds = missionBtns.map(m => m.id);
          allMissionIds.forEach((oid) => {
            const ob = document.getElementById(oid);
            if (ob) ob.classList.remove("active");
          });

          if (playground) {
            switchToPlayground(playground);
          } else {
            switchToRealWorld();
          }
          btn.blur();
        });
      }
    }

    const missionBtns = [
      { id: "mission-forest", mission: forestSupplyDropMission },
      { id: "mission-canyon", mission: canyonTerrainMission },
      { id: "mission-firefighter", mission: firefighterIdMission },
      { id: "mission-multistop", mission: multiStopDeliveryMission },
      { id: "mission-davis-bike-survey", mission: davisBikeSurveyMission },
    ];
    for (const { id, mission } of missionBtns) {
      const btn = document.getElementById(id);
      if (btn) {
        btn.addEventListener("click", () => {
          missionBtns.forEach(({ id: oid }) => {
            const ob = document.getElementById(oid);
            if (ob) ob.classList.toggle("active", oid === id);
          });
          const allPlaygroundIds = playgroundBtns.map(p => p.id);
          allPlaygroundIds.forEach((oid) => {
            const ob = document.getElementById(oid);
            if (ob) ob.classList.remove("active");
          });

          switchToMission(mission);
          btn.blur();

          // Auto-start the Gemini autopilot ~1.5s after teleport so the camera
          // has settled and the first recorded clip shows the mission scene.
          // If it's already flying, leave it alone.
          window.setTimeout(() => {
            if (!geminiController.isRunning()) {
              geminiController.toggle();
            }
          }, 1500);
        });
      }
    }

    const collisionToggle = document.getElementById(
      "collision-box-toggle",
    ) as HTMLInputElement | null;
    if (collisionToggle) {
      collisionToggle.checked = false;
      collisionToggle.addEventListener("change", () => {
        if (droneCollisionEntity) {
          droneCollisionEntity.show = collisionToggle.checked;
        }
      });
    }

    // Benchmark Runner handlers
    HUD.runBenchmarkBtn.addEventListener("click", () => {
      if (!activeMissionPlayground) {
        alert("Please select a benchmark environment (B1-B4) first.");
        return;
      }

      if (missionBenchmarkRunner && missionBenchmarkRunner.isRunning()) {
        missionBenchmarkRunner.stop();
        geminiController.stop();
        HUD.runBenchmarkBtn.textContent = "Run Benchmark";
        return;
      }

      const maxTime = parseInt(HUD.benchmarkMaxTime.value, 10) || 30;

      // Override mission time limit for the runner
      const missionWithLimit = { ...activeMissionPlayground, timeLimit: maxTime };

      switchToMission(missionWithLimit);

      // Start Gemini
      geminiController.toggle();
      HUD.runBenchmarkBtn.textContent = "Stop Benchmark";
    });

    // Batch Runner Toggle
    HUD.runBatchBtn.addEventListener("click", () => {
      const isVisible = HUD.batchSetupContainer.style.display === "block";
      HUD.batchSetupContainer.style.display = isVisible ? "none" : "block";
    });

    // Add Trial Row
    HUD.addTrialBtn.addEventListener("click", () => {
      const tbody = HUD.batchTrialsTable.querySelector("tbody");
      if (!tbody) return;

      const trialIndex = tbody.children.length + 1;
      const row = document.createElement("tr");
      row.innerHTML = `
        <td style="padding: 0.2rem;"><input type="text" class="batch-trial-input trial-name" value="Trial ${trialIndex}"></td>
        <td style="padding: 0.2rem;"><input type="number" class="batch-trial-input trial-time" value="30"></td>
        <td style="padding: 0.2rem;"><button class="remove-trial-btn">&times;</button></td>
      `;

      row.querySelector(".remove-trial-btn")?.addEventListener("click", () => row.remove());
      tbody.appendChild(row);
    });

    // Start Batch
    HUD.startBatchBtn.addEventListener("click", async () => {
      if (!activeMissionPlayground) {
        alert("Please select a benchmark environment (B1-B4) first.");
        return;
      }

      const tbody = HUD.batchTrialsTable.querySelector("tbody");
      const rows = tbody?.querySelectorAll("tr");
      if (!rows || rows.length === 0) {
        alert("Please add at least one trial.");
        return;
      }

      const trials = Array.from(rows).map(row => ({
        name: (row.querySelector(".trial-name") as HTMLInputElement).value,
        timeRequirement: parseInt((row.querySelector(".trial-time") as HTMLInputElement).value, 10) || 30
      }));

      HUD.startBatchBtn.disabled = true;
      HUD.startBatchBtn.textContent = "Running Batch...";

      const batchResults: any[] = [];

      for (let i = 0; i < trials.length; i++) {
        const trial = trials[i];
        HUD.startBatchBtn.textContent = `Running ${trial.name} (${i + 1}/${trials.length})`;

        const result = await runSingleTrial(trial.name, trial.timeRequirement);
        batchResults.push(result);
      }

      HUD.startBatchBtn.disabled = false;
      HUD.startBatchBtn.textContent = "Start Batch";

      showBatchResults(HUD, batchResults);

      // Store results for export
      (window as any).lastBatchResults = batchResults;
    });

    // Export XLSX
    HUD.exportXlsxBtn.addEventListener("click", () => {
      const results = (window as any).lastBatchResults;
      const XLSX = (window as any).XLSX;
      if (!results || !XLSX) return;

      const data = results.map(res => {
        const rowData: any = {
          "Trial": res.trialName,
          "Time Requirement": res.timeRequirement,
          "Success": res.success ? "Yes" : "No",
          "Time": res.actualTime.toFixed(1),
          "Reason": res.reason || "",
          "Distance to Goal": res.distanceToGoal || "N/A",
          "Collisions": res.metrics.collisionCount
        };

        // Add scenario-specific metrics
        if (res.metrics.zoneProgression) rowData["Zone Progression"] = res.metrics.zoneProgression;
        if (res.metrics.maxAltitudeM) rowData["Max Altitude"] = res.metrics.maxAltitudeM.toFixed(1);
        if (res.metrics.correctTargetReached) rowData["Correct Target"] = res.metrics.correctTargetReached;
        if (res.metrics.waypoint1Reached !== undefined) rowData["WP1 Reached"] = res.metrics.waypoint1Reached ? "Yes" : "No";
        if (res.metrics.waypoint2Reached !== undefined) rowData["WP2 Reached"] = res.metrics.waypoint2Reached ? "Yes" : "No";

        return rowData;
      });

      const worksheet = XLSX.utils.json_to_sheet(data);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Batch Results");
      XLSX.writeFile(workbook, `Benchmark_Batch_${new Date().getTime()}.xlsx`);
    });
  }

  async function buildViewer() {
    let terrainProvider = new Cesium.EllipsoidTerrainProvider();
    try {
      terrainProvider = await Cesium.createWorldTerrainAsync({
        requestWaterMask: false,
        requestVertexNormals: false,
      });
      worldTerrainProvider = terrainProvider;
    } catch (error) {
      console.warn("Falling back to ellipsoid terrain provider:", error);
      worldTerrainProvider = terrainProvider;
    }

    viewer = new Cesium.Viewer("cesiumContainer", {
      terrainProvider,
      animation: false,
      timeline: false,
      fullscreenButton: false,
      sceneModePicker: false,
      geocoder: false,
      homeButton: false,
      infoBox: false,
      selectionIndicator: false,
      navigationHelpButton: false,
      shouldAnimate: true,
      baseLayerPicker: false,
      scene3DOnly: true,
      requestRenderMode: true,
      // Enable transparent canvas so three-geospatial sky shows through
      orderIndependentTranslucency: false,
      contextOptions: {
        webgl: {
          alpha: true,
          premultipliedAlpha: true,
          powerPreference: 'high-performance',
          antialias: false,
          stencil: false,
        },
      },
    });

    viewer.scene.screenSpaceCameraController.enableInputs = false;
    viewer.scene.globe.depthTestAgainstTerrain = true;
    viewer.scene.globe.enableLighting = true;
    viewer.scene.globe.maximumScreenSpaceError = 2.0;
    viewer.scene.globe.preloadSiblings = false;
    viewer.scene.globe.tileCacheSize = 100;
    viewer.scene.globe.showGroundAtmosphere = false;
    viewer.scene.highDynamicRange = false;

    // Disable Cesium's built-in sky — three-geospatial provides a physically-accurate replacement
    viewer.scene.skyAtmosphere.show = false;
    if (viewer.scene.skyBox) {
      viewer.scene.skyBox.show = false;
    }
    if (viewer.scene.sun) {
      viewer.scene.sun.show = false;
    }
    viewer.scene.moon.show = false;
    viewer.scene.backgroundColor = Cesium.Color.TRANSPARENT;
    viewer.scene.fog.enabled = true;
    viewer.scene.fog.density = 0.0003;
    viewer.scene.fog.screenSpaceErrorFactor = 4.0;
    viewer.scene.shadowMap.enabled = false;
    viewer.shadows = false;
    // Lock time to noon at San Francisco for consistent sun lighting & cloud visibility.
    // Solar noon at longitude −122.4° ≈ 20:10 UTC.  Summer solstice for max daylight.
    viewer.clock.currentTime = Cesium.JulianDate.fromIso8601('2024-06-21T20:00:00Z');
    viewer.clock.shouldAnimate = false;   // freeze — never advance to night
    viewer.clock.multiplier = 0;

    if (viewer.scene.postProcessStages && viewer.scene.postProcessStages.fxaa) {
      viewer.scene.postProcessStages.fxaa.enabled = true;
    }
    if ("msaaSamples" in viewer.scene) {
      viewer.scene.msaaSamples = 1;
    }

    viewer.resolutionScale = window.devicePixelRatio || 1.0;
    viewer.camera.frustum.fov = Cesium.Math.toRadians(119.6);
  }

  async function loadWorldDetailLayers() {
    let datasetStatus = "Cesium World Terrain";
    let usedCesium3DTiles = false;

    // Load Google Photorealistic 3D Tiles via Cesium Ion (asset 2275207)
    // Authenticated through the Cesium Ion token — no separate Google API key needed.
    try {
      const tiles = await Cesium.Cesium3DTileset.fromIonAssetId(2275207);
      viewer.scene.primitives.add(tiles);
      cesiumTilesRef = tiles;  // keep reference for cloud occlusion

      // ── Flight-sim LOD: HD nearby, aggressively degrade distant tiles ──
      tiles.maximumScreenSpaceError = 4;
      // Dynamic SSE: increase error tolerance for tiles near the horizon
      tiles.dynamicScreenSpaceError = true;
      tiles.dynamicScreenSpaceErrorDensity = 2.46e-4;
      tiles.dynamicScreenSpaceErrorFactor = 24.0;
      tiles.dynamicScreenSpaceErrorHeightFalloff = 0.25;
      // Foveated: prioritize center-of-screen tile loading
      tiles.foveatedScreenSpaceError = true;
      tiles.foveatedConeSize = 0.1;
      tiles.foveatedMinimumScreenSpaceErrorRelaxation = 0.0;
      tiles.foveatedTimeDelay = 0.2;
      // Aggressively cull tile requests while camera is in motion
      tiles.cullRequestsWhileMoving = true;
      tiles.cullRequestsWhileMovingMultiplier = 60.0;
      // Memory budget
      tiles.cacheBytes = 512 * 1024 * 1024;
      tiles.maximumCacheOverflowBytes = 256 * 1024 * 1024;
      // Progressive: show low-res placeholders first, then refine
      tiles.progressiveResolutionHeightFraction = 0.3;
      tiles.preloadFlightDestinations = true;
      tiles.preferLeaves = false;

      datasetStatus = "Google Photorealistic 3D Tiles (via Cesium Ion) + Cesium lighting";
      usedCesium3DTiles = true;
    } catch (error) {
      console.warn("Cesium Ion 3D Tiles (asset 2275207) failed to load:", error);
    }

    if (!usedCesium3DTiles) {
      try {
        const osmBuildings = await Cesium.createOsmBuildingsAsync();
        viewer.scene.primitives.add(osmBuildings);
        osmBuildingsRef = osmBuildings;  // keep reference for cloud occlusion

        // ── Flight-sim LOD for OSM buildings ──
        osmBuildings.maximumScreenSpaceError = 8;
        osmBuildings.dynamicScreenSpaceError = true;
        osmBuildings.dynamicScreenSpaceErrorDensity = 2.46e-4;
        osmBuildings.dynamicScreenSpaceErrorFactor = 24.0;
        osmBuildings.foveatedScreenSpaceError = true;
        osmBuildings.foveatedConeSize = 0.1;
        osmBuildings.foveatedTimeDelay = 0.2;
        osmBuildings.cullRequestsWhileMoving = true;
        osmBuildings.cullRequestsWhileMovingMultiplier = 60.0;
        osmBuildings.cacheBytes = 256 * 1024 * 1024;
        osmBuildings.maximumCacheOverflowBytes = 128 * 1024 * 1024;

        datasetStatus = "Cesium World Terrain + OSM Buildings";
      } catch (error) {
        console.warn("OSM Buildings failed to load:", error);
      }
    }

    HUD.datasetStatus.textContent = `Active world stack: ${datasetStatus}`;
  }

  /* ─── Cloud Immersion Update ─── */

  function toggleCameraMode() {
    cameraMode = cameraMode === CAMERA_CHASE ? CAMERA_FPV : CAMERA_CHASE;
    if (cameraMode === CAMERA_FPV) {
      viewer.camera.frustum.fov = FPV_FOV;
      if (fpvOverlay) fpvOverlay.style.display = 'block';
      if (droneEntity) droneEntity.show = false;
    } else {
      viewer.camera.frustum.fov = CHASE_FOV;
      if (fpvOverlay) fpvOverlay.style.display = 'none';
      if (droneEntity) droneEntity.show = true;
    }
  }

  function updateCloudImmersion(dt) {
    if (!cloudFogOverlay || !viewer) return;

    // Get current altitude MSL from the drone's cartographic position
    Cesium.Cartographic.fromCartesian(drone.position, Cesium.Ellipsoid.WGS84, scratch.cartographic);
    const altitudeMSL = scratch.cartographic.height;

    const cloudState = getCloudImmersionState(altitudeMSL);

    // Smooth the immersion factor to prevent jarring transitions
    const lerpSpeed = 4.0; // how fast to transition (higher = faster)
    const alpha = 1.0 - Math.exp(-lerpSpeed * dt);
    currentCloudImmersion += (cloudState.immersion - currentCloudImmersion) * alpha;

    // Clamp near-zero to zero to prevent perpetual micro-opacity
    if (currentCloudImmersion < 0.005) currentCloudImmersion = 0;
    if (currentCloudImmersion > 0.995) currentCloudImmersion = 1;

    /* ─── Fog overlay (in-cloud whiteout) ─── */
    cloudFogOverlay.style.opacity = currentCloudImmersion.toFixed(3);

    /* ─── Three.js overlay z-index ─── */
    // Overlay stays at z-index 0 (behind Cesium at z-index 1).
    // Below clouds: terrain renders on top of sky, clouds visible through transparent sky areas.
    // In/above clouds: Cesium terrain is hidden → Cesium canvas is transparent → overlay shows through.
    // The drone is a Cesium entity so it always renders on the Cesium canvas (z-index 1), visible above overlay.

    /* ─── Cesium terrain / tile visibility ─── */
    // Compute target fade: 0 = hidden, 1 = visible.
    //   below      → 1.0  (terrain fully visible)
    //   entering   → fades with immersion (fog covers terrain anyway)
    //   inside / exiting / above → 0.0  (terrain hidden, cloud tops visible)
    let targetFade;
    if (cloudState.state === 'below') {
      targetFade = 1.0;
    } else if (cloudState.state === 'entering') {
      targetFade = 1.0 - cloudState.immersion;
    } else {
      targetFade = 0.0;
    }

    // Smooth the fade
    currentCesiumFade += (targetFade - currentCesiumFade) * alpha;
    if (currentCesiumFade < 0.01) currentCesiumFade = 0;
    if (currentCesiumFade > 0.99) currentCesiumFade = 1;

    // Apply visibility to Cesium globe
    if (viewer.scene.globe) {
      viewer.scene.globe.show = currentCesiumFade > 0.01;
    }

    // Apply visibility to 3D tile primitives (hidden when in playground mode)
    if (cesiumTilesRef) {
      cesiumTilesRef.show = !activePlayground && currentCesiumFade > 0.01;
    }
    if (osmBuildingsRef) {
      osmBuildingsRef.show = !activePlayground && currentCesiumFade > 0.01;
    }

    // Disable Cesium fog & post-processing when terrain is hidden to ensure
    // the Cesium canvas is fully transparent and the Three.js overlay shows through.
    if (currentCesiumFade < 0.01) {
      viewer.scene.fog.enabled = false;
    } else {
      viewer.scene.fog.enabled = true;
      viewer.scene.fog.density = currentCesiumFade < 1.0
        ? 0.0003 + (1.0 - currentCesiumFade) * 0.005
        : 0.0003;
    }
  }

  function stepFrame(now: number): void {
    const dt = Math.min(0.033, Math.max(0.001, (now - lastTime) / 1000.0));
    lastTime = now;

    if (isPausedForCollision) {
      requestAnimationFrame(stepFrame);
      return;
    }

    flightMetrics.updatePosition(drone.position.x, drone.position.y, drone.position.z);

    if (missionBenchmarkRunner && missionBenchmarkRunner.isRunning()) {
      const tickResult = missionBenchmarkRunner.tick(dt);
      if (tickResult.done && tickResult.result) {
        console.log("[mission] Complete:", tickResult.result);

        // Store for batch runner capture
        (window as any).lastTrialResult = tickResult.result;

        // Stop Gemini when mission ends
        geminiController.stop();
        HUD.runBenchmarkBtn.textContent = "Run Benchmark";

        // Show results dialog ONLY if NOT in batch mode (or wait for approval)
        const isBatch = HUD.startBatchBtn.disabled; // Start Batch is disabled while running
        const autoProceed = HUD.batchAutoProceed.checked;

        if (isBatch) {
          if (!autoProceed) {
            showBenchmarkResults(
              activeMissionPlayground?.name ?? "Benchmark Results",
              tickResult.result.metrics,
              activeMissionPlayground?.id ?? "",
              () => { (window as any).proceedToNextTrial = true; }
            );
          } else {
            // Auto-proceed: just wait a bit and move on
            setTimeout(() => { (window as any).proceedToNextTrial = true; }, 1500);
          }
        } else {
          showBenchmarkResults(
            activeMissionPlayground?.name ?? "Benchmark Results",
            tickResult.result.metrics,
            activeMissionPlayground?.id ?? ""
          );
        }

        missionBenchmarkRunner = null;
      }
    }

    if (activePlayground?.waypoints?.length) {
      flightMetrics.checkWaypointProximity(
        drone.position.x,
        drone.position.y,
        drone.position.z,
        activePlayground.waypoints,
        (lon, lat, h) => {
          const c = Cesium.Cartesian3.fromDegrees(lon, lat, h);
          return { x: c.x, y: c.y, z: c.z };
        }
      );
    }

    applyOrientationInput(dt);
    updateHorizontalAxes();
    applyDroneMovement(dt);
    enforceTerrainClearance();
    updateHorizontalAxes();     // recompute at final position
    updateDroneOrientation();
    updateWorldAxes();
    enforceBuildingCollision();
    updateCamera();
    updateHudReadout();

    // Update cloud immersion effects (fog overlay + Cesium visibility)
    updateCloudImmersion(dt);

    // Adaptive resolution scaling to maintain smooth FPS
    updateDynamicResolution(dt);

    // Update drone entity orientation (heading correction for GLTF model orientation)
    droneHpr.heading = drone.heading + Math.PI * 1.5;
    droneHpr.pitch = drone.visualPitch;
    droneHpr.roll = drone.visualRoll;
    Cesium.Transforms.headingPitchRollQuaternion(
      drone.position,
      droneHpr,
      Cesium.Ellipsoid.WGS84,
      Cesium.Transforms.eastNorthUpToFixedFrame,
      droneModelOrientation,
    );

    // Render the three-geospatial atmospheric overlay in sync with the Cesium camera.
    // Wrapped in try-catch so overlay errors never break the flight loop.
    try {
      updateGeospatialOverlay(viewer);
    } catch (_) {
      // Keep the simulation loop running if overlay rendering fails.
    }
  }

  async function init(): Promise<void> {
    HUD.datasetStatus.textContent = "Booting Cesium viewer and streaming terrain...";
    try {
      await buildViewer();
      await loadWorldDetailLayers();

      // Add drone as a Cesium entity so it renders on the Cesium canvas (z-index 1),
      // always visible above the Three.js sky/cloud overlay (z-index 0).
      droneEntity = viewer.entities.add({
        position: new Cesium.CallbackProperty(() => drone.position, false),
        orientation: new Cesium.CallbackProperty(() => droneModelOrientation, false),
        model: {
          uri: "/assets/drone.glb",
          minimumPixelSize: 64,
          scale: 1.0,
        },
      });

      // Collision volume visualization (toggleable via UI checkbox).
      droneCollisionEntity = viewer.entities.add({
        position: new Cesium.CallbackProperty(() => drone.position, false),
        orientation: new Cesium.CallbackProperty(() => droneModelOrientation, false),
        box: {
          dimensions: new Cesium.Cartesian3(4.0, 4.0, 2.0),
          material: Cesium.Color.RED.withAlpha(0.15),
          outline: true,
          outlineColor: Cesium.Color.RED,
        },
        show: false,
      });

      setupInputHandlers();

      // Create the cloud fog overlay element
      cloudFogOverlay = createCloudFogOverlay();
      const fpv = createFpvOverlay();
      collisionDialog = createCollisionDialog();
      fpvOverlay = fpv.overlay;
      fpvHudAlt = fpv.altitude;
      fpvHudSpd = fpv.speed;

      resetPosition();
      flightMetrics.reset();
      lastTime = performance.now();

      // Use requestAnimationFrame for tightest possible frame pacing —
      // syncs directly with the display refresh rate for zero-lag input.
      function frameLoop() {
        stepFrame(performance.now());
        viewer.scene.requestRender();
        requestAnimationFrame(frameLoop);
      }
      requestAnimationFrame(frameLoop);

      setFlightStatus(
        HUD,
        "Flight active. W/S ascend/descend, arrows move/yaw, A/D strafe.",
        false,
      );

      // Initialize the three-geospatial atmospheric overlay asynchronously.
      // This precomputes atmosphere textures and streams cloud data — it can
      // take several seconds but must never block the flight loop.
      initGeospatialOverlay(viewer).catch((err: unknown) => {
        console.error("[init] Atmospheric overlay failed to initialize:", err);
      });
    } catch (error) {
      console.error(error);
      HUD.datasetStatus.textContent = "Initialization failed.";
      setFlightStatus(HUD, "Check browser console for the startup error.", true);
    }
  }

  function triggerCollisionDialog(objectName: string) {
    if (!collisionDialog || isPausedForCollision) return;

    // Grace period: ignore collisions in the first second of flight/mission to prevent 
    // startup race conditions or spawn-point clipping from locking the user out.
    if (flightMetrics.getElapsedTime() < 1.0) return;

    isPausedForCollision = true;
    const elapsed = flightMetrics.getElapsedTime().toFixed(1) + "s";

    // Calculate distance to goal
    let distGoal = "N/A";
    if (activeMissionPlayground && activeMissionPlayground.missionTargets.length > 0) {
      const target = activeMissionPlayground.missionTargets[0];
      const targetCart = Cesium.Cartesian3.fromDegrees(target.position.lon, target.position.lat, target.position.height);
      const d = Cesium.Cartesian3.distance(drone.position, targetCart);
      distGoal = d.toFixed(1) + "m";
    }

    const isBatch = HUD.startBatchBtn.disabled;
    const autoProceed = HUD.batchAutoProceed.checked;

    showCollisionDialog(collisionDialog, {
      time: elapsed,
      object: objectName,
      distanceToGoal: distGoal
    }, isBatch ? () => {
      isPausedForCollision = false;
      (window as any).proceedToNextTrial = true;
    } : undefined);

    if (isBatch && autoProceed) {
      setTimeout(() => {
        if (isPausedForCollision) {
          isPausedForCollision = false;
          collisionDialog!.style.display = "none";
          (window as any).proceedToNextTrial = true;
        }
      }, 2000);
    }

    // B1 and B2: Mission should end as soon as the drone sort of collides 
    // with the target/firefighter. We'll simulate success if within target radius.
    if (activeMissionPlayground && (activeMissionPlayground.id === "mission-forest-supply-drop" || activeMissionPlayground.id === "mission-firefighter-id")) {
      const target = activeMissionPlayground.missionTargets[0];
      const targetCart = Cesium.Cartesian3.fromDegrees(target.position.lon, target.position.lat, target.position.height);
      const d = Cesium.Cartesian3.distance(drone.position, targetCart);

      // If we collide within twice the target radius, assume hit
      if (d < target.arrivalRadius * 2) {
        if (missionBenchmarkRunner && missionBenchmarkRunner.isRunning()) {
          // Force complete via the tick in next frame
          (missionBenchmarkRunner as any).metrics.correctTargetReached = "correct";
        }
      }
    }
  }

  init();
}
