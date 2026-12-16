// ============================================================
// routes/planilhas.js — dados do WMS para planilhas do Excel (via Boxer Operações)
// ============================================================
// 02/12/2026, pedido do Dhiefferton: a planilha "Recebimento Peças e Acessórios" passa a
// puxar da tela de Recebimento / Importação do WMS em vez do controle manual.
// Quem chama é o Boxer Operações (/api/planilhas/recebimento-pecas, com a chave das
// planilhas), com o mesmo segredo que ele já usa pra falar com o WMS: FROTAS_API_SECRET.
//
// GET /planilhas/recebimento-pecas?desde=AAAA-MM-DD
//   Uma linha por item de NF de importação aberta no WMS a partir de `desde` (data em que a
//   NF foi aberta no coletor), só peças/acessórios (fora máquinas: produto serializado ou
//   depósito MAQ).
//   - chegada ......... dia em que a NF foi aberta no WMS
//   - inicio/fim ...... conferência do item: lotes do Almoxarifado vertical (1º/último);
//                       peça recebida automaticamente = dia em que a NF foi aberta;
//                       senão, última atualização do item. Fim só quando recebeu tudo
//                       (ou a NF foi concluída).
//   - status .......... Liberado (recebeu tudo ou NF concluída) | Em conferência | Aguardando conferência
//   - check/obs ....... OK; "Divergente" + "Recebido X de Y" quando a NF fechou com diferença
// NF sem número no WMS: busca o número no Zen (uma consulta só pra todas) e grava. Enquanto o Zen não
// der número (nota ainda não emitida/cancelada), a NF não vai pra planilha - evita linha duplicada
// quando a importação ganha uma NF nova numerada.
// ============================================================
const express = require('express');
const pool = require('../db');
const { zenErpGet } = require('../poller');
const erp = require('../erp'); // camada única do ERP (notas de entrada)

const router = express.Router();

function autorizado(req) {
    const segredo = process.env.FROTAS_API_SECRET;
    return Boolean(segredo) && (req.headers.authorization || '') === `Bearer ${segredo}`;
}

// Números de NF que faltam no WMS: uma consulta em lote no Zen (zen-em-lote).
async function completarNumeros() {
    const { rows } = await pool.query(`SELECT id, numero_erp_id FROM notas_importacao WHERE numero IS NULL LIMIT 100`);
    if (!rows.length) return;
    try {
        const ids = rows.map((r) => r.numero_erp_id).join(',');
        const r = await erp.notasEntrada.listar({ q: `id=in=(${ids})`, max: 100 });
        const lista = Array.isArray(r.data) ? r.data : r.data?.data || [];
        const comNumero = lista.filter((n) => n?.id && n.number);
        if (!comNumero.length) return;
        await pool.query(
            `UPDATE notas_importacao n SET numero = x.numero, atualizado_em = now()
               FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, numero text)
              WHERE n.numero_erp_id = x.id AND n.numero IS NULL`,
            [JSON.stringify(comNumero.map((n) => ({ id: n.id, numero: String(n.number) })))]
        );
    } catch (e) {
        console.warn('[planilhas] não consegui completar os números das NFs no Zen:', e?.response?.status || e.message);
    }
}

const LOCAL = (col) => `to_char(${col} AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD')`;

router.get('/recebimento-pecas', async (req, res) => {
    if (!autorizado(req)) return res.status(401).json({ erro: 'Não autorizado' });
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(req.query.desde || '') ? req.query.desde : '2026-09-01';
    try {
        await completarNumeros();
        const { rows } = await pool.query(
            `WITH lotes AS (
               SELECT nf_item_id, MIN(criado_em) AS ini, MAX(criado_em) AS fim
                 FROM almox_lotes WHERE nf_item_id IS NOT NULL GROUP BY nf_item_id
             ), base AS (
               SELECT n.numero, n.numero_erp_id, n.status AS status_nf, n.criado_em AS aberta_em,
                      i.id, i.sku, COALESCE(p.descricao, i.descricao) AS descricao,
                      i.quantidade_esperada::numeric AS esperada, i.quantidade_recebida::numeric AS recebida,
                      i.recebido_automaticamente AS auto, i.atualizado_em, l.ini AS lote_ini, l.fim AS lote_fim
                 FROM notas_importacao n
                 JOIN nf_importacao_itens i ON i.nota_id = n.id
                 LEFT JOIN produtos p ON p.sku = i.sku
                 LEFT JOIN lotes l ON l.nf_item_id = i.id
                WHERE (n.criado_em AT TIME ZONE 'America/Sao_Paulo')::date >= $1::date
                  AND n.numero IS NOT NULL
                  AND NOT COALESCE(p.serializado, false)
                  AND COALESCE(p.deposito, '') <> 'MAQ'
             )
             SELECT numero, numero_erp_id, sku, descricao, esperada, recebida, status_nf,
                    ${LOCAL('aberta_em')} AS chegada,
                    ${LOCAL(`COALESCE(lote_ini, CASE WHEN auto THEN aberta_em END, CASE WHEN recebida > 0 THEN atualizado_em END)`)} AS inicio,
                    CASE WHEN recebida >= esperada OR status_nf = 'concluida'
                         THEN ${LOCAL(`COALESCE(lote_fim, CASE WHEN auto THEN aberta_em END, atualizado_em)`)} END AS fim
               FROM base
              ORDER BY aberta_em, numero, sku`,
            [desde]
        );
        res.set('Cache-Control', 'no-store');
        res.json(rows.map((r) => {
            const esperada = Number(r.esperada) || 0;
            const recebida = Number(r.recebida) || 0;
            const liberado = recebida >= esperada || r.status_nf === 'concluida';
            const divergente = liberado && recebida !== esperada;
            return {
                chegada: r.chegada,
                nf: r.numero ? (/^\d+$/.test(r.numero) ? Number(r.numero) : r.numero) : null,
                nfZenId: Number(r.numero_erp_id) || null,
                inicio: r.inicio || null,
                codigo: /^\d+$/.test(String(r.sku || '')) ? Number(r.sku) : r.sku,
                descricao: r.descricao || null,
                quantidade: esperada,
                recebida,
                check: liberado ? (divergente ? 'Divergente' : 'OK') : null,
                observacao: divergente ? `Recebido ${recebida} de ${esperada}` : null,
                fim: r.fim || null,
                status: liberado ? 'Liberado' : recebida > 0 ? 'Em conferência' : 'Aguardando conferência',
            };
        }));
    } catch (e) {
        console.error('[planilhas] recebimento-pecas:', e);
        res.status(500).json({ erro: 'Falha ao montar os dados do recebimento.' });
    }
});

module.exports = router;
