import { getStore } from "@netlify/blobs";
import { serveRooms } from "../lib/rooms.mjs";

export const config = { path: "/api/rooms" };
export default request => serveRooms(request, getStore("workbench-rooms"));
