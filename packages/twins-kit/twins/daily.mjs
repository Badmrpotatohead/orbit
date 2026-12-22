// Twin of Daily's REST API (rooms and meeting tokens). Requires the API key,
// echoes room settings the way Daily does, and keeps every token it issued so
// tests can check what a member or host was allowed to do.
import { randomUUID } from "node:crypto";
import { startTwinServer } from "./http.mjs";

export const DAILY_API_HOST = "api.daily.co";

export async function startDailyTwin(apiKey, domain) {
  const rooms = new Map();
  const tokens = [];
  let unauthorized = 0;
  let mode = "ok";

  const server = await startTwinServer((request) => {
    if (request.headers.get("authorization") !== `Bearer ${apiKey}`) { unauthorized++; return { status: 401, body: { error: "authentication-error" } }; }
    if (mode === "down") return { status: 500, body: { error: "server-error" } };
    const path = request.path.replace(/^\/v1\//, "");
    if (request.method === "POST" && path === "rooms") {
      const body = JSON.parse(request.body);
      if (rooms.has(body.name)) return { status: 409, body: { error: "invalid-request-error", info: "room already exists" } };
      const room = { name: body.name, privacy: body.privacy, url: `https://${domain}/${body.name}`, config: { ...body.properties } };
      for (const key of ["enable_knocking", "enable_people_ui", "enable_live_captions_ui", "enable_transcription_storage"]) delete room.config[key];
      rooms.set(room.name, room);
      return { status: 200, body: { id: randomUUID(), ...room, api_created: true } };
    }
    const roomMatch = /^rooms\/([^/]+)$/.exec(path);
    if (roomMatch) {
      const name = decodeURIComponent(roomMatch[1]);
      const room = rooms.get(name);
      if (request.method === "GET") return room ? { status: 200, body: { id: randomUUID(), ...room } } : { status: 404, body: { error: "not-found" } };
      if (request.method === "DELETE") { if (!room) return { status: 404, body: { error: "not-found" } }; rooms.delete(name); return { status: 200, body: { deleted: true, name } }; }
    }
    if (request.method === "POST" && path === "meeting-tokens") {
      const { properties } = JSON.parse(request.body);
      const room = rooms.get(String(properties.room_name));
      if (!room) return { status: 400, body: { error: "invalid-request-error", info: "room does not exist" } };
      if (Number(properties.exp) > Number(room.config.exp)) return { status: 400, body: { error: "invalid-request-error", info: "token outlives room" } };
      tokens.push(properties);
      return { status: 200, body: { token: `twin.${Buffer.from(JSON.stringify({ r: room.name, u: properties.user_id })).toString("base64url")}.${randomUUID()}` } };
    }
    return { status: 404, body: { error: "not-found" } };
  });

  return { url: server.url, rooms, tokens, unauthorizedCount: () => unauthorized, setMode: (next) => { mode = next; }, close: server.close };
}
