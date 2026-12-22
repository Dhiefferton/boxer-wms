// Rotas do fluxo novo de Separacao (substitui o antigo por item).
// Cada passo dispara uma chamada real pro ZenERP, usando o
// reservation_id e outgoing_list_id ja sincronizados na tabela
// pedidos. O progresso fica salvo em pedidos.etapa_separacao.
//
// Ordem dos passos (numeracao igual a combinada com o usuario):
// 2. iniciar-reserva -> reservationOpStart
// 3. alocar-estoque -> bipagem por serial, unidade por unidade (ver
// POST /:pedidoId/bipar-serial abaixo)
// 6. foto -> so nosso sistema, entre 3 e 4
// 4. finalizar-reserva -> reservationOpFinish (exige foto ja salva)
// 5. finalizar-romaneio -> outgoingListOpPacked
// 7. definir-volume -> outgoingListOpVolumeCreateAuto
// 8. (etiqueta de volume, so front-end, sem rota propria aqui)
// 9. liberar-nota -> outgoingListOpOutgoingInvoiceCreate
//
// IMPORTANTE sobre timeouts: varias vezes a chamada pro ZenERP da
// timeout/erro de rede do nosso lado, mas a operacao JA TINHA
// ACONTECIDO de verdade no ZenERP (o problema e so a resposta nao
// voltar a tempo). Por isso as rotas abaixo, quando a chamada da
// erro, conferem o status real no ZenERP antes de reportar falha -
// se o status ja bate com o esperado, tratamos como sucesso. A
// verificacao tenta algumas vezes com espera entre elas, porque as
// vezes o ZenERP ainda esta terminando de processar no instante
// exato em que a nossa chamada estourou o timeout.
//
// HISTORICO: a bipagem de serial registra 1 linha em movimentacoes
// por unidade (tipo='separacao'), tentando casar com
// unidades_serializadas pelo numero de serie. Isso e "best effort" -
// se der erro ao gravar o historico, a bipagem em si nao falha.
//
// AJUSTE 02/10/2026: o perfil de separacao (pickingProfile no Zen)
// que entra na fila era um literal fixo 'EXPEDICAO', repetido em
// varias queries aqui e em poller.js (inclusive no filtro que busca
// pickingOrder no proprio Zen). Virou cadastro (tabela
// perfis_separacao) com rotas GET/POST/DELETE abaixo (espelhando o
// mesmo padrao usado em /nf-devolucao/perfis-fiscais) e uma tela
// propria (Sistema > Perfis de separacao) - sem precisar de deploy
// pra adicionar um perfil novo. A condicao "reservation.status==
// APPROVED" continua fixa no poller, so o perfil virou configuravel.
const express = require('express');
const pool = require('../db');
const { zenErpGet, zenErpPost, executarCiclo, sincronizarAlocacaoJaFeita, buscarItensDoPedido, consultarPickingOrderNoZen, ETAPAS_RESTAURAVEIS, importarOrdemPorNumero } = require('../poller');
const erp = require('../erp'); // camada única do ERP
const { emHomologacao } = require('../tenant');
// Homologação (Sankhya, 22/12/2026): o Sankhya não tem ordem de separação nem reserva - a separação é só no
// WMS (alocação, baixa e movimentações do estoque do WMS) e todo o resto que era feito no Zen fica desligado.
const soWms = () => emHomologacao();
async function avancarSeTudoBipado(pedidoId) {
    const { rows } = await pool.query(
        `UPDATE pedidos SET etapa_separacao = 'estoque_alocado'
          WHERE id = $1 AND etapa_separacao = 'reserva_iniciada'
            AND NOT EXISTS (SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo')
          RETURNING id`, [pedidoId]);
    return rows.length > 0;
}
const { garantirEtiquetaMestre, etiquetaDoProduto, movimentarEtiquetaMestre, usaEtiquetaMestre } = require('../lib/etiqueta-mestre');
const { exigirCargo } = require('../auth');
const { prepararTransportadora } = require('../lib/transportadora');
const { gerarHtmlImpressaoOrdemSeparacao } = require('../lib/impressao');
const { gerarPdfOrdensSeparacao } = require('../lib/pdf-ordem-separacao');

// 24/11/2026: a folha da OS agora é um PDF gerado pelo próprio WMS.
// Se o PDF falhar por qualquer motivo, cai no relatório HTML do Zen
// (comportamento antigo) pra impressão nunca travar.
//
// Ordens "2x" (item separado por fora - mesma regra do selo na tela)
// marcadas com o aviso "Pedidos com peças do Almoxarifado" no PDF (desde 24/11/2026, 1 via só).
async function ordensDuasVias(numerosErp) {
    const { rows } = await pool.query(
        `SELECT p.numero_erp FROM pedidos p
          WHERE p.numero_erp = ANY($1::text[])
            AND EXISTS (SELECT 1 FROM itens_pedido ip LEFT JOIN produtos pr ON pr.id = ip.produto_id
                         WHERE ip.pedido_id = p.id AND (ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false)))`,
        [numerosErp]
    );
    return new Set(rows.map((r) => String(r.numero_erp)));
}

async function gerarImpressao(numerosErp) {
    const numeros = (Array.isArray(numerosErp) ? numerosErp : [numerosErp]).map(String);
    const duasVias = await ordensDuasVias(numeros).catch(() => new Set());
    try {
        const pdf = await gerarPdfOrdensSeparacao(numeros, { duasVias });
        return { pdf: pdf.toString('base64') };
    } catch (erroPdf) {
        console.error('[impressao] PDF próprio falhou, usando o relatório do Zen:', erroPdf?.response?.data || erroPdf.message);
        return { html: await gerarHtmlImpressaoOrdemSeparacao(numeros) };
    }
}
const { origemDoSaldo, mensagemSemSaldo } = require('../lib/deposito-zen');
const { identidadeZen } = require('../lib/zen-serial');
const { concluirBaixaEstoque } = require('../lib/baixa-estoque');
const { flagAtiva } = require('../lib/feature-flags');

// ============================================================
// ALOCAÇÃO NO ZEN EM LOTE (26/11/2026, pedido do Dhiefferton): com a função
// 'alocacao_zen_em_lote' ligada, o bipe só registra no WMS e guarda o que
// falta alocar em alocacoes_zen_pendentes; no fim (último item bipado) o
// coletor chama POST /:pedidoId/alocar-pendentes, que aloca tudo na reserva
// do Zen (uma consulta de saldo por SKU, alocações em paralelo de 4 em 4,
// em lotes com limite de tempo). finalizar-reserva também tenta antes de
// fechar, e nunca fecha com alocação pendente.
// ============================================================
let pendentesPromessa = null;
function garantirPendentes() {
    if (!pendentesPromessa) {
        pendentesPromessa = pool.query(`
            CREATE TABLE IF NOT EXISTS alocacoes_zen_pendentes (
                id                     BIGSERIAL PRIMARY KEY,
                pedido_id              UUID NOT NULL,
                item_id                UUID NOT NULL,
                produto_id             UUID,
                sku                    TEXT NOT NULL,
                unidade_serializada_id UUID,
                numero_serie           TEXT,
                filtro                 TEXT,
                rotulo                 TEXT,
                stock_id               BIGINT,
                tentativas             INTEGER NOT NULL DEFAULT 0,
                erro                   TEXT,
                processando_ate        TIMESTAMPTZ,
                alocado_em             TIMESTAMPTZ,
                zen_stock_id           BIGINT,
                cancelado_em           TIMESTAMPTZ,
                operador               TEXT,
                criado_em              TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS idx_aloc_pend_pedido ON alocacoes_zen_pendentes (pedido_id) WHERE alocado_em IS NULL AND cancelado_em IS NULL;
            ALTER TABLE alocacoes_zen_pendentes ADD COLUMN IF NOT EXISTS quantidade INTEGER NOT NULL DEFAULT 1;
            ALTER TABLE alocacoes_zen_pendentes ADD COLUMN IF NOT EXISTS por_quantidade BOOLEAN NOT NULL DEFAULT false;
        `).catch((erro) => { pendentesPromessa = null; throw erro; });
    }
    return pendentesPromessa;
}

async function contarPendentes(pedidoId) {
    try {
        await garantirPendentes();
        const { rows } = await pool.query(
            `SELECT count(*)::int AS n, count(*) FILTER (WHERE erro IS NOT NULL)::int AS com_erro
               FROM alocacoes_zen_pendentes WHERE pedido_id = $1 AND alocado_em IS NULL AND cancelado_em IS NULL`, [pedidoId]);
        return rows[0];
    } catch {
        return { n: 0, com_erro: 0 };
    }
}

const ETAPAS_SEM_ALOCACAO = ['revertido_no_zen', 'processado_externamente', 'concluido_no_erp', 'nota_liberada', 'embarque_liberado'];

async function emParalelo(itens, limite, fn) {
    const fila = [...itens];
    await Promise.all(Array.from({ length: Math.min(limite, fila.length) }, async () => {
        while (fila.length) await fn(fila.shift());
    }));
}

// ============================================================
// Almoxarifado no WMS (25/11/2026, função 'separacao_almoxarifado_wms'): peça sem serial
// do almoxarifado é bipada pela caixa bin + quantidade. Aqui a alocação no Zen dessa
// quantidade: soma o que a reserva JÁ tem desse SKU (o Zen às vezes liga estoque sozinho)
// e só aloca o que falta pra chegar no que o WMS separou, a partir de linhas livres do
// endereço cadastrado no produto (produtos.endereco_picking, os PE...), que é o mesmo endereço
// do Zen (26/11/2026, a pedido do Dhiefferton). Cada alocação é
// conferida relendo o total reservado do SKU - nunca conta como feito sem o Zen confirmar.
// ============================================================
const FILTRO_ALMOX_ZEN = (endereco) => `address.code=='${String(endereco || '').trim().replace(/'/g, '')}'`;

// Produto do almoxarifado (PEC/ALM)? Devolve { endereco } (endereço do produto, pode vir null) ou null.
async function produtoDoAlmoxarifado(produtoId) {
    const { rows } = await pool.query(
        `SELECT COALESCE(separado_pelo_almoxarifado, false) AND COALESCE(to_jsonb(produtos) ->> 'deposito', '') IN ('PEC', 'ALM') AS almox,
                NULLIF(trim(to_jsonb(produtos) ->> 'endereco_picking'), '') AS endereco
           FROM produtos WHERE id = $1`, [produtoId]).catch(() => ({ rows: [] }));
    return rows[0]?.almox ? { endereco: rows[0].endereco } : null;
}

// Origem do saldo no Zen para serial nosso de produto do almoxarifado: o endereço do produto.
async function origemAlmoxarifado(produtoId) {
    const almox = await produtoDoAlmoxarifado(produtoId);
    if (!almox) return null;
    if (!almox.endereco) return { bloqueio: 'Produto do almoxarifado sem endereço cadastrado no WMS - cadastre o endereço (PE...) no produto antes de bipar.' };
    return { filtro: FILTRO_ALMOX_ZEN(almox.endereco), deposito: null, rotulo: almox.endereco };
}

async function reservadoNoZen(reservationId, sku) {
    const linhas = (await erp.estoque.linhas({ q: `reservation.id==${reservationId};productPacking.product.code=='${sku}'`, max: 200 })).data || [];
    return linhas.reduce((t, l) => t + (Number(l.quantity) || 0), 0);
}

async function alocarPorQuantidade(pedido, r) {
    const reservaId = Number(pedido.reservation_id);
    const it = (await pool.query(`SELECT quantidade_separada FROM itens_pedido WHERE id = $1`, [r.item_id])).rows[0];
    const alvo = Number(it?.quantidade_separada || 0);
    let jaTem = await reservadoNoZen(reservaId, r.sku);
    if (jaTem < alvo) {
        const linhas = (await erp.estoque.linhas({
            q: `reservation.id==0;${r.filtro};type==REGULAR;productPacking.product.code=='${r.sku}'`, max: 50,
        })).data || [];
        for (const linha of linhas) {
            const falta = alvo - jaTem;
            if (falta <= 0) break;
            const n = Math.min(falta, Number(linha.quantity) || 0);
            if (n <= 0) continue;
            try {
                await erp.reservas.alocar(reservaId, linha.id, n, {});
            } catch (e) {
                // pode ter alocado mesmo com erro/timeout: confere abaixo
                console.warn(`[almox-zen] pedido ${pedido.numero_erp} ${r.sku}: erro ao alocar ${n} da linha ${linha.id}, conferindo`, e?.response?.data || e.message);
            }
            const depois = await reservadoNoZen(reservaId, r.sku);
            if (depois <= jaTem) throw new Error(`o Zen não confirmou a alocação de ${n} un. da linha ${linha.id}`);
            jaTem = depois;
        }
        if (jaTem < alvo) throw new Error(`sem saldo livre no endereço ${r.rotulo || '?'} do Zen (reserva tem ${jaTem} de ${alvo})`);
    }
    await pool.query(`UPDATE alocacoes_zen_pendentes SET alocado_em = now(), processando_ate = NULL, erro = NULL WHERE id = $1`, [r.id]);
    // as outras linhas pendentes do mesmo item ficam cobertas também (o alvo é o total do item)
    await pool.query(
        `UPDATE alocacoes_zen_pendentes SET alocado_em = now(), processando_ate = NULL, erro = NULL
          WHERE item_id = $1 AND por_quantidade AND alocado_em IS NULL AND cancelado_em IS NULL`, [r.item_id]);
}

// ------------------------------------------------------------
// Conferência da reserva no Zen (10/12/2026, OS 53836): depois de alocar, o Zen às vezes reserva
// a MAIS (chamada que respondeu erro mas gravou e foi repetida; ou a linha inteira em vez da parte
// pedida) ou a MENOS. Compara, por SKU bipado no coletor, o total reservado no Zen com o que o WMS
// alocou: sobra -> devolve a diferença para o estoque livre (reservationOpAllocateStockRevert);
// falta -> volta para a fila de alocação. Tudo fica registrado em alocacao_conferencias e o coletor
// avisa o colaborador. Peças do almoxarifado por quantidade (outro caminho) ficam de fora.
// Desligar: ALOCACAO_CONFERENCIA_DESLIGADA=1.
// ------------------------------------------------------------
let conferenciasPromessa = null;
function garantirConferencias() {
    if (!conferenciasPromessa) {
        conferenciasPromessa = pool.query(`
            CREATE TABLE IF NOT EXISTS alocacao_conferencias (
                id BIGSERIAL PRIMARY KEY, pedido_id UUID NOT NULL, sku TEXT NOT NULL,
                esperado INTEGER NOT NULL, reservado INTEGER NOT NULL, acao TEXT NOT NULL, detalhe TEXT,
                criado_em TIMESTAMPTZ NOT NULL DEFAULT now());
            CREATE INDEX IF NOT EXISTS idx_aloc_conf_pedido ON alocacao_conferencias (pedido_id, criado_em DESC);
        `).catch((e) => { conferenciasPromessa = null; throw e; });
    }
    return conferenciasPromessa;
}

async function conferirReservaNoZen(pedido) {
    if (process.env.ALOCACAO_CONFERENCIA_DESLIGADA === '1' || !pedido.reservation_id) return [];
    await garantirConferencias();
    const { rows: esperados } = await pool.query(
        `SELECT sku, SUM(quantidade) FILTER (WHERE alocado_em IS NOT NULL)::int AS alocado,
                COUNT(*) FILTER (WHERE alocado_em IS NULL)::int AS pendentes, BOOL_OR(por_quantidade) AS por_qtd,
                ARRAY_AGG(DISTINCT zen_stock_id) FILTER (WHERE zen_stock_id IS NOT NULL) AS linhas
           FROM alocacoes_zen_pendentes WHERE pedido_id = $1 AND cancelado_em IS NULL GROUP BY sku`, [pedido.id]);
    const conferir = esperados.filter((e) => !e.por_qtd && e.pendentes === 0 && e.alocado > 0);
    if (!conferir.length) return [];
    // Linhas reservadas no Zen para esses SKUs (lotes de 25 SKUs, OU do RSQL com vírgula)
    const reservadas = [];
    for (let i = 0; i < conferir.length; i += 25) {
        const lote = conferir.slice(i, i + 25);
        const ou = lote.map((e) => `productPacking.product.code=='${e.sku}'`).join(',');
        for (let first = 0; first < 5000; first += 500) {
            const lista = (await erp.estoque.linhas({ q: `reservation.id==${pedido.reservation_id};(${ou})`, first, max: 500 })).data || [];
            reservadas.push(...lista);
            if (lista.length < 500) break;
        }
    }
    const porSku = new Map();
    for (const l of reservadas) {
        const sku = l.productPacking?.product?.code;
        if (!sku) continue;
        if (!porSku.has(sku)) porSku.set(sku, []);
        porSku.get(sku).push(l);
    }
    const avisos = [];
    const registrar = (sku, esperado, reservado, acao, detalhe) => {
        avisos.push({ sku, esperado, reservado, acao, detalhe });
        return pool.query(`INSERT INTO alocacao_conferencias (pedido_id, sku, esperado, reservado, acao, detalhe) VALUES ($1, $2, $3, $4, $5, $6)`,
            [pedido.id, sku, esperado, reservado, acao, detalhe]).catch(() => {});
    };
    for (const e of conferir) {
        const linhas = porSku.get(e.sku) || [];
        const reservado = Math.round(linhas.reduce((a, l) => a + (Number(l.quantity) || 0), 0));
        const diff = reservado - e.alocado;
        if (diff === 0) continue;
        if (diff > 0) {
            // Sobra: devolve primeiro de linhas que o WMS não usou, depois das outras
            const nossas = new Set((e.linhas || []).map(String));
            const ordem = [...linhas].sort((a, b) => Number(nossas.has(String(a.id))) - Number(nossas.has(String(b.id))));
            let falta = diff;
            let devolvido = 0;
            const erros = [];
            for (const l of ordem) {
                if (falta <= 0) break;
                const q = Math.min(falta, Math.floor(Number(l.quantity) || 0));
                if (q <= 0) continue;
                try {
                    await erp.reservas.desalocar(pedido.reservation_id, l.id, q, {});
                    falta -= q; devolvido += q;
                } catch (err) {
                    erros.push(err?.response?.data?.message || err.message);
                }
            }
            await registrar(e.sku, e.alocado, reservado, falta > 0 ? 'sobra_nao_devolvida' : 'sobra_devolvida',
                falta > 0 ? `O Zen reservou ${reservado} e o separado é ${e.alocado}. Devolvi ${devolvido}; falta devolver ${falta} na reserva do Zen.${erros.length ? ` Erro: ${erros[0]}` : ''}`
                    : `O Zen reservou ${reservado} e o separado é ${e.alocado}. As ${devolvido} a mais voltaram para o estoque livre.`);
        } else {
            // Falta: volta para a fila (no máximo 2 vezes por SKU, depois só avisa)
            const { rows: [{ n }] } = await pool.query(
                `SELECT COUNT(*)::int AS n FROM alocacao_conferencias WHERE pedido_id = $1 AND sku = $2 AND acao = 'falta_realocar'`, [pedido.id, e.sku]);
            const qtd = -diff;
            if (n >= 2) {
                await registrar(e.sku, e.alocado, reservado, 'falta_sem_solucao',
                    `O Zen tem ${reservado} reservado(s) e o separado é ${e.alocado}: faltam ${qtd}. Já tentei realocar 2 vezes - confira a reserva no Zen.`);
                continue;
            }
            // 22/12/2026: serial do Zen marcado como alocado mas cuja linha NÃO está na reserva (desalocado no Zen):
            // volta para a fila pela própria linha do serial (antes só serial "nosso" voltava).
            const naReserva = new Set(linhas.map((l) => String(l.id)));
            const { rows: zenFora } = await pool.query(
                `SELECT id FROM alocacoes_zen_pendentes WHERE pedido_id = $1 AND sku = $2 AND alocado_em IS NOT NULL AND cancelado_em IS NULL
                    AND stock_id IS NOT NULL AND NOT (COALESCE(zen_stock_id, stock_id)::text = ANY($3::text[]))
                  ORDER BY id LIMIT $4`, [pedido.id, e.sku, [...naReserva], qtd]);
            if (zenFora.length) {
                await pool.query(`UPDATE alocacoes_zen_pendentes SET alocado_em = NULL, zen_stock_id = NULL, tentativas = 0, erro = NULL,
                                         processando_ate = NULL WHERE id = ANY($1::bigint[])`, [zenFora.map((r) => r.id)]);
                await registrar(e.sku, e.alocado, reservado, 'falta_realocar',
                    `O Zen tem ${reservado} reservado(s) e o separado é ${e.alocado}: ${zenFora.length} serial(is) do Zen voltaram para a fila de alocação.`);
                if (zenFora.length >= qtd) continue;
            }
            const { rows: modelo } = await pool.query(
                `SELECT * FROM alocacoes_zen_pendentes WHERE pedido_id = $1 AND sku = $2 AND alocado_em IS NOT NULL AND cancelado_em IS NULL AND stock_id IS NULL
                  ORDER BY id DESC LIMIT 1`, [pedido.id, e.sku]);
            if (!modelo.length) {
                await registrar(e.sku, e.alocado, reservado, 'falta_sem_solucao', `O Zen tem ${reservado} reservado(s) e o separado é ${e.alocado}: faltam ${qtd}. Confira a reserva no Zen.`);
                continue;
            }
            const m = modelo[0];
            await pool.query(
                `INSERT INTO alocacoes_zen_pendentes (pedido_id, item_id, produto_id, sku, filtro, rotulo, operador, quantidade)
                 SELECT $1, $2, $3, $4, $5, $6, 'Conferência da reserva', 1 FROM generate_series(1, $7)`,
                [pedido.id, m.item_id, m.produto_id, e.sku, m.filtro, m.rotulo, qtd - zenFora.length]);
            await registrar(e.sku, e.alocado, reservado, 'falta_realocar',
                `O Zen tem ${reservado} reservado(s) e o separado é ${e.alocado}: faltam ${qtd}. Voltaram para a fila de alocação.`);
        }
    }
    return avisos;
}

async function processarAlocacoesPendentes(pedido, { limite = 40, orcamentoMs = 20000 } = {}) {
    await garantirPendentes();
    const inicio = Date.now();
    const resultado = { alocados: 0, cancelados: 0, erros: [] };
    if (ETAPAS_SEM_ALOCACAO.includes(pedido.etapa_separacao)) {
        await pool.query(`UPDATE alocacoes_zen_pendentes SET cancelado_em = now(), erro = 'pedido encerrado/revertido'
                           WHERE pedido_id = $1 AND alocado_em IS NULL AND cancelado_em IS NULL`, [pedido.id]);
        return { ...resultado, pendentes: 0, comErro: 0, pedidoCompleto: false };
    }
    const { rows: lote } = await pool.query(
        `UPDATE alocacoes_zen_pendentes SET processando_ate = now() + interval '3 minutes'
          WHERE id IN (SELECT id FROM alocacoes_zen_pendentes
                        WHERE pedido_id = $1 AND alocado_em IS NULL AND cancelado_em IS NULL
                          AND (processando_ate IS NULL OR processando_ate < now())
                        -- menos tentativas primeiro (27/11/2026, pedido 52166): antes era só ORDER BY id e as
                        -- linhas mais antigas que sempre falham (ex.: SKU sem saldo livre no MAQ) ocupavam o lote
                        -- inteiro a cada rodada - os outros SKUs do pedido nunca eram tentados.
                        ORDER BY tentativas, id LIMIT $2 FOR UPDATE SKIP LOCKED)
          RETURNING *`, [pedido.id, limite]);

    const soltar = (id, erro) => pool.query(
        `UPDATE alocacoes_zen_pendentes SET processando_ate = NULL, tentativas = tentativas + 1, erro = $2 WHERE id = $1`, [id, erro]);
    const cancelar = (id, motivo) => pool.query(
        `UPDATE alocacoes_zen_pendentes SET processando_ate = NULL, cancelado_em = now(), erro = $2 WHERE id = $1`, [id, motivo]);

    // 1) descarta o que deixou de valer (serial voltou ao estoque, item zerado...)
    // (2 consultas para o lote todo, em vez de 2 por linha)
    const idsUn = [...new Set(lote.map((r) => r.unidade_serializada_id).filter(Boolean))];
    const idsIt = [...new Set(lote.map((r) => r.item_id).filter(Boolean))];
    const statusUn = new Map(idsUn.length ? (await pool.query(
        `SELECT id, status FROM unidades_serializadas WHERE id = ANY($1::uuid[])`, [idsUn])).rows.map((x) => [String(x.id), x.status]) : []);
    const sepIt = new Map(idsIt.length ? (await pool.query(
        `SELECT id, quantidade_separada FROM itens_pedido WHERE id = ANY($1::uuid[])`, [idsIt])).rows.map((x) => [String(x.id), Number(x.quantidade_separada)]) : []);
    const validos = [];
    for (const r of lote) {
        if (r.unidade_serializada_id && statusUn.get(String(r.unidade_serializada_id)) !== 'separado') {
            await cancelar(r.id, 'serial não está mais separado'); resultado.cancelados += 1; continue;
        }
        if (!(sepIt.get(String(r.item_id)) > 0)) { await cancelar(r.id, 'item do pedido zerado'); resultado.cancelados += 1; continue; }
        validos.push(r);
    }

    // 1.4) endereço SEMPRE do cadastro atual do produto (03/12/2026, pedido do Dhiefferton): a linha
    // pendente guardava o endereço do momento do bipe; se o cadastro do produto mudava depois, a
    // alocação ficava presa procurando o endereço antigo ("sem saldo livre no endereço PE... do Zen").
    // Só para alocação por endereço (almoxarifado); origem por depósito (MAQ etc.) fica como está.
    const enderecoAtual = new Map();
    for (const r of validos) {
        if (!r.produto_id || !/^address\.code==/.test(String(r.filtro || ''))) continue;
        if (!enderecoAtual.has(String(r.produto_id))) {
            enderecoAtual.set(String(r.produto_id), await origemAlmoxarifado(r.produto_id).catch(() => null));
        }
        const atual = enderecoAtual.get(String(r.produto_id));
        if (atual?.filtro && atual.filtro !== r.filtro) {
            console.log(`[almox-zen] pedido ${pedido.numero_erp} ${r.sku}: endereço mudou no cadastro ${r.rotulo} -> ${atual.rotulo}`);
            r.filtro = atual.filtro; r.rotulo = atual.rotulo;
            await pool.query(`UPDATE alocacoes_zen_pendentes SET filtro = $2, rotulo = $3 WHERE id = $1`, [r.id, atual.filtro, atual.rotulo]);
        }
    }

    // 1.5) peças do almoxarifado sem serial (por quantidade) têm caminho próprio
    const porQuantidade = validos.filter((r) => r.por_quantidade);
    const itensFeitos = new Set();
    for (const r of porQuantidade) {
        // uma linha por item basta: o alvo é o total separado do item (as outras são cobertas junto)
        if (itensFeitos.has(r.item_id)) { await pool.query(`UPDATE alocacoes_zen_pendentes SET processando_ate = NULL WHERE id = $1`, [r.id]); continue; }
        itensFeitos.add(r.item_id);
        if (Date.now() - inicio > orcamentoMs) { await pool.query(`UPDATE alocacoes_zen_pendentes SET processando_ate = NULL WHERE id = $1`, [r.id]); continue; }
        try {
            await alocarPorQuantidade(pedido, r);
            resultado.alocados += 1;
        } catch (e) {
            const det = e?.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : e.message;
            await soltar(r.id, det);
            resultado.erros.push(`${r.sku}: ${det}`);
        }
    }

    // 2) acha a linha do Zen de cada um: serial de fábrica = a própria linha; serial nosso = linha livre do SKU (1 consulta por SKU+origem)
    const pares = [];
    const grupos = new Map();
    for (const r of validos.filter((x) => !x.por_quantidade)) {
        if (r.stock_id) {
            try {
                let linha = (await erp.estoque.linhas({ q: `id==${r.stock_id}`, max: 1 })).data?.[0];
                // 16/12/2026: ao reservar (no Zen ou por fora) o Zen pode trocar o id da linha do serial.
                // Sem a linha antiga, procura o mesmo serial do SKU e segue com a linha nova.
                const serialZen = String(r.numero_serie || '').replace(/^#/, '').trim();
                if (!linha && serialZen) {
                    linha = (await erp.estoque.linhas({
                        q: `serial.code=='${serialZen.replace(/'/g, '')}';productPacking.product.code=='${r.sku}'`, max: 5,
                    })).data?.find((l) => String(l.serial?.code || '').trim() === serialZen) || null;
                    if (linha) await pool.query(`UPDATE alocacoes_zen_pendentes SET stock_id = $2 WHERE id = $1`, [r.id, linha.id]);
                }
                // Nem pelo serial: se a reserva do pedido no Zen já tem o SKU na quantidade que o WMS separou
                // (alocado por fora, direto no Zen), conta como alocado em vez de travar para sempre.
                if (!linha && pedido.reservation_id) {
                    const naReserva = (await erp.estoque.linhas({
                        q: `reservation.id==${pedido.reservation_id};productPacking.product.code=='${r.sku}'`, max: 200,
                    })).data || [];
                    const reservado = naReserva.reduce((t, l) => t + (Number(l.quantity) || 0), 0);
                    const { rows: [{ n: jaAlocados }] } = await pool.query(
                        `SELECT count(*)::int AS n FROM alocacoes_zen_pendentes
                          WHERE pedido_id = $1 AND sku = $2 AND alocado_em IS NOT NULL AND cancelado_em IS NULL`, [pedido.id, r.sku]);
                    if (reservado >= jaAlocados + 1) {
                        await pool.query(`UPDATE alocacoes_zen_pendentes SET alocado_em = now(), processando_ate = NULL, erro = NULL,
                                                 zen_stock_id = $2 WHERE id = $1`, [r.id, naReserva[0]?.id || null]);
                        console.log(`[separacao] pedido ${pedido.numero_erp} ${r.sku} ${r.numero_serie || ''}: linha trocada no Zen, reserva já tem ${reservado} - contado como alocado`);
                        resultado.alocados += 1; continue;
                    }
                }
                if (linha && linha.type && linha.type !== 'REGULAR' && serialZen) {
                    const regular = (await erp.estoque.linhas({
                        q: `serial.code=='${serialZen.replace(/'/g, '')}';productPacking.product.code=='${r.sku}';type==REGULAR`, max: 5,
                    })).data?.find((l) => String(l.serial?.code || '').trim() === serialZen);
                    if (regular) { linha = regular; await pool.query(`UPDATE alocacoes_zen_pendentes SET stock_id = $2 WHERE id = $1`, [r.id, regular.id]); }
                }
                if (!linha) { await soltar(r.id, 'linha do serial não existe mais no Zen'); resultado.erros.push(`${r.sku} ${r.numero_serie || ''}: linha não existe mais no Zen`); continue; }
                if (Number(linha.reservation?.id) === Number(pedido.reservation_id)) {
                    await pool.query(`UPDATE alocacoes_zen_pendentes SET alocado_em = now(), processando_ate = NULL, zen_stock_id = $2, erro = NULL WHERE id = $1`, [r.id, linha.id]);
                    resultado.alocados += 1; continue;
                }
                if (linha.reservation?.id) { await soltar(r.id, 'serial já reservado em outra reserva no Zen'); resultado.erros.push(`${r.sku} #${r.numero_serie}: já reservado em outra reserva no Zen`); continue; }
                pares.push([r, linha]);
            } catch (e) { await soltar(r.id, e.message); resultado.erros.push(`${r.sku}: ${e.message}`); }
        } else {
            const chave = `${r.sku}|${r.filtro}`;
            if (!grupos.has(chave)) grupos.set(chave, []);
            grupos.get(chave).push(r);
        }
    }
    // Serial nosso (sem stock_id): pega as linhas livres do SKU no endereço e aloca em BLOCOS -
    // uma chamada por linha do Zen com quantity = quantas unidades cabem nela (27/11/2026, pedido 52166).
    // Antes era 1 chamada por unidade e 1 unidade por linha: linha do Zen com quantidade > 1 (produto sem
    // serial no Zen, ex.: arame, combo) só rendia 1 unidade por rodada e o resto dava "sem saldo livre".
    const blocos = pares.map(([r, linha]) => ({ linha, rows: [r] })); // serial de fábrica: 1 por linha
    for (const lista of grupos.values()) {
        const { sku, filtro, rotulo } = lista[0];
        let linhas = [];
        try {
            linhas = (await erp.estoque.linhas({
                q: `reservation.id==0;${filtro};type==REGULAR;productPacking.product.code=='${sku}'`, max: Math.min(200, Math.max(lista.length, 50)),
            })).data || [];
        } catch (e) {
            for (const r of lista) await soltar(r.id, e.message);
            resultado.erros.push(`${sku}: falha ao consultar saldo no Zen (${e.message})`);
            continue;
        }
        let i = 0;
        for (const linha of linhas) {
            if (i >= lista.length) break;
            const cabe = Math.min(Math.floor(Number(linha.quantity) || 0), lista.length - i);
            if (cabe <= 0) continue;
            blocos.push({ linha, rows: lista.slice(i, i + cabe) });
            i += cabe;
        }
        const semLinha = lista.slice(i);
        for (const r of semLinha) await soltar(r.id, `sem saldo livre no ${rotulo || 'MAQ'} do Zen`);
        if (semLinha.length) {
            // Onde está o saldo livre do SKU no Zen (fora do endereço que a alocação usa)? Ajuda a achar
            // a causa na hora - ex.: unidades ainda no RECEBIMENTO, em AVA/VER, ou em outro endereço.
            let ondeEsta = '';
            try {
                const outras = (await erp.estoque.linhas({
                    q: `reservation.id==0;type==REGULAR;productPacking.product.code=='${sku}'`, max: 500,
                })).data || [];
                const porEndereco = new Map();
                for (const l of outras) {
                    const cod = l.address?.code || '?';
                    if (cod === (rotulo || 'MAQ')) continue;
                    porEndereco.set(cod, (porEndereco.get(cod) || 0) + Number(l.quantity || 0));
                }
                if (porEndereco.size) ondeEsta = ` - livre em outros endereços: ${[...porEndereco].map(([c, q]) => `${c} ${q}`).join(', ')}`;
            } catch { /* só diagnóstico */ }
            resultado.erros.push(`${sku}: faltou saldo livre no ${rotulo || 'MAQ'} do Zen para ${semLinha.length} unidade(s)${ondeEsta}`);
        }
    }

    // 3) aloca: 1 chamada por bloco (linha do Zen), 6 em paralelo, respeitando o limite de tempo
    const devolver = (rows) => pool.query(`UPDATE alocacoes_zen_pendentes SET processando_ate = NULL WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
    await emParalelo(blocos, 6, async ({ linha, rows }) => {
        if (Date.now() - inicio > orcamentoMs) { await devolver(rows); return; }
        const qtd = rows.length;
        const qtdLinha = Number(linha.quantity) || 0;
        try {
            await chamarComVerificacao(
                () => erp.reservas.alocar(pedido.reservation_id, linha.id, qtd, {}),
                // Conferência depois de erro/timeout: a linha inteira foi pra reserva, ou ficou com a quantidade reduzida
                () => erp.estoque.linhas({ q: `id==${linha.id}`, max: 1 }).then((x) => {
                    const l = x.data?.[0];
                    if (!l) return qtd >= qtdLinha ? 'ok' : null;
                    if (Number(l.reservation?.id) === Number(pedido.reservation_id)) return 'ok';
                    return qtd < qtdLinha && Number(l.quantity) === qtdLinha - qtd ? 'ok' : null;
                }),
                'ok'
            );
            await pool.query(
                `UPDATE alocacoes_zen_pendentes SET alocado_em = now(), processando_ate = NULL, zen_stock_id = $2, erro = NULL WHERE id = ANY($1::bigint[])`,
                [rows.map((r) => r.id), linha.id]);
            const ident = identidadeZen(linha);
            for (const r of rows) {
                await pool.query(
                    `UPDATE movimentacoes SET zen_stock_id = $3, serial_zen = $4
                      WHERE id = (SELECT id FROM movimentacoes WHERE tipo = 'separacao' AND destino_tipo = 'pedido' AND destino_id = $1
                                    AND numero_serie_snapshot = $2 AND zen_stock_id IS NULL ORDER BY criado_em DESC LIMIT 1)`,
                    [pedido.id, r.numero_serie, ident.zenStockId, ident.serialZen]).catch(() => {});
            }
            resultado.alocados += qtd;
        } catch (e) {
            const det = e?.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : e.message;
            console.error(`[alocacao-lote] pedido ${pedido.numero_erp} ${rows[0].sku} (${qtd} un, linha ${linha.id}):`, det);
            for (const r of rows) await soltar(r.id, `falha ao alocar no Zen: ${det}`);
            resultado.erros.push(`${rows[0].sku}: falha ao alocar ${qtd} unidade(s) no Zen`);
        }
    });

    let { n, com_erro } = await contarPendentes(pedido.id);
    // Conferência do total reservado no Zen x alocado pelo WMS (sobra devolve, falta volta para a fila)
    let conferencia = [];
    // Só confere quando esta rodada alocou algo, com a reserva ainda aberta no WMS (nunca depois de finalizar)
    // 22/12/2026: confere também quando nada foi alocado nesta rodada (ex.: "Alocar no Zen" com tudo marcado como
    // alocado no WMS mas parcial no Zen) - a falta volta para a fila e é alocada na próxima rodada.
    if (n === 0 && ['reserva_iniciada', 'estoque_alocado'].includes(pedido.etapa_separacao)) {
        try { conferencia = await conferirReservaNoZen(pedido); }
        catch (e) { console.error(`[conferencia-reserva] pedido ${pedido.numero_erp}:`, e?.response?.data || e.message); }
        if (conferencia.some((c) => c.acao === 'falta_realocar')) ({ n, com_erro } = await contarPendentes(pedido.id));
    }
    let pedidoCompleto = false;
    if (n === 0) {
        const { rows } = await pool.query(
            `UPDATE pedidos SET etapa_separacao = 'estoque_alocado'
              WHERE id = $1 AND etapa_separacao = 'reserva_iniciada'
                AND NOT EXISTS (SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo')
              RETURNING id`, [pedido.id]);
        pedidoCompleto = rows.length > 0;
    }
    return { ...resultado, pendentes: n, comErro: com_erro, pedidoCompleto, conferencia };
}

const router = express.Router();

async function buscarPedido(pedidoId) {
const { rows } = await pool.query(
`SELECT id, numero_erp, criado_em, reservation_id, outgoing_list_id, etapa_separacao,
foto_separacao_base64, fotos_separacao_base64, volume_id, volume_quantidade,
transportadora_nome, cliente_nome, perfil_separacao_codigo,
EXISTS (SELECT 1 FROM itens_pedido ip LEFT JOIN produtos pr ON pr.id = ip.produto_id WHERE ip.pedido_id = pedidos.id AND (ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false))) AS precisa_duas_vias,
(EXISTS (SELECT 1 FROM itens_pedido ip JOIN produtos pr ON pr.id = ip.produto_id WHERE ip.pedido_id = pedidos.id AND COALESCE(pr.separado_pelo_almoxarifado, false))
 AND NOT EXISTS (SELECT 1 FROM itens_pedido ip JOIN produtos pr ON pr.id = ip.produto_id WHERE ip.pedido_id = pedidos.id AND COALESCE(pr.separado_pelo_almoxarifado, false) AND ip.quantidade_separada < ip.quantidade_x)) AS almox_concluido,
COALESCE((SELECT (to_jsonb(ps) ->> 'termina_ao_finalizar_reserva')::boolean FROM perfis_separacao ps WHERE ps.codigo = pedidos.perfil_separacao_codigo), false) AS termina_ao_finalizar_reserva,
COALESCE((SELECT to_jsonb(ps) ->> 'fluxo' FROM perfis_separacao ps WHERE ps.codigo = pedidos.perfil_separacao_codigo), 'expedicao') AS fluxo,
COALESCE((SELECT (to_jsonb(ps) ->> 'conferencia_embarque')::boolean FROM perfis_separacao ps WHERE ps.codigo = pedidos.perfil_separacao_codigo), true) AS conferencia_embarque
FROM pedidos WHERE id = $1`,
[pedidoId]
);
return rows[0] || null;
}

// Aproveita o retorno de prepararTransportadora (que ja busca o
// pedido de venda inteiro, ver lib/transportadora.js) pra cachear as
// duas tags mostradas nas listas de Separação/Conferência
// (pedidos.transportadora_nome e pedidos.cliente_nome) - sem chamada
// extra nenhuma ao ZenERP. COALESCE pra nunca apagar um valor ja
// cacheado com null, caso o resultado dessa vez so tenha trazido um
// dos dois campos. Best-effort: nunca trava quem chama.
function cachearTransportadoraECliente(resultado, pedidoId) {
if (!resultado?.transportadoraNome && !resultado?.clienteNome) return;
pool.query(
`UPDATE pedidos SET
transportadora_nome = COALESCE($1, transportadora_nome),
cliente_nome = COALESCE($2, cliente_nome)
WHERE id = $3`,
[resultado?.transportadoraNome || null, resultado?.clienteNome || null, pedidoId]
).catch((erro) => {
console.error('Falha ao cachear transportadora/cliente (não crítico):', erro);
});
}

function aguardar(ms) {
return new Promise((resolve) => setTimeout(resolve, ms));
}

// Roda uma chamada ao ZenERP. Se ela der erro, confere o status real
// do recurso antes de desistir - se ja estiver no status esperado
// (ou em algum dos status aceitos), engole o erro (a operacao
// aconteceu, so a resposta que nao voltou). Tenta a verificacao
// algumas vezes com espera entre elas, ja que o ZenERP pode ainda
// estar terminando de processar no instante do timeout.
async function chamarComVerificacao(chamada, conferirStatus, statusEsperado) {
try {
await chamada();
return;
} catch (erroChamada) {
const statusAceitos = Array.isArray(statusEsperado) ? statusEsperado : [statusEsperado];
// statusEsperado pode ser uma função (status) => boolean (03/12/2026)
const aceita = typeof statusEsperado === 'function' ? statusEsperado : (st) => statusAceitos.includes(st);
for (let tentativa = 0; tentativa < 3; tentativa++) {
if (tentativa > 0) {
await aguardar(2000);
}
const statusReal = await conferirStatus().catch(() => null);
if (aceita(statusReal)) {
return;
}
}
throw erroChamada;
}
}

// Registra 1 linha no historico de movimentacoes. E "best effort":
// se der erro, so loga no console e segue - nunca derruba a rota que
// chamou, ja que o historico e um registro auxiliar, nao a operacao
// principal.
async function registrarMovimentacao(dados) {
try {
const base = [
dados.produtoId,
dados.tipo,
dados.quantidade,
dados.origemTipo ?? null,
dados.origemId ?? null,
dados.destinoTipo ?? null,
dados.destinoId ?? null,
dados.operador ?? null,
dados.unidadeSerializadaId ?? null,
dados.numeroSerieSnapshot ?? null,
];
try {
// serial_zen / zen_stock_id (21/10/2026): linha do Zen usada nessa movimentacao (triangulacao
// com o serial nosso). Se as colunas ainda nao existirem no banco, grava sem elas.
await pool.query(
`INSERT INTO movimentacoes
(produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, destino_id, operador, unidade_serializada_id, numero_serie_snapshot, serial_zen, zen_stock_id)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
[...base, dados.serialZen ?? null, dados.zenStockId ?? null]
);
} catch (erroColunas) {
if (erroColunas?.code !== '42703') throw erroColunas;
await pool.query(
`INSERT INTO movimentacoes
(produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, destino_id, operador, unidade_serializada_id, numero_serie_snapshot)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
base
);
}
} catch (erro) {
console.error('Falha ao registrar movimentacao (nao critico):', erro);
}
}

// Baixa 1 unidade do estoque flutuante (unidades_picking, andar 1)
// desse produto - pega a posicao mais antiga que ainda tem saldo
// (FIFO por atualizado_em), e libera o endereco se ela zerar. E
// "best effort", igual o registrarMovimentacao acima: se o WMS nao
// tiver saldo interno registrado pra esse produto (reposicao feita
// antes dessa baixa existir, ou nunca reposto por aqui), so loga e
// segue - a bipagem ja aconteceu de verdade no ZenERP, nao faz
// sentido travar a separacao por causa de uma contagem interna
// desatualizada.
//
// CORRECAO 22/09/2026 (pedido 43857, reserva 47674 - 5 unidades a
// mais alocadas no ZenERP): o `pool.connect()` estava FORA do
// try/catch. Quando o pool do Postgres esgota (EMAXCONNSESSION -
// "max clients reached", limite de 15 no modo sessao do pooler do
// Supabase), essa chamada lança um erro que esse catch aqui dentro
// NUNCA pegava, porque ele so comeca depois. Esse erro escapava
// dessa funcao "best effort" e ia parar no catch(erroAlocacao) la
// na rota /bipar-serial, que existe pra desfazer a reserva local
// quando a alocacao no ZenERP realmente falha - so que a alocacao
// no ZenERP (passo anterior a essa chamada) já tinha sido
// confirmada com sucesso. Resultado: o WMS desfazia a propria
// contagem (unidade voltava pra 'em_estoque', quantidade_separada
// descia) enquanto o ZenERP ficava com a alocacao de verdade -
// exatamente o padrao "reserva no Zen com mais unidades do que o
// WMS acha que separou". Agora o connect() entra no try, entao
// qualquer falha aqui (esgotamento do pool ou qualquer outra) fica
// só dentro dessa funcao, nunca mais derruba a bipagem nem aciona o
// desfazimento indevido da reserva.
async function baixarEstoqueFlutuante(produtoId) {
let client;
try {
client = await pool.connect();
await client.query('BEGIN');
const { rows } = await client.query(
`SELECT id, endereco_id, quantidade FROM unidades_picking
 WHERE produto_id = $1 AND quantidade > 0
 ORDER BY atualizado_em ASC
 LIMIT 1
 FOR UPDATE`,
[produtoId]
);
if (rows.length === 0) {
await client.query('ROLLBACK');
console.warn(`Baixa do estoque flutuante: sem saldo interno registrado pro produto ${produtoId} (bipagem seguiu normalmente)`);
return;
}
const linha = rows[0];
if (Number(linha.quantidade) <= 1) {
await client.query(`DELETE FROM unidades_picking WHERE id = $1`, [linha.id]);
await client.query(`UPDATE enderecos SET status = 'livre' WHERE id = $1`, [linha.endereco_id]);
} else {
await client.query(
`UPDATE unidades_picking SET quantidade = quantidade - 1, atualizado_em = now() WHERE id = $1`,
[linha.id]
);
}
await client.query('COMMIT');
} catch (erro) {
if (client) {
await client.query('ROLLBACK').catch(() => {});
}
console.error('Falha ao baixar estoque flutuante (nao critico):', erro);
} finally {
if (client) client.release();
}
}

// POST /separacao-erp/sincronizar
// Forca uma rodada de sincronizacao com o ZenERP na hora, sem
// esperar o proximo ciclo automatico do polling. Usado pelo botao
// "Atualizar" da tela, ja que o polling automatico as vezes atrasa.
// Sem exigirCargo de propósito (22/09/2026) - a tela "Imprimir Ordem
// de Separação" foi liberada pra todos os colaboradores, não só
// picking (exigirLogin/bloquearEscritaSomenteLeitura, aplicados no
// mount do router em index.js, continuam valendo).
// 25/11/2026 (lentidao no "Atualizando..."): o ciclo completo do Zen leva bastante tempo e varios
// coletores apertando Atualizar ao mesmo tempo disparavam varios ciclos em paralelo, um atrapalhando
// o outro. Agora: um ciclo por vez (quem chega durante um ciclo espera o mesmo) e, se acabou de rodar
// (menos de SINCRONIZAR_INTERVALO_MIN_MS, padrao 60s), devolve na hora sem ir no Zen de novo.
let cicloEmAndamento = null;
let ultimoCicloFim = 0;
const SINCRONIZAR_INTERVALO_MIN_MS = Number(process.env.SINCRONIZAR_INTERVALO_MIN_MS || 60000);
router.post('/sincronizar', async (req, res) => {
try {
if (!cicloEmAndamento && Date.now() - ultimoCicloFim < SINCRONIZAR_INTERVALO_MIN_MS) {
return res.json({ status: 'recente' });
}
if (!cicloEmAndamento) {
cicloEmAndamento = Promise.resolve()
.then(() => executarCiclo())
.finally(() => { ultimoCicloFim = Date.now(); cicloEmAndamento = null; });
}
await cicloEmAndamento;
res.json({ status: 'sincronizado' });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao sincronizar com o ZenERP' });
}
});

// POST /separacao-erp/:pedidoId/preparar-transportadora
// Ponto 3 da tela "Imprimir Ordem de Separação" (09/09/2026): antes
// de imprimir, decide a transportadora certa pro pedido de venda
// vinculado (ver wms-api/lib/transportadora.js pras 3 regras e pro
// aviso importante sobre a gravacao ainda nao confirmada 100% ao
// vivo). Retorna sempre 200 com o resultado da tentativa (aplicado
// true/false + motivo) - nunca falha a chamada so porque a
// transportadora nao pode ser decidida ou gravada, ja que isso nao
// deve travar a impressao em si.
router.post('/:pedidoId/preparar-transportadora', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Pedido não encontrado' });
}

const resultado = await prepararTransportadora(pedido.numero_erp);

// Aproveita o resultado que ja veio pra cachear as tags mostradas
// nas listas (transportadora_nome + cliente_nome) - sem chamada
// extra no ZenERP, ja que prepararTransportadora ja buscou tudo
// acima. Best-effort: nao trava a resposta se essa gravacao falhar.
cachearTransportadoraECliente(resultado, pedido.id);

res.json(resultado);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao preparar transportadora' });
}
});

// POST /separacao-erp/:pedidoId/preparar-impressao
// Ponto 2 da tela "Imprimir Ordem de Separação" (09/09/2026): o
// botão "Imprimir" chama essa rota, que faz as 2 coisas combinadas
// com o usuário antes de mostrar a folha pra impressão:
//
// 1. Tenta ajustar a transportadora certa no pedido de venda
// vinculado (ponto 3 - ver wms-api/lib/transportadora.js). Isso é
// "best effort": nunca impede a impressão, só avisa no retorno se
// não conseguiu (o colaborador confere/ajusta manualmente no Zen
// se precisar).
// 2. Pede pro ZenERP gerar o relatório pronto da ordem de separação
// e já baixa o HTML dele aqui no backend (ver
// wms-api/lib/impressao.js pro formato confirmado ao vivo). O link
// assinado expira em 10 minutos, então é sempre gerado na hora.
//
// Devolve o HTML pronto (campo "html"), não o link cru - ajuste
// feito depois do primeiro teste real: só abrir o link do ZenERP
// numa aba não dá pra imprimir no coletor (sem teclado pra Ctrl+P).
// Com o HTML em mãos, o coletor escreve numa aba própria e manda
// window.print() por JavaScript.
//
// Diferente da transportadora, essa parte não tem alternativa manual
// equivalente aqui dentro do coletor - se falhar, a rota retorna
// erro mesmo (502), porque não tem como imprimir sem o relatório.
// Sem exigirCargo de propósito (22/09/2026) - ver comentário em
// /sincronizar acima.
router.post('/:pedidoId/preparar-impressao', async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Pedido não encontrado' });
}

const transportadora = await prepararTransportadora(pedido.numero_erp);

// Mesmo cache da rota /preparar-transportadora acima - aproveita o
// resultado que ja veio, sem chamada extra no ZenERP.
cachearTransportadoraECliente(transportadora, pedido.id);

let impressao;
try {
impressao = await gerarImpressao(pedido.numero_erp);
} catch (erroRelatorio) {
console.error(
`[impressao] Falha ao gerar o relatório de impressão da ordem ${pedido.numero_erp}:`,
erroRelatorio?.response?.data || erroRelatorio.message
);
return res.status(502).json({ erro: 'Falha ao gerar o relatório de impressão no ZenERP', transportadora });
}

// Ponto 5 (10/09/2026): marca como impressa assim que o HTML sai
// daqui com sucesso - é o sinal mais próximo que o backend tem de
// "a folha foi gerada pro colaborador" (não dá pra saber se ele de
// fato clicou em imprimir na janela depois, mas gerar o relatório
// já é o gesto que importa pra arquivar). Best-effort: se essa
// atualização falhar, não derruba a impressão em si.
pool.query(`UPDATE pedidos SET impresso_em = now() WHERE id = $1`, [pedido.id]).catch((erro) => {
console.error('Falha ao marcar pedido como impresso (não crítico):', erro);
});

res.json({ ...impressao, transportadora });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao preparar impressão' });
}
});

// POST /separacao-erp/imprimir-lote
// Ponto 6 da tela "Imprimir Ordem de Separação" (10/09/2026):
// seleção múltipla + "imprimir selecionados". Body: { pedidoIds: [...] }
//
// Reaproveita as mesmas 2 etapas do /:pedidoId/preparar-impressao
// (transportadora + relatório), mas gera 1 HTML SÓ pra todas as
// ordens de uma vez - a chamada do ZenERP (reportOpPrint) já aceita
// uma lista de ids (ver wms-api/lib/impressao.js), então o relatório
// combinado sai pronto de lá mesmo, sem precisar concatenar nada
// aqui. O coletor manda esse único HTML pra 1 janela e imprime tudo
// de uma vez (várias folhas/páginas na mesma impressão).
// Sem exigirCargo de propósito (22/09/2026) - ver comentário em
// /sincronizar acima.
router.post('/imprimir-lote', async (req, res) => {
const pedidoIds = Array.isArray(req.body?.pedidoIds) ? req.body.pedidoIds : [];
if (pedidoIds.length === 0) {
return res.status(400).json({ erro: 'Informe pedidoIds (lista com pelo menos 1 pedido)' });
}
try {
const { rows: pedidos } = await pool.query(
`SELECT id, numero_erp FROM pedidos WHERE id = ANY($1)`,
[pedidoIds]
);
if (pedidos.length === 0) {
return res.status(404).json({ erro: 'Nenhum dos pedidos informados foi encontrado' });
}

// Transportadora de cada pedido, em paralelo - best effort, cada
// um reporta o próprio resultado (não trava os outros se 1 falhar).
const transportadoras = await Promise.all(
pedidos.map(async (pedido) => {
const resultado = await prepararTransportadora(pedido.numero_erp).catch((erro) => ({
aplicado: false,
motivo: erro.message,
}));
// Mesmo cache das outras 2 rotas - aproveita o resultado que ja
// veio, sem chamada extra no ZenERP.
cachearTransportadoraECliente(resultado, pedido.id);
return { pedidoId: pedido.id, numeroErp: pedido.numero_erp, ...resultado };
})
);

let impressao;
try {
impressao = await gerarImpressao(pedidos.map((p) => p.numero_erp));
} catch (erroRelatorio) {
console.error(
'[impressao] Falha ao gerar o relatório de impressão em lote:',
erroRelatorio?.response?.data || erroRelatorio.message
);
return res.status(502).json({ erro: 'Falha ao gerar o relatório de impressão no ZenERP', transportadoras });
}

pool.query(`UPDATE pedidos SET impresso_em = now() WHERE id = ANY($1)`, [pedidos.map((p) => p.id)]).catch((erro) => {
console.error('Falha ao marcar pedidos como impressos (não crítico):', erro);
});

res.json({ ...impressao, transportadoras });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao preparar impressão em lote' });
}
});

// BAIXA_ESTOQUE (21/10/2026): perfil cadastrado com perfis_separacao.termina_ao_finalizar_reserva = true
// nao tem romaneio/nota - entra na fila mesmo sem outgoing_list_id e a ordem termina ao finalizar a
// reserva (etapa 'concluido_no_erp', ver finalizar-reserva). Perfil comum continua exigindo outgoing_list_id.
// GET /separacao-erp/fila
// Lista pedidos que ainda nao terminaram a separacao (qualquer
// etapa antes de volume_definido), do mais antigo pro mais novo.
//
// etapa_separacao tem 5 valores "terminais" que tiram o pedido da
// fila - faltava excluir 2 deles aqui (so nota_liberada e
// processado_externamente estavam na lista), o que fazia pedidos ja
// com embarque liberado (fluxo de Conferencia, ver
// conferencia-erp.js) ou ja concluidos direto no ZenERP (ver
// reconciliar-erp.js) ficarem aparecendo na fila por engano:
// - nota_liberada: nota fiscal emitida (fim do fluxo de Separacao)
// - embarque_liberado: conferencia bipou os volumes e liberou o
// embarque (fluxo de Conferencia, vem depois de nota_liberada)
// - processado_externamente: reserva nao ficou mais APPROVED no
// ZenERP (time processou fora do nosso sistema)
// - concluido_no_erp: reserva ja estava FINISHED no ZenERP antes da
// gente sequer tocar nela
// - revertido_no_zen: reserva foi cancelada/revertida/excluida no
// Zen enquanto o pedido ja estava em andamento aqui (ver
// verificarPedidosRevertidosNoZen em poller.js, 22/09/2026)
router.get('/fila', async (req, res) => {
try {
await garantirPerfisColaborador().catch(() => {});
// impresso_em e precisa_duas_vias sao usados so pela tela
// "Imprimir Ordem de Separação" (pontos 4 e 5 do pedido original,
// 10/09/2026) - vem aqui tambem, na mesma fila que a Separação ja
// usa, pra nao duplicar a query. precisa_duas_vias = pedido tem
// algum item "separado por fora" (almoxarifado, produto_id NULL -
// ver correção de 09/09/2026) - regra confirmada com o Dhiefferton.
const { rows } = await pool.query(`
SELECT p.id, p.numero_erp, p.reservation_id, p.outgoing_list_id, p.etapa_separacao, p.criado_em, p.impresso_em,
p.transportadora_nome, p.cliente_nome, p.perfil_separacao_codigo,
EXISTS (
-- 30/11/2026: item sem cadastro OU peça do almoxarifado cadastrada (depois da virada as peças têm cadastro)
SELECT 1 FROM itens_pedido ip LEFT JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = p.id AND (ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false))
) AS precisa_duas_vias,
-- 30/11/2026: todas as peças do almoxarifado (cadastradas) do pedido já bipadas -> tag "Peças do almoxarifado concluídas"
(EXISTS (SELECT 1 FROM itens_pedido ip JOIN produtos pr ON pr.id = ip.produto_id
          WHERE ip.pedido_id = p.id AND COALESCE(pr.separado_pelo_almoxarifado, false))
 AND NOT EXISTS (SELECT 1 FROM itens_pedido ip JOIN produtos pr ON pr.id = ip.produto_id
          WHERE ip.pedido_id = p.id AND COALESCE(pr.separado_pelo_almoxarifado, false) AND ip.quantidade_separada < ip.quantidade_x)
) AS almox_concluido
FROM pedidos p
WHERE p.etapa_separacao NOT IN ('nota_liberada', 'embarque_liberado', 'processado_externamente', 'concluido_no_erp', 'revertido_no_zen')
AND ((p.reservation_id IS NOT NULL
AND EXISTS (
SELECT 1 FROM perfis_separacao ps
WHERE ps.codigo = p.perfil_separacao_codigo
AND (p.outgoing_list_id IS NOT NULL OR (to_jsonb(ps) ->> 'termina_ao_finalizar_reserva')::boolean OR (to_jsonb(ps) ->> 'fluxo') = 'so_reserva')
))
-- 21/12/2026: ordens vindas do Sankhya (homologação) não têm reserva/lista do Zen
OR to_jsonb(p) ->> 'erp' = 'sankhya')
-- perfis que esse colaborador vê (sem nenhum cadastrado = todos)
AND (NOT EXISTS (SELECT 1 FROM colaborador_perfis_separacao c WHERE c.colaborador_id = $1)
OR p.perfil_separacao_codigo IN (SELECT c.perfil_codigo FROM colaborador_perfis_separacao c WHERE c.colaborador_id = $1))
ORDER BY p.criado_em DESC
`, [String(req.usuario?.id ?? '')]);
res.json(rows);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao consultar fila de separacao' });
}
});

// GET /separacao-erp/buscar/:numeroErp
// Acha o pedido pelo numero da ordem de separacao - o mesmo numero
// impresso e gravado no QR code do documento "Ordem de separação
// NNNNN" que o ZenERP gera (confirmado com o usuario: o QR traz so
// esse numero puro, sem prefixo). Usado pela tela de Separacao
// quando o operador bipa o QR do documento em vez de procurar o
// pedido na lista manualmente - so acha pedidos que ainda estao na
// fila (mesmo filtro do GET /fila), pra nao abrir algo ja concluido
// ou que nunca chegou a entrar na fila de separacao.
//
// Também é o gatilho pedido pelo usuário pra conferir a alocação do
// almoxarifado (ver sincronizarAlocacaoJaFeita em poller.js): bipar
// o QR é o momento em que o colaborador de fato vai começar a mexer
// no pedido, então é a hora certa de checar de novo se algo foi
// alocado na reserva desde a última sincronização.
router.get('/buscar/:numeroErp', async (req, res) => {
const numeroErp = String(req.params.numeroErp || '').trim();
if (!numeroErp) {
return res.status(400).json({ erro: 'Informe o número da ordem de separação' });
}
try {
const consultaFila = () => pool.query(
`SELECT id, numero_erp, etapa_separacao, reservation_id FROM pedidos
WHERE numero_erp = $1
AND etapa_separacao NOT IN ('nota_liberada', 'embarque_liberado', 'processado_externamente', 'concluido_no_erp', 'revertido_no_zen')
AND ((reservation_id IS NOT NULL
AND EXISTS (
SELECT 1 FROM perfis_separacao ps
WHERE ps.codigo = pedidos.perfil_separacao_codigo
AND (pedidos.outgoing_list_id IS NOT NULL OR (to_jsonb(ps) ->> 'termina_ao_finalizar_reserva')::boolean OR (to_jsonb(ps) ->> 'fluxo') = 'so_reserva')
))
-- ordens do Sankhya (homologação) não têm reserva/lista do Zen
OR to_jsonb(pedidos) ->> 'erp' = 'sankhya')`,
[numeroErp]
);
let { rows } = await consultaFila();
// Ordem iniciada direto no Zen (ex.: almoxarifado) que o WMS ainda nao importou (28/10/2026): busca no Zen e importa.
// Best effort - qualquer falha cai no 404 de sempre. Desliga com IMPORTAR_INICIADAS_DESLIGADO=1.
if (rows.length === 0 && process.env.IMPORTAR_INICIADAS_DESLIGADO !== '1' && !soWms()) {
try {
const importacao = await importarOrdemPorNumero(numeroErp);
if (importacao.status === 'gravado') {
rows = (await consultaFila()).rows;
}
} catch (erroImportacao) {
console.warn(`[separacao] nao consegui importar a ordem ${numeroErp} do Zen:`, erroImportacao?.response?.data || erroImportacao.message);
}
}
if (rows.length === 0) {
// 30/11/2026: ordem já concluída (no WMS ou direto no Zen) com peças do almoxarifado, dos últimos 15 dias:
// abre só para consulta e para acrescentar fotos das peças - nenhum passo do Zen é refeito.
const { rows: concluida } = await pool.query(
`SELECT p.id, p.numero_erp, p.etapa_separacao, p.reservation_id FROM pedidos p
WHERE p.numero_erp = $1
AND p.etapa_separacao IN ('nota_liberada', 'embarque_liberado', 'processado_externamente', 'concluido_no_erp')
AND p.criado_em >= now() - interval '15 days'
AND EXISTS (SELECT 1 FROM itens_pedido ip LEFT JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = p.id AND (ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false)))
LIMIT 1`, [numeroErp]);
if (concluida[0]) return res.json({ ...concluida[0], somente_fotos: true });
return res.status(404).json({ erro: `Ordem de separação ${numeroErp} não encontrada na fila (já concluída ou número incorreto)` });
}

const pedidoEncontrado = rows[0];
if (!soWms()) await sincronizarAlocacaoJaFeita(pedidoEncontrado.id, pedidoEncontrado.reservation_id);

res.json(pedidoEncontrado);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao buscar ordem de separação' });
}
});

// Perfis de separação (26/11/2026): cada perfil tem o FLUXO da Separação e se passa pela conferência de embarque.
//   expedicao     - fluxo completo (reserva, bipagem, foto, finalizar reserva, volume, romaneio, nota)
//   so_reserva    - iniciar reserva, bipar/alocar, finalizar reserva e acabou (ex.: ORCAMENTO)
//   baixa_estoque - termina na reserva e o WMS conclui a baixa no Zen (= termina_ao_finalizar_reserva)
// conferencia_embarque = false: a ordem não entra na fila da Conferência de embarque (ex.: LOJINHA, SUPORTE).
const FLUXOS_PERFIL = ['expedicao', 'so_reserva', 'baixa_estoque'];
let colunasPerfilPromessa = null;
function garantirColunasPerfil() {
if (!colunasPerfilPromessa) {
colunasPerfilPromessa = pool.query(`
ALTER TABLE perfis_separacao ADD COLUMN IF NOT EXISTS fluxo TEXT;
ALTER TABLE perfis_separacao ADD COLUMN IF NOT EXISTS conferencia_embarque BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE perfis_separacao ADD COLUMN IF NOT EXISTS termina_ao_finalizar_reserva BOOLEAN NOT NULL DEFAULT false;
`).catch((e) => { colunasPerfilPromessa = null; throw e; });
}
return colunasPerfilPromessa;
}
const SELECT_PERFIL = `SELECT id, codigo, descricao, criado_em, conferencia_embarque,
COALESCE(fluxo, CASE WHEN termina_ao_finalizar_reserva THEN 'baixa_estoque' ELSE 'expedicao' END) AS fluxo
FROM perfis_separacao`;

// Perfis que cada colaborador vê na fila da Separação (26/11/2026). Sem nenhuma linha = vê todos.
let perfisColabPromessa = null;
function garantirPerfisColaborador() {
if (!perfisColabPromessa) {
perfisColabPromessa = pool.query(`
CREATE TABLE IF NOT EXISTS colaborador_perfis_separacao (
colaborador_id TEXT NOT NULL,
perfil_codigo  TEXT NOT NULL,
criado_em      TIMESTAMPTZ NOT NULL DEFAULT now(),
PRIMARY KEY (colaborador_id, perfil_codigo)
);`).catch((e) => { perfisColabPromessa = null; throw e; });
}
return perfisColabPromessa;
}

// GET /separacao-erp/perfis-separacao/colaborador/:id -> { codigos: [...] } (vazio = vê todos)
router.get('/perfis-separacao/colaborador/:id', async (req, res) => {
try {
await garantirPerfisColaborador();
const { rows } = await pool.query(`SELECT perfil_codigo FROM colaborador_perfis_separacao WHERE colaborador_id = $1 ORDER BY 1`, [String(req.params.id)]);
res.json({ codigos: rows.map((r) => r.perfil_codigo) });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao consultar os perfis do colaborador' });
}
});

// PUT /separacao-erp/perfis-separacao/colaborador/:id  { codigos: [...] }  (vazio = vê todos)
router.put('/perfis-separacao/colaborador/:id', exigirCargo('admin'), async (req, res) => {
const codigos = Array.isArray(req.body?.codigos) ? [...new Set(req.body.codigos.map((c) => String(c).trim()).filter(Boolean))] : null;
if (!codigos) return res.status(400).json({ erro: 'Informe a lista de perfis (codigos)' });
const client = await pool.connect();
try {
await garantirPerfisColaborador();
await client.query('BEGIN');
await client.query(`DELETE FROM colaborador_perfis_separacao WHERE colaborador_id = $1`, [String(req.params.id)]);
for (const c of codigos) {
await client.query(`INSERT INTO colaborador_perfis_separacao (colaborador_id, perfil_codigo) VALUES ($1, $2)`, [String(req.params.id), c]);
}
await client.query('COMMIT');
res.json({ codigos });
} catch (erro) {
await client.query('ROLLBACK').catch(() => {});
console.error(erro);
res.status(500).json({ erro: 'Falha ao salvar os perfis do colaborador' });
} finally {
client.release();
}
});

// GET /separacao-erp/perfis-separacao
router.get('/perfis-separacao', async (req, res) => {
try {
await garantirColunasPerfil();
const { rows } = await pool.query(`${SELECT_PERFIL} ORDER BY codigo`);
res.json(rows);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao consultar perfis de separação' });
}
});

// POST /separacao-erp/perfis-separacao  { codigo, descricao?, fluxo?, conferencia_embarque? }
router.post('/perfis-separacao', exigirCargo('admin'), async (req, res) => {
const codigo = String(req.body?.codigo || '').trim();
const descricao = req.body?.descricao ? String(req.body.descricao).trim() : null;
const fluxo = FLUXOS_PERFIL.includes(req.body?.fluxo) ? req.body.fluxo : 'expedicao';
const conferencia = req.body?.conferencia_embarque !== false;
if (!codigo) {
return res.status(400).json({ erro: 'Informe o código do perfil de separação (igual ao cadastrado no ZenERP)' });
}
try {
await garantirColunasPerfil();
const { rows } = await pool.query(
`INSERT INTO perfis_separacao (codigo, descricao, fluxo, conferencia_embarque, termina_ao_finalizar_reserva)
VALUES ($1, $2, $3, $4, $5) RETURNING id`,
[codigo, descricao, fluxo, conferencia, fluxo === 'baixa_estoque']
);
const criado = (await pool.query(`${SELECT_PERFIL} WHERE id = $1`, [rows[0].id])).rows[0];
res.status(201).json(criado);
} catch (erro) {
if (erro.code === '23505') {
return res.status(409).json({ erro: `Já existe um perfil cadastrado com o código "${codigo}"` });
}
console.error(erro);
res.status(500).json({ erro: 'Falha ao cadastrar perfil de separação' });
}
});

// PATCH /separacao-erp/perfis-separacao/:id  { descricao?, fluxo?, conferencia_embarque? }
router.patch('/perfis-separacao/:id', exigirCargo('admin'), async (req, res) => {
try {
await garantirColunasPerfil();
const atual = (await pool.query(`${SELECT_PERFIL} WHERE id = $1`, [req.params.id])).rows[0];
if (!atual) return res.status(404).json({ erro: 'Perfil de separação não encontrado' });
const fluxo = req.body?.fluxo === undefined ? atual.fluxo : req.body.fluxo;
if (!FLUXOS_PERFIL.includes(fluxo)) return res.status(400).json({ erro: 'Fluxo inválido' });
const conferencia = req.body?.conferencia_embarque === undefined ? atual.conferencia_embarque : req.body.conferencia_embarque === true;
const descricao = req.body?.descricao === undefined ? atual.descricao : (String(req.body.descricao || '').trim() || null);
await pool.query(
`UPDATE perfis_separacao SET descricao = $2, fluxo = $3, conferencia_embarque = $4, termina_ao_finalizar_reserva = $5 WHERE id = $1`,
[req.params.id, descricao, fluxo, conferencia, fluxo === 'baixa_estoque']
);
res.json((await pool.query(`${SELECT_PERFIL} WHERE id = $1`, [req.params.id])).rows[0]);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao salvar perfil de separação' });
}
});

// DELETE /separacao-erp/perfis-separacao/:id
router.delete('/perfis-separacao/:id', exigirCargo('admin'), async (req, res) => {
try {
const { rowCount } = await pool.query(`DELETE FROM perfis_separacao WHERE id = $1`, [req.params.id]);
if (rowCount === 0) {
return res.status(404).json({ erro: 'Perfil de separação não encontrado' });
}
res.json({ status: 'removido' });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao remover perfil de separação' });
}
});

// GET /separacao-erp/:pedidoId
router.get('/:pedidoId', async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
const pend = await contarPendentes(pedido.id);
let conferenciasZen = [];
try {
    await garantirConferencias();
    conferenciasZen = (await pool.query(
        `SELECT sku, esperado, reservado, acao, detalhe, criado_em FROM alocacao_conferencias WHERE pedido_id = $1 ORDER BY criado_em DESC LIMIT 20`, [pedido.id])).rows;
} catch { /* aviso opcional */ }
res.json({ ...pedido, alocacoes_pendentes: pend.n, alocacoes_com_erro: pend.com_erro, conferencias_zen: conferenciasZen });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao consultar ordem de separação' });
}
});

// GET /separacao-erp/:pedidoId/itens
// Lista os itens do pedido com progresso de alocacao (quantidade_x vs
// quantidade_separada), pra tela mostrar o que falta bipar.
//
// Item sem produto_id (LEFT JOIN) e peca que nao tem cadastro em
// produtos - decisao do usuario (09/09/2026): e separada por fora do
// WMS, pelo almoxarifado, entao entra aqui so como informativo,
// ja 'completo' (sku_zenerp/descricao_zenerp no lugar do que viria
// de produtos). Ver gravarPedido() em poller.js e a migracao
// itens_pedido_permite_item_externo_almoxarifado.
router.get('/:pedidoId/itens', async (req, res) => {
try {
const { rows } = await pool.query(
`SELECT ip.id, ip.produto_id, COALESCE(pr.sku, ip.sku_zenerp) AS sku,
COALESCE(pr.descricao, ip.descricao_zenerp) AS descricao, pr.serializado,
ip.quantidade_x, ip.quantidade_separada, ip.status,
(ip.produto_id IS NULL) AS separado_externo,
(ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false)) AS almoxarifado,
to_jsonb(pr) ->> 'deposito' AS deposito,
to_jsonb(pr) ->> 'endereco_picking' AS endereco,
pr.codigo_barras
FROM itens_pedido ip
LEFT JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = $1
ORDER BY (ip.produto_id IS NULL OR COALESCE(pr.separado_pelo_almoxarifado, false)) ASC,
COALESCE(to_jsonb(pr) ->> 'endereco_picking', '') ASC, COALESCE(pr.sku, ip.sku_zenerp) ASC`,
[req.params.pedidoId]
);
res.json(rows);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao consultar itens da ordem de separação' });
}
});

// POST /separacao-erp/:pedidoId/iniciar-reserva
router.post('/:pedidoId/iniciar-reserva', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
if (soWms()) {
// Sankhya: sem reserva no ERP - só começa a separação no WMS
await pool.query(`UPDATE pedidos SET etapa_separacao = 'reserva_iniciada' WHERE id = $1 AND etapa_separacao = 'pendente'`, [pedido.id]);
return res.json({ status: 'reserva_iniciada', soWms: true });
}
if (!pedido.reservation_id) {
return res.status(400).json({ erro: 'Essa ordem de separação nao tem reservation_id sincronizado ainda' });
}

await chamarComVerificacao(
() => erp.reservas.iniciar(pedido.reservation_id, {}),
() => erp.reservas.porId(pedido.reservation_id).then((r) => r.data?.status),
'STARTED'
);

await pool.query(`UPDATE pedidos SET etapa_separacao = 'reserva_iniciada' WHERE id = $1`, [pedido.id]);

// Confere de novo se algum item ja veio alocado (almoxarifado) -
// cobre o pedido 100% almoxarifado, sem nenhuma maquina pra bipar,
// que senao ficaria parado aqui sem nenhuma acao possivel (ver
// comentario da funcao em poller.js).
await sincronizarAlocacaoJaFeita(pedido.id, pedido.reservation_id);

res.json({ status: 'reserva_iniciada' });
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao iniciar reserva no ZenERP', detalhe: erro?.response?.data });
}
});

// POST /separacao-erp/:pedidoId/bipar-serial
// Body: { serial }
// Fluxo: descobre o produto do serial bipado no ZenERP, acha 1 linha de
// estoque livre (sem reserva) na area MAQ pra esse produto, aloca 1
// unidade dessa linha na reserva (pode ser uma linha com quantidade
// maior que 1 - so pegamos 1 mesmo assim), e atualiza o progresso do
// item do pedido. Quando todos os itens completarem, avanca a etapa
// do pedido pra 'estoque_alocado'. Tambem registra 1 movimentacao no
// historico (tipo='separacao'), tentando casar com uma unidade ja
// conhecida em unidades_serializadas pelo numero de serie.
// POST /separacao-erp/:pedidoId/bipar-almoxarifado  { codigo, quantidade }
// 25/11/2026 (função 'separacao_almoxarifado_wms'): peça do almoxarifado SEM serial. O
// operador bipa a etiqueta da caixa bin (M<sku>, SKU ou código de barras) e informa a
// quantidade. Soma no item, baixa da etiqueta mestre (o que tiver de saldo), registra a
// movimentação e põe a alocação no Zen na fila (alocar-pendentes / finalizar-reserva).
// Virada do almoxarifado = a carga do saldo do Zen já foi aplicada (tabela carga_almox_aplicado,
// ver routes/carga-almoxarifado.js). A partir dela, a peça sem serial só é bipada com saldo na
// etiqueta mestre. Emergência: ALMOX_BIP_SEM_SALDO=1 volta ao comportamento antigo (nunca trava).
async function viradaAlmoxFeita(db) {
    if (process.env.ALMOX_BIP_SEM_SALDO === '1') return false;
    const { rows } = await db.query(
        `SELECT to_regclass('carga_almox_aplicado') IS NOT NULL AS existe`);
    if (!rows[0].existe) return false;
    const r = await db.query(`SELECT EXISTS (SELECT 1 FROM carga_almox_aplicado WHERE tipo = 'saldo_etiqueta') AS feita`);
    return r.rows[0].feita === true;
}

router.post('/:pedidoId/bipar-almoxarifado', exigirCargo('picking'), async (req, res) => {
const codigo = String(req.body?.codigo || '').trim();
const quantidade = Math.floor(Number(req.body?.quantidade));
if (!codigo) return res.status(400).json({ erro: 'Bipe a etiqueta da caixa' });
if (!Number.isFinite(quantidade) || quantidade <= 0) return res.status(400).json({ erro: 'Informe a quantidade' });
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
if (pedido.etapa_separacao !== 'reserva_iniciada') {
return res.status(400).json({ erro: 'Inicie a reserva antes de bipar' });
}
const semM = /^#?M/i.test(codigo) ? codigo.replace(/^#?M/i, '') : null; // aceita "#M<sku>" (30/11/2026)
const { rows: itens } = await pool.query(
`SELECT ip.id, ip.produto_id, ip.quantidade_x, ip.quantidade_separada, pr.sku, pr.serializado,
to_jsonb(pr) ->> 'deposito' AS deposito, COALESCE(pr.separado_pelo_almoxarifado, false) AS almox,
NULLIF(trim(to_jsonb(pr) ->> 'endereco_picking'), '') AS endereco
FROM itens_pedido ip JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = $1 AND (pr.sku = $2 OR pr.sku = $3 OR (pr.codigo_barras IS NOT NULL AND pr.codigo_barras = $2))`,
[pedido.id, codigo, semM]
);
const item = itens[0];
if (!item) return res.status(400).json({ erro: `A caixa ${codigo} não é de nenhum item desta ordem de separação` });
if (!item.almox) return res.status(400).json({ erro: `${item.sku} não é do almoxarifado - bipe o serial da peça` });
if (item.serializado) return res.status(400).json({ erro: `${item.sku} tem serial - bipe o serial de cada peça` });
if (!item.endereco && !soWms()) return res.status(400).json({ erro: `${item.sku} não tem endereço cadastrado no WMS - cadastre o endereço (PE...) no produto para o Zen saber de onde alocar` });
const falta = Number(item.quantidade_x) - Number(item.quantidade_separada);
if (falta <= 0) return res.status(400).json({ erro: `Item ${item.sku} ja esta completo` });
if (quantidade > falta) return res.status(400).json({ erro: `Falta só ${falta} de ${item.sku}` });

await garantirPendentes();
await garantirEtiquetaMestre().catch(() => {});
const client = await pool.connect();
let etiqueta = null;
let separado;
try {
await client.query('BEGIN');
const { rows } = await client.query(
`UPDATE itens_pedido SET quantidade_separada = quantidade_separada + $2,
status = CASE WHEN quantidade_separada + $2 >= quantidade_x THEN 'completo' ELSE 'parcial' END
WHERE id = $1 AND quantidade_separada + $2 <= quantidade_x
RETURNING quantidade_separada, quantidade_x, status`, [item.id, quantidade]);
if (!rows.length) throw Object.assign(new Error(`Item ${item.sku} mudou enquanto bipava - confira e tente de novo`), { status: 409 });
separado = rows[0];
// etiqueta mestre: antes da virada (carga do saldo do Zen) baixa o que tiver e nunca trava.
// DEPOIS da virada (27/11/2026, pedido do Dhiefferton): sem saldo no WMS, não bipa.
if (usaEtiquetaMestre({ serializado: item.serializado, deposito: item.deposito })) {
const etq = await etiquetaDoProduto(client, item.produto_id, item.sku);
if (Number(etq.quantidade) < quantidade && await viradaAlmoxFeita(client)) {
throw Object.assign(new Error(`Sem saldo no WMS: a caixa ${etq.codigo} tem ${Number(etq.quantidade)} e você bipou ${quantidade}. Faça a reposição do vertical (ou a entrada) antes de separar.`), { status: 409 });
}
const baixa = Math.min(Number(etq.quantidade), quantidade);
if (baixa > 0) {
etiqueta = await movimentarEtiquetaMestre(client, {
produtoId: item.produto_id, sku: item.sku, delta: -baixa, tipo: 'separacao',
observacao: `Pedido ${pedido.numero_erp}`, operador: req.usuario?.nome || null, origemTipo: 'pedido', origemId: pedido.id,
});
} else {
etiqueta = { codigo: etq.codigo, saldo: Number(etq.quantidade) };
}
etiqueta.semSaldo = baixa < quantidade;
}
if (!soWms()) {
await client.query(
`INSERT INTO alocacoes_zen_pendentes (pedido_id, item_id, produto_id, sku, filtro, rotulo, operador, quantidade, por_quantidade)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
[pedido.id, item.id, item.produto_id, item.sku, FILTRO_ALMOX_ZEN(item.endereco), item.endereco, req.usuario?.nome || null, quantidade]);
}
await client.query('COMMIT');
} catch (e) {
await client.query('ROLLBACK').catch(() => {});
throw e;
} finally {
client.release();
}
await registrarMovimentacao({
produtoId: item.produto_id, tipo: 'separacao', quantidade, origemTipo: 'flutuante',
destinoTipo: 'pedido', destinoId: pedido.id, operador: req.usuario?.nome || null,
});
const { rows: faltando } = await pool.query(`SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo' LIMIT 1`, [pedido.id]);
const pend = await contarPendentes(pedido.id);
if (soWms()) await avancarSeTudoBipado(pedido.id);
res.json({
status: 'almoxarifado_bipado', produto: item.sku,
quantidadeSeparada: separado.quantidade_separada, quantidadeTotal: separado.quantidade_x,
itemCompleto: separado.status === 'completo', tudoBipado: faltando.length === 0,
alocacaoPendente: pend.n, emLote: true, etiqueta,
});
} catch (erro) {
if (erro.status) return res.status(erro.status).json({ erro: erro.message });
console.error(erro);
res.status(500).json({ erro: 'Falha ao registrar a peça do almoxarifado' });
}
});

router.post('/:pedidoId/bipar-serial', exigirCargo('picking'), async (req, res) => {
const serialDigitado = String(req.body?.serial || '').trim();
if (!serialDigitado) {
return res.status(400).json({ erro: 'Informe o serial bipado' });
}
// O codigo de fabrica vem em campos separados por letra (ex:
// ZS-P4091L2698S465948H1293Q1 -> P=4091, L=2698, S=465948 (o
// serial de verdade), H=1293, Q=1) - extrai os digitos logo depois
// do "S", em qualquer posicao do codigo. MAS nem todo produto usa
// esse formato de fabrica: alguns tem o serial puro, direto (ex:
// "BXS733327"), que por coincidencia pode ter um "S" seguido de
// digitos no meio do proprio codigo (nesse exemplo "S733327") - a
// extracao pegaria um pedaco errado sem querer, e o serial certo
// (o codigo bipado inteiro) nunca seria tentado. Por isso agora
// tenta as DUAS formas no ZenERP, nessa ordem: primeiro o pedaco
// extraido (formato de fabrica, o caso mais comum), depois o
// codigo bipado ORIGINAL sem nenhuma extracao - so segue pra frente
// com a que realmente achar uma linha de estoque no Zen.
//
// CORRECAO 16/09/2026: o regex antigo (so "S" seguido de digitos,
// em qualquer lugar) ainda deixava passar exatamente o caso que o
// comentario acima ja avisava - serial puro tipo "BXS1087347" tem
// um "S" seguido de digitos no meio ("S1087347"), e dessa vez essa
// extracao errada (#1087347) POR COINCIDENCIA achou uma linha de
// estoque de verdade no ZenERP (de outra unidade qualquer) - o
// codigo usou essa linha errada sem perceber, tentou alocar ela
// numa reserva que nao era dela, e o Zen recusou com erro de tipo
// invalido (fazia sentido: linha certa nunca chegou a ser tentada).
// Corrigido exigindo o formato COMPLETO do QR de fabrica (precisa
// ter os campos "P<numero>L<numero>" logo antes do "S<numero>",
// nao só o "S" isolado) - um serial puro como "BXS1087347" nunca
// tem esse "PxxxLxxx" na frente, entao agora cai direto no serial
// bruto (o codigo inteiro bipado), sem risco de casar com a linha
// errada de outro produto.
//
// CORRECAO 17/09/2026: pedido 43610 (varios SKUs) - o QR de fabrica
// de alguns produtos vem SEM o campo "L" (ex: "ZS-P5144S359899Q1",
// so P/S/Q, sem L nem H), formato mais curto que o do comentario
// acima ("ZS-P4091L2698S465948H1293Q1", com L e H). Como o regex
// exigia "L<numero>" logo antes do "S", esse formato mais curto
// nunca casava - caia pro serial bruto (o QR inteiro, com o prefixo
// "ZS-" e tudo mais), que nunca existe como serial.code no ZenERP,
// e a bipagem falhava com "Serial nao encontrado" pra toda maquina
// que usa esse formato mais curto. Corrigido tornando o campo "L"
// OPCIONAL no regex (o "S" pode vir logo depois do "P<numero>", com
// ou sem "L<numero>" no meio) - continua exigindo o "P<numero>" na
// frente, que e o que garante não casar com um serial puro tipo
// "BXS1087347" (que nunca tem um "P" seguido de digitos), entao a
// protecao do patch de 16/09 continua valendo.
const matchQrFabrica = serialDigitado.match(/P\d+(?:L\d+)?S(\d+)/i);
const serialExtraido = matchQrFabrica ? `#${matchQrFabrica[1]}` : null;
const serialBruto = serialDigitado.startsWith('#') ? serialDigitado : `#${serialDigitado}`;
const tentativasDeSerial = serialExtraido && serialExtraido !== serialBruto
? [serialExtraido, serialBruto]
: [serialBruto];

try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}

// 0. Regra local: um serial que a GENTE gerou (existe em
// unidades_serializadas) so pode ser bipado num pedido se ja
// estiver fora do vertical (ou seja, no estoque de picking). Se
// ainda tiver um endereco_id preenchido, a unidade fisica ainda
// esta guardada no vertical e precisa ser levada pro picking
// antes - bipar nesse estado bagunçaria o rastreio de local.
// Serial que a gente nao conhece (nao esta na nossa tabela)
// segue batendo so na regra do ZenERP, como sempre. Confere as
// mesmas variacoes tentadas no ZenERP (extraido e bruto).
//
// CORRECAO 10/09/2026: essa comparacao tirava o "#" da frente antes
// de comparar (numero_serie = ANY(['100455'])), mas o numero_serie
// gravado no recebimento (recebimento.js) SEMPRE inclui o "#"
// ('#100455') - ou seja, essa checagem local nunca batia com nada,
// pra nenhum serial gerado por nos. Isso ficou grave depois que o
// recebimento passou a gerar o serial de TODA maquina internamente
// (nao so quando faltava serial de fabrica): o passo 1 (a seguir)
// sempre exigia achar esse mesmo codigo como "serial.code" dentro do
// ZenERP - e um codigo que a GENTE gerou nunca existe la, entao a
// bipagem sempre dava "Serial nao encontrado no ZenERP", pra
// qualquer maquina. Corrigido comparando com o codigo como ele
// realmente esta gravado (com "#"), e usando esse resultado pra
// decidir se pula a busca no Zen (ver passo 1) - quando o serial e
// nosso, ele nunca vai existir la mesmo, e tentar achar so atrasa e
// da erro por engano.
// CORRECAO 18/09/2026: a checagem so olhava pro endereco_id (se
// preenchido, a unidade ainda esta numa posicao real do vertical,
// andares 2-5). Mas uma unidade que ainda esta parada num pallet do
// Estoque Pulmao TAMBEM tem endereco_id NULL (Pulmao nunca tem
// endereco proprio - ver lib/pulmao.js), entao ficava indistinguivel
// de uma unidade que ja passou pelo picking de verdade (POST
// /picking/repor, unico lugar que zera endereco_id E pallet_id juntos
// - ver picking.js) - o resultado e que dava pra bipar numa ordem de
// separacao uma peca que ainda estava fisicamente largada no chao do
// Pulmao, sem nunca ter sido levada pro picking. A trava certa e o
// pallet_id: ele so fica NULL depois do /picking/repor (em qualquer
// origem, vertical OU pulmao - ver picking.js linha ~172); enquanto
// tiver pallet_id preenchido, a peca ainda nao chegou no picking,
// esteja ela no vertical (endereco_id setado) ou ainda no Pulmao
// (endereco_id NULL, mas pallet_id aponta pro pallet do Pulmao).
// CORRECAO 18/09/2026 (pedido 43132): essa consulta comparava contra
// tentativasDeSerial INTEIRO (serialExtraido E serialBruto) - mas
// serialExtraido vem do regex que interpreta o QR de FABRICA
// (P<numero>L<numero>S<numero>H<numero>Q<numero>), formato que NUNCA
// aparece numa etiqueta NOSSA (as etiquetas que a gente imprime so
// mostram o serial puro, tipo "#111912" - ver EtiquetaTermica10x5).
// Ou seja, serialExtraido so faz sentido pra procurar no ZenERP (passo
// 1, mais abaixo); comparar ele contra a NOSSA tabela e um erro de
// categoria - o numero dentro do "S..." de um QR de fabrica de
// qualquer maquina e so um numero de serie do FORNECEDOR, sem nenhuma
// relacao com o nosso contador interno (auto-incremento, comum a
// TODOS os produtos que passam pelo recebimento). Com os dois
// contadores crescendo sem nenhum namespace separando um do outro, uma
// coincidencia numerica eventualmente ia acontecer: bipar o QR de
// fabrica da HARDMIG325FLEX (SKU 2005023, que nunca teve nenhuma
// unidade gerada na nossa tabela) extraiu por coincidencia o numero
// "111912" - que ja existia como numero_serie #111912 de uma unidade
// NOSSA completamente diferente (SKU 330053, Luva MMA MAX, recebida
// dias antes). Como os dois SKUs estavam no mesmo pedido (43132), nem
// a checagem de "produto pertence ao pedido" (passo 1.5) pegou o erro
// - a luva errada foi consumida/bipada no lugar da maquina de verdade.
// Corrigido comparando aqui SO com serialBruto (o codigo exatamente
// como foi digitado/bipado, sem nenhuma extracao) - e o unico valor
// que uma etiqueta NOSSA pode gerar. serialExtraido continua existindo
// e sendo tentado, mas so contra o ZenERP (passo 1), que e o unico
// lugar onde esse formato de QR faz sentido.
const { rows: unidadeLocal } = await pool.query(
`SELECT us.id, us.endereco_id, us.pallet_id, us.numero_serie, us.produto_id, pr.sku AS produto_sku,
e.codigo AS endereco_codigo, pv.area_atual AS pallet_area_atual
FROM unidades_serializadas us
JOIN produtos pr ON pr.id = us.produto_id
LEFT JOIN enderecos e ON e.id = us.endereco_id
LEFT JOIN pallets_vertical pv ON pv.id = us.pallet_id
WHERE us.numero_serie = $1
LIMIT 1`,
[serialBruto]
);
if (unidadeLocal[0]?.pallet_id) {
if (unidadeLocal[0].pallet_area_atual === 'pulmao') {
return res.status(400).json({
erro: `Serial ${unidadeLocal[0].numero_serie} ainda esta no Estoque Pulmão. Faça a reposição pro picking (POST /picking/repor) antes de bipar numa ordem de separação.`,
});
}
return res.status(400).json({
erro: `Serial ${unidadeLocal[0].numero_serie} ainda esta no vertical (endereco ${unidadeLocal[0].endereco_codigo}). Leve essa unidade pro estoque de picking antes de bipar numa ordem de separação.`,
});
}

// 1. Descobre o produto desse serial.
// - Serial NOSSO (achado na nossa tabela no passo 0): e so uma
//   referencia interna, nunca existe como "serial.code" no ZenERP -
//   usa direto o produto que ja sabemos pelo nosso banco, sem
//   tentar (e falhar) achar essa linha exata no Zen. A linha de
//   estoque pra alocar continua vindo filtrada por produto/area/tipo
//   no passo 3 (nunca "qualquer linha" sem filtro nenhum).
// - Serial de fabrica/legado (nao esta na nossa tabela): precisa
//   achar no ZenERP pra saber o produto e a linha de estoque certa -
//   tenta cada variacao da lista (ver comentario acima).
let linhaSerial = null;
let serialCode = tentativasDeSerial[0];
let skuProduto;
if (unidadeLocal[0]) {
skuProduto = unidadeLocal[0].produto_sku;
serialCode = unidadeLocal[0].numero_serie;
} else if (soWms()) {
// Sankhya: o estoque é só o do WMS - serial que o WMS não conhece não tem como ser separado
return res.status(404).json({ erro: `Serial ${serialBruto} não está no estoque do WMS (bipado "${serialDigitado}"). Na homologação (Sankhya) só dá para separar unidade que o WMS conhece.` });
} else {
for (const tentativa of tentativasDeSerial) {
// 22/12/2026 (serial #454231): o mesmo serial pode ter mais de uma linha no Zen (ex.: uma EXTERNAL antiga e
// a REGULAR atual) - prefere a REGULAR livre (ou já nesta reserva); EXTERNAL não pode ser alocada.
const respostaSerial = await erp.estoque.linhas({
q: `serial.code=='${tentativa}'`,
max: 10,
});
const opcoesSerial = respostaSerial.data || [];
const melhorLinha = opcoesSerial.find((l) => l.type === 'REGULAR' && (!l.reservation?.id || Number(l.reservation.id) === Number(pedido.reservation_id)))
    || opcoesSerial.find((l) => l.type === 'REGULAR') || opcoesSerial[0];
if (melhorLinha) {
linhaSerial = melhorLinha;
serialCode = tentativa;
break;
}
}
if (!linhaSerial) {
return res.status(404).json({
erro: `Serial nao encontrado no ZenERP (bipado "${serialDigitado}", tentei buscar como ${tentativasDeSerial.join(' e ')})`,
});
}
skuProduto = linhaSerial.productPacking?.product?.code;
}
const numeroSerieLimpo = serialCode.replace(/^#/, '');

// 1.5. Confirma que esse produto pertence ao pedido e ainda falta
// separar. ESSE CHECK TEM QUE VIR ANTES DE QUALQUER CLAIM/RESERVA
// (ver aviso abaixo, no passo 1.6) - CORRECAO 18/09/2026 (pedido
// 43701): antes, essa confirmacao rodava DEPOIS do passo que trava a
// unidade fisica pra nao ser bipada 2x (UPDATE unidades_serializadas
// SET status='separado'). Um colaborador bipou por engano 5 seriais
// do SKU 7005005 (#117122, #117132, #117135, #117138, #117148) numa
// ordem de separacao (pedido 43701) que nao tinha esse produto entre
// os itens - essa mesma checagem abaixo ("confirma que o produto
// pertence ao pedido") corretamente rejeitava com 400 ("nao faz parte
// desta ordem de separação"), MAS como antes ela rodava depois
// do UPDATE que marca a unidade como 'separado', a rejeicao acontecia
// tarde demais - a unidade ja tinha sido "consumida" (saiu de
// 'em_estoque'), sem nenhuma linha de historico registrada (o
// registrarMovimentacao so acontece la no passo 7, nunca alcancado) e
// sem nenhum jeito do operador desfazer isso sozinho: a peca some do
// estoque disponivel, mas nao aparece vinculada a nenhum pedido.
// Corrigido movendo essa checagem pra ANTES de qualquer coisa que
// mude estado (nunca reserva/trava nada de uma peca que nem pertence
// ao pedido).
const { rows: itens } = await pool.query(
`SELECT ip.id, ip.produto_id, ip.quantidade_x, ip.quantidade_separada
FROM itens_pedido ip
JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = $1 AND pr.sku = $2`,
[pedido.id, skuProduto]
);
const item = itens[0];
if (!item) {
return res.status(400).json({ erro: `Produto ${skuProduto} (do serial bipado) nao faz parte desta ordem de separação` });
}
if (item.quantidade_separada >= item.quantidade_x) {
return res.status(400).json({ erro: `Item ${skuProduto} ja esta completo` });
}

// 1.6. Bloqueia bipar a MESMA unidade fisica duas vezes. Isso e
// diferente da corrida corrigida no passo 2.5 abaixo (que impede
// alocar ALEM da quantidade do pedido) - aqui o caso e: mesmo com o
// item ainda tendo vaga (ex: pedido de 3 unidades, so 1 bipada ate
// agora), bipar o MESMO serial de novo por engano (dedo duplo, leitor
// emitindo o codigo 2x) nao pode contar como uma segunda unidade
// separada - fisicamente e a mesma peca.
//
// Serial NOSSO (existe em unidades_serializadas): a trava e um UPDATE
// condicional atomico no status da propria unidade
// ('em_estoque' -> 'separado') - o Postgres garante que so UMA
// bipagem concorrente consegue mudar o status; a outra, batendo no
// mesmo WHERE depois, nao acha a linha (ja nao esta mais
// 'em_estoque') e e rejeitada na hora, ANTES de qualquer chamada ao
// ZenERP. Diferente de conferir a tabela de historico (que so ganha a
// linha no fim, depois do Zen - ver passo 7), isso fecha a corrida de
// verdade nao importa o quao perto as duas bipagens cheguem uma da
// outra. Se a alocacao no Zen falhar depois, o catch abaixo desfaz
// esse status de volta pra 'em_estoque'.
//
// Serial do ZenERP (nao esta na nossa tabela): nao tem uma linha
// nossa pra travar dessa forma - usa o historico de movimentacoes
// como segunda linha de defesa (mais fraca, mas o proprio Zen ja
// rejeita alocar a mesma linha de estoque especifica duas vezes,
// diferente do caso "nosso" que pega qualquer linha livre do SKU).
let unidadeReservada = false;
if (unidadeLocal[0]) {
const { rows: claimado } = await pool.query(
`UPDATE unidades_serializadas SET status = 'separado', atualizado_em = now()
WHERE id = $1 AND status = 'em_estoque'
RETURNING id`,
[unidadeLocal[0].id]
);
if (claimado.length === 0) {
return res.status(409).json({ erro: `Serial ${serialCode} ja foi bipado ou nao esta mais disponivel` });
}
unidadeReservada = true;
} else {
// 22/12/2026 (ordem 54986, serial #454231): o "Devolver estoque" desfaz o bipe de serial do Zen mas a
// movimentação 'separacao' continua no histórico - antes isso bloqueava bipar o serial de novo para sempre.
// Agora só conta como já bipado se o bipe ainda vale: alocação ainda pendente, ou 'separacao' sem
// 'cancelamento_separacao' depois dela (a alocação já feita no Zen continua valendo e é reaproveitada).
const { rows: jaBipado } = await pool.query(
`SELECT 1 FROM alocacoes_zen_pendentes a
  WHERE a.pedido_id = $1 AND a.cancelado_em IS NULL AND a.alocado_em IS NULL AND ltrim(a.numero_serie, '#') = $2
 UNION ALL
 SELECT 1 FROM movimentacoes m
  WHERE m.tipo = 'separacao' AND m.destino_tipo = 'pedido' AND m.destino_id = $1 AND m.numero_serie_snapshot = $2
    AND NOT EXISTS (SELECT 1 FROM movimentacoes c WHERE c.tipo = 'cancelamento_separacao' AND c.produto_id = m.produto_id
                     AND c.origem_tipo = 'pedido' AND c.origem_id = $1 AND c.criado_em > m.criado_em)
 LIMIT 1`,
[pedido.id, numeroSerieLimpo]
);
if (jaBipado[0]) {
return res.status(409).json({ erro: `Serial ${serialCode} ja foi bipado nesta ordem de separação` });
}
}

// 2.5. Reserva atomicamente 1 unidade desse item ANTES de chamar o
// ZenERP - fecha a corrida real que causou o pedido 43136 alocar 82
// unidades do 1015015 tendo pedido so 81: duas bipagens quase
// simultaneas (ex: leitor/tela disparando 2x pro mesmo scan) liam
// ambas quantidade_separada abaixo do total no passo 2 (a leitura
// antiga, sem lock), as duas passavam, as duas chamavam o Zen e as
// duas alocavam de verdade uma unidade - so DEPOIS disso o incremento
// (antigo passo 5) usava LEAST pra nao deixar o contador do WMS
// passar do total, mas isso nunca desfazia a alocacao extra que ja
// tinha acontecido no Zen. Agora o UPDATE abaixo so afeta 1 linha
// quando ainda ha vaga (WHERE quantidade_separada < quantidade_x) -
// a segunda bipagem concorrente simplesmente nao acha linha pra
// atualizar (a primeira ja ocupou a vaga) e e rejeitada AQUI, antes
// de qualquer chamada ao Zen.
const { rows: reservado } = await pool.query(
`UPDATE itens_pedido
SET quantidade_separada = quantidade_separada + 1,
status = CASE WHEN quantidade_separada + 1 >= quantidade_x THEN 'completo' ELSE 'parcial' END
WHERE id = $1 AND quantidade_separada < quantidade_x
RETURNING quantidade_separada, quantidade_x, status`,
[item.id]
);
if (reservado.length === 0) {
return res.status(400).json({ erro: `Item ${skuProduto} ja esta completo` });
}
let novaQuantidade = reservado[0].quantidade_separada;
let novoStatusItem = reservado[0].status;

// 3. Escolhe qual linha de estoque alocar:
// - Serial NOSSO (gerado por nos no recebimento, existe em
// unidades_serializadas): esse codigo e so uma referencia
// interna, nao necessariamente bate com uma linha utilizavel
// no ZenERP - continua pegando qualquer linha livre do
// produto na area MAQ, como sempre foi.
// - Serial do ZenERP (serial real de fabrica, nao esta na nossa
// tabela): agora aloca EXATAMENTE a linha daquele serial (ja
// buscada no passo 1, em linhaSerial), nunca uma linha
// qualquer do mesmo produto - so confirma que ainda esta livre
// (sem reserva) antes de alocar.
const ehSerialNosso = !!unidadeLocal[0];

if (soWms()) {
// Sankhya: alocação e baixa só no WMS (unidade já marcada 'separado' acima)
await baixarEstoqueFlutuante(item.produto_id);
await registrarMovimentacao({
produtoId: item.produto_id, tipo: 'separacao', quantidade: 1, origemTipo: 'vertical', destinoTipo: 'pedido', destinoId: pedido.id,
operador: req.usuario.nome, unidadeSerializadaId: unidadeLocal[0].id, numeroSerieSnapshot: numeroSerieLimpo,
});
const pedidoCompleto = await avancarSeTudoBipado(pedido.id);
return res.json({
status: 'unidade_bipada', produto: skuProduto, quantidadeSeparada: novaQuantidade, quantidadeTotal: item.quantidade_x,
itemCompleto: novoStatusItem === 'completo', pedidoCompleto, tudoBipado: pedidoCompleto, alocacaoPendente: 0, soWms: true,
});
}

// ---- ALOCAÇÃO EM LOTE (função 'alocacao_zen_em_lote'): só registra no WMS e deixa a
// alocação no Zen pro fim (POST /:pedidoId/alocar-pendentes). Sem chamar o Zen aqui.
const emLote = await flagAtiva(pool, 'alocacao_zen_em_lote', { colaboradorId: req.usuario?.id, cargo: req.usuario?.cargo }).catch(() => false);
if (emLote) {
try {
await garantirPendentes();
let filtro = null;
let rotulo = null;
let stockId = null;
if (ehSerialNosso) {
const origemSaldo = (await origemAlmoxarifado(unidadeLocal[0].produto_id)) || await origemDoSaldo(pool, unidadeLocal[0].id, req);
if (origemSaldo.bloqueio) throw Object.assign(new Error(origemSaldo.bloqueio), { status: 409 });
filtro = origemSaldo.filtro;
rotulo = origemSaldo.rotulo;
} else {
// 22/12/2026 (ordem 54986): serial que já está alocado NA RESERVA DESTA ORDEM (bipe desfeito pelo
// "Devolver estoque", que não mexe no Zen) pode ser bipado de novo - reaproveita a alocação.
if (linhaSerial.reservation?.id && Number(linhaSerial.reservation.id) !== Number(pedido.reservation_id)) throw Object.assign(new Error(`Serial ${serialCode} ja esta reservado/alocado no ZenERP`), { status: 409 });
stockId = linhaSerial.id;
}
// Alocações antigas deste serial nesta ordem (bipe desfeito) não valem mais: a nova linha manda.
// Serial do Zen que JÁ está nesta reserva: o processamento reconhece pela linha e não aloca de novo.
await pool.query(
`UPDATE alocacoes_zen_pendentes SET cancelado_em = now(), processando_ate = NULL,
        erro = COALESCE(erro || ' | ', '') || 'substituída por novo bipe'
  WHERE pedido_id = $1 AND ltrim(numero_serie, '#') = $2 AND cancelado_em IS NULL`,
[pedido.id, numeroSerieLimpo]);
{
await pool.query(
`INSERT INTO alocacoes_zen_pendentes (pedido_id, item_id, produto_id, sku, unidade_serializada_id, numero_serie, filtro, rotulo, stock_id, operador)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
[pedido.id, item.id, item.produto_id, skuProduto, unidadeLocal[0]?.id ?? null, numeroSerieLimpo, filtro, rotulo, stockId, req.usuario?.nome || null]
);
}
await baixarEstoqueFlutuante(item.produto_id);
} catch (erroLote) {
if (unidadeReservada) {
await pool.query(`UPDATE unidades_serializadas SET status = 'em_estoque', atualizado_em = now() WHERE id = $1 AND status = 'separado'`, [unidadeLocal[0].id]);
}
await pool.query(
`UPDATE itens_pedido SET quantidade_separada = GREATEST(quantidade_separada - 1, 0),
status = CASE WHEN quantidade_separada - 1 >= quantidade_x THEN 'completo' WHEN quantidade_separada - 1 <= 0 THEN 'pendente' ELSE 'parcial' END
WHERE id = $1`, [item.id]
);
if (erroLote.status) return res.status(erroLote.status).json({ erro: erroLote.message });
throw erroLote;
}
await registrarMovimentacao({
produtoId: item.produto_id,
tipo: 'separacao',
quantidade: 1,
origemTipo: 'vertical',
destinoTipo: 'pedido',
destinoId: pedido.id,
operador: req.usuario.nome,
unidadeSerializadaId: unidadeLocal[0]?.id ?? null,
numeroSerieSnapshot: numeroSerieLimpo,
...(ehSerialNosso ? {} : identidadeZen(linhaSerial)),
});
const { rows: faltando } = await pool.query(`SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo' LIMIT 1`, [pedido.id]);
const pend = await contarPendentes(pedido.id);
return res.json({
status: 'unidade_bipada',
produto: skuProduto,
quantidadeSeparada: novaQuantidade,
quantidadeTotal: item.quantidade_x,
itemCompleto: novoStatusItem === 'completo',
pedidoCompleto: false,
tudoBipado: faltando.length === 0,
alocacaoPendente: pend.n,
emLote: true,
});
}

let linhaDisponivel;
try {
if (ehSerialNosso) {
// 15/10/2026: unidade que voltou do Estoque Devolução por Verde/Amarelo/Vermelho/Avarias puxa o saldo
// do endereço desse depósito no Zen, nao do MAQ (ver lib/deposito-zen.js). Sem marca = MAQ, como sempre.
const origemSaldo = (await origemAlmoxarifado(unidadeLocal[0].produto_id)) || await origemDoSaldo(pool, unidadeLocal[0].id, req);
if (origemSaldo.bloqueio) {
throw Object.assign(new Error(origemSaldo.bloqueio), { status: 409 });
}
const respostaEstoque = await erp.estoque.linhas({
q: `reservation.id==0;${origemSaldo.filtro};type==REGULAR;productPacking.product.code=='${skuProduto}'`,
max: 1,
});
linhaDisponivel = respostaEstoque.data?.[0];
if (!linhaDisponivel) {
throw Object.assign(new Error(mensagemSemSaldo(origemSaldo, skuProduto)), { status: 409 });
}
} else {
if (linhaSerial.reservation?.id) {
throw Object.assign(new Error(`Serial ${serialCode} ja esta reservado/alocado no ZenERP`), { status: 409 });
}
linhaDisponivel = linhaSerial;
}

// 4. Aloca 1 unidade dessa linha na reserva. Usa a mesma
// verificacao das outras chamadas desse arquivo (ver comentario
// no topo): se a chamada der timeout mas a alocacao ja tiver
// acontecido de verdade no ZenERP, confirma reconsultando a
// propria linha de estoque (reservation.id dela bate com a
// reserva do pedido) e segue em frente. Sem isso, a rota
// devolvia erro 502 pro coletor mesmo com a peca ja alocada no
// Zen, e como o coletor so atualiza o progresso na tela quando a
// chamada tem sucesso, o contador ficava "travado" abaixo do
// valor real (ex: 1/2 quando as duas unidades ja tinham sido
// alocadas de verdade).
await chamarComVerificacao(
() => erp.reservas.alocar(pedido.reservation_id, linhaDisponivel.id, 1,
{}
),
() => erp.estoque.linhas({ q: `id==${linhaDisponivel.id}`, max: 1 })
.then((r) => r.data?.[0]?.reservation?.id ?? null),
pedido.reservation_id
);

// 4.5. A unidade acabou de sair de verdade (alocada no ZenERP) -
// baixa 1 do estoque flutuante do WMS pra esse produto (ver
// comentario na funcao acima). Best-effort: nao trava a bipagem se
// o WMS nao tiver saldo interno pra baixar.
await baixarEstoqueFlutuante(item.produto_id);
} catch (erroAlocacao) {
// A vaga reservada no passo 2.5 (e o status 'separado' travado no
// passo 1.5, se for serial nosso) nao viraram uma alocacao de
// verdade no Zen (erro antes de chegar ali, ou a propria chamada
// falhou de vez, sem confirmar sucesso na reconsulta) - desfaz os
// dois pra nao deixar a unidade "presa" como separada sem nunca ter
// saido de verdade, nem o contador do WMS mentindo sobre o pedido.
if (unidadeReservada) {
await pool.query(
`UPDATE unidades_serializadas SET status = 'em_estoque', atualizado_em = now() WHERE id = $1 AND status = 'separado'`,
[unidadeLocal[0].id]
);
}
const { rows: desfeito } = await pool.query(
`UPDATE itens_pedido
SET quantidade_separada = GREATEST(quantidade_separada - 1, 0),
status = CASE
WHEN quantidade_separada - 1 >= quantidade_x THEN 'completo'
WHEN quantidade_separada - 1 <= 0 THEN 'pendente'
ELSE 'parcial'
END
WHERE id = $1
RETURNING quantidade_separada, status`,
[item.id]
);
if (desfeito[0]) {
novaQuantidade = desfeito[0].quantidade_separada;
novoStatusItem = desfeito[0].status;
}
// CORRECAO 17/09/2026 (pedido 43678): o axios 1.7.x seta sozinho uma
// propriedade `.status` em qualquer erro de chamada HTTP que falhe
// (igual a erroAlocacao.response.status) - isso colidia com a
// convencao `Object.assign(new Error(...), { status: 409 })` usada
// acima pros dois erros construidos localmente (linhas ~721 e ~725),
// entao um erro de VERDADE do ZenERP (ex: 400 genuino do
// reservationOpAllocateStock) tambem caia no `if (erroAlocacao.status)`
// abaixo e vazava a mensagem crua em ingles do axios ("Request failed
// with status code 400") direto pro colaborador na tela do coletor,
// sem traducao nenhuma. Agora um erro de axios de verdade
// (identificado por `.isAxiosError`) tem tratamento proprio, com
// mensagem amigavel e o detalhe do Zen (se houver) so pra diagnostico
// - o `if (erroAlocacao.status)` abaixo continua existindo so pros
// dois erros locais, intencionalmente construidos, que ja tinham
// mensagem em portugues.
if (erroAlocacao.isAxiosError) {
// CORRECAO 17/09/2026: loga o corpo real da resposta do ZenERP no
// console (so aparece nos logs do servidor, nunca pro operador) -
// sem isso nao tinha como diagnosticar POR QUE o Zen recusou uma
// alocacao de verdade (ex: pedido 43678, stockId de um serial que
// tinha acabado de ser removido manualmente de outra reserva).
console.error(
`[separacao-erp] Falha ao alocar serial ${serialCode} (stockId ${linhaDisponivel?.id}) na reserva ${pedido.reservation_id}:`,
erroAlocacao.response?.status,
JSON.stringify(erroAlocacao.response?.data ?? erroAlocacao.message)
);
return res.status(502).json({
erro: `Falha ao alocar o serial ${serialCode} no ZenERP. Tente bipar novamente.`,
detalhe: erroAlocacao.response?.data || erroAlocacao.message,
});
}
if (erroAlocacao.status) {
return res.status(erroAlocacao.status).json({ erro: erroAlocacao.message });
}
throw erroAlocacao;
}

// 6. Se todos os itens do pedido estiverem completos, avanca a etapa.
// CORRECAO 17/09/2026 (pedido 43488): antes isso era um SELECT de
// contagem seguido de um UPDATE separado - entre os dois, um outro
// processo (ex: sincronizarAlocacaoJaFeita rodando no ciclo do
// poller) podia ler esse mesmo pedido bem no instante em que UM item
// estava transitoriamente 'completo' (o UPDATE atomico do passo 2.5
// ja tinha marcado, mas a alocacao no Zen ainda nao tinha confirmado
// nem falhado de vez) e achar "tudo completo" por engano, avancando
// o pedido pra 'estoque_alocado' - que faz a tela do coletor pular
// direto pra foto e esconder a bipagem, mesmo o item variavel voltando
// pra 'parcial' segundos depois quando o Zen realmente falhava (foi
// exatamente o que aconteceu com o serial #102023: nao alocou no Zen,
// o item voltou pra 2/3, mas o pedido ja tinha avancado). Agora e 1
// UPDATE so, atomico, com o "todos completos" resolvido dentro do
// proprio WHERE (NOT EXISTS) - nao tem mais janela entre contar e
// gravar. Isso reduz a chance da corrida, mas a trava de verdade (que
// NUNCA deixa finalizar com item faltando, nao importa como a etapa
// chegou la) fica em POST /finalizar-reserva, mais abaixo.
const { rows: avancado } = await pool.query(
`UPDATE pedidos SET etapa_separacao = 'estoque_alocado'
WHERE id = $1 AND etapa_separacao = 'reserva_iniciada'
AND NOT EXISTS (SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo')
RETURNING id`,
[pedido.id]
);
const tudoCompleto = avancado.length > 0;

// 7. Registra no historico - reaproveita a unidade serializada ja
// achada no passo 0 (mesmo numero de serie, sem "#" na frente).
await registrarMovimentacao({
produtoId: item.produto_id,
tipo: 'separacao',
quantidade: 1,
origemTipo: 'vertical',
destinoTipo: 'pedido',
destinoId: pedido.id,
operador: req.usuario.nome,
unidadeSerializadaId: unidadeLocal[0]?.id ?? null,
numeroSerieSnapshot: numeroSerieLimpo,
...identidadeZen(linhaDisponivel),
});

res.json({
status: 'unidade_alocada',
produto: skuProduto,
quantidadeSeparada: novaQuantidade,
quantidadeTotal: item.quantidade_x,
itemCompleto: novoStatusItem === 'completo',
pedidoCompleto: tudoCompleto,
});
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao processar bipagem', detalhe: erro?.response?.data || erro.message });
}
});

// POST /separacao-erp/:pedidoId/foto
// Body: { fotosBase64: [...] } - agora aceita 1 ou mais fotos de
// comprovacao (antes era so 1, campo fotoBase64 no singular). O
// coletor manda a lista inteira de uma vez (junta todas as fotos que
// o operador tirou antes de confirmar), substituindo qualquer foto
// anterior desse pedido - por isso e sempre a lista completa, nunca
// so a foto nova.
router.post('/:pedidoId/foto', exigirCargo('picking'), async (req, res) => {
const fotosBase64 = req.body?.fotosBase64;
// limpar: true (30/11/2026) - o coletor salva cada foto na hora; ao remover a última, zera a lista
if (req.body?.limpar === true) {
try {
const r = await pool.query(`UPDATE pedidos SET fotos_separacao_base64 = '[]'::jsonb WHERE id = $1`, [req.params.pedidoId]);
if (r.rowCount === 0) return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
return res.json({ status: 'fotos_removidas', totalFotos: 0 });
} catch (erro) {
console.error(erro);
return res.status(500).json({ erro: 'Falha ao remover as fotos' });
}
}
if (!Array.isArray(fotosBase64) || fotosBase64.length === 0) {
return res.status(400).json({ erro: 'Informe fotosBase64 (lista com pelo menos 1 foto)' });
}
try {
// anexar: true (19/10/2026) - o coletor passou a mandar as fotos UMA POR VEZ (a primeira
// substitui a lista, as demais anexam), porque o envio de todas juntas estourava o limite
// de corpo da requisicao da Vercel (4,5 MB) com muitas fotos. Sem anexar, o comportamento
// continua o de sempre: substitui a lista inteira.
const anexar = req.body?.anexar === true;
const { rowCount, rows } = await pool.query(
anexar
? `UPDATE pedidos SET fotos_separacao_base64 = COALESCE(fotos_separacao_base64, '[]'::jsonb) || $2::jsonb WHERE id = $1 RETURNING fotos_separacao_base64`
: `UPDATE pedidos SET fotos_separacao_base64 = $2::jsonb WHERE id = $1 RETURNING fotos_separacao_base64`,
[req.params.pedidoId, JSON.stringify(fotosBase64)]
);
if (rowCount === 0) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
res.json({ status: 'foto_salva', totalFotos: rows[0].fotos_separacao_base64.length });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao salvar foto' });
}
});

// POST /separacao-erp/:pedidoId/finalizar-reserva
// POST /separacao-erp/:pedidoId/alocar-pendentes - aloca no Zen o que foi bipado em lote (ver
// processarAlocacoesPendentes). O coletor chama em laço até zerar; cada chamada cuida de um lote.
router.post('/:pedidoId/alocar-pendentes', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
if (soWms()) return res.json({ alocados: 0, erros: [], pendentes: 0, comErro: 0, pedidoCompleto: await avancarSeTudoBipado(pedido.id), conferencia: [], soWms: true });
res.json(await processarAlocacoesPendentes(pedido, { limite: 300, orcamentoMs: 20000 }));
} catch (erro) {
console.error('[alocar-pendentes]', erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao alocar no ZenERP. Tente de novo.' });
}
});

router.post('/:pedidoId/finalizar-reserva', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
// Alocação em lote: nunca fecha a reserva com bipagem ainda não alocada no Zen.
const pendFinal = await contarPendentes(pedido.id);
if (pendFinal.n > 0) {
const tentativa = await processarAlocacoesPendentes(pedido, { limite: 300, orcamentoMs: 15000 });
if (tentativa.pendentes > 0) {
return res.status(409).json({ erro: `Ainda há ${tentativa.pendentes} unidade(s) bipada(s) aguardando alocação no ZenERP. Use "Alocar no Zen" e tente de novo.`, alocacao: tentativa });
}
}
// perfil "só reserva" (Lojinha, Suporte, Orçamento): foto opcional, mesmo com peça do almoxarifado
// (30/11/2026: a trava da foto das peças foi tirada desses perfis a pedido do Dhiefferton)
const semFoto = !pedido.fotos_separacao_base64 || pedido.fotos_separacao_base64.length === 0;
if (semFoto && pedido.fluxo !== 'so_reserva') {
return res.status(400).json({ erro: pedido.precisa_duas_vias
? 'Precisa tirar a foto das peças do almoxarifado antes de finalizar a reserva'
: 'Precisa tirar a foto de comprovacao antes de finalizar a reserva' });
}

// TRAVA 17/09/2026 (a pedido do Dhiefferton, depois do pedido 43488:
// "se não alocar todos os itens na reserva, não tem como finalizar"):
// confere de verdade, aqui, se sobrou algum item que nao alocou tudo
// que precisava - nunca confia so na etapa_separacao ja estar em
// 'estoque_alocado' pra decidir que pode finalizar, porque essa flag
// pode ter avancado por engano (ver comentario do passo 6 acima, foi
// exatamente o caso do pedido 43488: serial #102023 nao alocou no
// Zen, o item ficou 2/3, mas o pedido tinha avancado pra foto assim
// mesmo). Se sobrar item incompleto, rejeita ANTES de chamar o Zen
// (reservationOpFinish e uma operacao real la, nao da pra desfazer
// so apagando linha daqui) e volta a etapa pra 'reserva_iniciada' -
// assim a tela do coletor volta sozinha pra bipagem (ver
// confirmarFotos em SeparacaoErp.jsx), em vez do operador ficar preso
// na tela de foto sem conseguir bipar a etiqueta que falta.
const { rows: incompletos } = await pool.query(
`SELECT COALESCE(pr.sku, ip.sku_zenerp) AS sku, ip.quantidade_x, ip.quantidade_separada
FROM itens_pedido ip
LEFT JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.pedido_id = $1 AND ip.status <> 'completo'`,
[pedido.id]
);
if (incompletos.length > 0) {
await pool.query(
`UPDATE pedidos SET etapa_separacao = 'reserva_iniciada' WHERE id = $1 AND etapa_separacao = 'estoque_alocado'`,
[pedido.id]
);
const lista = incompletos.map((i) => `${i.sku} (${i.quantidade_separada}/${i.quantidade_x})`).join(', ');
return res.status(400).json({
erro: `Ainda falta alocar item(ns) na reserva antes de finalizar: ${lista}. A ordem voltou pra tela de bipagem.`,
});
}

if (soWms()) {
// Sankhya: não tem reserva, romaneio nem nota pelo WMS. Perfil só reserva / baixa de estoque termina aqui;
// os demais (ex.: Expedição) ainda informam os volumes (definir-volume) e terminam lá.
if (pedido.fluxo === 'so_reserva' || pedido.termina_ao_finalizar_reserva) {
await pool.query(`UPDATE pedidos SET etapa_separacao = 'concluido_no_erp' WHERE id = $1`, [pedido.id]);
return res.json({ status: 'concluido_no_erp', concluida: true, soWms: true });
}
await pool.query(`UPDATE pedidos SET etapa_separacao = 'reserva_finalizada' WHERE id = $1`, [pedido.id]);
return res.json({ status: 'reserva_finalizada', concluida: false, soWms: true });
}
await chamarComVerificacao(
() => erp.reservas.finalizar(pedido.reservation_id, {}),
() => erp.reservas.porId(pedido.reservation_id).then((r) => r.data?.status),
'FINISHED'
);

// Lojinha/Suporte (26/11/2026): avisa o Boxer Operações - preenche início/colaborador/término e
// move o card para Em Conferência. Sem esperar a resposta (falha fica na fila de reenvio do poller).
require('../lib/operacoes-lojinha').avisarSeparacaoConcluida(pedido.id).catch(() => {});

// Perfil que termina na reserva (ex.: BAIXA_ESTOQUE): nao passa por volume/romaneio/nota/conferencia na tela.
// Depois de finalizar a reserva o WMS conclui sozinho no Zen (romaneio PACKED, volumes, nota com perfil
// "Baixa estoque" + observacao) - ver lib/baixa-estoque.js - e a ordem vira 'concluido_no_erp' (etapa
// terminal, sai de todas as listas). Se algum passo falhar, a ordem fica onde parou e e retomada pelo botao
// "Concluir no Zen" ou pelo ciclo do poller. Os demais perfis seguem pro volume/romaneio/nota normais.
const { rows: perfilRows } = await pool.query(
`SELECT COALESCE((to_jsonb(ps) ->> 'termina_ao_finalizar_reserva')::boolean, false) AS termina
FROM pedidos p LEFT JOIN perfis_separacao ps ON ps.codigo = p.perfil_separacao_codigo
WHERE p.id = $1`,
[pedido.id]
);
const terminaNaReserva = perfilRows[0]?.termina === true;
// Perfil "só reserva" (ex.: ORCAMENTO, 26/11/2026): o WMS termina aqui - romaneio e nota ficam com
// quem criou a ordem (B-Operações faz na Liberação de faturamento). Sem volume/romaneio/nota/conferência.
if (pedido.fluxo === 'so_reserva') {
await pool.query(`UPDATE pedidos SET etapa_separacao = 'concluido_no_erp' WHERE id = $1`, [pedido.id]);
return res.json({ status: 'concluido_no_erp', concluida: true });
}
await pool.query(
`UPDATE pedidos SET etapa_separacao = 'reserva_finalizada' WHERE id = $1`,
[pedido.id]
);
if (!terminaNaReserva) {
return res.json({ status: 'reserva_finalizada', concluida: false });
}
const baixa = await concluirBaixaEstoque(pool, { zenErpGet, zenErpPost }, pedido.id, { req, orcamentoMs: 25000 });
if (baixa.status === 'desligado') {
// automacao desligada (funcao/variavel): comportamento anterior - a ordem termina na reserva
await pool.query(`UPDATE pedidos SET etapa_separacao = 'concluido_no_erp' WHERE id = $1`, [pedido.id]);
return res.json({ status: 'concluido_no_erp', concluida: true, baixa });
}
const concluida = baixa.status === 'concluido';
const etapaFinal = concluida
? 'concluido_no_erp'
: (await pool.query(`SELECT etapa_separacao FROM pedidos WHERE id = $1`, [pedido.id])).rows[0]?.etapa_separacao;
res.json({ status: etapaFinal, concluida, baixa });
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao finalizar reserva no ZenERP', detalhe: erro?.response?.data });
}
});

// POST /separacao-erp/:pedidoId/concluir-baixa
// Retoma/conclui no Zen a baixa de estoque (romaneio, volumes, nota com perfil "Baixa estoque" e
// observacao) de uma ordem de perfil que termina na reserva. Idempotente: cada passo confere o Zen antes
// de agir, entao pode ser chamada de novo sem duplicar nada. Ver lib/baixa-estoque.js.
router.post('/:pedidoId/concluir-baixa', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
if (!pedido.termina_ao_finalizar_reserva) {
return res.status(409).json({ erro: 'Essa ordem não é de um perfil de baixa de estoque.' });
}
const baixa = await concluirBaixaEstoque(pool, { zenErpGet, zenErpPost }, pedido.id, { req, orcamentoMs: 25000 });
if (baixa.status === 'nao_aplicavel') {
return res.status(409).json({ erro: 'Essa ordem ainda não está com a reserva finalizada.' });
}
const { rows } = await pool.query(`SELECT etapa_separacao FROM pedidos WHERE id = $1`, [pedido.id]);
res.json({ status: rows[0]?.etapa_separacao, concluida: baixa.status === 'concluido', baixa });
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(500).json({ erro: 'Falha ao concluir a baixa no ZenERP' });
}
});

// POST /separacao-erp/:pedidoId/finalizar-romaneio
router.post('/:pedidoId/finalizar-romaneio', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
if (pedido.termina_ao_finalizar_reserva) {
return res.status(409).json({ erro: 'Ordem de baixa de estoque: o romaneio, os volumes e a nota são feitos pelo "Concluir no Zen" (perfil Baixa estoque), não por esse passo.' });
}
if (pedido.fluxo === 'so_reserva') {
return res.status(409).json({ erro: 'Essa ordem termina ao finalizar a reserva: romaneio e nota não são feitos pelo WMS.' });
}

// 03/12/2026 (ordem 52770): romaneio que já passou de EMBALADO no Zen (faturado/expedido,
// feito por fora) também conta como finalizado - antes só 'PACKED' e a ordem ficava presa.
await chamarComVerificacao(
() => erp.romaneio.embalar(pedido.outgoing_list_id),
() => erp.romaneio.porId(pedido.outgoing_list_id).then((r) => r.data?.status),
(st) => !!st && !['OPEN', 'NEW', 'PENDING', 'PICKING', 'PICKED', 'CANCELED', 'CANCELLED'].includes(String(st).toUpperCase())
);

await pool.query(`UPDATE pedidos SET etapa_separacao = 'romaneio_finalizado' WHERE id = $1`, [pedido.id]);
res.json({ status: 'romaneio_finalizado' });
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao finalizar romaneio no ZenERP', detalhe: erro?.response?.data });
}
});

// POST /separacao-erp/:pedidoId/definir-volume
// Body: { quantidade }
// IMPORTANTE: o endpoint outgoingListOpVolumeCreateAuto devolve o
// outgoingList atualizado, NAO os volumes criados (confirmado no
// schema do ZenERP). Por isso, depois da chamada, sempre buscamos os
// volumes de verdade via GET /material/volume?q=outgoingList.id==X -
// nunca confiar no id que vem na resposta do CreateAuto.
router.post('/:pedidoId/definir-volume', exigirCargo('picking'), async (req, res) => {
const quantidade = Number(req.body?.quantidade) || 1;
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
if (pedido.termina_ao_finalizar_reserva) {
return res.status(409).json({ erro: 'Ordem de baixa de estoque: o romaneio, os volumes e a nota são feitos pelo "Concluir no Zen" (perfil Baixa estoque), não por esse passo.' });
}
if (pedido.fluxo === 'so_reserva') {
return res.status(409).json({ erro: 'Essa ordem termina ao finalizar a reserva: romaneio e nota não são feitos pelo WMS.' });
}

if (soWms()) {
// Sankhya: volumes só no WMS (V0000001...); romaneio e nota desligados - a separação termina aqui
await pool.query(`UPDATE pedidos SET etapa_separacao = 'concluido_no_erp', volume_quantidade = $2 WHERE id = $1`, [pedido.id, quantidade]);
const volumesWms = await require('../lib/volumes-wms').gerarVolumesDoPedido(pedido.id, quantidade);
return res.json({ status: 'concluido_no_erp', quantidade, volumesWms, soWms: true });
}
await chamarComVerificacao(
() => erp.romaneio.criarVolumes(pedido.outgoing_list_id, { quantity: quantidade }),
() => erp.romaneio.porId(pedido.outgoing_list_id).then((r) => r.data?.status),
// 03/12/2026: romaneio já embalado/faturado por fora no Zen também segue (não prende a ordem)
(st) => !!st && !['OPEN', 'NEW', 'PENDING', 'PICKING', 'CANCELED', 'CANCELLED'].includes(String(st).toUpperCase())
);

const respostaVolumes = await erp.romaneio.volumes({
q: `outgoingList.id==${pedido.outgoing_list_id}`,
});
const volumesCriados = respostaVolumes.data || [];
const primeiroVolumeId = volumesCriados[0]?.id ?? null;

await pool.query(
`UPDATE pedidos SET etapa_separacao = 'volume_definido', volume_id = $2, volume_quantidade = $3 WHERE id = $1`,
[pedido.id, primeiroVolumeId, volumesCriados.length || quantidade]
);
// 02/12/2026: volumes do WMS com número único (V0000001...), gravados na ordem; vão para dentro da
// nota quando ela entra num envio (etiqueta de volume e Conferência de embarque). Nunca trava o passo.
const volumesWms = await require('../lib/volumes-wms').gerarVolumesDoPedido(pedido.id, volumesCriados.length || quantidade);
res.json({
status: 'volume_definido',
volumeId: primeiroVolumeId,
totalVolumesCriados: volumesCriados.length,
quantidade,
volumesWms,
});
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao definir volume no ZenERP', detalhe: erro?.response?.data });
}
});

// POST /separacao-erp/:pedidoId/liberar-nota
// Cria a nota fiscal de saida a partir do romaneio. Confirmado com
// o usuario que nao precisa preencher nada manualmente - os campos
// (perfil fiscal, serie, lista de precos) ficam vazios e o ZenERP
// usa o default configurado. Depois de criada, a nota nasce com
// freightType=NONE por padrao - o Boxer sempre embarca como emitente
// do frete, entao buscamos a nota criada e corrigimos esse campo
// (o endpoint de update exige o objeto inteiro, nao so o campo).
router.post('/:pedidoId/liberar-nota', exigirCargo('picking'), async (req, res) => {
try {
const pedido = await buscarPedido(req.params.pedidoId);
if (!pedido) {
return res.status(404).json({ erro: 'Ordem de separação nao encontrada' });
}
if (pedido.termina_ao_finalizar_reserva) {
return res.status(409).json({ erro: 'Ordem de baixa de estoque: o romaneio, os volumes e a nota são feitos pelo "Concluir no Zen" (perfil Baixa estoque), não por esse passo.' });
}
if (pedido.fluxo === 'so_reserva') {
return res.status(409).json({ erro: 'Essa ordem termina ao finalizar a reserva: romaneio e nota não são feitos pelo WMS.' });
}

let notaId = null;
try {
const respostaNota = await erp.romaneio.gerarNota(pedido.outgoing_list_id, {});
const dadosNota = respostaNota.data;
notaId = Array.isArray(dadosNota) ? dadosNota[0]?.id : dadosNota?.id;
} catch (erroChamada) {
// A nota pode ja ter sido criada mesmo com a chamada dando erro de
// resposta - busca por uma nota associada a esse outgoingList antes
// de desistir.
let notaExistente = null;
for (let tentativa = 0; tentativa < 3; tentativa++) {
if (tentativa > 0) {
await aguardar(2000);
}
const resposta = await erp.notasSaida.listar({
q: `outgoingList.id==${pedido.outgoing_list_id}`,
max: 1,
}).catch(() => null);
notaExistente = resposta?.data?.[0];
if (notaExistente) break;
}
if (!notaExistente) {
throw erroChamada;
}
notaId = notaExistente.id;
}

if (notaId) {
const notaCompleta = await erp.notasSaida.porId(notaId);
if (notaCompleta.data?.freightType !== 'ISSUER') {
await erp.notasSaida.salvar({ ...notaCompleta.data, freightType: 'ISSUER' });
}
}

await pool.query(`UPDATE pedidos SET etapa_separacao = 'nota_liberada' WHERE id = $1`, [pedido.id]);
res.json({ status: 'nota_liberada' });
} catch (erro) {
console.error(erro?.response?.data || erro);
res.status(502).json({ erro: 'Falha ao liberar nota no ZenERP', detalhe: erro?.response?.data });
}
});

// POST /separacao-erp/limpar-processados-externamente?limit=20
// Muitos pedidos "pendente" nunca chegam a ser tocados pelo nosso
// sistema porque o time processa direto na tela do ZenERP. Essa
// rota verifica, em lotes, se a reserva de cada pedido pendente
// ainda esta APPROVED no ZenERP - se nao estiver mais, marca como
// 'processado_externamente' pra sumir da fila (sem apagar o
// registro, so parar de contar ele como pendente aqui).
router.post('/limpar-processados-externamente', exigirCargo('admin'), async (req, res) => {
const limit = Math.min(Number(req.query.limit) || 20, 50);
try {
const { rows: pendentes } = await pool.query(
`SELECT id, numero_erp, reservation_id FROM pedidos
WHERE etapa_separacao = 'pendente' AND reservation_id IS NOT NULL AND perfil_separacao_codigo IN (SELECT codigo FROM perfis_separacao)
ORDER BY criado_em ASC LIMIT $1`,
[limit]
);

const resultados = [];
for (const pedido of pendentes) {
try {
const resposta = await erp.reservas.porId(pedido.reservation_id);
const statusReal = resposta.data?.status;
if (statusReal !== 'APPROVED') {
await pool.query(
`UPDATE pedidos SET etapa_separacao = 'processado_externamente' WHERE id = $1`,
[pedido.id]
);
resultados.push({ numeroErp: pedido.numero_erp, statusReal, acao: 'removido_da_fila' });
} else {
resultados.push({ numeroErp: pedido.numero_erp, statusReal, acao: 'mantido' });
}
} catch (erroItem) {
resultados.push({ numeroErp: pedido.numero_erp, erro: erroItem.message });
}
}

const { rows: restam } = await pool.query(
`SELECT COUNT(*) AS total FROM pedidos WHERE etapa_separacao = 'pendente'`
);

res.json({ processados: resultados.length, restam: Number(restam[0].total), resultados });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao limpar ordens de separação processadas externamente' });
}
});

// POST /separacao-erp/corrigir-alocacao-almoxarifado?limit=20
// Correção única (rodar manualmente, uma ou mais vezes até "restam"
// chegar em 0) pra pedido que já estava parado na fila antes da
// checagem de sincronizarAlocacaoJaFeita existir (ver comentário
// dela em poller.js) - pedido com peça do almoxarifado que ficou
// preso em "0/X" porque ninguém tem serial físico pra bipar uma
// peça que nunca passa pelo coletor. Só toca pedido em 'pendente'
// ou 'reserva_iniciada' (ainda não concluiu a separação) - pedido
// mais adiante no fluxo já teve todos os itens completados de
// algum jeito, não precisa de correção.
router.post('/corrigir-alocacao-almoxarifado', exigirCargo('admin'), async (req, res) => {
const limit = Math.min(Number(req.query.limit) || 20, 50);
try {
const { rows: pedidos } = await pool.query(
`SELECT id, numero_erp, reservation_id FROM pedidos
WHERE etapa_separacao IN ('pendente', 'reserva_iniciada') AND reservation_id IS NOT NULL
ORDER BY criado_em ASC LIMIT $1`,
[limit]
);

const resultados = [];
for (const pedido of pedidos) {
const resultado = await sincronizarAlocacaoJaFeita(pedido.id, pedido.reservation_id);
resultados.push({ numeroErp: pedido.numero_erp, ...resultado });
}

const { rows: restam } = await pool.query(
`SELECT COUNT(*) AS total FROM pedidos WHERE etapa_separacao IN ('pendente', 'reserva_iniciada') AND reservation_id IS NOT NULL`
);

res.json({ processados: resultados.length, restam: Number(restam[0].total), resultados });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao corrigir alocação do almoxarifado' });
}
});

// POST /separacao-erp/corrigir-itens-faltando?limit=20
// Correção única (rodar manualmente) pra pedido gravado ANTES da
// mudança de 09/09/2026 (ver gravarPedido() em poller.js e a
// migração itens_pedido_permite_item_externo_almoxarifado): item cujo
// SKU não estava cadastrado em produtos era simplesmente descartado
// (só um console.warn), então o pedido podia ficar com menos itens
// visíveis do que o pedido de verdade tem (ex.: pedido 42442 - só 1
// de 9 itens gravado, os outros 8 eram peças do almoxarifado sem SKU
// cadastrado). Re-busca os itens desse pedido no ZenERP e insere
// qualquer um que ainda não esteja em itens_pedido - registrado
// normal se o SKU existir em produtos, ou como item "externo"
// (separado pelo almoxarifado, sem bipagem) se não existir. Não toca
// em item que já está gravado.
router.post('/corrigir-itens-faltando', exigirCargo('admin'), async (req, res) => {
const limit = Math.min(Number(req.query.limit) || 20, 50);
try {
const { rows: pedidos } = await pool.query(
`SELECT id, numero_erp FROM pedidos
WHERE etapa_separacao NOT IN ('nota_liberada', 'embarque_liberado', 'processado_externamente', 'concluido_no_erp')
ORDER BY criado_em ASC LIMIT $1`,
[limit]
);

const resultados = [];
for (const pedido of pedidos) {
const itensZen = await buscarItensDoPedido(Number(pedido.numero_erp)).catch((erro) => {
console.warn(`[corrigir-itens-faltando] Falha ao buscar itens do pedido ${pedido.numero_erp} no ZenERP:`, erro?.response?.data || erro.message);
return null;
});
if (!itensZen) {
resultados.push({ numeroErp: pedido.numero_erp, erro: 'falha_zenerp' });
continue;
}

const { rows: existentes } = await pool.query(
`SELECT COALESCE(pr.sku, ip.sku_zenerp) AS sku FROM itens_pedido ip LEFT JOIN produtos pr ON pr.id = ip.produto_id WHERE ip.pedido_id = $1`,
[pedido.id]
);
const skusExistentes = new Set(existentes.map((r) => r.sku));

let adicionados = 0;
for (const item of itensZen) {
if (skusExistentes.has(item.sku)) continue;

const produto = await pool.query(`SELECT id, separado_pelo_almoxarifado FROM produtos WHERE sku = $1`, [item.sku]);
if (produto.rowCount === 0) {
await pool.query(
`INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x, quantidade_separada, status, sku_zenerp, descricao_zenerp)
VALUES ($1, NULL, $2, $2, 'completo', $3, $4)`,
[pedido.id, item.quantidade, item.sku, item.descricao]
);
} else if (produto.rows[0].separado_pelo_almoxarifado) {
// Mesmo tratamento do gravarPedido em poller.js (ver comentario
// la) - produto cadastrado mas marcado como separado pelo
// Almoxarifado entra direto como completo, sem exigir bipagem.
await pool.query(
`INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x, quantidade_separada, status)
VALUES ($1, $2, $3, $3, 'completo')`,
[pedido.id, produto.rows[0].id, item.quantidade]
);
} else {
await pool.query(
`INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x) VALUES ($1, $2, $3)`,
[pedido.id, produto.rows[0].id, item.quantidade]
);
}
adicionados += 1;
}
if (adicionados > 0) {
resultados.push({ numeroErp: pedido.numero_erp, itensAdicionados: adicionados });
}
}

res.json({ pedidosVerificados: pedidos.length, pedidosCorrigidos: resultados.length, resultados });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao corrigir itens faltando' });
}
});

// POST /separacao-erp/reabrir-processados-externamente?limit=20
// Correção única (rodar manualmente) pra pedido marcado
// 'processado_externamente' por engano - ver comentário de
// pickingOrderRealmenteEncerrado() em poller.js: pedido com peça do
// almoxarifado (ou qualquer outro cujo reservation.status saiu de
// APPROVED por um motivo que não é o pedido ter sido concluído)
// estava sendo dado como encerrado e sumindo da fila de Separação
// pra sempre, mesmo continuando 'pendente' (nunca tocado aqui) e
// ainda precisando ser separado/finalizado. Confere de novo, direto
// no pickingOrder do ZenERP - se o status real NÃO for 'FINISHED',
// volta o pedido pra 'pendente' (reaparece na fila). Não mexe em
// pedido que o ZenERP confirma como realmente FINISHED.
router.post('/reabrir-processados-externamente', exigirCargo('admin'), async (req, res) => {
const limit = Math.min(Number(req.query.limit) || 20, 50);
try {
const { rows: pedidos } = await pool.query(
`SELECT id, numero_erp, reservation_id FROM pedidos
WHERE etapa_separacao = 'processado_externamente'
ORDER BY criado_em DESC LIMIT $1`,
[limit]
);

const reabertos = [];
const mantidos = [];
for (const pedido of pedidos) {
let status = null;
try {
const resposta = await erp.ordensSeparacao.listar({ q: `id==${pedido.numero_erp}` });
const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
status = lista[0]?.status ?? null;
} catch (erro) {
console.warn(`[reabrir-processados-externamente] Falha ao consultar pedido ${pedido.numero_erp} no ZenERP:`, erro?.response?.data || erro.message);
mantidos.push({ numeroErp: pedido.numero_erp, motivo: 'falha_zenerp' });
continue;
}

if (status === 'FINISHED') {
mantidos.push({ numeroErp: pedido.numero_erp, motivo: 'confirmado_finished' });
continue;
}

await pool.query(`UPDATE pedidos SET etapa_separacao = 'pendente' WHERE id = $1`, [pedido.id]);
// Confere de novo se algo ja foi alocado na reserva enquanto o
// pedido ficou parado (mesma ideia do iniciar-reserva) - best
// effort, nao trava a reabertura se falhar.
await sincronizarAlocacaoJaFeita(pedido.id, pedido.reservation_id);
reabertos.push({ numeroErp: pedido.numero_erp, statusNoZen: status });
}

const { rows: restam } = await pool.query(
`SELECT COUNT(*) AS total FROM pedidos WHERE etapa_separacao = 'processado_externamente'`
);

res.json({ pedidosVerificados: pedidos.length, reabertos, mantidos, restam: Number(restam[0].total) });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao reabrir pedidos processados externamente' });
}
});

// POST /separacao-erp/reabrir-revertidos?limit=20
// Correção única (rodar manualmente) pra pedido marcado
// 'revertido_no_zen' por engano - ver comentário de
// verificarPedidosRevertidosNoZen() em poller.js (22/09/2026,
// atualizado depois que o usuário confirmou como a reversão
// aparece de verdade no Zen: o próprio pedido some da tela, "como
// se nunca tivesse existido"). Confere de novo, direto no
// ZenERP, se o pedido voltou a existir. Se voltou (ex: alguém
// desfez a reversão no Zen, ou foi falso positivo por falha
// temporária de rede), volta o pedido pra etapa que ele tinha
// antes de ser marcado (etapa_antes_reversao) - não pra 'pendente'
// fixo, porque o pedido pode ter sido revertido em qualquer etapa
// (reserva_iniciada em diante). Não mexe em pedido que o ZenERP
// ainda confirma como inexistente.
router.post('/reabrir-revertidos', exigirCargo('admin'), async (req, res) => {
const limit = Math.min(Number(req.query.limit) || 20, 50);
try {
const { rows: pedidos } = await pool.query(
`SELECT id, numero_erp, reservation_id, etapa_antes_reversao FROM pedidos
WHERE etapa_separacao = 'revertido_no_zen'
ORDER BY criado_em DESC LIMIT $1`,
[limit]
);

const reabertos = [];
const mantidos = [];
for (const pedido of pedidos) {
if (!pedido.etapa_antes_reversao || !ETAPAS_RESTAURAVEIS.includes(pedido.etapa_antes_reversao)) {
mantidos.push({ numeroErp: pedido.numero_erp, motivo: 'sem_etapa_anterior_registrada' });
continue;
}

let aindaExiste;
try {
// Usa a versão que deixa o erro estourar (não a com fallback
// otimista) - aqui, ao contrário de verificarPedidosRevertidosNoZen,
// uma falha de rede NÃO deve reabrir o pedido por engano.
aindaExiste = await consultarPickingOrderNoZen(pedido.numero_erp);
} catch (erro) {
console.warn(`[reabrir-revertidos] Falha ao consultar pedido ${pedido.numero_erp} no ZenERP:`, erro?.response?.data || erro.message);
mantidos.push({ numeroErp: pedido.numero_erp, motivo: 'falha_zenerp' });
continue;
}

if (!aindaExiste) {
mantidos.push({ numeroErp: pedido.numero_erp, motivo: 'confirmado_revertido' });
continue;
}

await pool.query(
`UPDATE pedidos SET etapa_separacao = $2, etapa_antes_reversao = NULL WHERE id = $1`,
[pedido.id, pedido.etapa_antes_reversao]
);
reabertos.push({ numeroErp: pedido.numero_erp, etapaRestaurada: pedido.etapa_antes_reversao });
}

const { rows: restam } = await pool.query(
`SELECT COUNT(*) AS total FROM pedidos WHERE etapa_separacao = 'revertido_no_zen'`
);

res.json({ pedidosVerificados: pedidos.length, reabertos, mantidos, restam: Number(restam[0].total) });
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao reabrir pedidos revertidos no Zen' });
}
});

// POST /separacao-erp/devolver-seriais-cancelados
// Roda AGORA a mesma varredura que o ciclo do poller faz (19/10/2026, ver
// lib/devolucao-pedido-cancelado.js): devolve ao picking os seriais presos em pedidos
// 'revertido_no_zen'. Admin. Responde com o que foi devolvido, por pedido.
router.post('/devolver-seriais-cancelados', exigirCargo('admin'), async (req, res) => {
try {
const resultado = await require('../lib/devolucao-pedido-cancelado').varrerPedidosCancelados(pool, {
limite: 200,
operador: `${req.usuario.nome} (pedido cancelado no Zen)`,
});
if (resultado.desligado) {
return res.status(409).json({ erro: 'Devolução de seriais de pedido cancelado está desligada (função ou variável de emergência).' });
}
res.json(resultado);
} catch (erro) {
console.error(erro);
res.status(500).json({ erro: 'Falha ao devolver seriais de pedidos cancelados' });
}
});

// POST /separacao-erp/:pedidoId/itens/:itemId/devolver-estoque
// Pedido do usuario (29/09/2026): quando o cliente desiste da compra e
// a OS e cancelada, os itens que ja tinham sido bipados na Separacao
// ficam "presos" (unidades_serializadas.status='separado',
// itens_pedido.quantidade_separada > 0) mesmo sem nunca terem saido de
// verdade da Boxer - a peca so foi tirada da posicao de picking e
// alocada na reserva do pedido no ZenERP, nunca chegou a embarcar. Essa
// rota devolve TODA a quantidade ja separada desse item de volta pro
// estoque (por item inteiro, nao por serial - decisao confirmada com o
// usuario).
//
// Only admin (decisao confirmada com o usuario, mesmo padrao das outras
// rotas de correcao de estoque fora do fluxo normal, ver
// reabrir-processados-externamente/corrigir-alocacao-almoxarifado
// acima) - e libera pra QUALQUER pedido, nao so 'revertido_no_zen'
// (decisao confirmada com o usuario), entao quem usa precisa saber: se
// a reserva no ZenERP AINDA estiver ativa (pedido nao revertido/
// cancelado la), essa rota so ajusta o WMS - a reserva no Zen continua
// de pe e precisa ser cancelada/desalocada la manualmente, senao o Zen
// segue achando que aquela unidade ta reservada pra esse pedido enquanto
// o WMS ja mostra ela disponivel nao (mesma decisao ja tomada pro
// retorno de Transferencia de Deposito, patch 0086 - ver
// transferencia-deposito.js /retornar).
//
// O que e revertido, e o que NAO e (mesmo padrao usado nas correcoes
// manuais que ja fizeram isso na mao pra pedido especifico - ver
// migracoes reverte_bipagem_pedido_43678, reverte_bipagem_errada_pedido_
// 43132, reverte_seriais_bipados_errado_pedido_43701): reativa a unidade
// serializada NOSSA (status 'separado' -> 'em_estoque', sem mexer em
// pallet_id/endereco_id - a bipagem nunca mexeu neles, ja estavam NULL
// antes) e zera itens_pedido.quantidade_separada/status. NAO mexe em
// unidades_picking (a "estoque flutuante" que a bipagem baixa e best-
// effort/pode ja estar desatualizada de outras formas - nenhuma das
// correcoes manuais anteriores tentou re-somar ali, e forcar isso aqui
// arriscaria contar 2x se o saldo la ja nao tivesse sido baixado de
// verdade). NAO desaloca a reserva no ZenERP (fica manual, ver aviso
// acima). Item sem produto_id (separado pelo almoxarifado,
// separado_externo=true - nunca passa pela bipagem) nao tem nada pra
// devolver aqui.
router.post('/:pedidoId/itens/:itemId/devolver-estoque', exigirCargo('admin'), async (req, res) => {
const client = await pool.connect();
try {
await client.query('BEGIN');

const { rows: itemRows } = await client.query(
`SELECT ip.id, ip.produto_id, ip.quantidade_separada, pr.sku
FROM itens_pedido ip
LEFT JOIN produtos pr ON pr.id = ip.produto_id
WHERE ip.id = $1 AND ip.pedido_id = $2
FOR UPDATE OF ip`,
[req.params.itemId, req.params.pedidoId]
);
const item = itemRows[0];
if (!item) {
await client.query('ROLLBACK');
return res.status(404).json({ erro: 'Item nao encontrado nesta ordem de separação' });
}
if (!item.produto_id) {
await client.query('ROLLBACK');
return res.status(400).json({ erro: 'Item separado pelo almoxarifado (fora do WMS) - nao passou pela bipagem, nao ha nada pra devolver aqui' });
}
const quantidade = item.quantidade_separada;
if (quantidade <= 0) {
await client.query('ROLLBACK');
return res.status(400).json({ erro: 'Este item nao tem nenhuma quantidade separada pra devolver' });
}

// Unidades NOSSAS bipadas nesse pedido/item que ainda estao
// 'separado' (nao foram revertidas antes) - acha via o historico da
// bipagem original (movimentacoes tipo='separacao', destino=pedido).
// Trava até LIMIT quantidade (nunca mais unidades do que o proprio
// item registra como separadas).
//
// BUG CORRIGIDO 29/09/2026 (achado no pedido 44384, serial #102286
// entre outros): a versao original casava pelo NUMERO DE SERIE
// (m.numero_serie_snapshot = us.numero_serie) em vez de pelo FK
// unidade_serializada_id que a propria rota de bipagem ja grava em
// cada movimentacao 'separacao' (ver linha ~1011, `unidadeSerializadaId:
// unidadeLocal[0]?.id`). O problema: a bipagem tira o "#" da frente do
// serial antes de gravar o snapshot (`numeroSerieLimpo = serialCode.
// replace(/^#/, '')`, linha ~736), mas unidades_serializadas.numero_serie
// SEMPRE mantem o "#" (gravado assim no recebimento - ver
// recebimento.js). Ou seja "102286" (snapshot) nunca batia com "#102286"
// (numero_serie) - a query sempre voltava vazia, o item.quantidade_
// separada era zerado e a movimentacao 'cancelamento_separacao' era
// registrada normalmente (por isso a tela de Historico mostrava o
// cancelamento como se tivesse funcionado), mas a unidade fisica NUNCA
// saia de status='separado' - ficava invisivel pro estoque e indisponivel
// pra bipar de novo em outro pedido, exatamente o sintoma reportado.
// Corrigido usando o FK direto (unidade_serializada_id), que nao depende
// de nenhuma formatacao de string. Pedido 44384 (16 unidades dos SKUs
// 99486 e 99488, incluindo a #102286) corrigido manualmente no banco na
// mesma data - ver claude/pendencias.md.
const { rows: unidades } = await client.query(
`SELECT us.id, us.numero_serie FROM unidades_serializadas us
JOIN movimentacoes m ON m.unidade_serializada_id = us.id
WHERE us.produto_id = $1 AND us.status = 'separado'
AND m.tipo = 'separacao' AND m.destino_tipo = 'pedido' AND m.destino_id = $2
ORDER BY m.criado_em ASC
LIMIT $3
FOR UPDATE OF us`,
[item.produto_id, req.params.pedidoId, quantidade]
);
if (unidades.length > 0) {
await client.query(
`UPDATE unidades_serializadas SET status = 'em_estoque', atualizado_em = now() WHERE id = ANY($1)`,
[unidades.map((u) => u.id)]
);
}

await client.query(
`UPDATE itens_pedido SET quantidade_separada = 0, status = 'pendente' WHERE id = $1`,
[item.id]
);
// 22/12/2026 (ordem 54986): as alocações do item saem da fila do WMS junto com o bipe. Antes ficavam
// "alocadas" no WMS para sempre, mesmo depois de alguém desalocar no Zen, e o rebipe não alocava de novo.
// Se o Zen ainda tiver a unidade na reserva, o rebipe/conferência reconhece e não aloca em dobro.
await client.query(
`UPDATE alocacoes_zen_pendentes SET cancelado_em = now(), processando_ate = NULL,
        erro = COALESCE(erro || ' | ', '') || 'bipe desfeito (Devolver estoque)'
  WHERE pedido_id = $1 AND item_id = $2 AND cancelado_em IS NULL`,
[req.params.pedidoId, item.id]
).catch(() => {});

// Registra 1 movimentacao por unidade reativada, com o numero de
// serie real (mesmo padrao que a bipagem usa - ver linha ~1002) - assim
// o Historico mostra qual peça fisica voltou, em vez de "-" na coluna
// Serie. O que sobrar da quantidade sem unidade NOSSA pra reativar
// (serial de fabrica/legado, nunca existiu em unidades_serializadas)
// continua registrado como 1 linha agregada, sem serial - nao tem
// unidade fisica rastreada por nos pra apontar.
for (const u of unidades) {
await client.query(
`INSERT INTO movimentacoes (produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, operador, unidade_serializada_id, numero_serie_snapshot)
VALUES ($1, 'cancelamento_separacao', 1, 'pedido', $2, 'picking', $3, $4, $5)`,
[item.produto_id, req.params.pedidoId, req.usuario.nome, u.id, u.numero_serie]
);
}
const restante = quantidade - unidades.length;
if (restante > 0) {
await client.query(
`INSERT INTO movimentacoes (produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, operador)
VALUES ($1, 'cancelamento_separacao', $2, 'pedido', $3, 'picking', $4)`,
[item.produto_id, restante, req.params.pedidoId, req.usuario.nome]
);
}

await client.query('COMMIT');

res.json({
status: 'devolvido_ao_estoque',
produto: item.sku,
quantidadeDevolvida: quantidade,
unidadesReativadas: unidades.length,
});
} catch (erro) {
await client.query('ROLLBACK').catch(() => {});
console.error(erro);
res.status(500).json({ erro: 'Falha ao devolver item ao estoque' });
} finally {
client.release();
}
});

// POST /separacao-erp/:pedidoId/voltar-para-fila
// Pedido do usuario (18/11/2026): o pedido 50846 foi revertido "ao inicio"
// no ZenERP, mas no WMS ficou em 'nota_liberada' e sumiu da fila de
// Separacao do coletor (a fila ignora essas etapas - ver GET /fila). Antes
// so dava pra corrigir por SQL na mao. Essa rota devolve o pedido pra
// 'pendente' (reaparece na fila) so se TODAS as condicoes abaixo valerem:
// - etapa atual em ETAPAS_VOLTAR_PARA_FILA (nao mexe em pedido em andamento
// nem em 'embarque_liberado'/'concluido_no_erp', que ja embarcaram);
// - o pedido tem reservation_id (sem reserva nao entra na fila);
// - nenhum item com quantidade_separada > 0: quem tem item separado precisa
// usar antes o botao "Devolver" (devolver-estoque), pra nao deixar serial
// preso em 'separado'.
// So ajusta o WMS: se a reserva no ZenERP nao estiver APPROVED, o poller pode
// marcar o pedido de novo como 'processado_externamente'. Kill switch:
// VOLTAR_PARA_FILA_DESLIGADO=1. Rollback: UPDATE pedidos SET etapa_separacao =
// '<etapaAnterior devolvida na resposta>' WHERE numero_erp = '<numero>'.
const ETAPAS_VOLTAR_PARA_FILA = ['nota_liberada', 'processado_externamente', 'revertido_no_zen'];
router.post('/:pedidoId/voltar-para-fila', exigirCargo('admin'), async (req, res) => {
if (process.env.VOLTAR_PARA_FILA_DESLIGADO === '1') {
return res.status(503).json({ erro: 'Voltar pedido para a fila está desligado (VOLTAR_PARA_FILA_DESLIGADO)' });
}
const client = await pool.connect();
try {
await client.query('BEGIN');

const { rows } = await client.query(
`SELECT id, numero_erp, etapa_separacao, reservation_id FROM pedidos WHERE id = $1 FOR UPDATE`,
[req.params.pedidoId]
);
const pedido = rows[0];
if (!pedido) {
await client.query('ROLLBACK');
return res.status(404).json({ erro: 'Ordem de separação não encontrada' });
}
if (pedido.etapa_separacao === 'pendente') {
await client.query('ROLLBACK');
return res.status(400).json({ erro: `A ordem ${pedido.numero_erp} já está na fila de separação` });
}
if (!ETAPAS_VOLTAR_PARA_FILA.includes(pedido.etapa_separacao)) {
await client.query('ROLLBACK');
return res.status(400).json({ erro: `A ordem ${pedido.numero_erp} está na etapa "${pedido.etapa_separacao}" - só dá pra voltar pra fila quem está em: ${ETAPAS_VOLTAR_PARA_FILA.join(', ')}` });
}
if (!pedido.reservation_id && !soWms()) {
await client.query('ROLLBACK');
return res.status(400).json({ erro: `A ordem ${pedido.numero_erp} não tem reserva no ZenERP - não entra na fila de separação` });
}

const { rows: separados } = await client.query(
`SELECT COUNT(*)::int AS total FROM itens_pedido WHERE pedido_id = $1 AND quantidade_separada > 0`,
[pedido.id]
);
if (separados[0].total > 0) {
await client.query('ROLLBACK');
return res.status(409).json({ erro: `A ordem ${pedido.numero_erp} ainda tem ${separados[0].total} item(ns) com quantidade separada - use "Devolver" nesses itens antes de voltar a ordem pra fila` });
}

await client.query(
`UPDATE pedidos SET etapa_separacao = 'pendente', etapa_antes_reversao = NULL WHERE id = $1`,
[pedido.id]
);
await client.query('COMMIT');

console.log(`[voltar-para-fila] ${req.usuario.nome} voltou a ordem ${pedido.numero_erp} de "${pedido.etapa_separacao}" para "pendente"`);
res.json({ numeroErp: pedido.numero_erp, etapaAnterior: pedido.etapa_separacao, etapa: 'pendente' });
} catch (erro) {
await client.query('ROLLBACK').catch(() => {});
console.error(erro);
res.status(500).json({ erro: 'Falha ao voltar a ordem de separação para a fila' });
} finally {
client.release();
}
});

// POST /separacao-erp/:pedidoId/itens/:itemId/marcar-almoxarifado
// 19/11/2026, a pedido do Dhiefferton: botão "Feito pelo almoxarifado" no Acompanhamento de ordens.
// Serve pra peça que o almoxarifado separa por fora do coletor (sem bipar serial aqui) e que já
// está alocada na reserva do pedido no ZenERP - o WMS só precisa saber que o item está completo.
// A trava de 17/09/2026 (não finaliza se faltar alocar item na reserva) continua valendo: antes de
// marcar, a rota CONFERE NO ZENERP se a reserva tem o SKU alocado na quantidade pedida; se tiver
// menos, recusa (409) e não altera nada. Se o Zen não responder, também recusa (502).
// Só ajusta o WMS (quantidade_separada = quantidade_x, status 'completo') e, se foi o último item
// que faltava, avança a etapa pra 'estoque_alocado' (mesma regra do poller). Só vale pra ordem em
// 'pendente' ou 'reserva_iniciada'. Kill switch: MARCAR_ALMOXARIFADO_DESLIGADO=1.
// Rollback: UPDATE itens_pedido SET quantidade_separada = <valor anterior da resposta>, status =
// '<statusAnterior da resposta>' WHERE id = '<itemId>' (e a etapa, se tiver avançado).
const ETAPAS_MARCAR_ALMOXARIFADO = ['pendente', 'reserva_iniciada'];
router.post('/:pedidoId/itens/:itemId/marcar-almoxarifado', exigirCargo('admin'), async (req, res) => {
    if (process.env.MARCAR_ALMOXARIFADO_DESLIGADO === '1') {
        return res.status(503).json({ erro: 'Marcar item como feito pelo almoxarifado está desligado (MARCAR_ALMOXARIFADO_DESLIGADO)' });
    }
    try {
        const { rows } = await pool.query(
            `SELECT ip.id, ip.produto_id, ip.quantidade_x, ip.quantidade_separada, ip.status, pr.sku,
                    p.id AS pedido_id, p.numero_erp, p.etapa_separacao, p.reservation_id
             FROM itens_pedido ip
             JOIN pedidos p ON p.id = ip.pedido_id
             LEFT JOIN produtos pr ON pr.id = ip.produto_id
             WHERE ip.id = $1 AND ip.pedido_id = $2`,
            [req.params.itemId, req.params.pedidoId]
        );
        const item = rows[0];
        if (!item) return res.status(404).json({ erro: 'Item não encontrado nesta ordem de separação' });
        if (!item.produto_id) return res.status(400).json({ erro: 'Este item já é do almoxarifado (sem cadastro de produto) - não precisa marcar' });
        if (item.status === 'completo') return res.status(400).json({ erro: `O item ${item.sku} já está completo (${item.quantidade_separada}/${item.quantidade_x})` });
        if (!ETAPAS_MARCAR_ALMOXARIFADO.includes(item.etapa_separacao)) {
            return res.status(400).json({ erro: `A ordem ${item.numero_erp} está na etapa "${item.etapa_separacao}" - só dá pra marcar item de ordem em: ${ETAPAS_MARCAR_ALMOXARIFADO.join(', ')}` });
        }
        if (!item.reservation_id) return res.status(400).json({ erro: `A ordem ${item.numero_erp} não tem reserva no ZenERP` });
        if (/['"\\]/.test(item.sku)) return res.status(400).json({ erro: `SKU ${item.sku} tem caractere inválido para conferir no ZenERP` });

        // Confere no Zen: quanto desse SKU já está alocado na reserva do pedido.
        let alocado = 0;
        try {
            const resposta = await erp.estoque.linhas({
                q: `reservation.id==${item.reservation_id};productPacking.product.code=='${item.sku}'`,
            });
            const linhas = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
            alocado = linhas.reduce((soma, l) => soma + (Number(l.quantity) || 0), 0);
        } catch (erro) {
            console.error('[marcar-almoxarifado] falha ao conferir no ZenERP:', erro?.response?.data || erro.message);
            return res.status(502).json({ erro: 'Não consegui conferir a alocação no ZenERP agora. Nada foi alterado - tente de novo.' });
        }
        if (alocado < Number(item.quantidade_x)) {
            return res.status(409).json({
                erro: `O ZenERP mostra ${alocado} de ${item.quantidade_x} unidade(s) de ${item.sku} alocadas na reserva ${item.reservation_id}. ` +
                      `Aloque o restante no Zen (ou bipe no coletor) antes de marcar como feito pelo almoxarifado. Nada foi alterado.`,
            });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const { rows: atual } = await client.query(
                `SELECT ip.quantidade_separada, ip.status, p.etapa_separacao
                 FROM itens_pedido ip JOIN pedidos p ON p.id = ip.pedido_id
                 WHERE ip.id = $1 FOR UPDATE OF ip, p`,
                [item.id]
            );
            if (!atual[0] || atual[0].status === 'completo' || !ETAPAS_MARCAR_ALMOXARIFADO.includes(atual[0].etapa_separacao)) {
                await client.query('ROLLBACK');
                return res.status(409).json({ erro: 'O item ou a ordem mudou enquanto conferia no ZenERP. Atualize a tela e tente de novo.' });
            }
            await client.query(
                `UPDATE itens_pedido SET quantidade_separada = quantidade_x, status = 'completo' WHERE id = $1`,
                [item.id]
            );
            const avancou = await client.query(
                `UPDATE pedidos SET etapa_separacao = 'estoque_alocado'
                 WHERE id = $1 AND etapa_separacao = 'reserva_iniciada'
                   AND NOT EXISTS (SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo')`,
                [item.pedido_id]
            );
            await client.query('COMMIT');

            console.log(
                `[marcar-almoxarifado] ${req.usuario.nome} marcou ${item.sku} da ordem ${item.numero_erp} como feito pelo almoxarifado ` +
                `(antes ${atual[0].quantidade_separada}/${item.quantidade_x} "${atual[0].status}"; Zen: ${alocado} alocado(s) na reserva ${item.reservation_id})`
            );
            res.json({
                numeroErp: item.numero_erp,
                sku: item.sku,
                quantidade: Number(item.quantidade_x),
                quantidadeAnterior: Number(atual[0].quantidade_separada),
                statusAnterior: atual[0].status,
                alocadoNoZen: alocado,
                ordemAvancou: avancou.rowCount > 0,
            });
        } catch (erro) {
            await client.query('ROLLBACK').catch(() => {});
            throw erro;
        } finally {
            client.release();
        }
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao marcar o item como feito pelo almoxarifado' });
    }
});

module.exports = router;
