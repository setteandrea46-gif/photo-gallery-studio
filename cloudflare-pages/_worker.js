const ORIGIN = "https://sito-ale.andsev7.chatgpt.site";

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
    const upstream = new URL(incoming.pathname + incoming.search, ORIGIN);
    const upstreamRequest = new Request(upstream, request);
    const response = await fetch(upstreamRequest);
    const headers = new Headers(response.headers);
    const location = headers.get("location");

    if (location) {
      const publicOrigin = incoming.origin;
      headers.set("location", location.replace(ORIGIN, publicOrigin));
    }

    headers.set("x-sito-ale-proxy", "cloudflare-pages");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
