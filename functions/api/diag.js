// TEMPORÁRIO — diagnóstico de acesso ao painel.
//
// Responde apenas SE a DASH_KEY está configurada no ambiente, o tamanho dela e
// se tem espaço sobrando nas pontas. NUNCA devolve o valor, nem parte dele.
// Existe só para separar "variável ausente no servidor" de "senha digitada
// diferente" — os dois casos devolvem 401 idêntico nos outros endpoints.
//
// REMOVER assim que o acesso for restabelecido.

export function onRequestGet(context) {
  const k = context.env.DASH_KEY;
  const s = k == null ? '' : String(k);
  return new Response(JSON.stringify({
    dash_key_configurada: !!s,
    tamanho: s.length,
    tem_espaco_nas_pontas: s !== s.trim(),
    primeiro_caractere: s ? s[0] : null,
    ultimo_caractere: s ? s[s.length - 1] : null,
  }, null, 2), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
