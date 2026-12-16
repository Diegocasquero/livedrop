/* =====================================================================
 *  LiveDrop · Intermediario gratuito para Fish Audio (Cloudflare Worker)
 *  Solo hace falta si el panel dice: "El navegador bloqueó la conexión directa con Fish Audio".
 *
 *  Cómo crearlo (5 minutos, gratis):
 *   1. Entra a https://dash.cloudflare.com → crea una cuenta gratis.
 *   2. Menú "Workers & Pages" → "Create" → "Create Worker" → ponle nombre (ej. fish-proxy) → "Deploy".
 *   3. Pulsa "Edit code", borra todo, pega ESTE archivo completo y pulsa "Deploy".
 *   4. Copia la URL del worker (ej. https://fish-proxy.tu-usuario.workers.dev)
 *      y pégala en LiveDrop → Voz IA → ⚙️ Configurar Fish Audio → "¿No conecta?".
 *
 *  Seguridad: el intermediario NO guarda tu API key; solo reenvía la petición a Fish Audio
 *  con la key que manda tu navegador. Opcional: en ALLOWED_ORIGIN pon la URL de tu página
 *  (ej. https://diegocasquero.github.io) para que solo tu web pueda usarlo.
 * ===================================================================== */
const ALLOWED_ORIGIN = '*';

export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, model',
      'Access-Control-Max-Age': '86400'
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });

    const url = new URL(request.url);
    // Solo deja pasar lo que usa LiveDrop: generar voz y listar tus voces
    if (!(url.pathname === '/v1/tts' || url.pathname === '/model')) {
      return new Response('Not found', { status: 404, headers: cors });
    }
    const headers = { Authorization: request.headers.get('Authorization') || '' };
    if (request.headers.get('Content-Type')) headers['Content-Type'] = request.headers.get('Content-Type');
    if (request.headers.get('model')) headers.model = request.headers.get('model');

    const upstream = await fetch('https://api.fish.audio' + url.pathname + url.search, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? request.body : undefined
    });
    const out = new Headers(upstream.headers);
    for (const [k, v] of Object.entries(cors)) out.set(k, v);
    return new Response(upstream.body, { status: upstream.status, headers: out });
  }
};
