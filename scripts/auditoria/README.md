# Auditoria do painel

Roteiros para conferir que **os números batem** e que nada quebrou sem ninguém
perceber. Todos são **só leitura** na produção (usam a API do painel, como um
usuário logado) e imprimem só contagens, nunca nome, telefone ou e-mail.

## Antes da primeira vez

As senhas **não ficam no repositório**. Copie `chaves.exemplo.json` para
`chaves.local.json` (nesta pasta; o git ignora esse arquivo) e preencha as senhas
dos perfis e o `SYNC_SECRET` de cada ambiente.

## Roteiros

| Comando | O que confere | Quando usar |
|---|---|---|
| `node scripts/auditoria/saude.mjs` | A mesma checagem do alerta automático (`/api/saude`): Meta recusando eventos, lead sem evento no Meta, nenhum lead em 12h, lead sem atendente ou com atendente errada, venda sem valor, gasto do Meta e envio do Google atrasados, cotação do dólar | Quando chegar um e-mail de alerta, ou a qualquer hora |
| `node scripts/auditoria/varredura-telas.mjs` | O mesmo total em todas as telas (Indicadores, lista, funil, diário, caminhos, Campanhas, UTMs, cidades, comparativo, Marketing) e cada atendente vendo exatamente os leads dela | Depois de qualquer publicação; semanalmente |
| `node scripts/auditoria/varredura-dados.mjs` | Atendente x regra da cidade, fora de área "manual", vendas sem valor, repetidos, rodízio | Semanalmente; depois de mudar cidades/atendentes em `config/regionais.js` |
| `node scripts/auditoria/sim-sync-meta.mjs` | Simulação (sem senha, sem internet de verdade) da busca do gasto do Meta: completa períodos antigos sem buraco, emenda depois de dias parada, erro em resposta grande demais | Depois de mexer em `functions/api/campanhas.js` ou `_sync-meta.js` |

Todos aceitam `teste` como primeiro argumento para rodar no ambiente de teste
(`node scripts/auditoria/varredura-telas.mjs teste`). As varreduras aceitam
períodos no formato da API: `from=2026-11-01&to=2026-11-30` ou `days=7`.

O resultado termina com **TUDO BATE / TUDO CERTO / TUDO OK** ou com a lista do que
não bateu (e o comando sai com código 1).

## Alerta automático

`.github/workflows/saude.yml` roda `/api/saude` na produção às 09:00 e às 15:00
(Brasília). Se houver problema, a execução falha e o GitHub manda um e-mail
("Run failed: Saúde do painel"); o que deu errado aparece no resumo da execução, na
aba **Actions** do repositório. Para rodar na hora: Actions → Saúde do painel →
**Run workflow**.
