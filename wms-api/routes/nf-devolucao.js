// ============================================================
// Rotas de Devolução (25/09/2026)
// Mesma lógica de TELA da NF de importação (nf-importacao.js): a
// nota de devolução já nasce do ZenERP com os itens esperados -
// escolhe a nota, o sistema já sabe os produtos/quantidades, e o
// conferente confirma a quantidade devolvida de cada item (ver
// AJUSTE 26/09/2026 abaixo pra onde essa quantidade vai de verdade -
// não gera mais pallet, diferente da NF de importação).
//
// Diferença exigida pelo Dhiefferton (25/09/2026): devolução precisa
// de TRIAGEM - o conferente separa, dentro da mesma confirmação,
// quanto está "bom pra revenda" e quanto está "defeituoso/avariado"
// (não gera pallet - só fica registrado no histórico, sem endereço,
// já que hoje o WMS não gerencia o destino físico de um item
// avariado - assistência técnica, descarte etc. - isso continua
// sendo tratado por fora, manualmente).
//
// AJUSTE 26/09/2026: a parte "boa" NÃO gera mais pallet no vertical -
// decisão revista do Dhiefferton. Devolução costuma ser pouca
// quantidade, e criar um pallet no vertical só faria essa mercadoria
// depender depois da fila de reposição pra voltar pro picking - vai
// direto pra posição de picking (andar 1) já reservada pra esse SKU
// (Mapa de ruas, enderecos.produto_reservado_id), do mesmo jeito que
// POST /picking/repor solta uma reposição avulsa ali (ver
// enviarParaPickingDevolucao abaixo). Produto sem posição reservada
// bloqueia a confirmação - sem "lugar padrão" não tem pra onde
// mandar. O produto devolvido também sempre ganha um NÚMERO DE SÉRIE
// NOVO (igual todo recebimento comum) em vez de reaparecer com o
// serial antigo - decisão confirmada com o usuário (perde o vínculo
// automático com a venda original, mas isso pode ser conferido pelo
// histórico do PEDIDO se precisar).
//
// CONFIRMADO NO ZENERP (26/09/2026, ver FISCAL_PROFILE_FILTRO_DEVOLUCAO
// abaixo pro detalhe): a NF de importação identifica sua nota no
// endpoint genérico /fiscal/incomingInvoice filtrando por
// fiscalProfilePerson.id==1164 ("Exterior") - perfil da PESSOA/cliente.
// A nota de devolução usa um campo DIFERENTE: fiscalProfileOperation
// (perfil da OPERAÇÃO), código "Devolucao". GET / (listagem) já usa
// esse filtro normalmente. GET /nf-devolucao/debug/buscar?numero=X
// (rota de descoberta que serviu pra achar isso) continua existindo,
// sem uso pelo frontend - pode ser removida se não for mais precisar.
//
// SEGUNDO FILTRO 28/09/2026 (ajustado no mesmo dia pra AND, ver
// comentário em FISCAL_PROFILE_FILTRO_DEVOLUCAO abaixo): a nota só
// entra na listagem se tiver o perfil fiscal "Devolucao" E também a
// tag "devolucaomaq" - nunca só um dos dois.
//
// TERCEIRO PERFIL 01/10/2026: "Devolucao2" ("Devolução 2" no Zen)
// passou a contar como perfil válido também (OR com "Devolucao"),
// continuando a exigir a tag "devolucaomaq" nos dois casos - ver
// PERFIS_FISCAIS_DEVOLUCAO/FISCAL_PROFILE_FILTRO_DEVOLUCAO abaixo.
//
// QUARTO PERFIL 02/10/2026: "RetornoDemonstracao" ("Retorno
// demonstração" no Zen, id 1051 - confirmado direto na tela Fiscal >
// Tributação > Perfis fiscais de operações do Zen) entra no mesmo OR
// dos outros perfis, com a mesma exigência de tag "devolucaomaq".
// Existe também um "Retornodemonstracaosm" (id 1098, "Retorno
// demonstração sem movimentação") parecido mas DIFERENTE - não foi
// pedido e não entrou aqui; se um dia precisar dele também, é só
// cadastrar na tela de Perfis fiscais (ver ajuste abaixo).
//
// AJUSTE 02/10/2026 (lista virou cadastro, a pedido do Dhiefferton -
// "Tem como deixar isso em alguma tela, para que eu possa fazer
// manualmente, quando quiser?"): até aqui cada perfil novo (Devolucao2,
// RetornoDemonstracao) precisava de um deploy - a lista vivia só no
// código, em PERFIS_FISCAIS_DEVOLUCAO (array fixo). Agora vive na
// tabela `perfis_fiscais_devolucao` (coluna `codigo`, igual ao código
// do Zen) - ver GET/POST/DELETE /nf-devolucao/perfis-fiscais logo
// abaixo e a tela "Perfis fiscais (Devolução)" no dashboard
// (wms-dashboard/src/pages/PerfisFiscaisDevolucao.jsx). A tag
// "devolucaomaq" continua FIXA no código, sempre em AND com o OR de
// todos os perfis cadastrados - isso nunca foi pedido pra virar
// configurável, só a lista de perfis. Migração que cria a tabela já
// nasceu com os 4 perfis confirmados até aqui (Devolucao, Devolucao2,
// RetornoDemonstracao, DevolucaoPersonal - "Devolução notas Personal",
// id 1095 no Zen).
// ============================================================
const express = require('express');
const { zenErpGet } = require('../poller');
const erp = require('../erp'); // camada única do ERP (notas de entrada)
const pool = require('../db');
const { registrarMovimento } = require('../ledger');
const { exigirCargo } = require('../auth');

const router = express.Router();

const OBRIGATORIAS = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];

// CONFIRMADO NO ZENERP (26/09/2026): o usuário abriu o Zen direto (nota
// 728468, id 68851, status APROVADA) e achou a coluna "Perfil fiscal de
// operação" = "Devolução" - campo DIFERENTE do usado pela NF de
// importação (fiscalProfilePerson, perfil da PESSOA/cliente). Confirmei
// no cadastro de Perfis fiscais de operação (Zen) que o código
// "Devolucao" (sem acento, id 1016, região BR) é exatamente esse
// registro, e testei o filtro abaixo direto na listagem do Zen
// (/fiscal/incomingInvoice?q=fiscalProfileOperation.code==Devolucao) -
// voltou a nota 68851 (a mesma da NF 728468) e várias outras, todas com
// o badge "Devolucao". Uso o código (texto) em vez do id numérico
// (1016) por ser mais legível e não depender de um "número mágico".
//
// SEGUNDO FILTRO, POR TAG (28/09/2026, a pedido do Dhiefferton): a
// tag "devolucaomaq" (visível na coluna "Tags" da listagem do Zen -
// print do usuário, nota 15.054/id 69715, que também tinha a tag
// "manualTaxation" ao lado) passou a ser EXIGIDA junto com o perfil
// fiscal "Devolucao".
//
// Primeira tentativa (mesmo dia) foi usar `,` como OR - "perfil OU
// tag" - pra pegar notas que só tinham a tag e não o perfil. O
// Dhiefferton testou e voltou dizendo que isso trouxe de volta notas
// que só tinham o perfil (sem a tag), e que o certo é EXIGIR os dois
// juntos: "nunca pode puxar se só tiver o perfil, sempre tem que
// acompanhar a tag". Trocado pra `;` (AND em RSQL/FIQL, mesma sintaxe
// já confirmada nesta base - lib/transportadora.js usa
// `tags!=inactive;...;tags==shipping` na pessoa) - a nota só entra na
// listagem se tiver o perfil fiscal "Devolucao" E a tag
// "devolucaomaq" ao mesmo tempo.
//
// PREMISSA NÃO CONFIRMADA (ainda de pé mesmo após o AND funcionar):
// `tags==devolucaomaq` segue o mesmo padrão de comparação direta em
// `tags` já usado em lib/transportadora.js (`tags==shipping`, ali no
// cadastro de pessoa) - o teste em produção confirmou que o AND com
// `;` funciona (a nota 15.054 apareceu, e as notas só-perfil sumiram
// depois de reportado), mas não temos acesso direto à API do ZenERP
// neste ambiente pra reconfirmar isso de forma independente. Se algum
// caso futuro se comportar de forma inesperada, avisar.
//
// TERCEIRO PERFIL, "Devolução 2" (01/10/2026, a pedido do Dhiefferton,
// "Precisa procurar por esse perfil nas devoluções também"): dessa vez
// DEU pra confirmar ao vivo no ZenERP (navegador integrado, usuário já
// estava logado) - cadastro de Perfis fiscais de operação tem um
// segundo registro de devolução, id 1097, código "Devolucao2" (sem
// espaço/acento, igual o "Devolucao" original). Testei direto na
// listagem do Zen (/fiscal/incomingInvoice) com os dois perfis
// agrupados em OR e a tag ainda em AND - `(fiscalProfileOperation.code
// ==Devolucao,fiscalProfileOperation.code==Devolucao2);tags==
// devolucaomaq` - voltaram notas dos dois perfis (ex.: id 68021/NF
// 144128, perfil "Devolução 2", conferido que também tem a tag
// "devolucaomaq") e nenhuma nota só-perfil sem a tag, confirmando que
// a regra "nunca sem a tag" (patch 0092) continua valendo igual pra
// esse perfil novo. RSQL/FIQL aceita agrupar com `(...)` pra controlar
// a precedência entre o `,` (OR) e o `;` (AND) de fora do grupo - não
// documentado antes nesta base, primeira vez que foi testado.
const TAG_DEVOLUCAO_MAQUINA = 'devolucaomaq';

// Monta o filtro RSQL/FIQL (ver comentário grande acima) a partir dos
// códigos cadastrados em `perfis_fiscais_devolucao`, sempre na hora
// (sem cache - essa consulta é rápida e rodar só 1x por GET / não
// compensa a complicação de invalidar cache toda vez que a tela de
// Perfis fiscais adiciona/remove um código). `null` quando a tabela
// está vazia (nunca deveria acontecer - a migração já nasce com 4
// perfis - mas sem essa guarda um DELETE acidental de todos zeraria o
// filtro e listaria QUALQUER nota, não nenhuma).
async function buscarFiltroFiscalDevolucao() {
    const { rows } = await pool.query(`SELECT codigo FROM perfis_fiscais_devolucao ORDER BY codigo`);
    if (rows.length === 0) return null;
    const grupoPerfis = rows.map((r) => `fiscalProfileOperation.code==${r.codigo}`).join(',');
    return `(${grupoPerfis});tags==${TAG_DEVOLUCAO_MAQUINA}`;
}

// 18/12/2026 (pedido do Dhiefferton): no recebimento o colaborador escolhe a tag da nota:
// 'direto_estoque' (Direto para Estoque) ou 'estoque_devolucao' (Estoque devolução). Só as de
// Estoque devolução vão para a tela Devoluções do Boxer Operações. Coluna nova, aditiva.
const DESTINOS_RECEBIMENTO = ['direto_estoque', 'estoque_devolucao'];
let colunaDestinoOk = null;
function garantirDestino() {
    if (!colunaDestinoOk) {
        colunaDestinoOk = pool.query(`ALTER TABLE notas_devolucao ADD COLUMN IF NOT EXISTS destino_recebimento VARCHAR(30)`)
            .catch((e) => { colunaDestinoOk = null; throw e; });
    }
    return colunaDestinoOk;
}

function checarConfiguracaoZenErp(res) {
    const faltando = OBRIGATORIAS.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
        return false;
    }
    return true;
}

// ------------------------------------------------------------
// CRUD de perfis fiscais de devolução (02/10/2026, ver AJUSTE no
// comentário grande do topo do arquivo) - cada linha é um código de
// "Perfil fiscal de operação" do ZenERP que GET / (listagem) aceita
// via OR, sempre em AND com a tag fixa "devolucaomaq" (ver
// buscarFiltroFiscalDevolucao acima). Pensado pro Dhiefferton poder
// cadastrar um perfil novo sozinho, pela tela "Perfis fiscais
// (Devolução)" do dashboard, sem precisar pedir deploy toda vez que o
// financeiro criar uma variação de perfil no Zen.
//
// Essas 3 rotas (listar/criar/remover) são só cadastro - nunca batem
// no ZenERP, só na nossa tabela. Reservadas a admin (mesmo padrão de
// POST /separacao-erp/corrigir-alocacao-almoxarifado): mexer em qual
// perfil entra na listagem automática de devolução é uma decisão de
// configuração do sistema, não uma ação do dia a dia de conferência.
// ------------------------------------------------------------

// GET /nf-devolucao/perfis-fiscais
router.get('/perfis-fiscais', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, codigo, descricao, criado_em FROM perfis_fiscais_devolucao ORDER BY codigo`
        );
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar perfis fiscais de devolução' });
    }
});

// POST /nf-devolucao/perfis-fiscais
// Body: { codigo, descricao? } - codigo é o código EXATO do Zen (tela
// Fiscal > Tributação > Perfis fiscais de operações, campo "Código",
// sensível a maiúsculas/minúsculas - é comparado direto num
// fiscalProfileOperation.code==<codigo> do RSQL). descricao é só
// informativo pra tela (não entra no filtro), fica em português pra
// facilitar reconhecer o perfil depois.
router.post('/perfis-fiscais', exigirCargo('admin'), async (req, res) => {
    const codigo = String(req.body?.codigo || '').trim();
    const descricao = req.body?.descricao ? String(req.body.descricao).trim() : null;
    if (!codigo) {
        return res.status(400).json({ erro: 'Informe o código do perfil fiscal (igual ao cadastrado no ZenERP)' });
    }
    try {
        const { rows } = await pool.query(
            `INSERT INTO perfis_fiscais_devolucao (codigo, descricao) VALUES ($1, $2) RETURNING id, codigo, descricao, criado_em`,
            [codigo, descricao]
        );
        res.status(201).json(rows[0]);
    } catch (erro) {
        if (erro.code === '23505') {
            return res.status(409).json({ erro: `Já existe um perfil cadastrado com o código "${codigo}"` });
        }
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao cadastrar perfil fiscal de devolução' });
    }
});

// DELETE /nf-devolucao/perfis-fiscais/:id
router.delete('/perfis-fiscais/:id', exigirCargo('admin'), async (req, res) => {
    try {
        const { rowCount } = await pool.query(`DELETE FROM perfis_fiscais_devolucao WHERE id = $1`, [req.params.id]);
        if (rowCount === 0) {
            return res.status(404).json({ erro: 'Perfil fiscal não encontrado' });
        }
        res.json({ status: 'removido' });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao remover perfil fiscal de devolução' });
    }
});

// ------------------------------------------------------------
// Envia a quantidade "boa" de uma devolução direto pro picking
// (andar 1), na posição já reservada pro SKU (Mapa de ruas,
// enderecos.produto_reservado_id) - sem criar pallet nenhum no
// vertical (ver comentário grande no topo do arquivo, ajuste
// 26/09/2026). Mesma mecânica de UPDATE/INSERT em unidades_picking
// já usada em picking.js (POST /repor), só que a origem aqui é uma
// nota de devolução, não um pallet do vertical.
//
// AJUSTE 26/09/2026 (2): usada só pra produto NÃO serializado -
// produto serializado passa pelo Estoque Devolução primeiro (ver
// enviarParaEstoqueDevolucao logo abaixo), porque não existe "bipar
// uma etiqueta" pra quantidade solta sem número de série.
//
// Chamada de DENTRO da transação já aberta por PATCH
// .../itens/:itemId/receber - recebe o `client` compartilhado, não
// abre nem fecha transação própria (mesmo padrão de
// cancelarTarefasSemEstoqueSuficiente, lib/reposicao.js).
// ------------------------------------------------------------
async function enviarParaPickingDevolucao(client, { produtoId, serializado, quantidade, notaDevolucaoId, operador, dataMovimento }) {
    // Pode existir mais de uma posição reservada pro mesmo produto (a
    // reserva no Mapa de ruas não é única) - prioriza a que já tem
    // esse produto guardado (consolida ali), senão pega a primeira por
    // código, de forma determinística.
    const enderecoPicking = await client.query(
        `SELECT e.id, e.codigo FROM enderecos e
         WHERE e.andar = 1 AND e.produto_reservado_id = $1
         ORDER BY (EXISTS (
             SELECT 1 FROM unidades_picking up WHERE up.endereco_id = e.id AND up.produto_id = $1
         )) DESC, e.codigo
         LIMIT 1
         FOR UPDATE OF e`,
        [produtoId]
    );
    if (enderecoPicking.rowCount === 0) {
        return {
            erro: 'Esse produto ainda não tem uma posição de picking (flutuante) reservada pra ele - reserve pelo Mapa de ruas antes de confirmar a devolução',
            status: 409,
        };
    }
    const enderecoPickingId = enderecoPicking.rows[0].id;
    const enderecoPickingCodigo = enderecoPicking.rows[0].codigo;

    const existente = await client.query(
        `SELECT id, produto_id FROM unidades_picking WHERE endereco_id = $1 FOR UPDATE`,
        [enderecoPickingId]
    );
    if (existente.rowCount > 0 && existente.rows[0].produto_id !== produtoId) {
        return {
            erro: `A posição de picking reservada (${enderecoPickingCodigo}) já tem outro produto guardado - confira o Mapa de ruas`,
            status: 409,
        };
    }

    if (existente.rowCount > 0) {
        await client.query(
            `UPDATE unidades_picking SET quantidade = quantidade + $2, atualizado_em = now() WHERE id = $1`,
            [existente.rows[0].id, quantidade]
        );
    } else {
        await client.query(
            `INSERT INTO unidades_picking (produto_id, endereco_id, quantidade) VALUES ($1, $2, $3)`,
            [produtoId, enderecoPickingId, quantidade]
        );
        await client.query(`UPDATE enderecos SET status = 'ocupado' WHERE id = $1`, [enderecoPickingId]);
    }

    // Mesmo formato de série NOVO usado no recebimento comum
    // (criarPalletRecebimento, recebimento.js) - sequence dedicada do
    // Postgres garante unicidade atômica.
    let numerosSerieGerados = [];
    if (serializado) {
        const seriesGeradas = await client.query(
            `SELECT nextval('numero_serie_recebimento_seq') AS numero FROM generate_series(1, $1)`,
            [quantidade]
        );
        numerosSerieGerados = seriesGeradas.rows.map((linha) => `#${linha.numero}`);

        const valoresUnidades = [];
        const paramsUnidades = [];
        numerosSerieGerados.forEach((serie, i) => {
            const b = i * 2;
            // pallet_id/endereco_id ficam NULL de propósito - mesma
            // convenção já usada pra unidade serializada solta no
            // picking, sem pallet/endereço do vertical vinculado (ver
            // picking.js, POST /repor: quando uma unidade sai do
            // vertical pro picking essas duas colunas também zeram).
            valoresUnidades.push(`($${b + 1}, $${b + 2}, NULL, NULL, 'em_estoque')`);
            paramsUnidades.push(produtoId, serie);
        });
        const unidadesInseridas = await client.query(
            `INSERT INTO unidades_serializadas (produto_id, numero_serie, pallet_id, endereco_id, status)
             VALUES ${valoresUnidades.join(', ')}
             RETURNING id, numero_serie`,
            paramsUnidades
        );

        for (const unidade of unidadesInseridas.rows) {
            await registrarMovimento(client, {
                produtoId,
                tipo: 'recebimento',
                quantidade: 1,
                origemTipo: 'nota_devolucao',
                origemId: notaDevolucaoId,
                destinoTipo: 'picking',
                destinoId: enderecoPickingId,
                operador,
                unidadeSerializadaId: unidade.id,
                numeroSerieSnapshot: unidade.numero_serie,
                dataMovimento,
            });
        }
    } else {
        await registrarMovimento(client, {
            produtoId,
            tipo: 'recebimento',
            quantidade,
            origemTipo: 'nota_devolucao',
            origemId: notaDevolucaoId,
            destinoTipo: 'picking',
            destinoId: enderecoPickingId,
            operador,
            dataMovimento,
        });
    }

    return { enderecoPickingId, enderecoPickingCodigo, quantidade, numerosSerieGerados };
}

// ------------------------------------------------------------
// Estoque Devolução (26/09/2026, ajuste 3): pra produto SERIALIZADO,
// a parte "boa" não vai mais direto pro picking - passa antes pelo
// Estoque Devolução, uma área intermediária física fixa (4 posições
// já existentes do andar 1, marcadas com
// enderecos.reservado_estoque_devolucao - ver migração
// "estoque_devolucao_intermediario" e o Mapa de ruas). Fica lá,
// representada como um pallet comum (pallets_vertical,
// area_atual='devolucao') até:
//   1. alguém escolher o depósito final (Máquinas/Verde/Amarelo/
//      Vermelho/Avarias) - PATCH /devolucao-estoque/:palletId/deposito
//   2. o colaborador bipar cada unidade - POST /devolucao-estoque/bipar
//      (wms-api/routes/devolucao-estoque.js) - que move a unidade pro
//      picking (mesma mecânica de enviarParaPickingDevolucao acima) E
//      aloca ela na reserva fixa 22919 do ZenERP (mesma reserva já
//      usada em transferencia-deposito.js), SEM tirar a unidade do
//      estoque do WMS (ela continua disponível pra separação).
//
// AJUSTE 25/09/2026, a pedido do Dhiefferton ("Todas posições do
// estoque devolução, pode aceitar até 10 sku diferentes"): cada uma
// das 4 posições deixou de aceitar só 1 SKU por vez - agora aceita
// até 10 SKUs DIFERENTES simultaneamente (até 40 SKUs em triagem ao
// mesmo tempo, no total). Uma posição só bloqueia recebimento de
// devolução nova quando já tem 10 SKUs diferentes ocupando ela E
// nenhum dos 4 tem espaço - a mensagem de erro só aparece nesse caso
// extremo. `pallets_vertical.endereco_id` já não tinha nenhum
// UNIQUE/constraint que impedisse mais de 1 pallet por endereço (só
// nunca tinha sido usado assim antes) - não precisou de migração.
//
// Regra de encaixe (lock nas 4 posições inteiras por FOR UPDATE - são
// só 4 linhas, contenção é mínima e evita duas confirmações
// concorrentes decidirem com a contagem desatualizada uma da outra):
//   1. Se alguma das 4 posições já tem um pallet do MESMO produto,
//      consolida ali - soma a quantidade no pallet existente (mesma
//      etiqueta), sem contar como um SKU novo.
//   2. Senão, usa a posição com MENOS SKUs diferentes ocupando ela no
//      momento (preferindo uma livre) e cria um pallet novo lá.
//   3. Se todas as 4 já estiverem com 10 SKUs diferentes cada, bloqueia
//      com o erro de sempre (agora mencionando o novo limite).
// ------------------------------------------------------------
async function enviarParaEstoqueDevolucao(client, { produtoId, quantidade, notaDevolucaoId, operador, dataMovimento }) {
    const LIMITE_SKUS_POR_POSICAO = 10;

    const posicoes = await client.query(
        `SELECT e.id, e.codigo,
                (SELECT pv.id FROM pallets_vertical pv
                 WHERE pv.endereco_id = e.id AND pv.area_atual = 'devolucao' AND pv.produto_id = $1
                 LIMIT 1) AS pallet_existente_id,
                (SELECT pv.etiqueta_codigo FROM pallets_vertical pv
                 WHERE pv.endereco_id = e.id AND pv.area_atual = 'devolucao' AND pv.produto_id = $1
                 LIMIT 1) AS etiqueta_existente,
                (SELECT count(*) FROM pallets_vertical pv
                 WHERE pv.endereco_id = e.id AND pv.area_atual = 'devolucao') AS qtd_skus
         FROM enderecos e
         WHERE e.reservado_estoque_devolucao = true
         ORDER BY e.codigo
         FOR UPDATE OF e`,
        [produtoId]
    );

    const posicaoComMesmoProduto = posicoes.rows.find((p) => p.pallet_existente_id);
    const posicaoComEspaco = posicoes.rows
        .filter((p) => Number(p.qtd_skus) < LIMITE_SKUS_POR_POSICAO)
        .sort((a, b) => Number(a.qtd_skus) - Number(b.qtd_skus))[0];

    let enderecoId;
    let enderecoCodigo;
    let palletId;
    // AJUSTE 02/10/2026: essa etiqueta (codigo gerado abaixo, tipo
    // "PLT...") nunca era devolvida pro chamador - por isso nunca
    // aparecia pra imprimir fisicamente na tela de devolução
    // (NfDevolucao.jsx, coletor), mesmo existindo no banco desde
    // sempre. Sem etiqueta impressa, ninguém conseguia bipar esse
    // pallet depois na reposição avulsa do picking (POST /picking/
    // repor, que exige escanear a etiqueta física) - pedido do
    // Dhiefferton pra corrigir isso. Agora a função devolve
    // `etiquetaCodigo` (tanto a nova quanto a já existente, quando
    // consolida num pallet que já estava em triagem) e o frontend
    // imprime 1 etiqueta de pallet (tipo "endereco", mesmo layout já
    // usado no recebimento por NF) por confirmação.
    let etiquetaCodigo;

    if (posicaoComMesmoProduto) {
        // Consolida no pallet já existente desse produto - mesma
        // etiqueta, só soma quantidade (não conta como SKU novo).
        enderecoId = posicaoComMesmoProduto.id;
        enderecoCodigo = posicaoComMesmoProduto.codigo;
        palletId = posicaoComMesmoProduto.pallet_existente_id;
        etiquetaCodigo = posicaoComMesmoProduto.etiqueta_existente;
        await client.query(`UPDATE pallets_vertical SET quantidade = quantidade + $2 WHERE id = $1`, [palletId, quantidade]);
    } else if (posicaoComEspaco) {
        enderecoId = posicaoComEspaco.id;
        enderecoCodigo = posicaoComEspaco.codigo;

        etiquetaCodigo = `PLT${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 36).toString(36).toUpperCase()}`;
        const pallet = await client.query(
            `INSERT INTO pallets_vertical (produto_id, endereco_id, quantidade, etiqueta_codigo, area_atual)
             VALUES ($1, $2, $3, $4, 'devolucao')
             RETURNING id`,
            [produtoId, enderecoId, quantidade, etiquetaCodigo]
        );
        palletId = pallet.rows[0].id;
        await client.query(`UPDATE enderecos SET status = 'ocupado' WHERE id = $1`, [enderecoId]);
    } else {
        return {
            erro: `As 4 posições do Estoque Devolução já estão com ${LIMITE_SKUS_POR_POSICAO} SKUs diferentes cada uma - bipe/finalize alguma devolução pendente (tela Estoque Devolução do coletor) antes de confirmar mais`,
            status: 409,
        };
    }

    // Número de série NOVO, mesma sequence do recebimento comum
    // (numero_serie_recebimento_seq - unicidade atômica garantida
    // pelo banco).
    const seriesGeradas = await client.query(
        `SELECT nextval('numero_serie_recebimento_seq') AS numero FROM generate_series(1, $1)`,
        [quantidade]
    );
    const numerosSerieGerados = seriesGeradas.rows.map((linha) => `#${linha.numero}`);

    const valoresUnidades = [];
    const paramsUnidades = [];
    numerosSerieGerados.forEach((serie, i) => {
        const b = i * 4;
        valoresUnidades.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 3}, $${b + 4}, 'em_estoque')`);
        paramsUnidades.push(produtoId, serie, palletId, enderecoId);
    });
    const unidadesInseridas = await client.query(
        // ultimo_pallet_id = palletId (mesmo pallet real desta devolução
        // pro Estoque Devolução) - ver comentário em recebimento.js.
        `INSERT INTO unidades_serializadas (produto_id, numero_serie, pallet_id, ultimo_pallet_id, endereco_id, status)
         VALUES ${valoresUnidades.join(', ')}
         RETURNING id, numero_serie`,
        paramsUnidades
    );

    for (const unidade of unidadesInseridas.rows) {
        await registrarMovimento(client, {
            produtoId,
            tipo: 'devolucao_estoque',
            quantidade: 1,
            origemTipo: 'nota_devolucao',
            origemId: notaDevolucaoId,
            destinoTipo: 'devolucao',
            destinoId: enderecoId,
            operador,
            unidadeSerializadaId: unidade.id,
            numeroSerieSnapshot: unidade.numero_serie,
            dataMovimento,
        });
    }

    return { palletId, enderecoCodigo, etiquetaCodigo, quantidade, numerosSerieGerados };
}

// GET /nf-devolucao/debug/buscar?numero=X
// Rota de descoberta, temporária (mesma ideia dos endpoints /debug2/*
// de separacao-erp.js) - devolve o JSON cru do ZenERP pra uma nota
// fiscal de devolução, dado o número dela. Precisa vir ANTES de
// GET /:id, senão "debug" seria capturado como se fosse um id de nota.
// Usada só pra descobrir o campo/valor certo de
// FISCAL_PROFILE_FILTRO_DEVOLUCAO acima - depois de confirmado, essa
// rota pode ser removida (não é usada por nenhum frontend).
router.get('/debug/buscar', exigirCargo('admin'), async (req, res) => {
    if (!checarConfiguracaoZenErp(res)) return;
    const numero = req.query.numero;
    if (!numero) {
        return res.status(400).json({ erro: 'Informe ?numero=<número da nota de devolução no ZenERP>' });
    }
    try {
        const resposta = await erp.notasEntrada.listar({ q: `number==${numero}` });
        const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
        res.json({ encontradas: lista.length, notas: lista });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar a nota no ZenERP', detalhe: erro.response?.data || erro.message });
    }
});

// GET /nf-devolucao
//
// AJUSTE (25/09/2026, a pedido do Dhiefferton): uma nota de devolução
// que só tem "peça do almoxarifado" (todo item sem SKU, com SKU não
// cadastrado no WMS, ou de produto separado_pelo_almoxarifado - mesmo
// critério de recebido_automaticamente usado em GET /:id/itens) não
// tem NENHUMA ação pro conferente fazer - por isso some da listagem
// de vez (nunca aparece, nem arquivada). Já uma nota "de verdade"
// (com item real) que chegou em status='concluida' continua aparecendo,
// só que arquivada no FIM da lista (statusDevolucao='concluida' +
// arquivada=true), pra não competir por atenção com as pendentes.
//
// LIMITAÇÃO CONHECIDA: só dá pra saber se uma nota é "só peça" depois
// que os itens dela já foram sincronizados pelo menos uma vez (GET
// /:id/itens, chamado quando alguém abre a nota) - o endpoint de
// listagem do Zen (/fiscal/incomingInvoice) não devolve os itens, e
// "peça" depende de cruzar com o cadastro de produto do WMS, que o Zen
// não tem como saber. Ou seja: na PRIMEIRA vez que uma nota nova
// aparece aqui ela ainda mostra normal (pendente) mesmo se for só
// peça - some sozinha da listagem a partir da consulta seguinte, assim
// que alguém abrir ela uma vez (ou o ciclo automático sincronizar).
router.get('/', async (req, res) => {
    if (!checarConfiguracaoZenErp(res)) return;
    const filtroFiscal = await buscarFiltroFiscalDevolucao();
    if (!filtroFiscal) {
        // Guarda de segurança - hoje a tabela perfis_fiscais_devolucao
        // já nasce com 4 perfis cadastrados (ver comentário no topo do
        // arquivo), mas se um dia ficar vazia (ex.: todo mundo removido
        // pela tela de Perfis fiscais), erro claro em vez de listar
        // tudo (ou nada) errado.
        return res.status(501).json({
            erro: 'Listagem automática de notas de devolução sem nenhum perfil fiscal cadastrado - cadastre pelo menos um em "Perfis fiscais (Devolução)". Enquanto isso, abra a nota direto por ID.',
        });
    }

    try {
        const resposta = await erp.notasEntrada.listar({
            q: filtroFiscal,
            order: '-date',
            max: 50,
        });

        const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];

        const idsErp = lista.map((n) => n.id);
        const { rows: locais } = idsErp.length
            ? await pool.query(
                  `SELECT nd.numero_erp_id, nd.status,
                          count(ndi.id)::int AS total_itens,
                          count(ndi.id) FILTER (WHERE ndi.recebido_automaticamente)::int AS itens_automaticos
                   FROM notas_devolucao nd
                   LEFT JOIN nf_devolucao_itens ndi ON ndi.nota_id = nd.id
                   WHERE nd.numero_erp_id = ANY($1::bigint[])
                   GROUP BY nd.id`,
                  [idsErp]
              )
            : { rows: [] };
        const infoPorId = new Map(locais.map((l) => [String(l.numero_erp_id), l]));

        const notasBrutas = lista.map((nota) => {
            const local = infoPorId.get(String(nota.id));
            // "Só peça": nota já sincronizada pelo menos uma vez (tem
            // item local) e TODOS os itens dela nasceram automáticos -
            // não sobra nenhuma ação real pro conferente.
            const apenasPecas = !!local && local.total_itens > 0 && local.total_itens === local.itens_automaticos;
            const status = local?.status || 'pendente';
            return {
                id: nota.id,
                numero: nota.number,
                data: nota.date,
                // CORRIGIDO (25/09/2026): o campo certo pra nome do cliente é
                // person.name - confirmei pegando o JSON cru do próprio Zen
                // (Swagger) pra nota 144893/id 68961 (person.id 75597,
                // "Aguinaldo Ramos") e o objeto não tem "description" nem
                // "codeConversionList" nenhum - esses dois só existem no
                // person da EMPRESA (company.person), não no cliente. Por
                // isso a maioria das notas aparecia sem nome do cliente na
                // listagem (só "description"/"codeConversionList" undefined
                // = null), mesmo o Zen tendo o cliente cadastrado certinho.
                cliente: nota.person?.name || nota.person?.fantasyName || nota.person?.description || nota.person?.codeConversionList?.description || null,
                valorTotal: nota.totalValue,
                statusFiscal: nota.status?.description || nota.status || null,
                statusDevolucao: status,
                arquivada: status === 'concluida' && !apenasPecas,
                apenasPecas,
            };
        });

        // Some de vez (nem arquivada) a nota só-peça; entre as que
        // sobram, ativas primeiro, concluídas (de verdade) arquivadas
        // no fim - preserva a ordem original (-date) dentro de cada
        // grupo, sem depender de sort ser estável.
        const semPecas = notasBrutas.filter((n) => !n.apenasPecas);
        const ativas = semPecas.filter((n) => !n.arquivada);
        const arquivadas = semPecas.filter((n) => n.arquivada);
        const notas = [...ativas, ...arquivadas].map(({ apenasPecas, ...resto }) => resto);

        res.json(notas);
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar notas de devolução no ZenERP' });
    }
});

// GET /nf-devolucao/:id/itens
// Sincroniza (ou inicia, na primeira vez) os itens dessa nota de
// devolução - mesmo padrão de GET /nf-importacao/:id/itens.
router.get('/:id/itens', async (req, res) => {
    if (!checarConfiguracaoZenErp(res)) return;

    const client = await pool.connect();
    try {
        const [respostaNota, respostaItens] = await Promise.all([
            erp.notasEntrada.porId(req.params.id),
            erp.notasEntrada.itens({ q: `invoice.id==${req.params.id}`, max: 200 }),
        ]);

        const nota = respostaNota.data;
        const listaItens = Array.isArray(respostaItens.data) ? respostaItens.data : respostaItens.data?.data || [];

        await client.query('BEGIN');

        const notaLocal = await client.query(
            `INSERT INTO notas_devolucao (numero_erp_id, numero, cliente, data_nota, valor_total, status)
             VALUES ($1, $2, $3, $4, $5, 'em_andamento')
             ON CONFLICT (numero_erp_id) DO UPDATE
             SET status = CASE WHEN notas_devolucao.status = 'pendente' THEN 'em_andamento' ELSE notas_devolucao.status END,
                 atualizado_em = now()
             RETURNING id, status`,
            [
                req.params.id,
                nota.number,
                // Mesma correção do GET / (25/09/2026) - ver comentário lá.
                nota.person?.name || nota.person?.fantasyName || nota.person?.description || nota.person?.codeConversionList?.description || null,
                nota.date,
                nota.totalValue,
            ]
        );
        const notaId = notaLocal.rows[0].id;

        const itensFormatados = [];
        for (const item of listaItens) {
            const produto = item.productPacking?.product;
            const sku = produto?.code || null;

            // Mesmo critério de "peça" da NF de importação (ver
            // nf-importacao.js): item sem SKU, com SKU não cadastrado
            // no WMS, ou cujo produto está separado_pelo_almoxarifado
            // nunca vai gerar pallet aqui - já nasce marcado como
            // confirmado (tratado como "boa", já que não dá pra
            // inspecionar condição de um produto que nem está no
            // nosso catálogo), senão a nota nunca fecharia sozinha.
            let recebidoAutomaticamente = !sku;
            if (sku && !recebidoAutomaticamente) {
                const produtoLocal = await client.query(
                    `SELECT separado_pelo_almoxarifado FROM produtos WHERE sku = $1`,
                    [sku]
                );
                recebidoAutomaticamente =
                    produtoLocal.rowCount === 0 || produtoLocal.rows[0].separado_pelo_almoxarifado === true;
            }

            const salvo = await client.query(
                `INSERT INTO nf_devolucao_itens
                    (nota_id, item_erp_id, sku, descricao, quantidade_esperada, quantidade_boa,
                     recebido_automaticamente, unidade, valor_unitario)
                 VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN $5 ELSE 0::numeric END, $6, $7, $8)
                 ON CONFLICT (item_erp_id) DO UPDATE SET quantidade_esperada = EXCLUDED.quantidade_esperada
                 RETURNING id, quantidade_boa, quantidade_defeituosa, recebido_automaticamente`,
                [
                    notaId,
                    item.id,
                    sku,
                    produto?.description || null,
                    item.quantity,
                    recebidoAutomaticamente,
                    item.unit?.code || null,
                    item.unitValue,
                ]
            );

            itensFormatados.push({
                id: salvo.rows[0].id,
                sku,
                descricao: produto?.description || null,
                quantidadeEsperada: Number(item.quantity),
                quantidadeBoa: Number(salvo.rows[0].quantidade_boa),
                quantidadeDefeituosa: Number(salvo.rows[0].quantidade_defeituosa),
                quantidadeRecebida: Number(salvo.rows[0].quantidade_boa) + Number(salvo.rows[0].quantidade_defeituosa),
                recebidoAutomaticamente: salvo.rows[0].recebido_automaticamente,
                unidade: item.unit?.code || null,
                valorUnitario: item.unitValue,
            });
        }

        // Mesma checagem final da NF de importação: cobre a nota que
        // só tem "peça" (nunca passaria pelo PATCH .../receber).
        const notaAtualizada = await client.query(
            `UPDATE notas_devolucao SET status = 'concluida', atualizado_em = now()
             WHERE id = $1 AND status <> 'concluida'
               AND NOT EXISTS (
                   SELECT 1 FROM nf_devolucao_itens
                   WHERE nota_id = $1 AND (quantidade_boa + quantidade_defeituosa) < quantidade_esperada
               )
             RETURNING status`,
            [notaId]
        );
        const statusFinal = notaAtualizada.rows[0]?.status || notaLocal.rows[0].status;

        await client.query('COMMIT');
        let destino = null;
        try {
            await garantirDestino();
            destino = (await pool.query(`SELECT destino_recebimento FROM notas_devolucao WHERE id = $1`, [notaId])).rows[0]?.destino_recebimento || null;
        } catch (e) { console.error('[nf-devolucao] destino:', e.message); }
        res.json({ notaId, status: statusFinal, destino, itens: itensFormatados });
    } catch (erro) {
        await client.query('ROLLBACK');
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar/iniciar itens da nota de devolução' });
    } finally {
        client.release();
    }
});

// PATCH /nf-devolucao/itens/:itemId/receber
// Body: { quantidadeBoa, quantidadeDefeituosa }
// Confirma a triagem de um item devolvido: a parte "boa" vai direto
// pro picking (posição já reservada pro SKU - ver
// enviarParaPickingDevolucao acima), número de série NOVO pra
// produto serializado; a parte "defeituosa" só registra uma
// movimentação (tipo devolucao_avaria, sem endereço/pallet) - o
// destino físico dela (assistência técnica, descarte etc.) continua
// fora do WMS por enquanto, tratado manualmente.
// PATCH /nf-devolucao/:id/destino  { destino: 'direto_estoque' | 'estoque_devolucao' }  (:id = ID da nota no Zen)
router.patch('/:id/destino', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const destino = String(req.body?.destino || '');
    if (!DESTINOS_RECEBIMENTO.includes(destino)) return res.status(400).json({ erro: 'Escolha "Direto para Estoque" ou "Estoque devolução"' });
    try {
        await garantirDestino();
        const r = await pool.query(
            `UPDATE notas_devolucao SET destino_recebimento = $2, atualizado_em = now() WHERE numero_erp_id = $1 RETURNING destino_recebimento`,
            [req.params.id, destino]
        );
        if (!r.rowCount) return res.status(404).json({ erro: 'Nota ainda não aberta no WMS' });
        res.json({ destino: r.rows[0].destino_recebimento });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gravar a tag da nota' });
    }
});

router.patch('/itens/:itemId/receber', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const quantidadeBoa = Number(req.body?.quantidadeBoa) || 0;
    const quantidadeDefeituosa = Number(req.body?.quantidadeDefeituosa) || 0;
    const quantidadeTotal = quantidadeBoa + quantidadeDefeituosa;

    if (quantidadeTotal <= 0) {
        return res.status(400).json({ erro: 'Informe quantidadeBoa e/ou quantidadeDefeituosa, maior que zero' });
    }

    try { await garantirDestino(); } catch (e) { console.error('[nf-devolucao] destino:', e.message); }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // Mesmo cuidado de concorrência da NF de importação (FOR
        // UPDATE) - ver comentário em nf-importacao.js.
        const item = await client.query(
            `SELECT ndi.id, ndi.nota_id, ndi.sku, ndi.descricao, ndi.quantidade_esperada,
                    ndi.quantidade_boa, ndi.quantidade_defeituosa, nd.data_nota,
                    to_jsonb(nd) ->> 'destino_recebimento' AS destino_recebimento
             FROM nf_devolucao_itens ndi
             JOIN notas_devolucao nd ON nd.id = ndi.nota_id
             WHERE ndi.id = $1
             FOR UPDATE OF ndi`,
            [req.params.itemId]
        );
        if (item.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: 'Item não encontrado' });
        }
        const atual = item.rows[0];
        // 18/12/2026: a nota precisa da tag (Direto para Estoque / Estoque devolução) antes de receber
        if (!DESTINOS_RECEBIMENTO.includes(atual.destino_recebimento)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ erro: 'Escolha a tag da nota antes de receber: "Direto para Estoque" ou "Estoque devolução"' });
        }
        const dataRecebimento = atual.data_nota || null;

        const jaConfirmado = Number(atual.quantidade_boa) + Number(atual.quantidade_defeituosa);
        const novoTotal = jaConfirmado + quantidadeTotal;
        if (novoTotal > Number(atual.quantidade_esperada)) {
            await client.query('ROLLBACK');
            return res.status(400).json({
                erro: `Isso passaria do esperado (${atual.quantidade_esperada}, já tinha ${jaConfirmado} confirmado)`,
            });
        }

        if (!atual.sku) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: 'Esse item da nota não tem SKU identificado - não é possível confirmar' });
        }

        const produto = await client.query(
            `SELECT id, serializado, codigo_barras FROM produtos WHERE sku = $1`,
            [atual.sku]
        );
        if (produto.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: `Produto com SKU "${atual.sku}" não está cadastrado no WMS` });
        }

        let pickingConfirmado = null;
        let estoqueDevolucaoConfirmado = null;

        if (quantidadeBoa > 0) {
            // Serializado: passa pelo Estoque Devolução (triagem física
            // depois, via devolucao-estoque.js). Não serializado: vai
            // direto pro picking, como antes (patch 0069) - não existe
            // bipagem individual pra quantidade solta.
            if (produto.rows[0].serializado) {
                const resultado = await enviarParaEstoqueDevolucao(client, {
                    produtoId: produto.rows[0].id,
                    quantidade: quantidadeBoa,
                    notaDevolucaoId: atual.nota_id,
                    operador: req.usuario.nome,
                    dataMovimento: dataRecebimento,
                });
                if (resultado.erro) {
                    await client.query('ROLLBACK');
                    return res.status(resultado.status || 500).json({ erro: resultado.erro });
                }
                estoqueDevolucaoConfirmado = resultado;
            } else {
                const resultado = await enviarParaPickingDevolucao(client, {
                    produtoId: produto.rows[0].id,
                    serializado: false,
                    quantidade: quantidadeBoa,
                    notaDevolucaoId: atual.nota_id,
                    operador: req.usuario.nome,
                    dataMovimento: dataRecebimento,
                });
                if (resultado.erro) {
                    await client.query('ROLLBACK');
                    return res.status(resultado.status || 500).json({ erro: resultado.erro });
                }
                pickingConfirmado = resultado;
            }
        }

        // Parte defeituosa/avariada: nunca gera pallet nem ocupa
        // endereço - só fica registrada no histórico (movimentacoes),
        // com a nota de devolução como origem e SEM destino nenhum
        // (destino_tipo/destino_id nulos), já que o WMS não escolhe
        // pra onde ela vai fisicamente. Sem vínculo a unidade
        // serializada específica (mesmo raciocínio de "peça"/ajuste
        // manual sem serial: não existe uma unidade física
        // representada no sistema pra linkar).
        if (quantidadeDefeituosa > 0) {
            await registrarMovimento(client, {
                produtoId: produto.rows[0].id,
                tipo: 'devolucao_avaria',
                quantidade: quantidadeDefeituosa,
                origemTipo: 'nota_devolucao',
                origemId: atual.nota_id,
                operador: req.usuario.nome,
                dataMovimento: dataRecebimento || null,
            });
        }

        // Sem processar_alocacao_produto aqui: essa função aloca
        // pedidos pendentes contra pallets do VERTICAL - a quantidade
        // boa da devolução nunca passa pelo vertical (vai direto pro
        // picking, já disponível pra separação em tempo real), então
        // não tem pallet novo pra alocar.

        await client.query(
            `UPDATE nf_devolucao_itens
             SET quantidade_boa = quantidade_boa + $2, quantidade_defeituosa = quantidade_defeituosa + $3, atualizado_em = now()
             WHERE id = $1`,
            [req.params.itemId, quantidadeBoa, quantidadeDefeituosa]
        );

        const pendencias = await client.query(
            `SELECT count(*) AS restantes FROM nf_devolucao_itens
             WHERE nota_id = $1 AND (quantidade_boa + quantidade_defeituosa) < quantidade_esperada`,
            [atual.nota_id]
        );

        let notaConcluida = false;
        if (Number(pendencias.rows[0].restantes) === 0) {
            await client.query(`UPDATE notas_devolucao SET status = 'concluida', atualizado_em = now() WHERE id = $1`, [atual.nota_id]);
            notaConcluida = true;
        }

        await client.query('COMMIT');

        res.json({
            quantidadeBoaConfirmada: Number(atual.quantidade_boa) + quantidadeBoa,
            quantidadeDefeituosaConfirmada: Number(atual.quantidade_defeituosa) + quantidadeDefeituosa,
            notaConcluida,
            pickingConfirmado,
            estoqueDevolucaoConfirmado,
            produtoCodigoBarras: produto.rows[0].codigo_barras,
        });
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao registrar a devolução do item' });
    } finally {
        client.release();
    }
});

// usado por /operacoes/devolucoes (Boxer Operações, tela Devoluções)
router.buscarFiltroFiscalDevolucao = buscarFiltroFiscalDevolucao;

module.exports = router;
