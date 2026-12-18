// ============================================================
// /operacoes/devolucoes — notas de devolução para a tela "Devoluções" do Boxer Operações (18/12/2026)
// ============================================================
// Pedido do Dhiefferton: o quadro Devoluções do Operações puxa todas as notas da tela Devolução (NF).
// Junta, numa chamada só (em lote):
//  • as notas de devolução do Zen (mesmo filtro da tela Devolução (NF): perfis fiscais + tag), as mais recentes;
//  • as notas já abertas no WMS (notas_devolucao), com o andamento e os itens.
// Segredo FROTAS_API_SECRET (servidor com servidor). Só leitura.
// GET /operacoes/devolucoes?max=200 → { notas: [{ id, numero, data, cliente, valorTotal, statusFiscal, status, itens: [...], seriais: [{ serial, sku }] }] }
// ============================================================
const express = require('express');
const pool = require('../db');
const erp = require('../erp');
const nfDevolucao = require('./nf-devolucao');

const router = express.Router();

function autorizado(req, res, next) {
    const segredo = process.env.FROTAS_API_SECRET;
    if (!segredo || (req.headers.authorization || '') !== `Bearer ${segredo}`) return res.status(401).json({ erro: 'Não autorizado' });
    next();
}

router.get('/devolucoes', autorizado, async (req, res) => {
    const max = Math.min(Math.max(Number(req.query.max) || 200, 10), 500);
    // 18/12/2026: ?destino=estoque_devolucao → só as notas CONCLUÍDAS no WMS com essa tag, sem consultar o Zen
    // (a tela Devoluções só usa essas; consultar o Zen deixava a resposta lenta e a tela dava tempo esgotado)
    const soDestino = typeof req.query.destino === 'string' && req.query.destino ? req.query.destino : null;
    const avisos = [];
    const porId = new Map();
    try {
        // 1. Zen (páginas de 100 até "max") — pulado quando pede só um destino
        if (!soDestino) try {
            const filtro = await nfDevolucao.buscarFiltroFiscalDevolucao();
            if (filtro) {
                for (let first = 0; first < max; first += 100) {
                    const r = await erp.notasEntrada.listar({ q: filtro, order: '-date', first, max: Math.min(100, max - first) });
                    const lista = Array.isArray(r.data) ? r.data : r.data?.data || [];
                    for (const n of lista) {
                        porId.set(String(n.id), {
                            id: Number(n.id), numero: n.number != null ? String(n.number) : null, data: n.date || null,
                            cliente: n.person?.name || n.person?.fantasyName || null, valorTotal: n.totalValue ?? null,
                            statusFiscal: n.status?.description || n.status || null, status: 'pendente', itens: [],
                        });
                    }
                    if (lista.length < 100) break;
                }
            } else avisos.push('sem perfis fiscais de devolução cadastrados');
        } catch (e) {
            avisos.push(`Zen: ${e?.response?.data?.message || e.message}`);
        }
        // 2. Notas abertas no WMS (todas) + itens, numa consulta
        const { rows } = await pool.query(
            `SELECT nd.numero_erp_id, nd.numero, nd.cliente, nd.data_nota, nd.valor_total, nd.status, nd.criado_em, nd.atualizado_em,
                    to_jsonb(nd) ->> 'destino_recebimento' AS destino,
                    COALESCE(json_agg(json_build_object('sku', i.sku, 'descricao', i.descricao, 'quantidade', i.quantidade_esperada,
                        'boa', i.quantidade_boa, 'defeituosa', i.quantidade_defeituosa, 'automatico', i.recebido_automaticamente)
                        ORDER BY i.criado_em) FILTER (WHERE i.id IS NOT NULL), '[]') AS itens,
                    -- 18/12/2026: seriais das máquinas recebidas nessa nota (etiqueta gerada no recebimento)
                    (SELECT COALESCE(json_agg(json_build_object('serial', m.numero_serie_snapshot, 'sku', p.sku, 'descricao', p.descricao) ORDER BY m.criado_em), '[]')
                       FROM movimentacoes m JOIN produtos p ON p.id = m.produto_id
                      WHERE m.origem_tipo = 'nota_devolucao' AND m.origem_id = nd.id AND m.numero_serie_snapshot IS NOT NULL) AS seriais
               FROM notas_devolucao nd LEFT JOIN nf_devolucao_itens i ON i.nota_id = nd.id
              WHERE $1::text IS NULL OR (nd.status = 'concluida' AND to_jsonb(nd) ->> 'destino_recebimento' = $1::text)
              GROUP BY nd.id`,
            [soDestino]
        );
        for (const l of rows) {
            const k = String(l.numero_erp_id);
            const z = porId.get(k) || {};
            porId.set(k, {
                id: Number(l.numero_erp_id), numero: z.numero || l.numero, data: z.data || (l.data_nota ? new Date(l.data_nota).toISOString().slice(0, 10) : null),
                cliente: z.cliente || l.cliente, valorTotal: z.valorTotal ?? (l.valor_total != null ? Number(l.valor_total) : null),
                statusFiscal: z.statusFiscal || null, status: l.status || 'em_andamento', itens: l.itens || [],
                seriais: [...new Map((l.seriais || []).map((x) => [x.serial, x])).values()],
                destino: l.destino || null,
                recebidaEm: l.atualizado_em || l.criado_em || null,
            });
        }
        const notas = [...porId.values()].filter((n) => n.id).sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));
        res.json({ notas, avisos });
    } catch (erro) {
        console.error('[operacoes-devolucoes]', erro);
        res.status(500).json({ erro: 'Falha ao listar as notas de devolução' });
    }
});

module.exports = router;
