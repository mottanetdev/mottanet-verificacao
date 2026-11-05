// Cotação do dólar para converter o gasto de contas de anúncio em US$ para reais
// (aba Campanhas, functions/api/campanhas.js). Fonte: PTAX de venda do Banco
// Central (API pública Olinda, sem chave), guardada por dia na tabela `cambio`.
// Sem acréscimo de IOF/taxa do cartão (decisão do usuário em 05/11/2026): o valor
// fica um pouco abaixo da fatura do cartão.

const PTAX = 'https://olinda.bcb.gov.br/olinda/servico/PTAX/versao/v1/odata/CotacaoDolarPeriodo(dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)';

// Busca no Banco Central as cotações de [dIni, dFim] (YYYY-MM-DD) e grava as que
// vierem. Nunca lança: falha da API só deixa a conversão usar o que já existe.
export async function atualizarCambio(env, dIni, dFim) {
  const mdY = d => `${d.slice(5, 7)}-${d.slice(8, 10)}-${d.slice(0, 4)}`;
  const url = `${PTAX}?@dataInicial='${mdY(dIni)}'&@dataFinalCotacao='${mdY(dFim)}'&$format=json&$select=cotacaoVenda,dataHoraCotacao`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return 0;
    const lista = (await r.json()).value || [];
    // Um boletim de fechamento por dia; se vier mais de um, vale o último.
    const porDia = new Map();
    for (const c of lista) if (c && c.dataHoraCotacao && c.cotacaoVenda) porDia.set(String(c.dataHoraCotacao).slice(0, 10), Number(c.cotacaoVenda));
    if (!porDia.size) return 0;
    const agora = Math.floor(Date.now() / 1000);
    const stmt = env.DB.prepare(`
      INSERT INTO cambio (data, usd_brl, atualizado_em) VALUES (?, ?, ?)
      ON CONFLICT(data) DO UPDATE SET usd_brl = excluded.usd_brl, atualizado_em = excluded.atualizado_em
    `);
    await env.DB.batch([...porDia].map(([d, v]) => stmt.bind(d, v, agora)));
    return porDia.size;
  } catch (_) {
    return 0;
  }
}

// Função data -> cotação para [dIni, dFim]. Dia sem boletim (fim de semana,
// feriado, ou hoje antes das 13h) usa o último dia útil anterior; se não houver
// nenhum anterior no banco, o primeiro posterior. Devolve também o primeiro e o
// último dia com cotação (o chamador decide se precisa buscar mais).
export async function cotacoes(env, dIni, dFim) {
  const linhas = (await env.DB.prepare(`
    SELECT data, usd_brl FROM cambio
     WHERE data >= date(?, '-15 days') AND data <= ?
     ORDER BY data
  `).bind(dIni, dFim).all()).results || [];
  const datas = linhas.map(l => l.data);
  const taxa = d => {
    let v = null;
    for (const l of linhas) { if (l.data <= d) v = l.usd_brl; else break; }
    return v != null ? v : (linhas[0] ? linhas[0].usd_brl : null);
  };
  return { taxa, tem: linhas.length > 0, primeira_data: datas[0] || null, ultima_data: datas[datas.length - 1] || null };
}
