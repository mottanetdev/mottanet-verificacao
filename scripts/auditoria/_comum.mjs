// Partes comuns dos roteiros de auditoria (scripts/auditoria/*.mjs).
//
// As SENHAS nunca ficam no repositório: cada roteiro lê `chaves.local.json` (nesta
// pasta, ignorado pelo git; modelo em `chaves.exemplo.json`). Uso:
//   node scripts/auditoria/varredura-telas.mjs            → produção
//   node scripts/auditoria/varredura-telas.mjs teste      → ambiente de teste
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const PASTA = path.dirname(fileURLToPath(import.meta.url));
export const RAIZ = path.resolve(PASTA, '..', '..');

export function chaves(ambiente = 'producao') {
  const arq = path.join(PASTA, 'chaves.local.json');
  if (!fs.existsSync(arq)) {
    console.error('Falta o arquivo ' + arq + ' (copie chaves.exemplo.json e preencha as senhas).');
    process.exit(2);
  }
  const todas = JSON.parse(fs.readFileSync(arq, 'utf8'));
  const c = todas[ambiente];
  if (!c) { console.error('Ambiente "' + ambiente + '" não está em chaves.local.json.'); process.exit(2); }
  return c;
}

// Lista completa de leads do período pela API do painel (paginação por marcador).
export async function todosLeads(base, key, periodo) {
  const out = []; let cursor = '';
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${base}/api/lead-journeys?key=${encodeURIComponent(key)}&${periodo}${cursor ? '&cursor=' + encodeURIComponent(cursor) : ''}`);
    if (!r.ok) throw new Error('lead-journeys ' + r.status);
    const j = await r.json();
    out.push(...j.leads);
    if (!j.proximo) break;
    cursor = j.proximo;
  }
  return out;
}

export const soma = (a, f) => a.reduce((s, x) => s + (typeof f === 'function' ? f(x) : (x[f] || 0)), 0);

// Data/hora de Brasília de um unix timestamp (para mostrar casos estranhos sem PII).
export const quando = t => new Date((t - 3 * 3600) * 1000).toISOString().slice(0, 16).replace('T', ' ');
