// ============================================================
// routes/frotas-cubagem.js — dados do WMS para a Cubagem do Frotas (10/12/2026)
// ============================================================
// Chamado pelo backend do Boxer Operações (tela Frotas › Cubagem), não por um
// colaborador logado no WMS: segredo compartilhado FROTAS_API_SECRET no header
// Authorization (mesmo padrão de /frotas/nota). Só leitura.
//
//   GET  /frotas/cubagem/produtos?q=texto      -> até 20 produtos (código/descrição) com medidas
//   POST /frotas/cubagem/medidas { skus: [] }  -> medidas da unidade e da caixa secundária, em lote
//   GET  /frotas/cubagem/notas                 -> notas de importação recentes (Zen, 1 consulta)
//   GET  /frotas/cubagem/notas/:id/itens       -> itens da nota somados por SKU (Zen, 1 consulta)
// ============================================================
const express = require('express');
const pool = require('../db');
const { zenErpGet } = require('../poller');
const erp = require('../erp'); // camada única do ERP (notas de entrada)
const { emHomologacao } = require('../tenant');

const router = express.Router();

const FISCAL_PROFILE_PERSON_EXTERIOR = 1164; // mesmo filtro do Recebimento por NF (nf-importacao.js)
const DATA_CORTE = new Date('2026-09-01T00:00:00Z');
const lista = (d) => (Array.isArray(d) ? d : d?.data || []);

router.use((req, res, next) => {
    const esperado = `Bearer ${process.env.FROTAS_API_SECRET}`;
    if (!process.env.FROTAS_API_SECRET || (req.headers.authorization || '') !== esperado) {
        return res.status(401).json({ erro: 'Não autorizado' });
    }
    next();
});

// Colunas da caixa secundária são criadas sob demanda em routes/produtos.js; aqui lê por to_jsonb
// para não quebrar se ainda não existirem.
const CAMPOS = `p.sku, p.descricao, p.comprimento_cm, p.largura_cm, p.altura_cm, p.peso_kg,
    (to_jsonb(p) ->> 'caixa_unidades')::int AS caixa_unidades,
    (to_jsonb(p) ->> 'caixa_comprimento_cm')::numeric AS caixa_comprimento_cm,
    (to_jsonb(p) ->> 'caixa_largura_cm')::numeric AS caixa_largura_cm,
    (to_jsonb(p) ->> 'caixa_altura_cm')::numeric AS caixa_altura_cm,
    (to_jsonb(p) ->> 'caixa_peso_kg')::numeric AS caixa_peso_kg`;

function formatar(r) {
    const n = (v) => (v === null || v === undefined ? null : Number(v));
    return {
        sku: r.sku,
        descricao: r.descricao,
        unidade: { comprimentoCm: n(r.comprimento_cm), larguraCm: n(r.largura_cm), alturaCm: n(r.altura_cm), pesoKg: n(r.peso_kg) },
        caixa: r.caixa_unidades > 0
            ? { unidades: Number(r.caixa_unidades), comprimentoCm: n(r.caixa_comprimento_cm), larguraCm: n(r.caixa_largura_cm), alturaCm: n(r.caixa_altura_cm), pesoKg: n(r.caixa_peso_kg) }
            : null,
    };
}

router.get('/produtos', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    try {
        const { rows } = await pool.query(
            `SELECT ${CAMPOS} FROM produtos p
              WHERE p.ativo = true AND (p.sku ILIKE $1 OR p.descricao ILIKE $2)
              ORDER BY (p.sku = $3) DESC, (p.sku ILIKE $1) DESC, p.sku LIMIT 20`,
            [`${q}%`, `%${q}%`, q]
        );
        res.json(rows.map(formatar));
    } catch (erro) {
        console.error('[cubagem] produtos:', erro.message);
        res.status(500).json({ erro: 'Falha ao buscar produtos no WMS' });
    }
});

router.post('/medidas', async (req, res) => {
    const skus = [...new Set((Array.isArray(req.body?.skus) ? req.body.skus : []).map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 500);
    if (!skus.length) return res.json([]);
    try {
        const { rows } = await pool.query(`SELECT ${CAMPOS} FROM produtos p WHERE p.ativo = true AND p.sku = ANY($1::text[])`, [skus]);
        res.json(rows.map(formatar));
    } catch (erro) {
        console.error('[cubagem] medidas:', erro.message);
        res.status(500).json({ erro: 'Falha ao ler as medidas no WMS' });
    }
});

// Homologação (16/12/2026): as notas vêm do Zen, que fica bloqueado - responde claro
router.use('/notas', (req, res, next) => (emHomologacao()
    ? res.status(409).json({ erro: 'Homologação: a busca de notas não usa o Zen (o ERP de teste será o Sankhya, que ainda não está ligado).' })
    : next()));

router.get('/notas', async (req, res) => {
    try {
        const r = await erp.notasEntrada.listar({ q: `fiscalProfilePerson.id==${FISCAL_PROFILE_PERSON_EXTERIOR}`, order: '-date', max: 50 });
        const notas = lista(r.data)
            .filter((n) => !n.date || new Date(n.date) >= DATA_CORTE)
            .map((n) => ({ id: n.id, numero: n.number, data: n.date, fornecedor: n.person?.description || n.person?.codeConversionList?.description || null }));
        res.json(notas);
    } catch (erro) {
        console.error('[cubagem] notas:', erro.message);
        res.status(502).json({ erro: 'Falha ao consultar as notas de importação no ZenERP' });
    }
});

router.get('/notas/:id/itens', async (req, res) => {
    const id = String(req.params.id || '').replace(/\D/g, '');
    if (!id) return res.status(400).json({ erro: 'Nota inválida' });
    try {
        const r = await erp.notasEntrada.itens({ q: `invoice.id==${id}`, max: 200 });
        const porSku = new Map();
        const semCodigo = [];
        for (const it of lista(r.data)) {
            const prod = it.productPacking?.product;
            const sku = prod?.code ? String(prod.code).trim() : null;
            const qtd = Number(it.quantity) || 0;
            if (!sku) { semCodigo.push(prod?.description || 'Item sem código'); continue; }
            const atual = porSku.get(sku) || { sku, descricao: prod?.description || null, quantidade: 0 };
            atual.quantidade += qtd;
            porSku.set(sku, atual);
        }
        res.json({ itens: [...porSku.values()], semCodigo });
    } catch (erro) {
        console.error('[cubagem] itens da nota:', erro.message);
        res.status(502).json({ erro: 'Falha ao consultar os itens da nota no ZenERP' });
    }
});

module.exports = router;
