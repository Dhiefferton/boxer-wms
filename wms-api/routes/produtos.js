// ============================================================
// Rotas de cadastro de produtos (admin)
// ============================================================
const express = require('express');
const erp = require('../erp'); // camada única do ERP
const pool = require('../db');
const { PALLET_COMPRIMENTO_CM, PALLET_LARGURA_CM, PALLET_ALTURA_CM, lastroEfetivo, calcularTotalPorPallet } = require('../lib/capacidadePallet');

const router = express.Router();

// Tira espaços do começo/fim de SKU, descrição e código de barras antes de
// gravar. Um SKU salvo como "5502304 " (com espaço no fim) não casa com o
// SKU que vem do ZenERP, e o item da NF vira "peça sem cadastro" (caso da
// devolução NF 1057, 07/12/2026).
router.use((req, res, next) => {
    if (req.body && typeof req.body === 'object' && ['POST', 'PUT', 'PATCH'].includes(req.method)) {
        for (const campo of ['sku', 'descricao', 'codigoBarras']) {
            if (typeof req.body[campo] === 'string') req.body[campo] = req.body[campo].trim();
        }
    }
    next();
});
const { garantirEtiquetaMestre, etiquetaDoProduto, usaEtiquetaMestre } = require('../lib/etiqueta-mestre');

// Endereço do item no picking (24/11/2026): texto livre (ex.: "R1-A-03",
// "ALMOX P2-B4"), serve pra máquinas e peças do Almoxarifado e sai na
// folha da Ordem de Separação. Coluna criada sob demanda (aditiva).
let enderecoPickingPromessa = null;
function garantirEnderecoPicking() {
    if (!enderecoPickingPromessa) {
        // 10/12/2026: caixa secundária (embalagem de transporte) - unidades por caixa + medidas e peso da caixa cheia (cubagem do Frotas)
        enderecoPickingPromessa = pool.query(`ALTER TABLE produtos ADD COLUMN IF NOT EXISTS endereco_picking VARCHAR(60);
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS deposito VARCHAR(10);
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS caixa_unidades INTEGER;
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS caixa_comprimento_cm NUMERIC(10,2);
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS caixa_largura_cm NUMERIC(10,2);
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS caixa_altura_cm NUMERIC(10,2);
                                              ALTER TABLE produtos ADD COLUMN IF NOT EXISTS caixa_peso_kg NUMERIC(10,3)`)
            .catch((erro) => { enderecoPickingPromessa = null; throw erro; });
    }
    return enderecoPickingPromessa;
}
// Caixa secundária: grava só quando o front manda o bloco (caixaUnidades presente no corpo).
// Tudo vazio = item sem caixa secundária. Com unidades, as 4 medidas são obrigatórias.
function validarCaixa(corpo) {
    if (!corpo || corpo.caixaUnidades === undefined) return null;
    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const c = {
        unidades: num(corpo.caixaUnidades), comprimento: num(corpo.caixaComprimentoCm), largura: num(corpo.caixaLarguraCm),
        altura: num(corpo.caixaAlturaCm), peso: num(corpo.caixaPesoKg),
    };
    const preenchidos = Object.values(c).filter((v) => v !== null);
    if (!preenchidos.length) return { c, erro: null };
    if (preenchidos.some((v) => !(v > 0))) return { c, erro: 'Caixa secundária: os valores precisam ser maiores que zero' };
    if (c.unidades === null || !Number.isInteger(c.unidades) || c.unidades < 2) return { c, erro: 'Caixa secundária: informe quantas unidades vêm na caixa (2 ou mais)' };
    if (preenchidos.length < 5) return { c, erro: 'Caixa secundária: preencha unidades, comprimento, largura, altura e peso da caixa' };
    return { c, erro: null };
}
async function gravarCaixa(id, v) {
    if (!v) return;
    await garantirEnderecoPicking();
    await pool.query(
        `UPDATE produtos SET caixa_unidades = $2, caixa_comprimento_cm = $3, caixa_largura_cm = $4, caixa_altura_cm = $5, caixa_peso_kg = $6 WHERE id = $1`,
        [id, v.c.unidades, v.c.comprimento, v.c.largura, v.c.altura, v.c.peso]
    );
}
const normalizarEndereco = (v) => (v === undefined ? undefined : (String(v ?? '').trim().toUpperCase().slice(0, 60) || null));
async function gravarEnderecoPicking(id, enderecoPicking) {
    const valor = normalizarEndereco(enderecoPicking);
    if (valor === undefined) return;
    await garantirEnderecoPicking();
    await pool.query(`UPDATE produtos SET endereco_picking = $2 WHERE id = $1`, [id, valor]);
}
// Depósito do produto (25/11/2026): MAQ (Expedição, serial), ALM (Almoxarifado, serial),
// PEC (Almoxarifado, quantidade). Só admin altera enquanto o Almoxarifado está em teste.
async function gravarDeposito(req, id, deposito) {
    if (deposito === undefined || req.usuario?.cargo !== 'admin') return;
    const valor = deposito ? String(deposito).toUpperCase() : null;
    if (valor && !['MAQ', 'ALM', 'PEC'].includes(valor)) return;
    await garantirEnderecoPicking();
    await pool.query(`UPDATE produtos SET deposito = $2 WHERE id = $1`, [id, valor]);
}

// Saldo do estoque no WMS por produto (30/11/2026, pedido do Dhiefferton - coluna "Saldo WMS" em Produtos):
//  - com serial: unidades serializadas em estoque (já incluem as que estão em pallet/picking)
//  - PEC sem serial (Almoxarifado): caixa mestre (picking) + lotes do vertical
//  - demais: pallets do vertical + picking
// Cada parte é lida só se a tabela existir; se uma falhar, a coluna vem vazia (não derruba a lista).
async function saldosWms() {
    const { rows: tab } = await pool.query(
        `SELECT to_regclass('pallets_vertical') IS NOT NULL AS pv, to_regclass('unidades_picking') IS NOT NULL AS up,
                to_regclass('unidades_serializadas') IS NOT NULL AS us, to_regclass('etiquetas_mestre') IS NOT NULL AS em,
                to_regclass('almox_lotes') IS NOT NULL AS al`);
    const t = tab[0];
    const partes = [];
    if (t.pv) partes.push(`SELECT produto_id, SUM(quantidade) AS q, 'vertical' AS onde FROM pallets_vertical WHERE quantidade > 0 GROUP BY produto_id`);
    if (t.up) partes.push(`SELECT produto_id, SUM(quantidade) AS q, 'picking' AS onde FROM unidades_picking WHERE quantidade > 0 GROUP BY produto_id`);
    if (t.us) partes.push(`SELECT produto_id, COUNT(*) AS q, 'serial' AS onde FROM unidades_serializadas WHERE status = 'em_estoque' GROUP BY produto_id`);
    if (t.em) partes.push(`SELECT produto_id, SUM(quantidade) AS q, 'mestre' AS onde FROM etiquetas_mestre WHERE quantidade > 0 GROUP BY produto_id`);
    if (t.al) partes.push(`SELECT produto_id, SUM(quantidade) AS q, 'lotes' AS onde FROM almox_lotes WHERE quantidade > 0 AND produto_id IS NOT NULL GROUP BY produto_id`);
    const mapa = new Map();
    if (!partes.length) return mapa;
    const { rows } = await pool.query(partes.join(' UNION ALL '));
    for (const r of rows) {
        const o = mapa.get(r.produto_id) || {};
        o[r.onde] = Number(r.q) || 0;
        mapa.set(r.produto_id, o);
    }
    return mapa;
}
function saldoDoProduto(p, o = {}) {
    if (p.serializado) return { total: o.serial || 0, detalhe: { serial: o.serial || 0 } };
    if (String(p.deposito || '').toUpperCase() === 'PEC') {
        return { total: (o.mestre || 0) + (o.lotes || 0), detalhe: { picking: o.mestre || 0, vertical: o.lotes || 0 } };
    }
    return { total: (o.vertical || 0) + (o.picking || 0), detalhe: { vertical: o.vertical || 0, picking: o.picking || 0 } };
}

// GET /produtos
router.get('/', async (req, res) => {
    try {
        await garantirEnderecoPicking();
        const saldos = await saldosWms().catch((e) => { console.error('[produtos] saldo WMS:', e.message); return null; });
        const { rows } = await pool.query(
            `SELECT id, sku, descricao, codigo_barras, estoque_minimo, estoque_maximo, quantidade_por_pallet, serializado, criado_em,
                    comprimento_cm, largura_cm, altura_cm, peso_kg, lastro_manual_pallet, camadas_manual_pallet,
                    permite_camada_deitada, altura_deitada_cm, lastro_deitado, separado_pelo_almoxarifado, endereco_picking, deposito,
                    caixa_unidades, caixa_comprimento_cm, caixa_largura_cm, caixa_altura_cm, caixa_peso_kg
             FROM produtos WHERE ativo = true ORDER BY sku`
        );
        if (saldos) for (const p of rows) { const sd = saldoDoProduto(p, saldos.get(p.id)); p.saldo_wms = sd.total; p.saldo_wms_detalhe = sd.detalhe; }
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar produtos' });
    }
});

// POST /produtos
router.post('/', async (req, res) => {
    const { sku, descricao, codigoBarras, estoqueMinimo, estoqueMaximo, quantidadePorPallet, serializado,
            comprimentoCm, larguraCm, alturaCm, pesoKg, lastroManualPallet, camadasManualPallet,
            permiteCamadaDeitada, alturaDeitadaCm, lastroDeitado, separadoPeloAlmoxarifado, enderecoPicking, deposito } = req.body;
    if (!sku || !descricao) {
        return res.status(400).json({ erro: 'Informe sku e descricao' });
    }
    const caixaNova = validarCaixa(req.body);
    if (caixaNova?.erro) return res.status(400).json({ erro: caixaNova.erro });
    if (lastroManualPallet !== undefined && lastroManualPallet !== null && Number(lastroManualPallet) <= 0) {
        return res.status(400).json({ erro: 'Lastro manual, quando informado, precisa ser maior que zero' });
    }
    if (camadasManualPallet !== undefined && camadasManualPallet !== null && Number(camadasManualPallet) <= 0) {
        return res.status(400).json({ erro: 'Camadas manual, quando informado, precisa ser maior que zero' });
    }
    if (estoqueMaximo !== undefined && estoqueMaximo !== null && Number(estoqueMaximo) <= 0) {
        return res.status(400).json({ erro: 'Estoque máximo, quando informado, precisa ser maior que zero' });
    }
    if (permiteCamadaDeitada && (!(Number(alturaDeitadaCm) > 0) || !(Number(lastroDeitado) > 0))) {
        return res.status(400).json({ erro: 'Pra permitir camada deitada, informe altura deitada e lastro deitado (ambos maiores que zero)' });
    }
    try {
        const { rows } = await pool.query(
            `INSERT INTO produtos (sku, descricao, codigo_barras, estoque_minimo, estoque_maximo, quantidade_por_pallet, serializado,
                                    comprimento_cm, largura_cm, altura_cm, peso_kg, lastro_manual_pallet, camadas_manual_pallet,
                                    permite_camada_deitada, altura_deitada_cm, lastro_deitado, separado_pelo_almoxarifado)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
            [sku, descricao, codigoBarras || null, estoqueMinimo || 0, estoqueMaximo || null, quantidadePorPallet || null, !!serializado,
             comprimentoCm || null, larguraCm || null, alturaCm || null, pesoKg || null,
             lastroManualPallet || null, camadasManualPallet || null, !!permiteCamadaDeitada, alturaDeitadaCm || null, lastroDeitado || null,
             !!separadoPeloAlmoxarifado]
        );
        await gravarEnderecoPicking(rows[0].id, enderecoPicking);
        await gravarDeposito(req, rows[0].id, deposito);
        await gravarCaixa(rows[0].id, caixaNova);
        res.status(201).json({ id: rows[0].id });
    } catch (erro) {
        if (erro.code === '23505') {
            // SKU já existe - pode ser um cadastro ativo de verdade (duplicado
            // genuíno) ou um produto EXCLUÍDO antigo (soft-delete, ativo=false)
            // que ninguém reativou ainda. Distinguir os dois casos aqui evita a
            // volta manual direto no banco que já se repetiu 3x (SKU 703556,
            // NF 141352, SKU 1570020, ver claude/pendencias.md) - quando for o
            // segundo caso, devolve o id do produto inativo pro front oferecer
            // "reativar com os dados que você acabou de preencher" em vez de só
            // travar com um erro genérico.
            const inativo = await pool.query(`SELECT id FROM produtos WHERE sku = $1 AND ativo = false`, [sku]);
            if (inativo.rows.length > 0) {
                return res.status(409).json({
                    erro: `SKU "${sku}" já existe, mas está excluído (produto inativo)`,
                    skuInativoId: inativo.rows[0].id,
                });
            }
            return res.status(409).json({ erro: `SKU "${sku}" já está cadastrado` });
        }
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao cadastrar produto' });
    }
});

// GET /produtos/excluidos
router.get('/excluidos', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, sku, descricao, codigo_barras, estoque_minimo, estoque_maximo, quantidade_por_pallet, serializado,
                    separado_pelo_almoxarifado, atualizado_em
             FROM produtos WHERE ativo = false ORDER BY atualizado_em DESC NULLS LAST, sku`
        );
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar produtos excluídos' });
    }
});

// POST /produtos/:id/reativar
// Reativa um produto excluído (ativo=false -> true). Aceita, opcionalmente,
// os mesmos campos do cadastro/edição pra já atualizar os dados no mesmo
// passo (é o caso mais comum: o usuário preencheu um formulário de cadastro
// novo, levou o 409 de SKU inativo, e os dados novos costumam divergir dos
// antigos - ver SKU 1570020/703556 em claude/pendencias.md). Sem nenhum
// campo no corpo, só reativa mantendo os dados como estavam.
router.post('/:id/reativar', async (req, res) => {
    const { descricao, codigoBarras, estoqueMinimo, estoqueMaximo, quantidadePorPallet, serializado,
            comprimentoCm, larguraCm, alturaCm, pesoKg, separadoPeloAlmoxarifado } = req.body || {};
    try {
        const { rows } = await pool.query(
            `UPDATE produtos
             SET ativo = true,
                 descricao = COALESCE($2, descricao),
                 codigo_barras = COALESCE($3, codigo_barras),
                 estoque_minimo = COALESCE($4, estoque_minimo),
                 estoque_maximo = COALESCE($5, estoque_maximo),
                 quantidade_por_pallet = COALESCE($6, quantidade_por_pallet),
                 serializado = COALESCE($7, serializado),
                 comprimento_cm = COALESCE($8, comprimento_cm),
                 largura_cm = COALESCE($9, largura_cm),
                 altura_cm = COALESCE($10, altura_cm),
                 peso_kg = COALESCE($11, peso_kg),
                 separado_pelo_almoxarifado = COALESCE($12, separado_pelo_almoxarifado),
                 atualizado_em = now()
             WHERE id = $1 AND ativo = false
             RETURNING id, sku`,
            [req.params.id, descricao || null, codigoBarras || null, estoqueMinimo ?? null, estoqueMaximo ?? null,
             quantidadePorPallet ?? null, serializado === undefined ? null : !!serializado,
             comprimentoCm ?? null, larguraCm ?? null, alturaCm ?? null, pesoKg ?? null,
             separadoPeloAlmoxarifado === undefined ? null : !!separadoPeloAlmoxarifado]
        );
        if (rows.length === 0) {
            return res.status(404).json({ erro: 'Produto excluído não encontrado (ou já está ativo)' });
        }
        res.json({ status: 'reativado', id: rows[0].id, sku: rows[0].sku });
    } catch (erro) {
        if (erro.code === '23505') {
            return res.status(409).json({ erro: 'Já existe outro produto ativo com esse SKU' });
        }
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao reativar produto' });
    }
});

// PUT /produtos/:id
router.put('/:id', async (req, res) => {
    const { descricao, codigoBarras, estoqueMinimo, estoqueMaximo, quantidadePorPallet, serializado,
            comprimentoCm, larguraCm, alturaCm, pesoKg, lastroManualPallet, camadasManualPallet,
            permiteCamadaDeitada, alturaDeitadaCm, lastroDeitado, separadoPeloAlmoxarifado, enderecoPicking, deposito } = req.body;
    const caixaEditada = validarCaixa(req.body);
    if (caixaEditada?.erro) return res.status(400).json({ erro: caixaEditada.erro });
    if (lastroManualPallet !== undefined && lastroManualPallet !== null && Number(lastroManualPallet) <= 0) {
        return res.status(400).json({ erro: 'Lastro manual, quando informado, precisa ser maior que zero' });
    }
    if (camadasManualPallet !== undefined && camadasManualPallet !== null && Number(camadasManualPallet) <= 0) {
        return res.status(400).json({ erro: 'Camadas manual, quando informado, precisa ser maior que zero' });
    }
    if (estoqueMaximo !== undefined && estoqueMaximo !== null && Number(estoqueMaximo) <= 0) {
        return res.status(400).json({ erro: 'Estoque máximo, quando informado, precisa ser maior que zero' });
    }
    if (permiteCamadaDeitada && (!(Number(alturaDeitadaCm) > 0) || !(Number(lastroDeitado) > 0))) {
        return res.status(400).json({ erro: 'Pra permitir camada deitada, informe altura deitada e lastro deitado (ambos maiores que zero)' });
    }
    try {
        const { rowCount } = await pool.query(
            `UPDATE produtos
             SET descricao = COALESCE($2, descricao),
                 codigo_barras = COALESCE($3, codigo_barras),
                 estoque_minimo = COALESCE($4, estoque_minimo),
                 quantidade_por_pallet = COALESCE($5, quantidade_por_pallet),
                 serializado = COALESCE($6, serializado),
                 comprimento_cm = COALESCE($7, comprimento_cm),
                 largura_cm = COALESCE($8, largura_cm),
                 altura_cm = COALESCE($9, altura_cm),
                 peso_kg = COALESCE($10, peso_kg),
                 lastro_manual_pallet = $11,
                 permite_camada_deitada = COALESCE($12, permite_camada_deitada),
                 altura_deitada_cm = $13,
                 lastro_deitado = $14,
                 estoque_maximo = $15,
                 camadas_manual_pallet = $16,
                 separado_pelo_almoxarifado = COALESCE($17, separado_pelo_almoxarifado),
                 atualizado_em = now()
             WHERE id = $1`,
            [req.params.id, descricao, codigoBarras, estoqueMinimo, quantidadePorPallet, serializado === undefined ? null : serializado,
             comprimentoCm, larguraCm, alturaCm, pesoKg,
             lastroManualPallet === undefined ? null : (lastroManualPallet === null ? null : Number(lastroManualPallet)),
             permiteCamadaDeitada === undefined ? null : !!permiteCamadaDeitada,
             alturaDeitadaCm === undefined ? null : (alturaDeitadaCm === null ? null : Number(alturaDeitadaCm)),
             lastroDeitado === undefined ? null : (lastroDeitado === null ? null : Number(lastroDeitado)),
             estoqueMaximo === undefined ? null : (estoqueMaximo === null ? null : Number(estoqueMaximo)),
             camadasManualPallet === undefined ? null : (camadasManualPallet === null ? null : Number(camadasManualPallet)),
             separadoPeloAlmoxarifado === undefined ? null : !!separadoPeloAlmoxarifado]
        );
        if (rowCount === 0) {
            return res.status(404).json({ erro: 'Produto não encontrado' });
        }
        await gravarEnderecoPicking(req.params.id, enderecoPicking);
        await gravarDeposito(req, req.params.id, deposito);
        await gravarCaixa(req.params.id, caixaEditada);
        res.json({ status: 'atualizado' });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao atualizar produto' });
    }
});

// ------------------------------------------------------------
// Etiqueta mestre (26/11/2026): produto sem serial do depósito PEC tem
// uma etiqueta fixa (M<sku>); as entradas dos fluxos que já existem
// (Entradas manuais, Recebimento por NF) somam nela - ver
// lib/etiqueta-mestre.js e criarPalletRecebimento. Aqui só a consulta,
// pra mostrar/imprimir a etiqueta no cadastro.
// GET /produtos/:id/etiqueta-mestre -> { codigo, quantidade }
// ------------------------------------------------------------
router.get('/:id/etiqueta-mestre', async (req, res) => {
    try {
        await garantirEtiquetaMestre();
        const p = (await pool.query(`SELECT id, sku, serializado, deposito FROM produtos WHERE id = $1 AND ativo = true`, [req.params.id])).rows[0];
        if (!p) return res.status(404).json({ erro: 'Produto não encontrado' });
        if (!usaEtiquetaMestre(p)) return res.status(409).json({ erro: 'Só produto sem serial do depósito PEC usa etiqueta mestre' });
        const etq = await etiquetaDoProduto(pool, p.id, p.sku);
        res.json({ codigo: etq.codigo, quantidade: Number(etq.quantidade), atualizado_em: etq.atualizado_em });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar a etiqueta mestre' });
    }
});

// DELETE /produtos/:id
router.delete('/:id', async (req, res) => {
    try {
        const [pallets, picking] = await Promise.all([
            pool.query(`SELECT COUNT(*) AS total FROM pallets_vertical WHERE produto_id = $1 AND quantidade > 0`, [req.params.id]),
            pool.query(`SELECT COALESCE(SUM(quantidade), 0) AS total FROM unidades_picking WHERE produto_id = $1`, [req.params.id]),
        ]);

        if (Number(pallets.rows[0].total) > 0) {
            return res.status(409).json({ erro: 'Produto ainda tem pallet no vertical, não pode ser excluído' });
        }
        if (Number(picking.rows[0].total) > 0) {
            return res.status(409).json({ erro: 'Produto ainda tem saldo no picking, não pode ser excluído' });
        }

        const { rowCount } = await pool.query(`UPDATE produtos SET ativo = false WHERE id = $1 AND ativo = true`, [req.params.id]);
        if (rowCount === 0) {
            return res.status(404).json({ erro: 'Produto não encontrado' });
        }
        res.json({ status: 'excluido' });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao excluir produto' });
    }
});

// POST /produtos/excluir-varios
router.post('/excluir-varios', async (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ erro: 'Informe uma lista de ids' });
    }

    const excluidos = [];
    const bloqueados = [];

    for (const id of ids) {
        const [pallets, picking] = await Promise.all([
            pool.query(`SELECT COUNT(*) AS total FROM pallets_vertical WHERE produto_id = $1 AND quantidade > 0`, [id]),
            pool.query(`SELECT COALESCE(SUM(quantidade), 0) AS total FROM unidades_picking WHERE produto_id = $1`, [id]),
        ]);

        if (Number(pallets.rows[0].total) > 0 || Number(picking.rows[0].total) > 0) {
            bloqueados.push(id);
            continue;
        }

        await pool.query(`UPDATE produtos SET ativo = false WHERE id = $1 AND ativo = true`, [id]);
        excluidos.push(id);
    }

    res.json({ excluidos, bloqueados });
});

// GET /produtos/:id/saldo-zenerp
router.get('/:id/saldo-zenerp', async (req, res) => {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        return res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
    }

    try {
        const { zenErpGet } = require('../poller');
        const produto = await pool.query(`SELECT sku FROM produtos WHERE id = $1`, [req.params.id]);
        if (produto.rowCount === 0) {
            return res.status(404).json({ erro: 'Produto não encontrado' });
        }

        const sku = produto.rows[0].sku;
        const filtro = [
            `productPacking.product.code==${sku}`,
            `(productPacking.product.productProfile.code==MAQ,productPacking.product.productProfile.code==PEC/S)`,
            `reservation.status==SYSTEM`,
            `(address.code==MAQ,address.code==PEC/S)`,
        ].join(';');

        const resposta = await erp.estoque.linhas({ q: filtro });
        const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
        const saldo = lista.reduce((soma, item) => soma + Number(item.quantity || 0), 0);

        res.json({ sku, saldo });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar saldo no ZenERP' });
    }
});

// Busca dimensoes/peso de um SKU no ZenERP. Caminho principal (inalterado):
// /material/stock filtrado por perfil MAQ/PEC/S - so acha se o SKU tem
// registro de estoque nesses perfis. Fallback (achado SKU 100316, 12/11/2026:
// produto sem estoque nao retornava nada e o botao "Puxar do ERP" ficava
// vazio): le o cadastro do produto direto, sem depender de estoque
// (/material/productPacking e depois /material/product). Cada tentativa e
// isolada em try/catch - uma rota que o Zen nao exponha nao derruba as outras.
// Desligar o fallback: ZEN_DIMENSOES_FALLBACK_DESLIGADO=1 (volta ao
// comportamento anterior, so /material/stock).
function extrairDimensoesZen(produto) {
    if (!produto || typeof produto !== 'object') return null;
    return {
        comprimentoCm: produto.lengthCm ?? null,
        larguraCm: produto.widthCm ?? null,
        alturaCm: produto.heightCm ?? null,
        pesoKg: produto.grossWeightKg ?? null,
    };
}

function temAlgumaDimensao(dims) {
    return !!dims && [dims.comprimentoCm, dims.larguraCm, dims.alturaCm, dims.pesoKg].some((v) => v !== null && v !== undefined);
}

async function buscarDimensoesZen(zenErpGet, sku) {
    const tentativas = [];
    const lerLista = (resposta) => (Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || []);

    // 1) Caminho principal: estoque MAQ / PEC/S
    let dimsVazias = null;
    try {
        const filtro = [
            `productPacking.product.code==${sku}`,
            `(productPacking.product.productProfile.code==MAQ,productPacking.product.productProfile.code==PEC/S)`,
        ].join(';');
        const lista = lerLista(await erp.estoque.linhas({ q: filtro }));
        if (lista.length === 0) {
            tentativas.push('estoque MAQ/PEC/S: sem registro');
        } else {
            const dims = extrairDimensoesZen(lista[0].productPacking?.product);
            if (temAlgumaDimensao(dims)) return { origem: 'estoque', ...dims, tentativas };
            dimsVazias = dims;
            tentativas.push('estoque MAQ/PEC/S: produto sem dimensoes');
        }
    } catch (erro) {
        tentativas.push(`estoque MAQ/PEC/S: erro (${erro.message})`);
    }

    if (process.env.ZEN_DIMENSOES_FALLBACK_DESLIGADO === '1') {
        return { origem: null, encontrado: !!dimsVazias, ...(dimsVazias || {}), tentativas };
    }

    // 2) Fallback: cadastro do produto (sem depender de estoque)
    const fontes = [
        { nome: 'embalagem do produto', buscar: (params) => erp.estoque.embalagens(params), q: `product.code==${sku}`, produto: (item) => item.product },
        { nome: 'cadastro do produto', buscar: (params) => erp.estoque.produtos(params), q: `code==${sku}`, produto: (item) => item },
    ];
    for (const fonte of fontes) {
        try {
            const lista = lerLista(await fonte.buscar({ q: fonte.q, max: 5 }));
            const registro = lista.find((item) => (fonte.produto(item) || {}).code === sku) || null;
            if (!registro) {
                tentativas.push(`${fonte.nome}: SKU nao encontrado`);
                continue;
            }
            const dims = extrairDimensoesZen(fonte.produto(registro));
            if (temAlgumaDimensao(dims)) return { origem: fonte.nome, ...dims, tentativas };
            dimsVazias = dimsVazias || dims;
            tentativas.push(`${fonte.nome}: encontrado, mas sem dimensoes preenchidas`);
        } catch (erro) {
            tentativas.push(`${fonte.nome}: erro (${erro.message})`);
        }
    }

    return { origem: null, encontrado: !!dimsVazias, ...(dimsVazias || {}), tentativas };
}

// GET /produtos/:id/dimensoes-zenerp
router.get('/:id/dimensoes-zenerp', async (req, res) => {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        return res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
    }

    try {
        const { zenErpGet } = require('../poller');
        const produto = await pool.query(`SELECT sku FROM produtos WHERE id = $1`, [req.params.id]);
        if (produto.rowCount === 0) {
            return res.status(404).json({ erro: 'Produto não encontrado' });
        }

        const sku = produto.rows[0].sku;
        const dims = await buscarDimensoesZen(zenErpGet, sku);

        if (!temAlgumaDimensao(dims)) {
            const motivo = dims.encontrado
                ? `O produto existe no ZenERP, mas está sem dimensões/peso preenchidos no cadastro (SKU "${sku}")`
                : `Nenhum cadastro com dimensões encontrado no ZenERP para o SKU "${sku}"`;
            console.warn(`[dimensoes-zenerp] SKU ${sku}: ${dims.tentativas.join(' | ')}`);
            return res.status(404).json({ erro: motivo, detalhes: dims.tentativas });
        }

        res.json({
            sku,
            comprimentoCm: dims.comprimentoCm,
            larguraCm: dims.larguraCm,
            alturaCm: dims.alturaCm,
            pesoKg: dims.pesoKg,
            origem: dims.origem,
        });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar dimensões no ZenERP' });
    }
});

// POST /produtos/sincronizar-dimensoes-zenerp?limit=20&offset=0
router.post('/sincronizar-dimensoes-zenerp', async (req, res) => {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        return res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
    }

    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const offset = Number(req.query.offset) || 0;

    try {
        const { zenErpGet } = require('../poller');

        const totalResp = await pool.query(`SELECT COUNT(*) AS total FROM produtos WHERE ativo = true`);
        const totalAtivos = Number(totalResp.rows[0].total);

        const { rows: produtos } = await pool.query(
            `SELECT id, sku FROM produtos WHERE ativo = true ORDER BY sku LIMIT $1 OFFSET $2`,
            [limit, offset]
        );

        const resultados = [];
        for (const produto of produtos) {
            try {
                const dims = await buscarDimensoesZen(zenErpGet, produto.sku);

                if (!temAlgumaDimensao(dims)) {
                    resultados.push({ sku: produto.sku, status: 'nao_encontrado' });
                    continue;
                }

                const { comprimentoCm, larguraCm, alturaCm, pesoKg } = dims;

                await pool.query(
                    `UPDATE produtos
                     SET comprimento_cm = COALESCE(comprimento_cm, $2),
                         largura_cm = COALESCE(largura_cm, $3),
                         altura_cm = COALESCE(altura_cm, $4),
                         peso_kg = COALESCE(peso_kg, $5),
                         atualizado_em = now()
                     WHERE id = $1`,
                    [produto.id, comprimentoCm, larguraCm, alturaCm, pesoKg]
                );

                resultados.push({ sku: produto.sku, status: 'atualizado', pesoKg, comprimentoCm, larguraCm, alturaCm });
            } catch (erroItem) {
                resultados.push({ sku: produto.sku, status: 'erro', erro: erroItem.message });
            }
        }

        const proximoOffset = offset + produtos.length;
        const concluido = proximoOffset >= totalAtivos || produtos.length === 0;

        res.json({ totalAtivos, processadosNesteLote: resultados.length, proximoOffset, concluido, resultados });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao sincronizar dimensões com o ZenERP' });
    }
});

// GET /produtos/:id/capacidade-pallet
// Calcula quantas unidades cabem por pallet (lastro x camadas),
// considerando os perfis de capacidade fisica cadastrados nos
// enderecos (Fase A). Base do pallet PBR fixa: 100cm x 120cm, e a
// altura do pallet vazio (19cm) e descontada da altura livre antes
// de calcular quantas camadas do produto cabem por cima - a altura
// livre e o espaco total, nao o espaco disponivel pro produto.
// Nao sobrescreve quantidade_por_pallet (que continua manual) - e
// so uma consulta informativa.
router.get('/:id/capacidade-pallet', async (req, res) => {
    try {
        const produtoResp = await pool.query(
            `SELECT sku, comprimento_cm, largura_cm, altura_cm, peso_kg, lastro_manual_pallet, camadas_manual_pallet,
                    permite_camada_deitada, altura_deitada_cm, lastro_deitado
             FROM produtos WHERE id = $1`,
            [req.params.id]
        );
        if (produtoResp.rowCount === 0) {
            return res.status(404).json({ erro: 'Produto não encontrado' });
        }

        const produto = produtoResp.rows[0];
        const camposObrigatorios = ['comprimento_cm', 'largura_cm', 'altura_cm', 'peso_kg'];
        const faltando = camposObrigatorios.filter(
            (campo) => produto[campo] === null || produto[campo] === undefined || Number(produto[campo]) === 0
        );
        if (faltando.length > 0) {
            return res.status(422).json({
                erro: `Produto sem dimensão/peso completos (faltam ou estão zerados: ${faltando.join(', ')}). Preencha antes de calcular.`,
            });
        }

        const comprimento = Number(produto.comprimento_cm);
        const largura = Number(produto.largura_cm);
        const altura = Number(produto.altura_cm);
        const peso = Number(produto.peso_kg);

        // Lastro efetivo: override manual (lastro_manual_pallet) tem
        // prioridade sobre o calculo por grade/guilhotina - serve pros
        // casos de encaixe fisico entrelacado que o calculo nao capta
        // (confirmado em teste fisico real). Mesma funcao usada no
        // recebimento de verdade (nf-importacao.js e recebimento.js) -
        // ver lib/capacidadePallet.js.
        const { lastro, lastroCalculado, lastroManual, lastroOrigem } = lastroEfetivo({
            comprimentoCm: comprimento,
            larguraCm: largura,
            lastroManualPallet: produto.lastro_manual_pallet,
        });

        if (lastro === 0) {
            return res.status(422).json({ erro: 'Produto maior que a base do pallet - não cabe nem 1 unidade por camada' });
        }

        // Perfis de capacidade distintos cadastrados nos enderecos
        // (Fase A). Hoje sao 3 combinacoes: andares 2 e 4 (1000kg/180cm),
        // andar 3 (1000kg/170cm) e andar 5 (500kg/180cm) - mas a query
        // nao assume isso, le direto do banco.
        const perfisResp = await pool.query(`
            SELECT peso_maximo_kg, altura_livre_cm, array_agg(DISTINCT andar ORDER BY andar) AS andares
            FROM enderecos
            WHERE peso_maximo_kg IS NOT NULL AND altura_livre_cm IS NOT NULL
            GROUP BY peso_maximo_kg, altura_livre_cm
            ORDER BY peso_maximo_kg DESC, altura_livre_cm DESC
        `);

        const perfis = perfisResp.rows.map((perfil) => {
            // A altura livre e o espaco total da posicao - o pallet
            // vazio ja ocupa parte dela antes do produto comecar a
            // empilhar por cima.
            const alturaDisponivelParaProduto = Math.max(Number(perfil.altura_livre_cm) - PALLET_ALTURA_CM, 0);
            const camadasPorAltura = alturaDisponivelParaProduto > 0 ? Math.floor(alturaDisponivelParaProduto / altura) : 0;
            const pesoPorCamada = lastro * peso;
            const camadasPorPeso = pesoPorCamada > 0 ? Math.floor(Number(perfil.peso_maximo_kg) / pesoPorCamada) : 0;

            // camadasEmPe/totalEmPe/total ja consideram tanto o
            // override manual de camadas (camadas_manual_pallet) quanto
            // a camada deitada extra por cima da sobra de espaco,
            // quando o produto tem esses overrides preenchidos (ver
            // comentario em calcularTotalPorPallet, lib/capacidadePallet.js).
            const { camadasEmPe, camadasCalculadas, camadasOrigem, totalEmPe, temCamadaDeitada, lastroDeitadoUsado, total } = calcularTotalPorPallet({
                lastro,
                alturaUnidadeCm: altura,
                pesoUnidadeKg: peso,
                alturaLivreCm: perfil.altura_livre_cm,
                pesoMaximoKg: perfil.peso_maximo_kg,
                permiteCamadaDeitada: produto.permite_camada_deitada,
                alturaDeitadaCm: produto.altura_deitada_cm,
                lastroDeitado: produto.lastro_deitado,
                camadasManualPallet: produto.camadas_manual_pallet,
            });

            return {
                andares: perfil.andares,
                pesoMaximoKg: Number(perfil.peso_maximo_kg),
                alturaLivreCm: Number(perfil.altura_livre_cm),
                alturaDisponivelParaProdutoCm: alturaDisponivelParaProduto,
                lastro,
                camadas: camadasEmPe,
                camadasCalculadas,
                camadasOrigem,
                temCamadaDeitada,
                lastroDeitadoUsado,
                totalEmPe,
                totalPorPallet: total,
                limitantePor: camadasPorAltura <= camadasPorPeso ? 'altura' : 'peso',
            };
        });

        res.json({
            sku: produto.sku,
            comprimentoCm: comprimento,
            larguraCm: largura,
            alturaCm: altura,
            pesoKg: peso,
            pallet: { comprimentoCm: PALLET_COMPRIMENTO_CM, larguraCm: PALLET_LARGURA_CM, alturaCm: PALLET_ALTURA_CM },
            lastroCalculado,
            lastroManual,
            lastroOrigem,
            camadasManualPallet: produto.camadas_manual_pallet === null ? null : Number(produto.camadas_manual_pallet),
            permiteCamadaDeitada: produto.permite_camada_deitada,
            alturaDeitadaCm: produto.altura_deitada_cm === null ? null : Number(produto.altura_deitada_cm),
            lastroDeitado: produto.lastro_deitado === null ? null : Number(produto.lastro_deitado),
            perfis,
        });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao calcular capacidade do pallet' });
    }
});

// GET /produtos/buscar?codigo=XXXX
router.get('/buscar', async (req, res) => {
    const codigo = (req.query.codigo || '').trim();
    if (!codigo) {
        return res.status(400).json({ erro: 'Informe o código' });
    }
    try {
        const { rows } = await pool.query(
            `SELECT id, sku, descricao, codigo_barras, serializado FROM produtos
             WHERE ativo = true AND (sku = $1 OR codigo_barras = $1)
             LIMIT 1`,
            [codigo]
        );
        if (rows.length === 0) {
            return res.status(404).json({ erro: `Nenhum produto encontrado com o código "${codigo}"` });
        }
        res.json(rows[0]);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao buscar produto' });
    }
});

module.exports = router;
