import { getStore } from "@netlify/blobs";
import { sweepRooms } from "../lib/rooms.mjs";

export default async () => {
  await sweepRooms(getStore("workbench-rooms"));
  return new Response(null, { status: 204 });
};
