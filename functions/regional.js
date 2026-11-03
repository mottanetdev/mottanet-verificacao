// GET /regional?cidade=Irati&uf=PR — descobre regional/atendente/WhatsApp pela
// cidade do CEP. Público e sem banco de dados (só consulta config/regionais.js),
// por isso é barato e fica de fora do middleware de sessão (_middleware.js).
//
// GET /regional?lista=1 — nomes das cidades atendidas ({ cidade, uf }, em ordem
// alfabética), para a página oferecer "Selecione sua cidade" quando o CEP não é
// encontrado. Sem atendente nem WhatsApp na resposta.

import { resolver, cidadesAtendidas } from '../config/regionais.js';

export function onRequestGet({ request }) {
  const url = new URL(request.url);
  let corpo;
  if (url.searchParams.get('lista')) {
    corpo = cidadesAtendidas()
      .map(({ cidade, uf }) => ({ cidade, uf }))
      .sort((a, b) => a.cidade.localeCompare(b.cidade, 'pt-BR'));
  } else {
    corpo = resolver(url.searchParams.get('cidade'), url.searchParams.get('uf')) || { regional: null, atendente: null, wa: null };
  }
  return new Response(JSON.stringify(corpo), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
