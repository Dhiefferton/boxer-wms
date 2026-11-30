// ============================================================
// /baixa-requisicao — Baixa de requisição (uso e consumo) na reserva semanal do Zen
// (28/11/2026, pedido do Dhiefferton)
//
// Como funciona hoje: o colaborador pede peças no Boxer Operações (requisição), o
// operador separa e baixa na reserva semanal criada no Zen. Aqui, no coletor:
//   1) o operador digita o nº da reserva do Zen (o WMS confere se existe e não está finalizada);
//   2) bipa qualquer item (reserva livre, sem lista):
//      - serial do WMS (#123456)           -> 1 unidade, sai do estoque do WMS
//      - serial de fábrica que só o Zen tem -> 1 unidade, aloca a própria linha do serial
//      - caixa bin M<sku>, SKU ou código de barras de produto sem serial -> pede a quantidade;
//        peça do almoxarifado com etiqueta mestre baixa da etiqueta (só com saldo, depois da virada)
//   3) o WMS aloca no Zen NA HORA (não fica fila) e registra a baixa no histórico.
// Endereço de onde sai o saldo no Zen: o mesmo da Separação (PE... do produto do
// almoxarifado; MAQ / endereço do depósito para os demais).
// ============================================================
const express = require('express');
const pool = require('../db');
const { zenErpGet, zenErpPost } = require('../poller');
const { origemDoSaldo } = require('../lib/deposito-zen');
const { garantirEtiquetaMestre, etiquetaDoProduto, movimentarEtiquetaMestre, usaEtiquetaMestre } = require('../lib/etiqueta-mestre');

const router = express.Router();

let estrutura = null;
function garantirTabela() {
    if (!estrutura) {
        estrutura = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS baixas_requisicao (
                    id                     BIGSERIAL PRIMARY KEY,
                    reserva_id             BIGINT NOT NULL,
                    produto_id             UUID,
                    sku                    TEXT NOT NULL,
                    descricao              TEXT,
                    unidade_serializada_id UUID,
                    numero_serie           TEXT,
                    quantidade             NUMERIC(14,3) NOT NULL,
                    zen_stock_id           BIGINT,
                    origem                 TEXT,
                    operador               TEXT,
                    criado_em              TIMESTAMPTZ NOT NULL DEFAULT now()
                );
                CREATE INDEX IF NOT EXISTS idx_baixas_req_reserva ON baixas_requisicao (reserva_id, criado_em DESC);
                ALTER TABLE baixas_requisicao ADD COLUMN IF NOT EXISTS desfeita_em TIMESTAMPTZ;
                ALTER TABLE baixas_requisicao ADD COLUMN IF NOT EXISTS desfeita_por TEXT;
            `);
            // Tipo de movimentação próprio no histórico (a tabela tem CHECK com a lista de tipos/destinos)
            const ajustar = async (nome, coluna, valor) => {
                const { rows } = await pool.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1`, [nome]);
                const def = rows[0]?.def;
                if (!def || def.includes(`'${valor}'`)) return;
                const valores = [...def.matchAll(/'([^']+)'/g)].map((m) => m[1]);
                valores.push(valor);
                await pool.query(`ALTER TABLE movimentacoes DROP CONSTRAINT ${nome}`);
                await pool.query(`ALTER TABLE movimentacoes ADD CONSTRAINT ${nome} CHECK (${coluna}::text = ANY (ARRAY[${valores.map((v) => `'${v}'`).join(', ')}]))`);
            };
            await ajustar('movimentacoes_tipo_check', 'tipo', 'baixa_requisicao');
            await ajustar('movimentacoes_destino_tipo_check', 'destino_tipo', 'reserva_zen_requisicao');
        })().catch((e) => { estrutura = null; throw e; });
    }
    return estrutura;
}

const lista = (r) => (Array.isArray(r?.data) ? r.data : r?.data?.data || []);

async function lerReserva(numero) {
    const id = Number(String(numero || '').replace(/\D/g, ''));
    if (!id) return { erro: 'Digite o número da reserva' };
    const r = lista(await zenErpGet('/material/reservation', { q: `id==${id}`, max: 1 }))[0];
    if (!r) return { erro: `Reserva ${id} não encontrada no Zen` };
    if (/FINISH|CANCEL|CLOS/i.test(String(r.status || ''))) return { erro: `Reserva ${id} está ${r.status} no Zen - use a reserva desta semana` };
    return { id, status: r.status || null, descricao: r.description || r.properties?.description || r.name || null };
}

async function reservadoNoZen(reservaId, sku) {
    const linhas = lista(await zenErpGet('/material/stock', { q: `reservation.id==${reservaId};productPacking.product.code=='${sku}'`, max: 500 }));
    return linhas.reduce((t, l) => t + (Number(l.quantity) || 0), 0);
}

// Endereço de onde sai o saldo no Zen (mesma regra da Separação)
async function origemDoProduto(produto, unidadeId, req) {
    const almox = produto.almox && ['PEC', 'ALM'].includes(produto.deposito);
    if (almox) {
        if (!produto.endereco) return { bloqueio: `${produto.sku} é do almoxarifado e está sem endereço (PE...) no cadastro do WMS - cadastre o endereço antes de baixar.` };
        return { filtro: `address.code=='${produto.endereco.replace(/'/g, '')}'`, rotulo: produto.endereco };
    }
    return origemDoSaldo(pool, unidadeId, req);
}

// Aloca `qtd` unidades do SKU na reserva, a partir de linhas livres do endereço. Confere pelo total reservado.
async function alocarQuantidade(reservaId, sku, filtro, qtd) {
    const antes = await reservadoNoZen(reservaId, sku);
    let linhas = lista(await zenErpGet('/material/stock', {
        q: `reservation.id==0;${filtro};type==REGULAR;productPacking.product.code=='${sku}'`, max: 100,
    }));
    let livre = linhas.reduce((t, l) => t + (Number(l.quantity) || 0), 0);
    if (livre < qtd) {
        // 30/11/2026: peça do almoxarifado com saldo em outro endereço do almoxarifado (PE...) que não o do
        // cadastro - usa as linhas livres desses endereços também (primeiro o do cadastro), e se ainda não der,
        // diz onde está o saldo livre do SKU no Zen.
        const todas = lista(await zenErpGet('/material/stock', {
            q: `reservation.id==0;type==REGULAR;productPacking.product.code=='${sku}'`, max: 500,
        }));
        const vistos = new Set(linhas.map((l) => l.id));
        const extrasPe = /address\.code==/.test(filtro)
            ? todas.filter((l) => !vistos.has(l.id) && /^PE/i.test(String(l.address?.code || ''))) : [];
        linhas = [...linhas, ...extrasPe];
        livre = linhas.reduce((t, l) => t + (Number(l.quantity) || 0), 0);
        if (livre < qtd) {
            const porEndereco = new Map();
            for (const l of todas) { const c = l.address?.code || '?'; porEndereco.set(c, (porEndereco.get(c) || 0) + Number(l.quantity || 0)); }
            const onde = porEndereco.size ? ` - livre no Zen: ${[...porEndereco].map(([c, q]) => `${c} ${q}`).join(', ')}` : ' - nenhuma linha livre desse SKU no Zen';
            throw Object.assign(new Error(`Sem saldo livre suficiente no Zen (${livre} livre(s) para ${qtd})${onde}`), { status: 409 });
        }
    }
    let alocado = 0;
    let ultimaLinha = null;
    for (const linha of linhas) {
        const n = Math.min(qtd - alocado, Number(linha.quantity) || 0);
        if (n <= 0) continue;
        try {
            await zenErpPost(`/material/reservationOpAllocateStock/${reservaId}?stockId=${linha.id}&quantity=${n}`, {});
        } catch (e) {
            console.warn(`[baixa-requisicao] reserva ${reservaId} ${sku}: erro ao alocar ${n} da linha ${linha.id}, conferindo`, e?.response?.data || e.message);
        }
        const agora = await reservadoNoZen(reservaId, sku);
        if (agora - antes < alocado + n) throw new Error(`o Zen não confirmou a alocação de ${n} un. (linha ${linha.id})`);
        alocado += n;
        ultimaLinha = linha.id;
        if (alocado >= qtd) break;
    }
    return { zenStockId: ultimaLinha };
}

async function registrarMovimento(client, { produtoId, quantidade, operador, unidadeId = null, serie = null }) {
    await client.query(
        `INSERT INTO movimentacoes (produto_id, tipo, quantidade, origem_tipo, destino_tipo, operador, unidade_serializada_id, numero_serie_snapshot)
         VALUES ($1, 'baixa_requisicao', $2, 'flutuante', 'reserva_zen_requisicao', $3, $4, $5)`,
        [produtoId, quantidade, operador, unidadeId, serie]);
}

async function baixarPicking(produtoId, qtd) {
    // Saldo "no picking" de produto com serial (mesma baixa que a Separação faz)
    await pool.query(
        `UPDATE unidades_picking SET quantidade = GREATEST(quantidade - $2, 0), atualizado_em = now()
          WHERE id = (SELECT id FROM unidades_picking WHERE produto_id = $1 AND quantidade > 0 ORDER BY atualizado_em LIMIT 1)`,
        [produtoId, qtd]).catch(() => {});
}

const SELECT_PRODUTO = `SELECT p.id, p.sku, p.descricao, p.serializado, p.codigo_barras,
        COALESCE(p.separado_pelo_almoxarifado, false) AS almox,
        COALESCE(to_jsonb(p) ->> 'deposito', '') AS deposito,
        NULLIF(trim(to_jsonb(p) ->> 'endereco_picking'), '') AS endereco
   FROM produtos p`;

async function viradaAlmoxFeita() {
    if (process.env.ALMOX_BIP_SEM_SALDO === '1') return false;
    const { rows } = await pool.query(`SELECT to_regclass('carga_almox_aplicado') IS NOT NULL AS existe`);
    if (!rows[0].existe) return false;
    return (await pool.query(`SELECT EXISTS (SELECT 1 FROM carga_almox_aplicado WHERE tipo = 'saldo_etiqueta') AS f`)).rows[0].f === true;
}

// GET /baixa-requisicao/reserva/:numero - confere a reserva e traz o que já foi baixado nela pelo WMS
router.get('/reserva/:numero', async (req, res) => {
    try {
        await garantirTabela();
        const reserva = await lerReserva(req.params.numero);
        if (reserva.erro) return res.status(400).json({ erro: reserva.erro });
        const { rows } = await pool.query(
            `SELECT id, sku, descricao, numero_serie, quantidade, operador, criado_em, desfeita_em, desfeita_por, origem FROM baixas_requisicao
              WHERE reserva_id = $1 ORDER BY criado_em DESC LIMIT 200`, [reserva.id]);
        res.json({ reserva, baixas: rows.map((r) => ({ ...r, quantidade: Number(r.quantidade) })) });
    } catch (e) {
        console.error('[baixa-requisicao] reserva:', e?.response?.data || e);
        res.status(502).json({ erro: `Falha ao consultar a reserva no Zen: ${e.message}` });
    }
});

// POST /baixa-requisicao/bipar { reserva, codigo, quantidade? }
router.post('/bipar', async (req, res) => {
    const codigo = String(req.body?.codigo || '').trim();
    const quantidade = req.body?.quantidade == null || req.body.quantidade === '' ? null : Math.floor(Number(req.body.quantidade));
    const operador = req.usuario?.nome || null;
    if (!codigo) return res.status(400).json({ erro: 'Bipe um código' });
    try {
        await garantirTabela();
        const reserva = await lerReserva(req.body?.reserva);
        if (reserva.erro) return res.status(400).json({ erro: reserva.erro });
        // Reserva ainda não iniciada no Zen: inicia (alocar exige reserva iniciada)
        if (reserva.status && reserva.status !== 'STARTED') {
            try { await zenErpPost(`/material/reservationOpStart/${reserva.id}`, {}); } catch (e) {
                console.warn(`[baixa-requisicao] reservationOpStart ${reserva.id}:`, e?.response?.data || e.message);
            }
        }

        // 1) Serial do WMS
        const semHash = codigo.replace(/^#/, '');
        const { rows: unidades } = await pool.query(
            `SELECT u.id, u.numero_serie, u.status, u.produto_id FROM unidades_serializadas u
              WHERE u.numero_serie = ANY($1::text[]) ORDER BY (u.status = 'em_estoque') DESC LIMIT 1`,
            [[codigo, `#${semHash}`, semHash]]);
        if (unidades[0]) {
            const u = unidades[0];
            if (u.status !== 'em_estoque') return res.status(409).json({ erro: `Serial ${u.numero_serie} não está em estoque (situação: ${u.status})` });
            const produto = (await pool.query(`${SELECT_PRODUTO} WHERE p.id = $1`, [u.produto_id])).rows[0];
            const origem = await origemDoProduto(produto, u.id, req);
            if (origem.bloqueio) return res.status(409).json({ erro: origem.bloqueio });
            const claim = await pool.query(`UPDATE unidades_serializadas SET status = 'expedido', atualizado_em = now() WHERE id = $1 AND status = 'em_estoque' RETURNING id`, [u.id]);
            if (!claim.rowCount) return res.status(409).json({ erro: `Serial ${u.numero_serie} acabou de ser bipado` });
            let aloc;
            try {
                aloc = await alocarQuantidade(reserva.id, produto.sku, origem.filtro, 1);
            } catch (e) {
                await pool.query(`UPDATE unidades_serializadas SET status = 'em_estoque', atualizado_em = now() WHERE id = $1 AND status = 'expedido'`, [u.id]);
                throw e;
            }
            await registrarMovimento(pool, { produtoId: produto.id, quantidade: 1, operador, unidadeId: u.id, serie: semHash });
            await baixarPicking(produto.id, 1);
            await pool.query(
                `INSERT INTO baixas_requisicao (reserva_id, produto_id, sku, descricao, unidade_serializada_id, numero_serie, quantidade, zen_stock_id, origem, operador)
                 VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9)`,
                [reserva.id, produto.id, produto.sku, produto.descricao, u.id, u.numero_serie, aloc.zenStockId, origem.rotulo || null, operador]);
            return res.json({ ok: true, sku: produto.sku, descricao: produto.descricao, quantidade: 1, numeroSerie: u.numero_serie });
        }

        // 2) Produto sem serial: caixa bin M<sku>, SKU ou código de barras
        // 30/11/2026: aceita a caixa com "#" na frente (#M9409 - texto impresso embaixo do QR / leitor que manda o #)
        const skuM = /^M/i.test(semHash) ? semHash.slice(1) : null;
        const produto = (await pool.query(
            `${SELECT_PRODUTO} WHERE p.ativo IS NOT FALSE AND (p.sku = $1 OR p.sku = $2 OR (p.codigo_barras IS NOT NULL AND p.codigo_barras = $1))
              ORDER BY (p.sku = $1) DESC LIMIT 1`, [semHash, skuM])).rows[0];
        if (produto && !produto.serializado) {
            if (!quantidade || quantidade <= 0) {
                let saldoEtiqueta = null;
                if (usaEtiquetaMestre(produto)) {
                    await garantirEtiquetaMestre().catch(() => {});
                    saldoEtiqueta = Number((await pool.query(`SELECT quantidade FROM etiquetas_mestre WHERE produto_id = $1`, [produto.id])).rows[0]?.quantidade || 0);
                }
                return res.json({ precisaQuantidade: true, sku: produto.sku, descricao: produto.descricao, saldoEtiqueta });
            }
            const origem = await origemDoProduto(produto, null, req);
            if (origem.bloqueio) return res.status(409).json({ erro: origem.bloqueio });
            const mestre = usaEtiquetaMestre(produto);
            if (mestre) {
                await garantirEtiquetaMestre();
                const saldo = Number((await pool.query(`SELECT quantidade FROM etiquetas_mestre WHERE produto_id = $1`, [produto.id])).rows[0]?.quantidade || 0);
                if (saldo < quantidade && await viradaAlmoxFeita()) {
                    return res.status(409).json({ erro: `Sem saldo no WMS: a caixa M${produto.sku} tem ${saldo} e você pediu ${quantidade}.` });
                }
            }
            const aloc = await alocarQuantidade(reserva.id, produto.sku, origem.filtro, quantidade);
            const client = await pool.connect();
            let etiqueta = null;
            try {
                await client.query('BEGIN');
                if (mestre) {
                    const etq = await etiquetaDoProduto(client, produto.id, produto.sku);
                    const baixa = Math.min(Number(etq.quantidade), quantidade);
                    if (baixa > 0) {
                        etiqueta = await movimentarEtiquetaMestre(client, {
                            produtoId: produto.id, sku: produto.sku, delta: -baixa, tipo: 'baixa_requisicao',
                            observacao: `Reserva ${reserva.id} (requisição)`, operador,
                        });
                    }
                }
                await registrarMovimento(client, { produtoId: produto.id, quantidade, operador });
                await client.query(
                    `INSERT INTO baixas_requisicao (reserva_id, produto_id, sku, descricao, quantidade, zen_stock_id, origem, operador)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [reserva.id, produto.id, produto.sku, produto.descricao, quantidade, aloc.zenStockId, origem.rotulo || null, operador]);
                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK').catch(() => {});
                // A alocação no Zen já aconteceu: avisa para não bipar de novo
                console.error('[baixa-requisicao] gravar após alocar:', e);
                return res.status(500).json({ erro: `Alocado no Zen, mas falhou ao registrar no WMS (${e.message}). Não bipe de novo - avise o admin.` });
            } finally {
                client.release();
            }
            return res.json({ ok: true, sku: produto.sku, descricao: produto.descricao, quantidade, saldoEtiqueta: etiqueta?.saldo ?? null });
        }
        if (produto && produto.serializado) {
            return res.status(400).json({ erro: `${produto.sku} tem serial - bipe o serial de cada unidade (etiqueta #...)` });
        }

        // 3) Serial de fábrica que só existe no Zen
        const tentativas = [...new Set([codigo, semHash, (codigo.match(/P\d+L?\d*S(\d+)/i) || [])[1]].filter(Boolean))];
        let linha = null;
        for (const t of tentativas) {
            linha = lista(await zenErpGet('/material/stock', { q: `serial.code=='${t.replace(/'/g, '')}'`, max: 1 }))[0];
            if (linha) break;
        }
        if (!linha) return res.status(404).json({ erro: `Código ${codigo} não encontrado (serial, caixa bin, SKU ou código de barras)` });
        if (Number(linha.reservation?.id || 0) !== 0) return res.status(409).json({ erro: `Serial ${codigo} já está em outra reserva no Zen (${linha.reservation.id})` });
        const sku = linha.productPacking?.product?.code;
        await zenErpPost(`/material/reservationOpAllocateStock/${reserva.id}?stockId=${linha.id}&quantity=${Number(linha.quantity) || 1}`, {}).catch((e) => {
            console.warn('[baixa-requisicao] alocar serial Zen:', e?.response?.data || e.message);
        });
        const conf = lista(await zenErpGet('/material/stock', { q: `id==${linha.id}`, max: 1 }))[0];
        if (Number(conf?.reservation?.id) !== reserva.id) throw new Error('o Zen não confirmou a alocação do serial');
        const prodLocal = sku ? (await pool.query(`SELECT id, descricao FROM produtos WHERE sku = $1`, [sku])).rows[0] : null;
        if (prodLocal) await registrarMovimento(pool, { produtoId: prodLocal.id, quantidade: Number(linha.quantity) || 1, operador, serie: codigo });
        await pool.query(
            `INSERT INTO baixas_requisicao (reserva_id, produto_id, sku, descricao, numero_serie, quantidade, zen_stock_id, origem, operador)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'serial Zen', $8)`,
            [reserva.id, prodLocal?.id || null, sku || '?', prodLocal?.descricao || linha.productPacking?.product?.description || null, codigo, Number(linha.quantity) || 1, linha.id, operador]);
        return res.json({ ok: true, sku, descricao: prodLocal?.descricao || linha.productPacking?.product?.description || '', quantidade: Number(linha.quantity) || 1, numeroSerie: codigo });
    } catch (e) {
        if (e.status) return res.status(e.status).json({ erro: e.message });
        console.error('[baixa-requisicao] bipar:', e?.response?.data || e);
        res.status(502).json({ erro: `Falha ao baixar no Zen: ${e.message}` });
    }
});

// POST /baixa-requisicao/desfazer/:id - desfaz uma baixa bipada errado (28/11/2026)
// No Zen: tira as unidades da reserva (reservationOpAllocateStockRevert), conferindo pelo
// total reservado do SKU. No WMS: serial volta para em estoque, caixa bin recebe a quantidade
// de volta, movimentação de estorno no histórico. A baixa fica marcada como desfeita.
router.post('/desfazer/:id', async (req, res) => {
    const operador = req.usuario?.nome || null;
    try {
        await garantirTabela();
        const b = (await pool.query(`SELECT * FROM baixas_requisicao WHERE id = $1`, [Number(req.params.id) || 0])).rows[0];
        if (!b) return res.status(404).json({ erro: 'Baixa não encontrada' });
        if (b.desfeita_em) return res.status(400).json({ erro: 'Essa baixa já foi desfeita' });
        const reservaId = Number(b.reserva_id);
        const qtd = Number(b.quantidade);
        // marca primeiro (evita dois cliques desfazendo duas vezes); volta atrás se o Zen falhar
        const marcou = await pool.query(`UPDATE baixas_requisicao SET desfeita_em = now(), desfeita_por = $2 WHERE id = $1 AND desfeita_em IS NULL RETURNING id`, [b.id, operador]);
        if (!marcou.rowCount) return res.status(409).json({ erro: 'Essa baixa acabou de ser desfeita' });
        try {
          if (b.origem === 'serial Zen' && b.zen_stock_id) {
            // serial de fábrica: a própria linha do serial sai da reserva
            const l = lista(await zenErpGet('/material/stock', { q: `id==${b.zen_stock_id}`, max: 1 }))[0];
            if (!l || Number(l.reservation?.id) !== reservaId) throw Object.assign(new Error(`O serial ${b.numero_serie} não está mais na reserva ${reservaId} no Zen`), { status: 409 });
            try {
                await zenErpPost(`/material/reservationOpAllocateStockRevert/${reservaId}?stockId=${l.id}&quantity=${Number(l.quantity) || 1}`, {});
            } catch (e) {
                console.warn(`[baixa-requisicao] desfazer ${b.id}: erro no revert do serial, conferindo`, e?.response?.data || e.message);
            }
            const depois = lista(await zenErpGet('/material/stock', { q: `id==${b.zen_stock_id}`, max: 1 }))[0];
            if (Number(depois?.reservation?.id || 0) === reservaId) throw new Error('o Zen não confirmou a retirada do serial da reserva');
          } else {
            const antes = await reservadoNoZen(reservaId, b.sku);
            if (antes < qtd) throw Object.assign(new Error(`A reserva ${reservaId} só tem ${antes} un. de ${b.sku} no Zen - confira se já foi mexida lá`), { status: 409 });
            const linhas = lista(await zenErpGet('/material/stock', { q: `reservation.id==${reservaId};productPacking.product.code=='${b.sku}'`, max: 100 }));
            let feito = 0;
            for (const l of linhas) {
                if (Number(l.reservation?.id) !== reservaId) continue;
                const n = Math.min(qtd - feito, Number(l.quantity) || 0);
                if (n <= 0) continue;
                try {
                    await zenErpPost(`/material/reservationOpAllocateStockRevert/${reservaId}?stockId=${l.id}&quantity=${n}`, {});
                } catch (e) {
                    console.warn(`[baixa-requisicao] desfazer ${b.id}: erro no revert da linha ${l.id}, conferindo`, e?.response?.data || e.message);
                }
                const agora = await reservadoNoZen(reservaId, b.sku);
                if (antes - agora < feito + n) throw new Error(`o Zen não confirmou a retirada de ${n} un. (linha ${l.id})`);
                feito += n;
                if (feito >= qtd) break;
            }
            if (feito < qtd) throw new Error(`só consegui tirar ${feito} de ${qtd} un. da reserva no Zen`);
          }
        } catch (e) {
            await pool.query(`UPDATE baixas_requisicao SET desfeita_em = NULL, desfeita_por = NULL WHERE id = $1`, [b.id]);
            throw e;
        }

        // WMS
        const client = await pool.connect();
        let saldoEtiqueta = null;
        try {
            await client.query('BEGIN');
            if (b.unidade_serializada_id) {
                await client.query(`UPDATE unidades_serializadas SET status = 'em_estoque', atualizado_em = now() WHERE id = $1 AND status = 'expedido'`, [b.unidade_serializada_id]);
            }
            if (b.produto_id) {
                const p = (await client.query(`SELECT id, sku, serializado, to_jsonb(produtos) ->> 'deposito' AS deposito FROM produtos WHERE id = $1`, [b.produto_id])).rows[0];
                if (p && !b.unidade_serializada_id && usaEtiquetaMestre(p)) {
                    await garantirEtiquetaMestre();
                    const mov = await movimentarEtiquetaMestre(client, {
                        produtoId: p.id, sku: p.sku, delta: qtd, tipo: 'baixa_requisicao_desfeita',
                        observacao: `Reserva ${reservaId} - baixa desfeita`, operador,
                    });
                    saldoEtiqueta = mov.saldo;
                }
                await client.query(
                    `INSERT INTO movimentacoes (produto_id, tipo, quantidade, origem_tipo, destino_tipo, operador, unidade_serializada_id, numero_serie_snapshot)
                     VALUES ($1, 'baixa_requisicao', $2, 'flutuante', 'reserva_zen_requisicao', $3, $4, $5)`,
                    [b.produto_id, -qtd, operador ? `${operador} (desfez)` : 'desfeito', b.unidade_serializada_id, b.numero_serie ? b.numero_serie.replace(/^#/, '') : null]);
            }
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            console.error('[baixa-requisicao] desfazer (WMS):', e);
            return res.status(500).json({ erro: `Tirei da reserva no Zen, mas falhou ao devolver no WMS (${e.message}). Avise o admin.` });
        } finally {
            client.release();
        }
        res.json({ ok: true, sku: b.sku, quantidade: qtd, numeroSerie: b.numero_serie, saldoEtiqueta });
    } catch (e) {
        if (e.status) return res.status(e.status).json({ erro: e.message });
        console.error('[baixa-requisicao] desfazer:', e?.response?.data || e);
        res.status(502).json({ erro: `Falha ao desfazer no Zen: ${e.message}` });
    }
});

module.exports = router;
