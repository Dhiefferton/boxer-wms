// ============================================================
// Almoxarifado: troca o endereço no ZenERP quando o lote é guardado
// (07/12/2026, pedido do Dhiefferton).
//
// Depois da conferência, ao guardar:
//   - na caixa bin  -> a quantidade sai do RECEBIMENTO e vai para o endereço
//                      do cadastro do produto (produtos.endereco_picking, os PE...)
//   - no vertical   -> a quantidade sai do RECEBIMENTO e vai para o endereço PEC
// Item dividido (parte na caixa bin, parte no vertical): cada parte vai para o
// seu endereço.
//
// EM LOTE (regra do Zen em lote): o guardar só grava uma pendência local
// (almox_zen_movimentos). Quando o item termina de ser guardado - e no ciclo do
// poller, para o que sobrou - as pendências são somadas por SKU + destino e
// cada soma vira UM movimento no Zen, com paralelismo e tempo limitados.
//
// CONTRATO DO ZEN (o mesmo de recebimento->MAQ e da Transferência de Depósito):
//   POST /material/stockOpUpdate/{idDaLinha}
//   { addressId, qualityId, lotId, serialId, expirationDate, handlingUnitId, tags, quantity }
// Para mover PARTE de uma linha manda quantity menor que a da linha (é o que a
// tela "Alterar estoque" do Zen faz). ATENÇÃO: mover parte ainda não foi visto
// no Zen real - por isso a conferência depois: o RECEBIMENTO do SKU tem que cair
// exatamente a quantidade movida. Se cair diferente, a pendência para em
// 'verificar' e não tenta de novo sozinha.
//
// 09/12/2026 (pedido do Dhiefferton): a REPOSIÇÃO vertical -> caixa bin também troca no Zen,
// do PEC para o endereço do produto (PE...). Mesma fila, com origem = 'PEC'.
//
// Nunca lança erro para quem chama. Kill switch: ALMOX_ZEN_ENDERECO_DESLIGADO=1
// ou a função 'almox_zen_endereco' (Controle de acesso > Funções).
// ============================================================
const pool = require('../db');
const { zenErpGet, zenErpPost } = require('../poller');
const erp = require('../erp'); // camada única do ERP
const { flagAtiva } = require('./feature-flags');

let _tabelaOk = false;
async function garantirTabela(db = pool) {
    if (_tabelaOk) return;
    await db.query(`
        CREATE TABLE IF NOT EXISTS almox_zen_movimentos (
            id            BIGSERIAL PRIMARY KEY,
            lote_id       INTEGER,
            nf_item_id    UUID,
            sku           TEXT NOT NULL,
            destino       TEXT NOT NULL CHECK (destino IN ('bin','vertical')),
            quantidade    NUMERIC NOT NULL CHECK (quantidade > 0),
            status        TEXT NOT NULL DEFAULT 'pendente',
            tentativas    INTEGER NOT NULL DEFAULT 0,
            endereco      TEXT,
            erro          TEXT,
            operador      TEXT,
            criado_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
            processado_em TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS almox_zen_mov_pend_idx ON almox_zen_movimentos (status) WHERE status IN ('pendente','erro');
        CREATE INDEX IF NOT EXISTS almox_zen_mov_item_idx ON almox_zen_movimentos (nf_item_id);
        ALTER TABLE almox_zen_movimentos ADD COLUMN IF NOT EXISTS origem TEXT NOT NULL DEFAULT 'RECEBIMENTO';
    `);
    _tabelaOk = true;
}

// Grava a pendência (dentro da transação do guardar).
async function registrarMovimentoZen(client, { loteId, nfItemId, sku, destino, quantidade, operador, origem = 'RECEBIMENTO' }) {
    await garantirTabela(client);
    await client.query(
        `INSERT INTO almox_zen_movimentos (lote_id, nf_item_id, sku, destino, quantidade, operador, origem)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [loteId, nfItemId || null, sku, destino, quantidade, operador || null, origem]
    );
}

function lista(r) {
    return Array.isArray(r?.data) ? r.data : r?.data?.data || [];
}

const _cacheEndereco = new Map(); // código -> id
async function enderecoId(codigo) {
    const c = String(codigo || '').trim();
    if (_cacheEndereco.has(c)) return _cacheEndereco.get(c);
    const exatos = lista(await erp.estoque.enderecos({ q: `code=='${c}'`, max: 20 })).filter((e) => e?.code === c && e?.id != null);
    if (exatos.length !== 1) throw new Error(exatos.length ? `achei ${exatos.length} endereços "${c}" no Zen` : `endereço "${c}" não existe no Zen`);
    _cacheEndereco.set(c, exatos[0].id);
    return exatos[0].id;
}

async function linhasRecebimento(sku, origem = 'RECEBIMENTO') {
    const r = await erp.estoque.linhas({
        q: `address.code=='${origem}';type==REGULAR;reservation.id==0;productPacking.product.code=='${sku}'`,
        max: 200,
    });
    return lista(r).filter((l) => Number(l.quantity) > 0);
}
const soma = (ls) => ls.reduce((a, l) => a + Number(l.quantity || 0), 0);
const aguardar = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Move `quantidade` do SKU do endereço de origem (RECEBIMENTO ou PEC) para o endereço. Usa as linhas maiores primeiro.
async function moverDoRecebimento({ sku, quantidade, codigoEndereco, origem = 'RECEBIMENTO' }) {
    const destinoId = await enderecoId(codigoEndereco);
    let linhas = await linhasRecebimento(sku, origem);
    const antes = soma(linhas);
    if (antes < quantidade) {
        return { status: 'erro', erro: `No Zen o ${origem} do SKU ${sku} tem ${antes} e era preciso mover ${quantidade}` };
    }
    // prefere UMA linha que cubra tudo (a menor que dá), senão junta várias, maiores primeiro
    const cobre = linhas.filter((l) => Number(l.quantity) >= quantidade).sort((a, b) => Number(a.quantity) - Number(b.quantity));
    const ordem = cobre.length ? [cobre[0]] : linhas.sort((a, b) => Number(b.quantity) - Number(a.quantity));
    let falta = quantidade;
    for (const linha of ordem) {
        if (falta <= 0) break;
        const parte = Math.min(falta, Number(linha.quantity));
        await zenErpPost(`/material/stockOpUpdate/${linha.id}`, {
            addressId: destinoId,
            qualityId: linha.quality?.id,
            lotId: linha.lot?.id,
            serialId: linha.serial?.id,
            expirationDate: linha.expirationDate,
            handlingUnitId: linha.handlingUnit?.id,
            tags: linha.tags,
            quantity: parte,
        });
        falta -= parte;
    }
    // nunca confia só no HTTP: o RECEBIMENTO tem que cair exatamente a quantidade movida
    let depois = antes;
    for (let t = 0; t < 3; t++) {
        await aguardar(t ? 1500 : 600);
        depois = soma(await linhasRecebimento(sku, origem));
        if (antes - depois >= quantidade) break;
    }
    const caiu = Math.round((antes - depois) * 1000) / 1000;
    if (caiu === quantidade) return { status: 'feito' };
    if (caiu === 0) return { status: 'erro', erro: `Chamei o Zen mas o ${origem} do SKU ${sku} continua com ${antes}` };
    return { status: 'verificar', erro: `O ${origem} do SKU ${sku} caiu ${caiu} (esperado ${quantidade}). Confira no Zen o endereço ${codigoEndereco} e o ${origem}.` };
}

async function ligado(req) {
    if (process.env.ALMOX_ZEN_ENDERECO_DESLIGADO === '1') return false;
    return flagAtiva(pool, 'almox_zen_endereco', { colaboradorId: req?.usuario?.id, cargo: req?.usuario?.cargo }).catch(() => false);
}

// Processa as pendências (de um item ou todas), somadas por SKU + destino.
// Devolve { feitos, erros: [{ sku, destino, erro }], restantes }.
async function processarMovimentosZen({ nfItemId = null, sku = null, limiteGrupos = 20, orcamentoMs = 12000, paralelo = 4, req = null } = {}) {
    const resumo = { feitos: 0, erros: [], restantes: 0 };
    try {
        if (!(await ligado(req))) return { ...resumo, desligado: true };
        await garantirTabela();
        const { rows } = await pool.query(
            `SELECT g.*, (SELECT NULLIF(trim(to_jsonb(p) ->> 'endereco_picking'), '') FROM produtos p WHERE p.sku = g.sku LIMIT 1) AS endereco_produto
               FROM (SELECT m.sku, m.destino, m.origem, array_agg(m.id) AS ids, sum(m.quantidade) AS quantidade, min(m.id) AS primeiro
                       FROM almox_zen_movimentos m
                      WHERE (m.status = 'pendente' OR (m.status = 'erro' AND m.tentativas < 5))
                        AND ($1::uuid IS NULL OR m.nf_item_id = $1::uuid)
                        AND ($3::text IS NULL OR m.sku = $3::text)
                      GROUP BY m.sku, m.destino, m.origem) g
              ORDER BY g.primeiro
              LIMIT $2`,
            [nfItemId, limiteGrupos, sku]
        );
        const inicio = Date.now();
        // mesmo SKU sempre em sequência (a conferência compara o RECEBIMENTO antes/depois)
        const porSku = new Map();
        for (const g of rows) { if (!porSku.has(g.sku)) porSku.set(g.sku, []); porSku.get(g.sku).push(g); }
        const filas = [...porSku.values()];
        let i = 0;
        let processados = 0;
        async function trabalhador() {
            while (i < filas.length && Date.now() - inicio < orcamentoMs) {
                for (const g of filas[i++]) {
                processados++;
                const codigo = g.destino === 'vertical' ? 'PEC' : g.endereco_produto;
                let r;
                if (!codigo) r = { status: 'erro', erro: `Produto ${g.sku} sem endereço (PE...) no cadastro - preencha para levar a caixa bin no Zen` };
                else {
                    try {
                        r = await moverDoRecebimento({ sku: g.sku, quantidade: Number(g.quantidade), codigoEndereco: codigo, origem: g.origem || 'RECEBIMENTO' });
                    } catch (e) {
                        r = { status: 'erro', erro: `Zen: ${e?.response?.data ? JSON.stringify(e.response.data).slice(0, 300) : e.message}` };
                    }
                }
                await pool.query(
                    `UPDATE almox_zen_movimentos SET status = $2, erro = $3, endereco = $4, tentativas = tentativas + 1, processado_em = now() WHERE id = ANY($1)`,
                    [g.ids, r.status, r.erro || null, codigo || null]
                );
                if (r.status === 'feito') resumo.feitos++;
                else resumo.erros.push({ sku: g.sku, destino: g.destino, erro: r.erro });
                console.log(`[almox-zen] ${g.sku} ${g.origem || 'RECEBIMENTO'} -> ${g.destino} ${g.quantidade} (${codigo || '?'}): ${r.status}${r.erro ? ` (${r.erro})` : ''}`);
                }
            }
        }
        await Promise.all(Array.from({ length: Math.min(paralelo, filas.length) }, trabalhador));
        resumo.restantes = Math.max(0, rows.length - processados);
    } catch (e) {
        console.warn('[almox-zen] falha ao processar:', e.message);
        resumo.erros.push({ erro: e.message });
    }
    return resumo;
}

module.exports = { registrarMovimentoZen, processarMovimentosZen, garantirTabela };
