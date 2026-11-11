// Varredura de consistência entre as telas do painel — SÓ LEITURA pela API.
// Confere, em vários períodos, que o mesmo número aparece em todas as telas
// (Indicadores, lista, funil, gráfico diário, caminhos, Campanhas, UTMs, cidades,
// comparativo, Marketing) e que cada atendente vê exatamente os leads dela.
// Imprime só contagens: nenhum dado pessoal sai daqui.
//
//   node scripts/auditoria/varredura-telas.mjs [producao|teste] [periodo ...]
//   ex.: node scripts/auditoria/varredura-telas.mjs producao from=2026-11-01&to=2026-11-30
import { chaves, todosLeads, soma } from './_comum.mjs';

const amb = process.argv[2] || 'producao';
const C = chaves(amb);
const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const mes = hoje.slice(0, 8) + '01';
const PERIODOS = process.argv.length > 3 ? process.argv.slice(3) : [`from=${mes}&to=${hoje}`, 'days=7', 'days=30'];
const VIAVEIS = new Set(['hot', 'warm', 'manual']);
const get = async (e, key, per, extra = '') => {
  const r = await fetch(`${C.base}/api/${e}?key=${encodeURIComponent(key)}&${per}${extra}`);
  return r.ok ? r.json() : { erro: r.status };
};
let erros = 0;
const conf = (rot, a, b) => {
  const ok = a === b || (typeof a === 'number' && Math.abs(a - b) < 0.02);
  if (!ok) erros++;
  console.log((ok ? 'OK  ' : 'ERRO') + ' ' + rot + ': ' + a + ' x ' + b);
};

for (const per of PERIODOS) {
  console.log('\n========== ' + amb + ' · ' + per);
  const fs = await get('funnel-stats', C.gestao, per);
  if (fs.erro) { console.log('ERRO ao abrir Indicadores:', fs.erro); erros++; continue; }
  const L = await todosLeads(C.base, C.gestao, per);
  const ut = await get('lead-utms', C.gestao, per);
  const cp = await get('campanhas', C.gestao, per, '&leve=1');
  const fm = C.marketing ? await get('funnel-stats', C.marketing, per) : null;

  conf('Indicadores (leads_total) = lista de leads', fs.leads_total, L.length);
  conf('funil "Viraram lead" = leads_total', fs.funnel.leads, fs.leads_total);
  conf('gráfico diário = leads_total', soma(fs.daily, 'leads'), fs.leads_total);
  conf('por caminho = leads_total', soma(fs.leads_by_path, 'count'), fs.leads_total);
  conf('Campanhas (todas as linhas) = leads_total', soma(cp.linhas || [], 'leads'), fs.leads_total);
  conf('UTM origem (soma) = leads_total', soma(ut.dimensions.source, 'leads'), fs.leads_total);
  conf('Leads por cidade (soma) = leads com cidade', soma(fs.cidades, 'leads'), L.filter(l => l.cidade).length);
  conf('Comparativo por atendente (soma) = leads_total', soma(fs.comparativo, 'leads'), fs.leads_total);
  if (fm) conf('Marketing vê o mesmo total que a Gestão', fm.leads_total, fs.leads_total);
  conf('vendas Indicadores = vendas na lista', fs.vendas, L.filter(l => l.status === 'venda').length);
  conf('receita Indicadores = soma da lista', Math.round(fs.receita * 100) / 100,
    Math.round(soma(L.filter(l => l.status === 'venda'), l => Number(l.sale_value || 0)) * 100) / 100);
  conf('vendas Campanhas = Indicadores', soma(cp.linhas || [], 'vendas'), fs.vendas);
  conf('com cobertura Campanhas = viáveis na lista', soma(cp.linhas || [], 'com_cobertura'), L.filter(l => VIAVEIS.has(l.viability)).length);
  // Campanhas: as somas de cada bloco fecham entre si
  if (cp.linhas) {
    conf('Campanhas: placar dos diretores = cartão Leads', soma(cp.por_regional.filter(r => r.regional !== 'fora'), 'leads'), soma(cp.linhas.filter(l => l.tem_custo), 'leads'));
    conf('Campanhas: diretores = tabela (gasto)', soma(cp.por_regional, 'gasto'), soma(cp.linhas, 'gasto'));
    conf('Campanhas: gráfico diário = tabela (gasto)', soma(cp.diario, 'gasto'), soma(cp.linhas, 'gasto'));
  }

  // Uma senha pode abrir mais de um painel (ex.: Giovanna, 3 + 5): confere cada
  // senha uma vez, contra todos os painéis que ela abre.
  let somaAt = 0;
  const porSenha = new Map();
  for (const [n, key] of Object.entries(C.atendentes || {})) {
    if (!key) continue;
    porSenha.set(key, [...(porSenha.get(key) || []), n]);
  }
  for (const [key, ns] of porSenha) {
    const rotulo = 'atendente ' + ns.join('+');
    const fa = await get('funnel-stats', key, per);
    const La = await todosLeads(C.base, key, per);
    conf(`  ${rotulo}: Indicadores = lista dela`, fa.leads_total, La.length);
    conf(`  ${rotulo}: lista dela = leads dela na Gestão`, La.length, L.filter(l => ns.includes(String(l.atendente))).length);
    conf(`  ${rotulo}: nenhum lead de outra atendente`, La.filter(l => !ns.includes(String(l.atendente))).length, 0);
    somaAt += La.length;
  }
  const semAt = L.filter(l => !l.atendente);
  if (Object.values(C.atendentes || {}).every(Boolean)) conf('soma das 5 atendentes + leads sem atendente = total', somaAt + semAt.length, L.length);
  console.log('     sem atendente:', semAt.length, '| vendas sem valor:', L.filter(l => l.status === 'venda' && !(Number(l.sale_value) > 0)).length,
    '| repetidos (selo):', L.filter(l => l.repetido).length);
}
console.log(erros ? `\nHÁ ${erros} DIFERENÇA(S)` : '\nTUDO BATE');
process.exit(erros ? 1 : 0);
