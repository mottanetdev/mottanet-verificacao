// GET /api/me?key=...  — quem é o dono da senha e o que ele pode ver.
//
// Não toca no banco (zero leitura no D1). O painel usa isto para validar o login
// e montar a tela do perfil; antes o login rodava /api/funnel-stats (3 consultas
// só para checar a senha) e confundia erro do banco com "Senha inválida".

import { exigir, perfilPublico, resposta } from './_auth.js';

export async function onRequestGet({ request, env }) {
  const key = new URL(request.url).searchParams.get('key');
  const { perfil, erro } = exigir(env, key);
  if (erro) return erro;
  return resposta(perfilPublico(perfil));
}
