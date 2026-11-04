// Regionais Mottanet: cidade (+ UF) -> regional -> atendente -> WhatsApp.
//
// Única fonte de verdade. Usada por:
//   - functions/regional.js  (GET /regional, a página consulta depois do CEP)
//   - functions/funnel.js    (grava regional/atendente no lead; o servidor
//                             recalcula, nunca confia no que o navegador manda)
//
// Atendentes são numeradas de 1 a 5 (sem nome). Para trocar quem atende, basta
// mudar o `wa` da atendente aqui. Para mover uma cidade de atendente, mude-a de
// lista. Nomes de cidade seguem o IBGE (é o que BrasilAPI/ViaCEP devolvem);
// variações comuns entram em ALIASES.
//
// Curitiba mantém o fluxo antigo (distância até a rede). Qualquer outra cidade
// listada aqui é atendida inteira. Cidade fora da lista => 'fora'.

// `nome` é o que aparece no painel (topo, coluna Atendente, filtros, comparativo,
// CSV). Trocou a pessoa? Mude só o nome (e o `wa`, se o número for outro).
export const ATENDENTES = {
  1: { nome: 'Amanda',   regional: 'r1',       wa: '5515935010031' },
  2: { nome: 'Taiane',   regional: 'r2',       wa: '5542935050500' },
  3: { nome: 'Fernanda', regional: 'r2',       wa: '5541935004300' },
  4: { nome: 'Maria',    regional: 'r3',       wa: '5543935050230' },
  5: { nome: 'Giovanna', regional: 'curitiba', wa: '5541935004196' },
};

// Rodízio: regionais em que mais de uma atendente divide os leads em ordem (um
// para cada, alternando), em vez de cada cidade ter uma dona fixa. Chave = regional,
// valor = atendentes do grupo. A atendente e o WhatsApp de cada cidade em CIDADES
// continuam valendo como PADRÃO (quando todas do grupo estão pausadas) e para
// leads antigos. A vez e a pausa ficam no banco (tabela rodizio_atendentes).
export const RODIZIOS = {
  r2: [2, 3],
};

// atendente -> UF -> cidades
const CIDADES = {
  1: {
    SP: ['Tatuí', 'Pilar do Sul', 'Piedade', 'Nova Campina', 'Itaporanga', 'Buri',
         'Bom Sucesso de Itararé', 'Barão de Antonina', 'Itaberá', 'Itararé',
         'Taquarivaí', 'Itapeva', 'Riversul'],
    PR: ['Santana do Itararé', 'Salto do Itararé'],
  },
  2: {
    PR: ['Teixeira Soares', 'Piraí do Sul', 'Ivaí', 'Irati', 'Imbituva',
         'Fernandes Pinheiro', 'Castro', 'Carambeí', 'Ouro Verde do Oeste',
         'Doutor Ulysses', 'Jaguariaíva', 'Sengés'],
  },
  3: {
    PR: ['Porto Amazonas', 'Balsa Nova', 'Palmeira', 'Araucária'],
  },
  4: {
    PR: ['Pinhalão', 'Wenceslau Braz', 'Tomazina', 'Telêmaco Borba', 'Siqueira Campos',
         'Santo Antônio da Platina', 'Quatiguá', 'Joaquim Távora', 'Japira', 'Jaboti',
         'Ibaiti', 'Jacarezinho', 'Figueira', 'Curiúva', 'Carlópolis', 'Arapoti',
         'São José da Boa Vista'],
  },
  5: {
    PR: ['Curitiba'],
  },
};

// grafia alternativa -> nome oficial (mesma UF)
const ALIASES = {
  SP: {
    'pila do sul': 'Pilar do Sul',
    'nova campinas': 'Nova Campina',
    'bom sucesso': 'Bom Sucesso de Itararé',
  },
  PR: {
    'dr ulysses': 'Doutor Ulysses',
    'dr. ulysses': 'Doutor Ulysses',
    'ouro verde': 'Ouro Verde do Oeste',
  },
};

// minúsculas, sem acento, só letras/números separados por espaço simples
export function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// índice "uf|cidade normalizada" -> atendente, montado uma vez
const INDEX = new Map();
for (const [att, ufs] of Object.entries(CIDADES)) {
  for (const [uf, cidades] of Object.entries(ufs)) {
    for (const c of cidades) INDEX.set(uf + '|' + norm(c), Number(att));
  }
}
for (const [uf, mapa] of Object.entries(ALIASES)) {
  for (const [alias, oficial] of Object.entries(mapa)) {
    INDEX.set(uf + '|' + norm(alias), INDEX.get(uf + '|' + norm(oficial)));
  }
}

// índice "uf|cidade normalizada" -> { cidade, uf } oficiais (inclui apelidos)
const OFICIAL = new Map();
for (const ufs of Object.values(CIDADES)) {
  for (const [uf, cidades] of Object.entries(ufs)) {
    for (const c of cidades) OFICIAL.set(uf + '|' + norm(c), { cidade: c, uf });
  }
}
for (const [uf, mapa] of Object.entries(ALIASES)) {
  for (const [alias, oficial] of Object.entries(mapa)) {
    OFICIAL.set(uf + '|' + norm(alias), OFICIAL.get(uf + '|' + norm(oficial)));
  }
}

// Nome oficial { cidade, uf } de uma cidade atendida, ou null se não é atendida.
// Junta grafias diferentes ("Dr. Ulysses" / "Doutor Ulysses") numa linha só.
export function cidadeOficial(cidade, uf) {
  const c = norm(cidade);
  if (!c) return null;
  const u = String(uf || '').trim().toUpperCase();
  if (u) return OFICIAL.get(u + '|' + c) || null;
  const achados = ['PR', 'SP'].map(s => OFICIAL.get(s + '|' + c)).filter(Boolean);
  return achados.length === 1 ? achados[0] : null;
}

// Chave estável de uma cidade para agrupar/filtrar no painel ("PR|irati").
// Atendida -> usa o nome oficial; fora da lista -> usa o que veio do CEP.
export function chaveCidade(cidade, uf) {
  const o = cidadeOficial(cidade, uf);
  if (o) return o.uf + '|' + norm(o.cidade);
  return String(uf || '').trim().toUpperCase() + '|' + norm(cidade);
}

// Todas as cidades atendidas, com regional e atendente (para mostrar também as
// que ainda não geraram lead).
export function cidadesAtendidas() {
  const lista = [];
  for (const [att, ufs] of Object.entries(CIDADES)) {
    for (const [uf, cidades] of Object.entries(ufs)) {
      for (const cidade of cidades) {
        const regional = ATENDENTES[att].regional;
        lista.push({ cidade, uf, atendente: Number(att), regional, rodizio: RODIZIOS[regional] ? regional : null });
      }
    }
  }
  return lista;
}

// Resolve a cidade do CEP. Devolve:
//   null                                  -> sem cidade (CEP não resolveu): chamador decide
//   { regional:'fora', atendente:null, wa:null }           -> cidade não atendida
//   { regional, atendente, wa }                            -> atendida
//   { regional, atendente, wa, rodizio }                   -> atendida, em regional com rodízio
// Sem UF, aceita a cidade se ela existir em uma única UF da tabela.
export function resolver(cidade, uf) {
  const c = norm(cidade);
  if (!c) return null;
  const u = String(uf || '').trim().toUpperCase();
  let att;
  if (u) {
    att = INDEX.get(u + '|' + c);
  } else {
    const achados = new Set();
    for (const sigla of ['PR', 'SP']) {
      const a = INDEX.get(sigla + '|' + c);
      if (a) achados.add(a);
    }
    if (achados.size === 1) att = [...achados][0];
  }
  if (!att) return { regional: 'fora', atendente: null, wa: null };
  const a = ATENDENTES[att];
  const r = { regional: a.regional, atendente: att, wa: a.wa };
  // Cidade de regional com rodízio: atendente/wa acima são só o padrão; quem recebe
  // o lead é definido no momento do envio (functions/funnel.js).
  if (RODIZIOS[a.regional]) r.rodizio = a.regional;
  return r;
}
