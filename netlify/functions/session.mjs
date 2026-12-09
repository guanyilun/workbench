import { acceptInvite, login, logout, verifyRequestOrigin } from "@netlify/identity";

function response(status) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

export default async function session(request) {
  if (request.method !== "POST") return response(405);

  try {
    verifyRequestOrigin(request);
  } catch {
    return response(403);
  }

  try {
    const { action, email, password, token } = await request.json();
    switch (action) {
      case "login":
        await login(email, password);
        break;
      case "invite":
        await acceptInvite(token, password);
        break;
      case "logout":
        await logout();
        break;
      default:
        return response(400);
    }
    return response(204);
  } catch {
    return response(401);
  }
}
