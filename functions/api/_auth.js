// Autenticação do painel por PERFIL (substitui a checagem `key !== env.DASH_KEY`
// que era copiada em cada endpoint de functions/api/).
//
// Perfis:
//   admin      — a DASH_KEY de sempre, só do administrador (Vitor). Vê e faz
//                tudo, inclusive apagar lead.
//   marketing  — vê a operação inteira (todas as regionais e atendentes,
//                comparativo) e edita status/valor; NÃO apaga.
//                É o painel da supervisora das atendentes: SEM a aba Campanhas.
//   gestao     — painel completo de gestão (diretoria): tudo do marketing MAIS a
//                aba Campanhas (investimento, custo por lead, diretores). NÃO apaga.
//   atendente  — vê só os leads atribuídos a ela (atendente 1..5); não apaga.
//                Uma pessoa pode cuidar de mais de um painel (ex.: Giovanna, R2 e
//                Curitiba): "atendentes":[3,5] numa senha só — vê os dois juntos.
//
// Senhas de marketing e atendentes vêm do secret DASH_KEYS (JSON), no Cloudflare:
//   {"<senha>": {"role":"atendente","atendente":2,"nome":"Atendente 2"},
//    "<senha>": {"role":"atendente","atendentes":[3,5],"nome":"Giovanna"},
//    "<senha>": {"role":"marketing","nome":"Marketing"},
//    "<senha>": {"role":"gestao","nome":"Gestão"}}
// O filtro é SEMPRE aplicado no servidor (escopo()); esconder coisas na tela não
// protege nada. Cada endpoint de leitura soma o `and` + `binds` do escopo à sua
// consulta, então um atendente nunca recebe lead de outro.

import { timingSafeEqual } from '../webhook/_utils.js';
import { ATENDENTES, RODIZIOS } from '../../config/regionais.js';

const REGIONAIS_FILTRO = new Set(['curitiba', 'r1', 'r2', 'r3', 'fora']);
// Perfis que enxergam a operação inteira.
const VE_TUDO = new Set(['admin', 'marketing', 'gestao']);
// Perfis que veem a aba Campanhas (gasto das plataformas x leads).
const VE_CAMPANHAS = new Set(['admin', 'gestao']);

function perfisConfigurados(env) {
  const perfis = [];
  if (env.DASH_KEY) perfis.push({ key: env.DASH_KEY, role: 'admin', nome: 'Administrador' });
  if (env.DASH_KEYS) {
    try {
      for (const [key, p] of Object.entries(JSON.parse(env.DASH_KEYS))) {
        if (!key || !p) continue;
        if (p.role === 'marketing') {
          perfis.push({ key, role: 'marketing', nome: p.nome || 'Marketing' });
        } else if (p.role === 'gestao') {
          perfis.push({ key, role: 'gestao', nome: p.nome || 'Gestão' });
        } else if (p.role === 'atendente') {
          // Um painel ("atendente": 2) ou vários da mesma pessoa ("atendentes": [3, 5]).
          // Qualquer número inválido invalida a senha inteira (nunca abre a mais).
          const lista = Array.isArray(p.atendentes) ? p.atendentes.map(Number) : [Number(p.atendente)];
          const ats = [...new Set(lista)];
          if (!ats.length || !ats.every(n => ATENDENTES[n])) continue;
          // Nome vem de config/regionais.js (fonte única); com vários painéis, do secret.
          const nome = ats.length === 1 ? ATENDENTES[ats[0]].nome : (p.nome || ats.map(n => ATENDENTES[n].nome).join(' + '));
          perfis.push({ key, role: 'atendente', atendente: ats[0], atendentes: ats, nome });
        }
      }
    } catch (_) {
      // DASH_KEYS malformado: ignora e deixa valer só a DASH_KEY (nunca abre mais acesso).
    }
  }
  return perfis;
}

// Perfil dono da senha, ou null. Percorre todos (sem sair no primeiro acerto)
// para o tempo de resposta não revelar qual senha chegou perto.
export function autenticar(env, key) {
  if (typeof key !== 'string' || !key) return null;
  let achado = null;
  for (const p of perfisConfigurados(env)) {
    if (timingSafeEqual(key, p.key)) achado = p;
  }
  return achado;
}

// Porta de entrada dos endpoints: { perfil } se pode, { erro } (Response) se não.
// 401 = senha inválida; 403 = senha válida, mas perfil sem permissão.
//   veTudo  — só admin e marketing (dados da operação inteira, ex.: Rastreamento)
//   soAdmin — só o administrador (ex.: apagar lead)
//   veCampanhas — só administrador e gestão (aba Campanhas)
export function exigir(env, key, { veTudo = false, soAdmin = false, veCampanhas = false } = {}) {
  const perfil = autenticar(env, key);
  if (!perfil) return { erro: resposta({ error: 'Unauthorized' }, 401) };
  if ((soAdmin && perfil.role !== 'admin') || (veTudo && !VE_TUDO.has(perfil.role)) || (veCampanhas && !VE_CAMPANHAS.has(perfil.role))) {
    return { erro: resposta({ error: 'Forbidden' }, 403) };
  }
  return { perfil };
}

// Trecho de SQL (começando com " AND ...") + binds que restringem a consulta ao
// que o perfil pode ver. `url` (opcional) permite refinar com ?regional= e
// ?atendente= — só ESTREITA (mais um AND), nunca amplia o acesso.
// `p` é o prefixo da coluna ('fp.' em joins, '' em UPDATE simples).
export function escopo(perfil, url, p = 'fp.') {
  const partes = [];
  const binds = [];
  if (perfil.role === 'atendente') {
    const ats = perfil.atendentes || [perfil.atendente];
    partes.push(`${p}atendente IN (${ats.map(() => '?').join(', ')})`);
    binds.push(...ats);
  }
  if (url) {
    const reg = url.searchParams.get('regional');
    if (reg && REGIONAIS_FILTRO.has(reg)) { partes.push(`${p}regional = ?`); binds.push(reg); }
    const att = parseInt(url.searchParams.get('atendente') || '', 10);
    if (att >= 1 && att <= 5) { partes.push(`${p}atendente = ?`); binds.push(att); }
  }
  return { and: partes.map(s => ' AND ' + s).join(''), binds };
}

// Mesma regra do escopo(), só que sobre um item já em memória { regional,
// atendente } — usado para listar cidades sem lead que o perfil pode ver.
export function permite(perfil, url, item) {
  // Cidade de regional com rodízio não tem dona única: pertence a todas do grupo.
  const donos = item.rodizio && RODIZIOS[item.rodizio] ? RODIZIOS[item.rodizio] : [item.atendente];
  if (perfil.role === 'atendente' && !donos.some(d => (perfil.atendentes || [perfil.atendente]).includes(d))) return false;
  if (url) {
    const reg = url.searchParams.get('regional');
    if (reg && REGIONAIS_FILTRO.has(reg) && item.regional !== reg) return false;
    const att = parseInt(url.searchParams.get('atendente') || '', 10);
    if (att >= 1 && att <= 5 && !donos.includes(att)) return false;
  }
  return true;
}

// O que o painel pode saber sobre quem está logado (sem a senha).
export function perfilPublico(perfil) {
  let atendentes = Object.keys(ATENDENTES).map(Number);
  if (perfil.role === 'atendente') atendentes = perfil.atendentes || [perfil.atendente];
  const regionais = perfil.role === 'atendente' ? [...new Set(atendentes.map(n => ATENDENTES[n].regional))] : [];
  return {
    role: perfil.role,
    nome: perfil.nome,
    // Um painel só: o número dele. Vários (mesma pessoa): null — ver `atendentes`.
    atendente: perfil.role === 'atendente' && atendentes.length === 1 ? atendentes[0] : null,
    // Regional da atendente (o painel de Curitiba tem layout próprio). Com vários
    // painéis de regionais diferentes: null — ver `regionais`.
    regional: regionais.length === 1 ? regionais[0] : null,
    regionais,
    atendentes,
    // Nome de cada atendente visível ao perfil, para o painel mostrar "Amanda"
    // em vez de "Atendente 1" (coluna, filtros, comparativo, CSV).
    nomes_atendentes: Object.fromEntries(atendentes.map(n => [n, ATENDENTES[n].nome])),
    ve_tudo: VE_TUDO.has(perfil.role),
    pode_apagar: perfil.role === 'admin',
    // Rastreamento (pixel, ITP, adblock) é técnico: só o administrador.
    ve_rastreamento: perfil.role === 'admin',
    ve_campanhas: VE_CAMPANHAS.has(perfil.role),
  };
}

export function resposta(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
