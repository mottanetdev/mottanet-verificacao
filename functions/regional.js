// GET /regional?cidade=Irati&uf=PR — descobre regional/atendente/WhatsApp pela
// cidade do CEP. Público e sem banco de dados (só consulta config/regionais.js),
// por isso é barato e fica de fora do middleware de sessão (_middleware.js).

import { resolver } from '../config/regionais.js';

export function onRequestGet({ request }) {
  const url = new URL(request.url);
  const r = resolver(url.searchParams.get('cidade'), url.searchParams.get('uf'));
  return new Response(JSON.stringify(r || { regional: null, atendente: null, wa: null }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
