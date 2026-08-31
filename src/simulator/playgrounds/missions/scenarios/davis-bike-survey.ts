import type { MissionPlayground } from "../types";

// Davis 3rd-Street bike-infrastructure survey route.
// Real Davis lat/lons along 3rd St between B St (downtown core) and the
// railroad-tracks block heading east. The drone flies the route at low
// altitude and Gemini scores each waypoint for cyclist safety — same
// data shape the bike-routing backend pulls from Street View.
const SPAWN = { lon: -121.74060, lat: 38.54480, height: 35 };

const WAYPOINTS = [
  // 3rd St & B St — start of survey (downtown bike-lane)
  { id: "wp-3rd-b",       lon: -121.74060, lat: 38.54480 },
  // 3rd St & C St — mid-block, on-street parking
  { id: "wp-3rd-c",       lon: -121.73935, lat: 38.54480 },
  // 3rd St & D St — busier crossing
  { id: "wp-3rd-d",       lon: -121.73810, lat: 38.54480 },
  // 3rd St & E St — adjacent to downtown plaza
  { id: "wp-3rd-e",       lon: -121.73680, lat: 38.54480 },
];

export const davisBikeSurveyMission: MissionPlayground = {
  id: "mission-davis-bike-survey",
  name: "B5: Davis Bike-Infra Survey (3rd St)",
  missionType: "bike-infra-survey",
  missionGoal:
    "Fly low along 3rd Street eastbound and score the cyclist safety of " +
    "each waypoint. At each one, identify bike-lane presence, parking " +
    "conflicts, surface quality, and intersection control. Output an " +
    "OBSERVATION line per waypoint plus movement commands to reach the next.",
  spawn: { longitude: SPAWN.lon, latitude: SPAWN.lat, height: SPAWN.height },
  terrain: "flat",
  timeLimit: 240,

  missionTargets: WAYPOINTS.map((wp) => ({
    id: wp.id,
    position: { lon: wp.lon, lat: wp.lat, height: 5 },
    arrivalRadius: 12,
    label: `Survey waypoint ${wp.id}`,
  })),

  // No synthetic obstacles — we want the real Cesium 3D Tiles of Davis
  // to be the visual ground truth for the model.
  obstacles: [],
};
