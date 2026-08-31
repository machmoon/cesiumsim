export const DEFAULT_CESIUM_TOKEN = import.meta.env.VITE_CESIUM_TOKEN ?? "";


export const GEMINI_API_KEY = import.meta.env.VITE_GEMINI_API_KEY ?? "";

export const UCD_LOCATION = {
  longitude: -121.7617,
  latitude: 38.5382,
  height: 200.0,
};

export const START_LOCATION = UCD_LOCATION;

export const FLIGHT = {
  gravity: 9.81,
  horizontalAcceleration: 45.0,
  maxHorizontalSpeed: 16.0,
  horizontalDrag: 6.0,
  verticalAcceleration: 30.0,
  maxVerticalSpeed: 12.0,
  verticalDrag: 5.0,
  yawRate: Cesium.Math.toRadians(180.0),
  maxVisualPitch: Cesium.Math.toRadians(25.0),
  maxVisualRoll: Cesium.Math.toRadians(15.0),
  visualTiltRate: 5.0,
  visualTiltReturn: 6.0,
  minimumClearance: 2.0,
  cameraForwardOffset: -18.0,
  cameraUpOffset: 6.0,
  cameraLookAboveOffset: 6.0,
};

export const BUILDING_COLLISION = {
  enabled: true,
  activationAltitudeAGL: 500,
  minimumClearance: 6.0,
  forwardCheckDistance: 5,
  wallStopDistance: 5,
  deflectionStrength: 1,
  pushbackDistance: 6.0,
  numRays: 5,
  reflectOnImpact: true,
  slideAlongSurface: false,
  energyLoss: 0.3,
};

export const CHASE_FOV = Cesium.Math.toRadians(119.6);
export const FPV_FOV = Cesium.Math.toRadians(140.0);
export const FPV_PITCH_DOWN = Cesium.Math.toRadians(-45.0);

export const CAMERA_CHASE = 0;
export const CAMERA_FPV = 1;

export const SPEED_TIERS = [1, 3, 5, 10];

export const KEY_BLOCKLIST = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "KeyW",
  "KeyS",
  "KeyA",
  "KeyD",
  "KeyC",
  "KeyV",
]);

export type GeminiMissionContext = {
  goal: string;
  missionType: string;
  droneHeadingDeg: number;
  droneAltMslM: number;
  targets: Array<{
    id: string;
    label?: string;
    isDistractor?: boolean;
    bearingFromDroneDeg: number;
    relativeBearingDeg: number;
    horizontalDistanceM: number;
    verticalOffsetM: number;
  }>;
  ascentTargetM?: number;
};

const PILOT_COMMAND_RULES = `You control the drone by outputting a sequence of movement commands. Each command is:
DIRECTION-SPEED-TIME

DIRECTION: FORWARD, BACKWARD, LEFT, RIGHT, UP, DOWN  (body-frame: FORWARD = direction the drone is facing)
SPEED: integer 1-100. Default to 60-90 for cruising; only drop below 40 if you see an obstacle within 15m.
TIME: integer seconds 1-3 (keep commands SHORT so you can re-evaluate often)

Output ONLY commands, one per line. No explanation. 4-6 commands per response.

Example:
FORWARD-80-2
LEFT-60-1
FORWARD-90-2`;

export const GEMINI_FREE_FLIGHT_PROMPT = `You are piloting an FPV drone in a 3D city simulator. You see the live camera feed.

Your task: fly between buildings without hitting them. Navigate through streets and gaps. Prefer open space.

${PILOT_COMMAND_RULES}`;

export function buildBikeSurveyPrompt(ctx: GeminiMissionContext): string {
  const upcoming = ctx.targets[0];
  const upcomingLine = upcoming
    ? `NEXT WAYPOINT: ${upcoming.label ?? upcoming.id} — ${upcoming.horizontalDistanceM.toFixed(0)}m, ${formatRelativeBearing(upcoming.relativeBearingDeg)}.`
    : "All survey waypoints reached.";

  return `You are an aerial Street-View agent for the Davis bike-safety routing project.
You are flying low over a Davis street segment and your job is to SCORE the
cyclist safety of the road below you while you fly to each survey waypoint.

DRONE STATE:
  heading: ${ctx.droneHeadingDeg.toFixed(0)}° (compass)
  altitude (MSL): ${ctx.droneAltMslM.toFixed(0)}m

${upcomingLine}

OBSERVATION FORMAT — emit ONE line per response, BEFORE your movement commands:
OBSERVATION: bike_lane=<none|painted|buffered|protected>; parking_conflict=<none|low|high>; surface=<good|fair|poor>; intersection=<none|stop|signal|uncontrolled>; score=<1-10>; note=<short>

Scoring guidance (matches the bike-routing backend's 1-10 scale):
- 9-10: protected bike lane, smooth surface, no parking conflict, signal-controlled intersections
- 6-8:  painted/buffered lane OR low parking conflict OR uncontrolled crossing
- 3-5:  no bike lane on a busy road, parked cars, rough surface, or unsignalized intersection
- 1-2:  highway-speed traffic, no shoulder, blind crossings

Then output movement commands to fly toward the next waypoint, staying ~10-30m AGL. Move FAST (speed 70-90).

${PILOT_COMMAND_RULES}

Example response:
OBSERVATION: bike_lane=painted; parking_conflict=high; surface=fair; intersection=stop; score=5; note=parked cars block dooring sightline
FORWARD-80-2
LEFT-50-1
FORWARD-90-2`;
}

export function buildGeminiMissionPrompt(ctx: GeminiMissionContext): string {
  const realTargets = ctx.targets.filter((t) => !t.isDistractor);
  const distractors = ctx.targets.filter((t) => t.isDistractor);

  const targetLines = realTargets.length
    ? realTargets
        .map((t, i) => {
          const turn = formatRelativeBearing(t.relativeBearingDeg);
          const vert = t.verticalOffsetM >= 0
            ? `${t.verticalOffsetM.toFixed(0)}m above you`
            : `${Math.abs(t.verticalOffsetM).toFixed(0)}m below you`;
          return `  ${i + 1}. ${t.label ?? t.id} — ${t.horizontalDistanceM.toFixed(0)}m away, ${turn}, ${vert}`;
        })
        .join("\n")
    : "  (no goal targets in this mission)";

  const distractorLine = distractors.length
    ? `\nDISTRACTORS (do NOT approach — these look like targets but are wrong):\n${distractors
        .map((t) => `  - ${t.label ?? t.id} — ${t.horizontalDistanceM.toFixed(0)}m, ${formatRelativeBearing(t.relativeBearingDeg)}`)
        .join("\n")}`
    : "";

  const ascentLine = ctx.ascentTargetM
    ? `\nASCENT TARGET: reach altitude ${ctx.ascentTargetM}m MSL (currently ${ctx.droneAltMslM.toFixed(0)}m).`
    : "";

  return `You are piloting an FPV drone in a 3D world simulator. You see the live camera feed.

MISSION (${ctx.missionType}): ${ctx.goal}

DRONE STATE:
  heading: ${ctx.droneHeadingDeg.toFixed(0)}° (compass)
  altitude (MSL): ${ctx.droneAltMslM.toFixed(0)}m

TARGETS (in priority order):
${targetLines}${distractorLine}${ascentLine}

Strategy:
- Use the relative bearing to decide LEFT/RIGHT vs FORWARD. "slight left" = small LEFT then FORWARD.
- Climb (UP) to clear obstacles or hit ascent targets. Descend (DOWN) when approaching a ground target.
- Slow down when within 30m of a target so you don't overshoot.
- Use the camera feed to avoid buildings and trees.

${PILOT_COMMAND_RULES}`;
}

function formatRelativeBearing(deg: number): string {
  const a = ((deg + 540) % 360) - 180;
  if (Math.abs(a) < 10) return "straight ahead";
  if (Math.abs(a) > 170) return "behind you (turn around)";
  const side = a > 0 ? "right" : "left";
  const mag = Math.abs(a);
  if (mag < 30) return `slight ${side}`;
  if (mag < 75) return `${mag.toFixed(0)}° ${side}`;
  return `hard ${side} (${mag.toFixed(0)}°)`;
}

export const GEMINI_PILOT_PROMPT = GEMINI_FREE_FLIGHT_PROMPT;

export const DIRECTION_KEYS: Record<string, string> = {
  FORWARD: "ArrowUp",
  BACKWARD: "ArrowDown",
  LEFT: "ArrowLeft",
  RIGHT: "ArrowRight",
  UP: "KeyW",
  DOWN: "KeyS",
};
