// Roda a checagem automática (/api/saude) na hora e mostra o resultado.
//   node scripts/auditoria/saude.mjs [producao|teste]
import { chaves } from './_comum.mjs';

const amb = process.argv[2] || 'producao';
const C = chaves(amb);
const r = await fetch(`${C.base}/api/saude`, { headers: { 'x-sync-secret': C.sync_secret || '' } });
if (!r.ok) { console.log('Checagem respondeu', r.status); process.exit(2); }
const j = await r.json();
console.log(`${amb} · verificado em ${j.verificado_em} · ${j.ok ? 'TUDO OK' : j.problemas.length + ' problema(s)'}`);
for (const p of j.problemas) console.log(`  ${p.nivel === 'erro' ? 'ERRO   ' : 'ATENÇÃO'} ${p.texto}`);
console.log('\nresumo:', JSON.stringify(j.resumo, null, 1));
process.exit(j.ok ? 0 : 1);
