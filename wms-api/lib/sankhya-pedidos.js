// ============================================================
// lib/sankhya-pedidos.js — pedidos de venda do Sankhya viram ordens de separação no WMS (21/12/2026)
// ============================================================
// Só na HOMOLOGAÇÃO (schema homolog). Filtros definidos pelo Dhiefferton:
//   pedido de venda (TIPMOV = 'P'), Confirmada = Sim (STATUSNOTA = 'L'), com Perfil de separação
//   (campo AD_PERFILSP) preenchido; e ainda pendente (PENDENTE = 'S', não faturado).
// Tudo em lote: 1 consulta de cabeçalhos, itens em blocos de 100 pedidos, 1 INSERT de pedidos e 1 de itens.
// numero_erp = NUNOTA (nº único do Sankhya). As ordens ficam marcadas com erp = 'sankhya'.
// Serviços usados (liberados para o 51 INTEGRACAO.WMS): CRUDServiceProvider.loadRecords
// (CabecalhoNota, ItemNota, Produto) e GET /v1/vendas/pedidos (nome do cliente e da transportadora).
// ============================================================
const pool = require('../db');
const sankhya = require('./sankhya');

// Opções do campo "Perfil de separação" (AD_PERFILSP) no Sankhya -> código do perfil no WMS
const PERFIL_SANKHYA = {
    1001: 'SUPORTE', 1002: 'EXPEDICAO', 1003: 'ORCAMENTO', 1004: 'LOJINHA', 1005: 'LOJA_FATURADO',
    1006: 'MERCADO_LIVRE', 1007: 'MARKETPLACE', 1008: 'ALMOXARIFADO', 1009: 'VISITA_TECNICA',
    1010: 'BAIXA_ESTOQUE', 1011: 'PRE_VENDA_BOXER_DAY',
};

const CRITERIO = "this.TIPMOV = 'P' AND this.STATUSNOTA = 'L' AND this.PENDENTE = 'S' AND this.AD_PERFILSP IS NOT NULL";

// "21/12/2026" ou "21/12/2026 10:06:51" -> ISO (horário de Brasília)
function dataSankhya(v) {
    const m = String(v || '').match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return null;
    return `${m[3]}-${m[2]}-${m[1]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}-03:00`;
}
const blocos = (lista, n) => Array.from({ length: Math.ceil(lista.length / n) }, (_, i) => lista.slice(i * n, i * n + n));

let colunaOk = false;
async function garantirColuna() {
    if (colunaOk) return;
    await pool.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS erp VARCHAR(20)`);
    colunaOk = true;
}

// Nome do cliente e da transportadora pela API REST de pedidos (páginas até achar todos, com limite)
async function nomesPorPedido(nunotas, maxPaginas = 10) {
    const faltam = new Set(nunotas.map(String));
    const nomes = new Map();
    for (let page = 0; page < maxPaginas && faltam.size; page++) {
        const r = await sankhya.get('/v1/vendas/pedidos', { page });
        const lista = Array.isArray(r?.pedido) ? r.pedido : [];
        for (const p of lista) {
            const k = String(p.codigoNota);
            if (!faltam.has(k)) continue;
            faltam.delete(k);
            const transp = p.nomeTransportadora && !/^SEM PARCEIRO$/i.test(p.nomeTransportadora) ? p.nomeTransportadora : null;
            nomes.set(k, { cliente: p.cliente?.nome || p.cliente?.razao || null, transportadora: transp });
        }
        if (String(r?.pagination?.hasMore) !== 'true' || !lista.length) break;
    }
    return nomes;
}

/** Puxa os pedidos novos do Sankhya para o WMS. Retorna o resumo. */
async function importarPedidosSankhya({ maxPedidos = 300 } = {}) {
    await garantirColuna();
    const avisos = [];
    const cabecalhos = (await sankhya.carregarTudo('CabecalhoNota', {
        criterio: CRITERIO,
        campos: ['NUNOTA', 'NUMNOTA', 'DTNEG', 'CODTIPOPER', 'AD_PERFILSP'],
    })).slice(0, maxPedidos);
    if (!cabecalhos.length) return { encontrados: 0, novos: 0, ja_existiam: 0, avisos };

    // Só os que ainda não estão no WMS
    const { rows: existentes } = await pool.query(`SELECT numero_erp FROM pedidos WHERE numero_erp = ANY($1)`, [cabecalhos.map((c) => String(c.NUNOTA))]);
    const ja = new Set(existentes.map((r) => r.numero_erp));
    const novos = cabecalhos.filter((c) => !ja.has(String(c.NUNOTA)));
    if (!novos.length) return { encontrados: cabecalhos.length, novos: 0, ja_existiam: ja.size, avisos };

    // Itens (em blocos de 100 pedidos)
    const itens = [];
    for (const b of blocos(novos.map((c) => Number(c.NUNOTA)), 100)) {
        itens.push(...await sankhya.carregarTudo('ItemNota', {
            criterio: `this.NUNOTA IN (${b.join(',')})`,
            campos: ['NUNOTA', 'SEQUENCIA', 'CODPROD', 'QTDNEG'],
        }));
    }
    // Descrição dos produtos (para os que não têm cadastro no WMS)
    const codigos = [...new Set(itens.map((i) => Number(i.CODPROD)).filter(Boolean))];
    const descricoes = new Map();
    for (const b of blocos(codigos, 200)) {
        const linhas = await sankhya.carregarTudo('Produto', { criterio: `this.CODPROD IN (${b.join(',')})`, campos: ['CODPROD', 'DESCRPROD'] })
            .catch((e) => { avisos.push(`descrição dos produtos: ${e.message}`); return []; });
        for (const l of linhas) descricoes.set(String(l.CODPROD), l.DESCRPROD);
    }
    const nomes = await nomesPorPedido(novos.map((c) => c.NUNOTA)).catch((e) => { avisos.push(`nome do cliente: ${e.message}`); return new Map(); });

    const semPerfil = [];
    const linhasPedido = novos.map((c) => {
        const perfil = PERFIL_SANKHYA[Number(c.AD_PERFILSP)] || null;
        if (!perfil) semPerfil.push(`${c.NUNOTA} (AD_PERFILSP ${c.AD_PERFILSP})`);
        const n = nomes.get(String(c.NUNOTA)) || {};
        return { numero: String(c.NUNOTA), criado: dataSankhya(c.DTNEG), perfil, cliente: n.cliente || null, transp: n.transportadora || null };
    });
    if (semPerfil.length) avisos.push(`perfil do Sankhya sem correspondência: ${semPerfil.join(', ')}`);
    const linhasItem = itens.map((i) => ({
        numero: String(i.NUNOTA), sku: String(i.CODPROD), qtd: Number(i.QTDNEG) || 0,
        descricao: descricoes.get(String(i.CODPROD)) || null, seq: Number(i.SEQUENCIA) || 0,
    })).filter((i) => i.qtd > 0);
    const comItens = new Set(linhasItem.map((i) => i.numero));
    const pedidosValidos = linhasPedido.filter((p) => comItens.has(p.numero));
    const semItens = linhasPedido.length - pedidosValidos.length;
    if (semItens) avisos.push(`${semItens} pedido(s) sem itens no Sankhya — não importados`);

    const almoxNoWms = await require('./feature-flags').flagAtiva(pool, 'separacao_almoxarifado_wms', {}).catch(() => false);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const ins = await client.query(
            `INSERT INTO pedidos (numero_erp, criado_em, perfil_separacao_codigo, cliente_nome, transportadora_nome, erp)
             SELECT x.numero, COALESCE(x.criado, now()), x.perfil, x.cliente, x.transp, 'sankhya'
               FROM jsonb_to_recordset($1::jsonb) AS x(numero TEXT, criado TIMESTAMPTZ, perfil TEXT, cliente TEXT, transp TEXT)
             ON CONFLICT (numero_erp) DO NOTHING
             RETURNING id, numero_erp`, [JSON.stringify(pedidosValidos)]);
        // Itens: mesma regra do Zen (poller.gravarPedido) — sem cadastro ou "separado pelo almoxarifado" já nasce completo
        await client.query(
            `INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x, quantidade_separada, status, sku_zenerp, descricao_zenerp)
             SELECT p.id, pr.id, x.qtd,
                    CASE WHEN pr.id IS NULL OR (COALESCE(pr.separado_pelo_almoxarifado, false)
                              AND NOT ($3::boolean AND COALESCE(to_jsonb(pr) ->> 'deposito', '') IN ('PEC', 'ALM'))) THEN x.qtd ELSE 0 END,
                    CASE WHEN pr.id IS NULL OR (COALESCE(pr.separado_pelo_almoxarifado, false)
                              AND NOT ($3::boolean AND COALESCE(to_jsonb(pr) ->> 'deposito', '') IN ('PEC', 'ALM'))) THEN 'completo' ELSE 'pendente' END,
                    CASE WHEN pr.id IS NULL THEN x.sku END, CASE WHEN pr.id IS NULL THEN x.descricao END
               FROM jsonb_to_recordset($1::jsonb) AS x(numero TEXT, sku TEXT, qtd NUMERIC, descricao TEXT, seq INT)
               JOIN pedidos p ON p.numero_erp = x.numero AND p.id = ANY($2::uuid[])
               LEFT JOIN produtos pr ON pr.sku = x.sku
              ORDER BY x.numero, x.seq`,
            [JSON.stringify(linhasItem), ins.rows.map((r) => r.id), almoxNoWms]);
        await client.query('COMMIT');
        return {
            encontrados: cabecalhos.length, novos: ins.rows.length, ja_existiam: ja.size,
            itens: linhasItem.filter((i) => ins.rows.some((r) => r.numero_erp === i.numero)).length,
            ordens: ins.rows.map((r) => r.numero_erp), avisos,
        };
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

module.exports = { importarPedidosSankhya, PERFIL_SANKHYA, CRITERIO };
