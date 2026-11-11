// Saúde dos leads — SÓ LEITURA pela API do painel. Confere atendente x regra da
// cidade (config/regionais.js), leads fora de área "manual", vendas sem valor,
// pessoas repetidas e o equilíbrio do rodízio. Para os casos estranhos mostra só
// data, cidade, CEP (5 dígitos), caminho, regional e atendente — sem nome/telefone/e-mail.
//
//   node scripts/auditoria/varredura-dados.mjs [producao|teste] [periodo]
//   periodo padrão: últimos 30 dias (days=30)
import { chaves, todosLeads, quando, RAIZ } from './_comum.mjs';
import path from 'path';
import { pathToFileURL } from 'url';

const amb = process.argv[2] || 'producao';
const per = process.argv[3] || 'days=30';
const C = chaves(amb);
const cfg = await import(pathToFileURL(path.join(RAIZ, 'config', 'regionais.js')).href);
const L = await todosLeads(C.base, C.gestao, per);
const resumo = l => `${quando(l.created_at)} | ${l.cidade}/${l.uf} | CEP ${String(l.cep || '').slice(0, 5)} | ${l.viability} | regional ${l.regional} | atendente ${l.atendente} | status ${l.status || '-'}`;
console.log(`${amb} · ${per} · leads: ${L.length}`);
let problemas = 0;

// 1) regional/atendente gravados x regra da cidade
const errados = [];
for (const l of L) {
  const r = cfg.resolver(l.cidade, l.uf);
  const reg = r ? r.regional : 'fora';
  let ok = l.regional === reg;
  if (ok && r && reg !== 'fora') {
    const donos = cfg.donosPermitidos ? cfg.donosPermitidos(r, l.created_at)
      : (r.rodizio && cfg.RODIZIOS[r.rodizio] ? cfg.RODIZIOS[r.rodizio] : [r.atendente]);
    ok = donos.includes(Number(l.atendente));
  }
  if (ok && reg === 'fora') ok = !l.atendente;
  if (!ok) errados.push(l);
}
problemas += errados.length;
console.log('\n1) atendente/regional diferente da regra da cidade:', errados.length);
for (const l of errados.slice(0, 20)) console.log('   ', resumo(l));

// 2) fora de área com caminho "manual" (conta como "com cobertura" sem ninguém atender)
const fm = L.filter(l => l.regional === 'fora' && l.viability === 'manual');
problemas += fm.length;
console.log('\n2) fora de área com caminho "manual":', fm.length);
for (const l of fm) console.log('   ', resumo(l));

// 3) vendas sem valor
const vsv = L.filter(l => l.status === 'venda' && !(Number(l.sale_value) > 0));
problemas += vsv.length;
console.log('\n3) vendas sem valor:', vsv.length);
for (const l of vsv) console.log('   ', resumo(l));

// 4) repetidos (selo do painel)
const rep = L.filter(l => l.repetido);
console.log('\n4) leads com selo "repetido":', rep.length, '| com outra atendente:', rep.filter(l => (l.repetido.atendentes || []).length).length);

// 5) rodízio(s)
for (const [grupo, ats] of Object.entries(cfg.RODIZIOS || {})) {
  const g = L.filter(l => l.regional === grupo && ['hot', 'warm', 'manual'].includes(l.viability));
  console.log(`\n5) rodízio ${grupo} (leads com cobertura no período):`, ats.map(a => `atendente ${a}: ${g.filter(l => Number(l.atendente) === a).length}`).join(' | '));
}

// 6) campos faltando
const semAt = L.filter(l => l.regional && l.regional !== 'fora' && !l.atendente).length;
problemas += semAt;
console.log('\n6) dentro da área sem atendente:', semAt, '| sem regional:', L.filter(l => !l.regional).length, '| caminho vazio:', L.filter(l => !l.viability).length);
console.log(problemas ? `\n${problemas} PONTO(S) PARA OLHAR` : '\nTUDO CERTO');
process.exit(problemas ? 1 : 0);
