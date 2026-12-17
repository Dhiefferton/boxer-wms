// ============================================================
// Estoque Devolução (26/09/2026)
// Etapas 2 e 3 do fluxo de devolução pra produto SERIALIZADO - a
// etapa 1 (a nota confirma e a peça "boa" cai numa das 4 posições
// fixas do Estoque Devolução) fica em nf-devolucao.js
// (enviarParaEstoqueDevolucao). Aqui:
//
//   - GET /            lista o que está ocupando as 4 posições agora
//                       (enderecos.reservado_estoque_devolucao=true).
//   - PATCH /:palletId/deposito
//                       escolhe o depósito final da posição (Máquinas/
//                       Verde/Amarelo/Vermelho/Avarias - mesmos valores
//                       já usados em pallets_vertical.deposito).
//   - POST  /bipar      bipa UMA unidade (número de série) da posição:
//                       aloca ela na reserva fixa 22919 do ZenERP
//                       (mesma reserva já usada em
//                       transferencia-deposito.js, RESERVATION_ID_
//                       TRANSFERENCIA_DEPOSITO) E move ela pro picking
//                       do WMS (fica disponível pra separação) - SEM
//                       tirar a unidade do estoque, diferente da
//                       Transferência de Depósito (lá a unidade sai de
//                       vez). Cada bipagem tira 1 unidade da posição;
//                       quando zera, a posição volta a ficar livre pra
//                       receber a próxima devolução em triagem.
//
// PREMISSA A CONFIRMAR (mesma área 'MAQ' já usada em
// transferencia-deposito.js pra achar uma linha de estoque livre no
// ZenERP pra um serial NOSSO) - não tenho acesso à API do ZenERP
// nesse ambiente pra confirmar se essa é mesmo a área certa pras
// devoluções recém-processadas. Se a bipagem abaixo devolver "sem
// estoque disponível na área MAQ" com frequência, é sinal de que a
// área certa é outra - avisar pra eu ajustar.
// ============================================================
const express = require('express');
const pool = require('../db');
const { zenErpGet, zenErpPost } = require('../poller');
const erp = require('../erp'); // camada única do ERP
const { exigirCargo } = require('../auth');
const { registrarMovimento } = require('../ledger');
const { moverEReverterLinha, moverLinhaSemReserva, avisoDoZen } = require('../lib/zen-endereco');
const { DEPOSITOS_COM_SALDO_PROPRIO, garantirColuna, origemDoSaldo, mensagemSemSaldo } = require('../lib/deposito-zen');
const configuracoes = require('../lib/configuracoes');
const { flagAtiva } = require('../lib/feature-flags');

const router = express.Router();

// DE ONDE SAI A LINHA NO ZEN (14/10/2026, a pedido do Dhiefferton: "não devemos puxar do
// estoque MAQ no Zen, e sim do estoque DEVOLUÇÃO"): a unidade devolvida está no endereço
// DEVOLUCAO do ZenERP, então é uma linha de lá que é alocada na reserva e movida pro endereço
// do depósito escolhido. Antes puxava uma linha qualquer do MAQ (premissa que nunca foi
// confirmada - ver comentário no topo). Rollback sem deploy: variável DEVOLUCAO_ORIGEM_ZEN_CODIGO=MAQ
// na Vercel (qualquer código de endereço do Zen serve).
const ORIGEM_ZEN_CODIGO = (process.env.DEVOLUCAO_ORIGEM_ZEN_CODIGO || 'DEVOLUCAO').replace(/[^A-Za-z0-9_.\-]/g, '');

const DEPOSITOS_VALIDOS = ['Maquinas', 'Avarias', 'Verde', 'Vermelho', 'Amarelo'];

// Mesma reserva fixa de transferencia-deposito.js (RESERVATION_ID_
// TRANSFERENCIA_DEPOSITO) - confirmado com o Dhiefferton que é a
// mesma reserva 22919, só com destino_tipo próprio por depósito pra
// distinguir na tela de Histórico.
const RESERVATION_ID_DEVOLUCAO = 22919;

// CORRIGIDO (17/12/2026, SKU 100026 - Zen recusou com reservationOpAllocate/error/depositor/invalid):
// a reserva fixa 22919 é da Tekweld (pessoa 1001) e o Zen só aloca nela linha do MESMO depositante.
// Pedido do Dhiefferton: "libere para que o sistema use qualquer linha livre". Então: prefere linha
// da Tekweld (fluxo normal: aloca -> move -> reverte); se só houver linha de terceiro (ex.: Amer
// Robótica), usa essa linha SEM reserva - só muda o endereço no Zen (moverLinhaSemReserva).
// DEVOLUCAO_DEPOSITANTE_ID=0 desliga a preferência (volta a pegar a primeira linha livre e alocar).
const DEPOSITANTE_RESERVA_ID = Number(process.env.DEVOLUCAO_DEPOSITANTE_ID ?? 1001) || 0;

async function buscarLinhaLivre(filtroBase) {
    if (DEPOSITANTE_RESERVA_ID) {
        const propria = (await erp.estoque.linhas({ q: `${filtroBase};depositor.id==${DEPOSITANTE_RESERVA_ID}`, max: 1 })).data?.[0];
        if (propria) return { linha: propria, deTerceiro: false };
    }
    const qualquer = (await erp.estoque.linhas({ q: filtroBase, max: 1 })).data?.[0];
    if (!qualquer) return { linha: null, deTerceiro: false };
    const deTerceiro = !!DEPOSITANTE_RESERVA_ID && qualquer.depositor?.id != null && Number(qualquer.depositor.id) !== DEPOSITANTE_RESERVA_ID;
    return { linha: qualquer, deTerceiro };
}

// CORRIGIDO (14/10/2026, a pedido do Dhiefferton - "quando manda pra avaria, o
// serial não deve voltar pra posição de picking"): unidade avariada NÃO volta
// pro picking (não fica disponível pra separação). Ela sai da posição do
// Estoque Devolução e do estoque do WMS (status 'removido', igual à
// Transferência de Depósito) e fica alocada na reserva do Zen; a movimentação
// fica no Histórico como Devolução Avarias. Kill switch (volta ao comportamento
// antigo, avaria indo pro picking): DEVOLUCAO_AVARIA_PICKING=1.
//
// AMPLIADO (14/10/2026, a pedido do Dhiefferton: "transferências para os depósitos amarelo,
// vermelho, verde e avarias não deve voltar para o picking de origem - ainda vou definir para
// onde deve ir"): Verde, Amarelo e Vermelho passam a ter o mesmo tratamento da Avaria - só
// Máquinas volta pro picking. Enquanto o destino final não é definido, a unidade fica fora
// do estoque do WMS (status 'removido') e o Histórico mostra "Devolução <depósito>". A variável
// DEVOLUCAO_AVARIA_PICKING=1 (nome antigo) volta TODOS esses depósitos pro picking, como antes.
//
// REVISTO (15/10/2026, a pedido do Dhiefferton): "esses itens podem voltar para o endereço no
// picking, mas devem buscar o saldo no Zen, quando forem bipados, dos seus respectivos depósitos
// e não do MAQ". Agora TODOS os depósitos voltam pro picking, e a unidade de Verde/Amarelo/
// Vermelho/Avarias leva junto o depósito dela (unidades_serializadas.deposito_zen), que a Separação
// e a Transferência usam pra puxar o saldo do endereço certo do Zen (ver lib/deposito-zen.js).
// ROLLBACK do comportamento de 14/10 (essas 4 ficam fora do picking, 'removido'): variável
// DEVOLUCAO_DEPOSITOS_FORA_DO_PICKING=1 na Vercel.
const DEPOSITOS_QUE_NAO_VOLTAM_PRO_PICKING = ['Avarias', 'Verde', 'Amarelo', 'Vermelho'];

const DESTINO_ZEN_POR_DEPOSITO = {
    Maquinas: 'reserva_zen_devolucao_maquinas',
    Avarias: 'reserva_zen_devolucao_avarias',
    Verde: 'reserva_zen_devolucao_verde',
    Vermelho: 'reserva_zen_devolucao_vermelho',
    Amarelo: 'reserva_zen_devolucao_amarelo',
};

function aguardar(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Mesmo padrão de transferencia-deposito.js/separacao-erp.js: se a
// chamada pro Zen der timeout/erro de rede mas a operação já tiver
// acontecido de verdade lá, confirma reconsultando antes de reportar
// falha.
async function chamarComVerificacao(chamada, conferirStatus, statusEsperado) {
    try {
        await chamada();
        return;
    } catch (erroChamada) {
        for (let tentativa = 0; tentativa < 3; tentativa++) {
            if (tentativa > 0) {
                await aguardar(2000);
            }
            const statusReal = await conferirStatus().catch(() => null);
            if (statusReal === statusEsperado) {
                return;
            }
        }
        throw erroChamada;
    }
}

// GET /devolucao-estoque
// CORRIGIDO (25/09/2026, a pedido do Dhiefferton - "Todas posições do
// estoque devolução, pode aceitar até 10 sku diferentes"): cada
// posição pode ter agora de 0 a 10 pallets (SKUs) diferentes ao mesmo
// tempo - a resposta deixou de ser "1 pallet por posição" e passou a
// ser um array `pallets` por posição. QUEBRA DE CONTRATO da API -
// atualizado junto o frontend (EstoqueDevolucao.jsx) que consome isso.
router.get('/', async (req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT
                e.id AS endereco_id, e.codigo,
                pv.id AS pallet_id, pv.quantidade, pv.deposito,
                p.id AS produto_id, p.sku, p.descricao,
                (
                    SELECT ARRAY_AGG(us.numero_serie ORDER BY us.numero_serie)
                    FROM unidades_serializadas us
                    WHERE us.pallet_id = pv.id
                ) AS numeros_serie
            FROM enderecos e
            LEFT JOIN pallets_vertical pv ON pv.endereco_id = e.id AND pv.area_atual = 'devolucao'
            LEFT JOIN produtos p ON p.id = pv.produto_id
            WHERE e.reservado_estoque_devolucao = true
            ORDER BY e.codigo, p.sku
        `);

        const posicoesPorId = new Map();
        for (const linha of rows) {
            if (!posicoesPorId.has(linha.endereco_id)) {
                posicoesPorId.set(linha.endereco_id, { endereco_id: linha.endereco_id, codigo: linha.codigo, pallets: [] });
            }
            if (linha.pallet_id) {
                posicoesPorId.get(linha.endereco_id).pallets.push({
                    pallet_id: linha.pallet_id,
                    quantidade: linha.quantidade,
                    deposito: linha.deposito,
                    produto_id: linha.produto_id,
                    sku: linha.sku,
                    descricao: linha.descricao,
                    numeros_serie: linha.numeros_serie,
                });
            }
        }

        res.json([...posicoesPorId.values()]);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar o Estoque Devolução' });
    }
});

// PATCH /devolucao-estoque/:palletId/deposito
// Body: { deposito }
router.patch('/:palletId/deposito', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const deposito = req.body?.deposito;
    if (!DEPOSITOS_VALIDOS.includes(deposito)) {
        return res.status(400).json({ erro: `Depósito inválido - use um de: ${DEPOSITOS_VALIDOS.join(', ')}` });
    }
    try {
        const { rows } = await pool.query(
            `UPDATE pallets_vertical SET deposito = $2
             WHERE id = $1 AND area_atual = 'devolucao'
             RETURNING id, deposito`,
            [req.params.palletId, deposito]
        );
        if (rows.length === 0) {
            return res.status(404).json({ erro: 'Posição do Estoque Devolução não encontrada' });
        }
        res.json({ status: 'atualizado', deposito: rows[0].deposito });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao definir o depósito' });
    }
});

// POST /devolucao-estoque/bipar
// Body: { serial }
router.post('/bipar', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const serialDigitado = String(req.body?.serial || '').trim();
    if (!serialDigitado) {
        return res.status(400).json({ erro: 'Informe o serial bipado' });
    }
    const serialBruto = serialDigitado.startsWith('#') ? serialDigitado : `#${serialDigitado}`;
    const tentativasDeSerial = serialBruto !== serialDigitado ? [serialDigitado, serialBruto] : [serialBruto];

    try {
        const { rows: unidadeRows } = await pool.query(
            `SELECT us.id, us.numero_serie, us.produto_id, us.pallet_id,
                    pv.id AS pallet_id_atual, pv.endereco_id, pv.deposito,
                    pr.sku, pr.descricao, pr.codigo_barras
             FROM unidades_serializadas us
             JOIN pallets_vertical pv ON pv.id = us.pallet_id AND pv.area_atual = 'devolucao'
             JOIN produtos pr ON pr.id = us.produto_id
             WHERE us.numero_serie = ANY($1) AND us.status = 'em_estoque'
             LIMIT 1`,
            [tentativasDeSerial]
        );
        const unidade = unidadeRows[0];
        if (!unidade) {
            return res.status(404).json({
                erro: `Serial não encontrado no Estoque Devolução (bipado "${serialDigitado}") - confira se já não foi bipado antes`,
            });
        }
        if (!unidade.deposito) {
            return res.status(409).json({
                erro: 'Defina o depósito dessa posição antes de bipar (tela Estoque Devolução)',
            });
        }
        const destinoZenTipo = DESTINO_ZEN_POR_DEPOSITO[unidade.deposito];
        // coluna que guarda o depósito de origem da unidade (nova, opcional - ver lib/deposito-zen.js)
        const temColunaDeposito = await garantirColuna(pool);

        // 1. Acha uma linha de estoque livre no ZenERP pro SKU (mesma
        // lógica de transferencia-deposito.js pra "serial nosso" - o
        // serial que geramos aqui não existe no Zen, então não faz
        // sentido procurar por ele lá; pega qualquer linha livre da
        // área de origem (ORIGEM_ZEN_CODIGO) pra esse produto).
        const filtroBipar = `reservation.id==0;address.code=='${ORIGEM_ZEN_CODIGO}';type==REGULAR;productPacking.product.code=='${unidade.sku}'`;
        const { linha: linhaDisponivel, deTerceiro } = await buscarLinhaLivre(filtroBipar);
        if (!linhaDisponivel) {
            return res.status(409).json({ erro: `Sem estoque disponível na área ${ORIGEM_ZEN_CODIGO} do ZenERP pro produto ${unidade.sku}` });
        }

        // 2. Aloca 1 unidade dessa linha na reserva fixa de devolução (linha de terceiro não passa pela reserva).
        if (!deTerceiro) await chamarComVerificacao(
            () => erp.reservas.alocar(RESERVATION_ID_DEVOLUCAO, linhaDisponivel.id, 1,
                {}
            ),
            () => erp.estoque.linhas({ q: `id==${linhaDisponivel.id}`, max: 1 })
                .then((r) => r.data?.[0]?.reservation?.id ?? null),
            RESERVATION_ID_DEVOLUCAO
        );

        // 3. Já alocado de verdade no Zen - agora move a unidade pro
        // picking do WMS (fica disponível pra separação) e tira ela
        // da posição do Estoque Devolução. Mesma posição de picking
        // "padrão" do SKU já usada pelo recebimento normal de
        // devolução não serializada (enviarParaPickingDevolucao,
        // nf-devolucao.js).
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            // CORRIGIDO (01/10/2026, achado bipando o SKU 1570003 numa
            // devolução real - posição R6-A-A1): essa busca só olhava
            // produto_reservado_id (reserva de posição de 1 SKU só,
            // feita pelo Mapa de ruas) - não enxergava uma posição
            // "multi-SKU" (enderecos.multi_sku, ver picking.js e PUT
            // /enderecos/:id/multi-sku) que já estoca esse produto em
            // unidades_picking. A unidade ficava alocada no ZenERP mas
            // travada aqui, sem jeito de mover pro picking de verdade.
            // Igual ao bug corrigido em picking.js (/repor) no mesmo
            // dia - essa rota de bipagem automática não tinha sido
            // atualizada junto quando o multi-SKU foi criado. Agora
            // aceita também um endereço multi-SKU que já tenha uma
            // linha de unidades_picking pra esse produto (não cria
            // reserva nova num multi-SKU vazio pra esse SKU - isso
            // ainda depende de alguém ter posto o produto lá antes,
            // via Picking avulso ou Mapa de ruas).
            const naoVoltaPraPicking =
                DEPOSITOS_QUE_NAO_VOLTAM_PRO_PICKING.includes(unidade.deposito) && process.env.DEVOLUCAO_DEPOSITOS_FORA_DO_PICKING === '1';
            let enderecoPickingId = null;
            let enderecoPickingCodigo = null;

            if (naoVoltaPraPicking) {
                // Avaria/Verde/Amarelo/Vermelho: só sai da posição do Estoque Devolução e do estoque do WMS.
                await client.query(
                    `UPDATE unidades_serializadas SET status = 'removido', pallet_id = NULL, endereco_id = NULL, atualizado_em = now() WHERE id = $1`,
                    [unidade.id]
                );
            } else {
                const enderecoPicking = await client.query(
                    `SELECT e.id, e.codigo FROM enderecos e
                     WHERE e.andar = 1 AND e.reservado_estoque_devolucao = false
                       AND (
                           e.produto_reservado_id = $1
                           OR (e.multi_sku = true AND EXISTS (
                               SELECT 1 FROM unidades_picking up WHERE up.endereco_id = e.id AND up.produto_id = $1
                           ))
                       )
                     ORDER BY (EXISTS (
                         SELECT 1 FROM unidades_picking up WHERE up.endereco_id = e.id AND up.produto_id = $1
                     )) DESC, e.codigo
                     LIMIT 1
                     FOR UPDATE OF e`,
                    [unidade.produto_id]
                );
                if (enderecoPicking.rowCount === 0) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({
                        erro: `Já alocado no ZenERP (reserva ${RESERVATION_ID_DEVOLUCAO}), mas o produto ${unidade.sku} não tem posição de picking reservada - reserve pelo Mapa de ruas e avise um admin pra mover essa unidade manualmente pro picking (ela ficou alocada no Zen, mas ainda presa no Estoque Devolução).`,
                    });
                }
                enderecoPickingId = enderecoPicking.rows[0].id;
                enderecoPickingCodigo = enderecoPicking.rows[0].codigo;

                const pickingExistente = await client.query(
                    `SELECT id, produto_id FROM unidades_picking WHERE endereco_id = $1 FOR UPDATE`,
                    [enderecoPickingId]
                );
                if (pickingExistente.rowCount > 0) {
                    await client.query(
                        `UPDATE unidades_picking SET quantidade = quantidade + 1, atualizado_em = now() WHERE id = $1`,
                        [pickingExistente.rows[0].id]
                    );
                } else {
                    await client.query(
                        `INSERT INTO unidades_picking (produto_id, endereco_id, quantidade) VALUES ($1, $2, 1)`,
                        [unidade.produto_id, enderecoPickingId]
                    );
                    await client.query(`UPDATE enderecos SET status = 'ocupado' WHERE id = $1`, [enderecoPickingId]);
                }

                // Unidade sai da posição do Estoque Devolução - mesma
                // convenção de picking.js (/repor): uma vez em picking
                // solto, não fica mais linkada a pallet/endereço
                // específico (só o agregado em unidades_picking).
                // Verde/Amarelo/Vermelho/Avarias: guarda o depósito pra, na bipagem, puxar o saldo do
                // endereço dele no Zen (e não do MAQ). Máquinas fica sem marca (saldo = MAQ).
                const depositoZen = DEPOSITOS_COM_SALDO_PROPRIO.includes(unidade.deposito) ? unidade.deposito : null;
                if (temColunaDeposito) {
                    await client.query(
                        `UPDATE unidades_serializadas SET pallet_id = NULL, endereco_id = NULL, deposito_zen = $2, atualizado_em = now() WHERE id = $1`,
                        [unidade.id, depositoZen]
                    );
                } else {
                    await client.query(
                        `UPDATE unidades_serializadas SET pallet_id = NULL, endereco_id = NULL, atualizado_em = now() WHERE id = $1`,
                        [unidade.id]
                    );
                }
            }

            // CORRIGIDO (25/09/2026, achado com a devolução do SKU
            // 7005013 - posição R1-A-A1 ficou marcada com quantidade=3
            // quando só sobrava 1 unidade de verdade, depois de uma
            // sequência de bipagens rápidas): antes esse decremento lia
            // "quantidade" ANTES de subtrair 1 (capturado lá em cima,
            // junto com o resto da unidade, antes até das chamadas ao
            // ZenERP) e regravava um valor fixo - duas bipagens em
            // sequência rápida do mesmo pallet liam o mesmo número e a
            // segunda sobrescrevia o decremento da primeira, perdendo
            // contagem. Trocado por UPDATE ... SET quantidade =
            // quantidade - 1 (decremento atômico, direto no banco) -
            // o Postgres serializa duas UPDATE na mesma linha sozinho
            // (a segunda espera a primeira liberar o lock e enxerga o
            // valor já decrementado), então não tem mais como perder
            // contagem não importa quão rápido as bipagens cheguem.
            const decremento = await client.query(
                `UPDATE pallets_vertical SET quantidade = quantidade - 1 WHERE id = $1 RETURNING quantidade`,
                [unidade.pallet_id_atual]
            );
            const restante = decremento.rowCount > 0 ? Number(decremento.rows[0].quantidade) : 0;
            let palletZerado = false;
            if (restante <= 0) {
                // Guarda o etiqueta_codigo desse pallet num arquivo
                // histórico ANTES de apagar - ver mesmo comentário em
                // transferencia-deposito.js.
                await client.query(
                    `INSERT INTO pallets_vertical_historico
                        (id, produto_id, endereco_id, quantidade, data_entrada, etiqueta_codigo, etiqueta_status, teste_status, deposito, zenerp_handling_unit_code, area_atual, criado_em)
                     SELECT id, produto_id, endereco_id, quantidade, data_entrada, etiqueta_codigo, etiqueta_status, teste_status, deposito, zenerp_handling_unit_code, area_atual, criado_em
                     FROM pallets_vertical WHERE id = $1
                     ON CONFLICT (id) DO NOTHING`,
                    [unidade.pallet_id_atual]
                );
                await client.query(`DELETE FROM pallets_vertical WHERE id = $1`, [unidade.pallet_id_atual]);
                // CORRIGIDO (25/09/2026, junto com o limite de 10 SKUs por
                // posição): antes, zerar UM pallet já liberava a posição
                // inteira (`status = 'livre'`) - certo enquanto só existia 1
                // SKU por posição. Agora pode sobrar outro(s) SKU(s) na
                // mesma posição, então só libera de verdade quando não
                // restar NENHUM pallet ali.
                const outrosPalletsNaPosicao = await client.query(
                    `SELECT 1 FROM pallets_vertical WHERE endereco_id = $1 LIMIT 1`,
                    [unidade.endereco_id]
                );
                if (outrosPalletsNaPosicao.rowCount === 0) {
                    await client.query(`UPDATE enderecos SET status = 'livre' WHERE id = $1`, [unidade.endereco_id]);
                }
                palletZerado = true;
            }

            if (!naoVoltaPraPicking) {
                await registrarMovimento(client, {
                    produtoId: unidade.produto_id,
                    tipo: 'devolucao_picking',
                    quantidade: 1,
                    origemTipo: 'devolucao',
                    origemId: unidade.endereco_id,
                    destinoTipo: 'picking',
                    destinoId: enderecoPickingId,
                    operador: req.usuario.nome,
                    unidadeSerializadaId: unidade.id,
                    numeroSerieSnapshot: unidade.numero_serie,
                });
            }
            await registrarMovimento(client, {
                produtoId: unidade.produto_id,
                tipo: 'devolucao_alocacao_zen',
                quantidade: 1,
                // Esses depósitos não passam pelo picking: a origem fica registrada aqui.
                ...(naoVoltaPraPicking ? { origemTipo: 'devolucao', origemId: unidade.endereco_id } : {}),
                destinoTipo: destinoZenTipo,
                operador: req.usuario.nome,
                unidadeSerializadaId: unidade.id,
                numeroSerieSnapshot: unidade.numero_serie,
            });

            await client.query('COMMIT');

            // MOVER O ENDEREÇO NO ZEN + REVERTER A ALOCAÇÃO (14/10/2026, a pedido do
            // Dhiefferton: "o mesmo esquema que fizemos na transferência, alterar o
            // estoque"). Roda DEPOIS do COMMIT e nunca derruba a bipagem: se o Zen
            // recusar, a bipagem vale e a resposta traz `avisoZen` pra mover na mão.
            // Endereço por depósito em Configurações (endereco_zen_devolucao_<depósito>,
            // 0 = não move). Ver lib/zen-endereco.js.
            const zenEndereco = deTerceiro ? await moverLinhaSemReserva({
                linha: linhaDisponivel,
                sku: unidade.sku,
                enderecoChave: `endereco_zen_devolucao_${unidade.deposito.toLowerCase()}`,
                flagMover: 'devolucao_alterar_endereco_zen',
                envMover: 'DEVOLUCAO_ALTERAR_ENDERECO_ZEN_DESLIGADO',
                tag: 'devolucao-estoque',
                req,
            }) : await moverEReverterLinha({
                stockId: linhaDisponivel.id,
                modelo: linhaDisponivel,
                sku: unidade.sku,
                reservaId: RESERVATION_ID_DEVOLUCAO,
                enderecoChave: `endereco_zen_devolucao_${unidade.deposito.toLowerCase()}`,
                flagMover: 'devolucao_alterar_endereco_zen',
                envMover: 'DEVOLUCAO_ALTERAR_ENDERECO_ZEN_DESLIGADO',
                flagReverter: 'devolucao_reverter_alocacao_zen',
                envReverter: 'DEVOLUCAO_REVERTER_ALOCACAO_ZEN_DESLIGADO',
                tag: 'devolucao-estoque',
                req,
            });

            res.json({
                status: 'alocado',
                produto: unidade.sku,
                numeroSerie: unidade.numero_serie,
                deposito: unidade.deposito,
                enderecoPickingCodigo,
                foraDoEstoque: naoVoltaPraPicking,
                reservaZen: deTerceiro ? null : RESERVATION_ID_DEVOLUCAO,
                estoqueDeTerceiro: deTerceiro ? (linhaDisponivel.depositor?.fantasyName || linhaDisponivel.depositor?.name || true) : undefined,
                palletZerado,
                enderecoZen: zenEndereco.status,
                alocacaoZen: zenEndereco.reversao?.status,
                ...avisoDoZen(zenEndereco),
            });
        } catch (erro) {
            await client.query('ROLLBACK');
            throw erro;
        } finally {
            client.release();
        }
    } catch (erro) {
        console.error(erro?.response?.data || erro);
        // mostra o motivo de verdade (Zen ou banco) na tela do coletor, não só a frase genérica
        const dz = erro?.response?.data;
        const motivo = (typeof dz === 'string' ? dz : (dz?.message || dz?.erro || dz?.error || (dz ? JSON.stringify(dz) : ''))) || erro?.message || '';
        const origem = erro?.response ? `ZenERP respondeu ${erro.response.status}` : 'Erro interno';
        res.status(502).json({
            erro: `Falha ao processar a bipagem - ${origem}${motivo ? `: ${String(motivo).slice(0, 300)}` : ''}`,
            detalhe: dz || erro.message,
        });
    }
});

// ============================================================
// POST /devolucao-estoque/ajustar-deposito  (15/10/2026, a pedido do Dhiefferton)
// Body: { serial, deposito }   deposito = Maquinas | Verde | Amarelo | Vermelho | Avarias
//
// Caso real: o serial #128899 voltou do Estoque Devolução pro picking em 01/10 como
// "Devolução Máquinas" (antes da marca de depósito existir) e depois precisou ir pro Verde.
// Ele não aparece mais no Estoque Devolução (já saiu de lá) e a Transferência pra Verde só
// aceita serial que já saiu por transferência. Em vez de ajuste pontual no banco, virou função:
// uma unidade com etiqueta do WMS que JÁ ESTÁ NO PICKING muda de depósito, sem sair do estoque.
//
// O QUE FAZ (mesmo esquema do Estoque Devolução, só que a origem é o depósito ATUAL da unidade):
//   1. a origem no Zen é o endereço do depósito atual (MAQ pra Máquinas/sem marca; VER/AMA/VRM/AVA
//      pros outros - lib/deposito-zen.js, origemDoSaldo): pega 1 linha livre do SKU lá;
//   2. aloca na reserva de passagem 22919, move pro endereço do depósito novo, reverte a alocação;
//   3. no WMS só troca a marca (unidades_serializadas.deposito_zen; Máquinas = sem marca). A unidade
//      continua no picking e a contagem do picking não muda. Histórico: 'devolucao_alocacao_zen'
//      (Devolução (alocação ZenERP)) com o depósito novo.
// Sem saldo livre na origem do Zen: 409 e NADA muda (nem no Zen, nem no WMS).
// SEGURANÇA: só unidade 'em_estoque' sem pallet e sem endereço (= no picking). Unidade que está
// no pallet/Estoque Devolução usa a bipagem normal; que já saiu por transferência, a Transferência
// pra Verde/Amarelo/Vermelho/Avarias. Mover/reverter depois do COMMIT, nunca derruba (aviso
// `avisoZen`). Kill switch: AJUSTE_DEPOSITO_UNIDADE_DESLIGADO=1 na Vercel, ou a função
// 'ajuste_deposito_unidade' no painel. Reusa as funções de mover/reverter do Estoque Devolução.
// ============================================================
router.post('/ajustar-deposito', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const serialDigitado = String(req.body?.serial || '').trim();
    if (!serialDigitado) return res.status(400).json({ erro: 'Informe o serial' });
    const deposito = String(req.body?.deposito || '').trim();
    if (!DEPOSITOS_VALIDOS.includes(deposito)) {
        return res.status(400).json({ erro: `Depósito inválido - use um de: ${DEPOSITOS_VALIDOS.join(', ')}` });
    }
    const serialBruto = serialDigitado.startsWith('#') ? serialDigitado : `#${serialDigitado}`;
    const tentativasDeSerial = serialBruto !== serialDigitado ? [serialDigitado, serialBruto] : [serialBruto];

    try {
        if (process.env.AJUSTE_DEPOSITO_UNIDADE_DESLIGADO === '1') {
            return res.status(409).json({ erro: 'Mudar o depósito da unidade está desligado (variável de emergência).' });
        }
        const ligado = await flagAtiva(pool, 'ajuste_deposito_unidade', { colaboradorId: req.usuario?.id, cargo: req.usuario?.cargo });
        if (!ligado) return res.status(409).json({ erro: 'Mudar o depósito da unidade está desligado (função no painel).' });
        if (!(await garantirColuna(pool))) {
            return res.status(409).json({ erro: 'Não consegui preparar o registro de depósito da unidade - nada foi alterado. Avise um admin.' });
        }

        const { rows } = await pool.query(
            `SELECT us.id, us.numero_serie, us.produto_id, us.status, us.pallet_id, us.endereco_id, us.deposito_zen, pr.sku
             FROM unidades_serializadas us JOIN produtos pr ON pr.id = us.produto_id
             WHERE us.numero_serie = ANY($1) LIMIT 1`,
            [tentativasDeSerial]
        );
        const unidade = rows[0];
        if (!unidade) return res.status(404).json({ erro: `Serial ${serialBruto} não encontrado no WMS` });
        if (unidade.status !== 'em_estoque') {
            return res.status(409).json({
                erro: `O serial ${unidade.numero_serie} não está em estoque no WMS (status: ${unidade.status}). Se ele já saiu por Transferência de Depósito, use a Transferência pra Verde/Amarelo/Vermelho/Avarias.`,
            });
        }
        if (unidade.pallet_id || unidade.endereco_id) {
            return res.status(409).json({
                erro: `O serial ${unidade.numero_serie} ainda está num pallet/posição (não está no picking). Se está no Estoque Devolução, use a bipagem normal da tela.`,
            });
        }
        const depositoAtual = unidade.deposito_zen || 'Maquinas';
        if (depositoAtual === deposito) {
            return res.status(409).json({ erro: `O serial ${unidade.numero_serie} já está marcado como ${deposito}. Nada a fazer.` });
        }
        const enderecoChave = `endereco_zen_devolucao_${deposito.toLowerCase()}`;
        const enderecoDestinoId = Number(await configuracoes.valor(pool, enderecoChave));
        if (!enderecoDestinoId) {
            return res.status(409).json({ erro: `O endereço do ${deposito} no ZenERP não está configurado (Configurações > Endereço do ZenERP por depósito). Nada foi alterado.` });
        }

        // origem = depósito ATUAL da unidade (MAQ pra Máquinas/sem marca)
        const origem = await origemDoSaldo(pool, unidade.id, req);
        if (origem.bloqueio) return res.status(409).json({ erro: origem.bloqueio });

        const filtroAjuste = `reservation.id==0;${origem.filtro};type==REGULAR;productPacking.product.code=='${unidade.sku}'`;
        const { linha: linhaDisponivel, deTerceiro } = await buscarLinhaLivre(filtroAjuste);
        if (!linhaDisponivel) {
            return res.status(409).json({ erro: `${mensagemSemSaldo(origem, unidade.sku)} Nada foi alterado.` });
        }
        if (Number(linhaDisponivel.address?.id) === enderecoDestinoId) {
            return res.status(409).json({ erro: `A linha livre do Zen já está no endereço do ${deposito}. Nada foi alterado - confira o saldo no Zen.` });
        }

        // aloca na reserva de passagem (mesma verificação do resto do arquivo); linha de terceiro não passa pela reserva
        if (!deTerceiro) await chamarComVerificacao(
            () => erp.reservas.alocar(RESERVATION_ID_DEVOLUCAO, linhaDisponivel.id, 1, {}),
            () => erp.estoque.linhas({ q: `id==${linhaDisponivel.id}`, max: 1 }).then((r) => r.data?.[0]?.reservation?.id ?? null),
            RESERVATION_ID_DEVOLUCAO
        );

        // WMS: só troca a marca (a unidade continua no picking)
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const marca = DEPOSITOS_COM_SALDO_PROPRIO.includes(deposito) ? deposito : null;
            const atualizado = await client.query(
                `UPDATE unidades_serializadas SET deposito_zen = $2, atualizado_em = now()
                 WHERE id = $1 AND status = 'em_estoque' AND pallet_id IS NULL AND endereco_id IS NULL`,
                [unidade.id, marca]
            );
            if (atualizado.rowCount !== 1) throw new Error('a unidade mudou de situação enquanto processava');
            await registrarMovimento(client, {
                produtoId: unidade.produto_id,
                tipo: 'devolucao_alocacao_zen',
                quantidade: 1,
                destinoTipo: DESTINO_ZEN_POR_DEPOSITO[deposito],
                operador: req.usuario.nome,
                unidadeSerializadaId: unidade.id,
                numeroSerieSnapshot: unidade.numero_serie,
            });
            await client.query('COMMIT');
        } catch (erroWms) {
            await client.query('ROLLBACK').catch(() => {});
            // já alocou no Zen mas o WMS não gravou: solta a alocação (melhor esforço), pra não ficar linha presa
            if (!deTerceiro) await erp.reservas.desalocar(RESERVATION_ID_DEVOLUCAO, linhaDisponivel.id, 1, {}).catch(() => {});
            throw erroWms;
        } finally {
            client.release();
        }

        const zenEndereco = deTerceiro ? await moverLinhaSemReserva({
            linha: linhaDisponivel,
            sku: unidade.sku,
            enderecoChave,
            flagMover: 'devolucao_alterar_endereco_zen',
            envMover: 'DEVOLUCAO_ALTERAR_ENDERECO_ZEN_DESLIGADO',
            tag: 'devolucao-ajuste-deposito',
            req,
        }) : await moverEReverterLinha({
            stockId: linhaDisponivel.id,
            modelo: linhaDisponivel,
            sku: unidade.sku,
            reservaId: RESERVATION_ID_DEVOLUCAO,
            enderecoChave,
            flagMover: 'devolucao_alterar_endereco_zen',
            envMover: 'DEVOLUCAO_ALTERAR_ENDERECO_ZEN_DESLIGADO',
            flagReverter: 'devolucao_reverter_alocacao_zen',
            envReverter: 'DEVOLUCAO_REVERTER_ALOCACAO_ZEN_DESLIGADO',
            tag: 'devolucao-ajuste-deposito',
            req,
        });

        res.json({
            status: 'ajustado',
            produto: unidade.sku,
            numeroSerie: unidade.numero_serie,
            depositoAnterior: depositoAtual,
            deposito,
            enderecoZen: zenEndereco.status,
            alocacaoZen: zenEndereco.reversao?.status,
            ...avisoDoZen(zenEndereco),
        });
    } catch (erro) {
        console.error(erro?.response?.data || erro);
        res.status(502).json({ erro: 'Falha ao mudar o depósito da unidade', detalhe: erro?.response?.data || erro.message });
    }
});

module.exports = router;
