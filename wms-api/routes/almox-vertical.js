// ============================================================
// /almox-vertical — estoque vertical do almoxarifado (ver lib/almox-vertical.js)
// Etapa 1 (26/11/2026): mapa de ruas (aba Almoxarifado) e detalhe da posição.
// ============================================================
const express = require('express');
const pool = require('../db');
const { garantirAlmoxVertical } = require('../lib/almox-vertical');
const { garantirEtiquetaMestre, movimentarEtiquetaMestre, codigoMestre } = require('../lib/etiqueta-mestre');
const { registrarMovimentoZen, processarMovimentosZen } = require('../lib/almox-zen');

// Endereço no Zen (07/12/2026): quando o item da NF não tem mais caixa conferida esperando
// ser guardada, leva para o Zen (em lote) o que foi guardado - RECEBIMENTO -> PE.../PEC.
async function fecharItemNoZen(nfItemId, req) {
    if (!nfItemId) return null;
    try {
        const r = await pool.query(
            `SELECT count(*)::int AS n FROM almox_lotes WHERE nf_item_id = $1 AND status = 'conferido' AND endereco_id IS NULL AND quantidade > 0`, [nfItemId]);
        if (r.rows[0].n > 0) return null;
        return await processarMovimentosZen({ nfItemId, orcamentoMs: 9000, req });
    } catch (e) {
        console.warn('[almox-zen] fechar item:', e.message);
        return null;
    }
}

const router = express.Router();

// GET /almox-vertical/mapa?busca=SKU
// Todas as posições R8/R9 com os lotes guardados em cada uma (mais antigo primeiro).
router.get('/mapa', async (req, res) => {
    const busca = String(req.query.busca || '').trim().toUpperCase();
    try {
        await garantirAlmoxVertical();
        const { rows } = await pool.query(`
            SELECT e.id, e.codigo, e.rua, e.predio, e.andar, e.bloqueado, e.bloqueio_motivo,
                   COALESCE(json_agg(json_build_object(
                       'id', l.id, 'codigo', l.codigo, 'sku', l.sku, 'descricao', l.descricao,
                       'quantidade', l.quantidade, 'data_entrada', l.data_entrada, 'nf_numero', l.nf_numero
                   ) ORDER BY l.data_entrada, l.id) FILTER (WHERE l.id IS NOT NULL), '[]') AS lotes
              FROM almox_enderecos e
              LEFT JOIN almox_lotes l ON l.endereco_id = e.id AND l.quantidade > 0
             GROUP BY e.id
             ORDER BY e.rua, e.predio, e.andar`);
        const enderecos = rows.map((e) => {
            const skus = [...new Set(e.lotes.map((l) => l.sku))];
            return {
                ...e,
                caixas: e.lotes.length,
                skus: skus.length,
                temBusca: !!busca && e.lotes.some((l) => String(l.sku).toUpperCase().includes(busca)
                    || String(l.codigo || '').toUpperCase() === busca),
            };
        });
        const ocupadas = enderecos.filter((e) => e.caixas > 0).length;
        res.json({
            enderecos,
            kpis: {
                posicoes: enderecos.length,
                ocupadas,
                livres: enderecos.filter((e) => e.caixas === 0 && !e.bloqueado).length,
                caixas: enderecos.reduce((t, e) => t + e.caixas, 0),
            },
        });
    } catch (erro) {
        console.error('[almox-vertical] mapa:', erro);
        res.status(500).json({ erro: 'Falha ao carregar o mapa do almoxarifado' });
    }
});

// GET /almox-vertical/lotes?nfItemId=...  (etapa 2) - lotes gerados num item de NF,
// pra reimprimir as etiquetas de lote no coletor.
router.get('/lotes', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const nfItemId = req.query.nfItemId;
        if (!nfItemId) return res.status(400).json({ erro: 'Informe nfItemId' });
        const { rows } = await pool.query(
            `SELECT id, codigo, sku, descricao, quantidade_inicial, quantidade, to_char(data_entrada, 'YYYY-MM-DD') AS data_entrada, nf_numero, status
               FROM almox_lotes WHERE nf_item_id = $1 AND status <> 'cancelado' ORDER BY id`,
            [nfItemId]
        );
        res.json({
            lotes: rows.map((l) => ({
                id: l.id,
                codigo: l.codigo,
                sku: l.sku,
                descricao: l.descricao,
                quantidade: Number(l.quantidade_inicial),
                saldo: Number(l.quantidade),
                dataEntrada: l.data_entrada,
                nfNumero: l.nf_numero,
                status: l.status,
            })),
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao buscar os lotes' });
    }
});


// =====================================================================
// Etapa 3 (27/11/2026): CONFERÊNCIA por foto, no coletor. Mesmo esquema da
// tela Recebimento/Importação do Boxer Operações: foto do catálogo (PDM,
// buscada no Operações) x foto tirada na chegada; "Confere" ou "Peça
// diferente" (observação obrigatória). A conferência vale para o ITEM da NF
// inteiro (todas as caixas/lotes dele que ainda não foram conferidos) - bipar
// qualquer etiqueta de lote abre o item dela.
//   conferido  -> lote liberado para guardar no vertical (etapa 4)
//   divergente -> lote bloqueado; pode ser conferido de novo depois
// =====================================================================
const SITUACOES_PENDENTES = ['aguardando_conferencia', 'divergente'];
const MOTIVOS_DIVERGENCIA = { quantidade: 'Quantidade diferente', modelo: 'Modelo diferente', nao_veio_na_nota: 'Não veio na nota' };

function decodificarDataUrl(valor) {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(valor || ''));
    if (!m) return null;
    const buf = Buffer.from(m[2], 'base64');
    return buf.length ? { mime: m[1].toLowerCase(), buf } : null;
}

async function resumoItem(nfItemId) {
    const lotes = await pool.query(
        `SELECT id, codigo, sku, descricao, quantidade_inicial, status, nf_numero,
                to_char(data_entrada, 'YYYY-MM-DD') AS data_entrada, conferencia
           FROM almox_lotes WHERE nf_item_id = $1 AND status <> 'cancelado' ORDER BY id`,
        [nfItemId]
    );
    if (lotes.rowCount === 0) return null;
    const fotos = await pool.query(`SELECT id FROM almox_conferencia_fotos WHERE nf_item_id = $1 ORDER BY id`, [nfItemId]);
    const l0 = lotes.rows[0];
    const pendentes = lotes.rows.filter((l) => SITUACOES_PENDENTES.includes(l.status));
    const ultimaConf = [...lotes.rows].reverse().find((l) => l.conferencia)?.conferencia || null;
    return {
        nfItemId,
        sku: l0.sku,
        descricao: l0.descricao,
        nfNumero: l0.nf_numero,
        dataEntrada: l0.data_entrada,
        situacao: pendentes.some((l) => l.status === 'divergente')
            ? 'divergente'
            : pendentes.length > 0 ? 'aguardando_conferencia' : 'conferido',
        observacao: ultimaConf?.observacao || '',
        motivo: ultimaConf?.motivo || null,
        lotes: lotes.rows.map((l) => ({ id: l.id, codigo: l.codigo, quantidade: Number(l.quantidade_inicial), status: l.status })),
        fotos: fotos.rows.map((f) => Number(f.id)),
    };
}

// GET /almox-vertical/conferencia - itens com lote a conferir (ou divergente)
router.get('/conferencia', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const { rows } = await pool.query(
            `SELECT l.nf_item_id, min(l.sku) AS sku, min(l.descricao) AS descricao, min(l.nf_numero) AS nf_numero,
                    to_char(min(l.data_entrada), 'YYYY-MM-DD') AS data_entrada,
                    count(*)::int AS caixas, sum(l.quantidade_inicial) AS total,
                    bool_or(l.status = 'divergente') AS divergente,
                    (SELECT count(*)::int FROM almox_conferencia_fotos f WHERE f.nf_item_id = l.nf_item_id) AS fotos
               FROM almox_lotes l
              WHERE l.status = ANY($1) AND l.nf_item_id IS NOT NULL
              GROUP BY l.nf_item_id
              ORDER BY min(l.data_entrada), min(l.id)`,
            [SITUACOES_PENDENTES]
        );
        res.json({
            itens: rows.map((r) => ({
                nfItemId: r.nf_item_id,
                sku: r.sku,
                descricao: r.descricao,
                nfNumero: r.nf_numero,
                dataEntrada: r.data_entrada,
                caixas: r.caixas,
                total: Number(r.total),
                situacao: r.divergente ? 'divergente' : 'aguardando_conferencia',
                fotos: r.fotos,
            })),
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao listar a conferência' });
    }
});

// GET /almox-vertical/lote/:codigo - acha o lote pela etiqueta bipada (L000123 ou 123)
router.get('/lote/:codigo', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        let codigo = String(req.params.codigo || '').trim().toUpperCase();
        if (/^\d+$/.test(codigo)) codigo = `L${codigo.padStart(6, '0')}`;
        const { rows } = await pool.query(
            `SELECT l.id, l.codigo, l.sku, l.descricao, l.quantidade, l.status, l.nf_item_id, e.codigo AS endereco
               FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
              WHERE upper(l.codigo) = $1`,
            [codigo]
        );
        if (rows.length === 0) return res.status(404).json({ erro: `Lote ${codigo} não encontrado` });
        const l = rows[0];
        res.json({ id: l.id, codigo: l.codigo, sku: l.sku, descricao: l.descricao, quantidade: Number(l.quantidade), status: l.status, nfItemId: l.nf_item_id, endereco: l.endereco });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao buscar o lote' });
    }
});

// GET /almox-vertical/conferencia/:nfItemId - detalhe (lotes + fotos)
router.get('/conferencia/:nfItemId', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const r = await resumoItem(req.params.nfItemId);
        if (!r) return res.status(404).json({ erro: 'Item sem lotes do almoxarifado' });
        res.json(r);
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao abrir o item' });
    }
});

// POST /almox-vertical/conferencia/:nfItemId/fotos { imagem: dataURL, miniatura: dataURL }
router.post('/conferencia/:nfItemId/fotos', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const img = decodificarDataUrl(req.body?.imagem);
        const mini = decodificarDataUrl(req.body?.miniatura);
        if (!img) return res.status(400).json({ erro: 'Foto inválida' });
        if (img.buf.length > 900 * 1024) return res.status(413).json({ erro: 'Foto muito grande' });
        const lote = await pool.query(`SELECT sku FROM almox_lotes WHERE nf_item_id = $1 LIMIT 1`, [req.params.nfItemId]);
        if (lote.rowCount === 0) return res.status(404).json({ erro: 'Item sem lotes do almoxarifado' });
        const { rows } = await pool.query(
            `INSERT INTO almox_conferencia_fotos (nf_item_id, sku, imagem, miniatura, mime, operador)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
            [req.params.nfItemId, lote.rows[0].sku, img.buf, mini?.buf || null, img.mime, req.usuario?.nome || null]
        );
        res.json({ id: Number(rows[0].id) });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao gravar a foto' });
    }
});

// DELETE /almox-vertical/fotos/:id
router.delete('/fotos/:id', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        await pool.query(`DELETE FROM almox_conferencia_fotos WHERE id = $1`, [Number(req.params.id) || 0]);
        res.json({ ok: true });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao excluir a foto' });
    }
});

// GET /almox-vertical/fotos/:id?tam=mini
router.get('/fotos/:id', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const { rows } = await pool.query(`SELECT imagem, miniatura, mime FROM almox_conferencia_fotos WHERE id = $1`, [Number(req.params.id) || 0]);
        if (rows.length === 0) return res.status(404).json({ erro: 'Foto não encontrada' });
        res.set('Content-Type', rows[0].mime || 'image/jpeg');
        res.set('Cache-Control', 'private, max-age=86400');
        res.send(req.query.tam === 'mini' && rows[0].miniatura ? rows[0].miniatura : rows[0].imagem);
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao abrir a foto' });
    }
});

// GET /almox-vertical/catalogo/:sku/foto?tam=mini - foto do catálogo, buscada no
// Boxer Operações (mesma foto da tela Recebimento/Importação de lá).
router.get('/catalogo/:sku/foto', async (req, res) => {
    const base = String(process.env.BOXER_OPERACOES_API_URL || '').replace(/\/+$/, '');
    const chave = process.env.BOXER_OPERACOES_API_KEY;
    if (!base || !chave) return res.status(404).json({ erro: 'Catálogo não configurado' });
    try {
        const tam = req.query.tam === 'mini' ? '?tam=mini' : '';
        const r = await fetch(`${base}/api/integracoes/wms/catalogo/${encodeURIComponent(req.params.sku)}/foto${tam}`, {
            headers: { Authorization: `Bearer ${chave}` },
            signal: AbortSignal.timeout(20000),
        });
        const tipo = String(r.headers.get('content-type') || '');
        if (!r.ok || !tipo.startsWith('image/')) return res.status(404).json({ erro: 'Sem foto no catálogo' });
        res.set('Content-Type', tipo.split(';')[0]);
        res.set('Cache-Control', 'private, max-age=86400');
        res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
        console.warn('[almox catalogo]', req.params.sku, e.message);
        res.status(404).json({ erro: 'Sem foto no catálogo' });
    }
});

// POST /almox-vertical/conferencia/:nfItemId { situacao: 'conferido'|'divergente', observacao }
router.post('/conferencia/:nfItemId', async (req, res) => {
    const situacao = req.body?.situacao;
    const observacao = String(req.body?.observacao || '').trim();
    if (!['conferido', 'divergente'].includes(situacao)) return res.status(400).json({ erro: 'Situação inválida' });
    // Veio tudo certo? Não -> motivo obrigatório e o item fica TRAVADO até alguém resolver (07/12/2026)
    const motivo = situacao === 'divergente' ? String(req.body?.motivo || '').trim() : null;
    if (situacao === 'divergente' && !MOTIVOS_DIVERGENCIA[motivo]) return res.status(400).json({ erro: 'Escolha o problema: quantidade, modelo diferente ou não veio na nota' });
    if (situacao === 'divergente' && !observacao) return res.status(400).json({ erro: 'Escreva o que está diferente' });
    await garantirAlmoxVertical();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const fotos = await client.query(`SELECT id FROM almox_conferencia_fotos WHERE nf_item_id = $1 ORDER BY id`, [req.params.nfItemId]);
        if (fotos.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: 'Tire pelo menos uma foto da peça antes' });
        }
        const operador = req.usuario?.nome || null;
        const conferencia = {
            situacao,
            motivo,
            observacao: observacao || null,
            operador,
            em: new Date().toISOString(),
            fotos: fotos.rows.map((f) => Number(f.id)),
        };
        const atualizados = await client.query(
            `UPDATE almox_lotes SET status = $2, conferencia = $3
              WHERE nf_item_id = $1 AND status = 'aguardando_conferencia'
              RETURNING id`,
            [req.params.nfItemId, situacao, conferencia]
        );
        if (atualizados.rowCount === 0) {
            await client.query('ROLLBACK');
            const trav = await pool.query(`SELECT 1 FROM almox_lotes WHERE nf_item_id = $1 AND status = 'divergente' LIMIT 1`, [req.params.nfItemId]);
            return res.status(400).json({ erro: trav.rowCount ? 'Item travado por divergência - resolva antes de conferir de novo' : 'Nenhuma caixa desse item está aguardando conferência' });
        }
        for (const l of atualizados.rows) {
            await client.query(
                `INSERT INTO almox_lote_movimentos (lote_id, tipo, observacao, operador) VALUES ($1, $2, $3, $4)`,
                [l.id, situacao === 'conferido' ? 'conferencia' : 'conferencia_divergente', motivo ? `${MOTIVOS_DIVERGENCIA[motivo]}: ${observacao}` : observacao || null, operador]
            );
        }
        await client.query('COMMIT');
        res.json({ ok: true, situacao, lotes: atualizados.rowCount });
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(e);
        res.status(500).json({ erro: 'Falha ao gravar a conferência' });
    } finally {
        client.release();
    }
});


// POST /almox-vertical/conferencia/:nfItemId/resolver { observacao, quantidade?, sku? }
// Destrava o item com divergência (07/12/2026). O colaborador informa o que chegou de verdade
// (o Zen ele mesmo já acertou) e o WMS acerta só o estoque do WMS (as caixas/lotes):
//   quantidade        -> quantidade certa que chegou (total do item)
//   modelo            -> SKU que chegou
//   nao_veio_na_nota  -> SKU e quantidade que chegaram
// Diferença de quantidade vai para a última caixa (a mais nova); se diminuir mais do que ela tem,
// segue para a anterior, e caixa que zera fica 'cancelado'. Depois as caixas voltam para
// "aguardando conferência" para conferir de novo (Veio tudo certo? Sim).
router.post('/conferencia/:nfItemId/resolver', async (req, res) => {
    const observacao = String(req.body?.observacao || '').trim();
    await garantirAlmoxVertical();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lotes = await client.query(
            `SELECT id, codigo, sku, quantidade, quantidade_inicial, conferencia
               FROM almox_lotes WHERE nf_item_id = $1 AND status = 'divergente' ORDER BY id FOR UPDATE`,
            [req.params.nfItemId]
        );
        if (lotes.rowCount === 0) { await client.query('ROLLBACK'); return res.status(400).json({ erro: 'Esse item não está travado' }); }
        const motivo = lotes.rows.map((l) => l.conferencia?.motivo).find(Boolean) || null;
        const precisaSku = motivo === 'modelo' || motivo === 'nao_veio_na_nota';
        const precisaQtd = motivo === 'quantidade' || motivo === 'nao_veio_na_nota';
        const skuNovo = String(req.body?.sku || '').trim();
        const qtdNova = Number(String(req.body?.quantidade ?? '').replace(',', '.'));
        if (precisaSku && !skuNovo) { await client.query('ROLLBACK'); return res.status(400).json({ erro: 'Informe o SKU que chegou' }); }
        if (precisaQtd && !(qtdNova > 0)) { await client.query('ROLLBACK'); return res.status(400).json({ erro: 'Informe a quantidade que chegou' }); }
        if (!motivo && !observacao) { await client.query('ROLLBACK'); return res.status(400).json({ erro: 'Escreva como foi resolvido' }); }

        const operador = req.usuario?.nome || null;
        const detalhes = [];
        // SKU que chegou (modelo diferente / não veio na nota)
        if (precisaSku) {
            const p = await client.query(`SELECT id, sku, descricao, ativo FROM produtos WHERE upper(trim(sku)) = upper($1) LIMIT 1`, [skuNovo]);
            if (p.rowCount === 0 || p.rows[0].ativo === false) {
                await client.query('ROLLBACK');
                return res.status(400).json({ erro: `SKU ${skuNovo} não está cadastrado (ou está excluído) no WMS - cadastre antes de resolver` });
            }
            const pr = p.rows[0];
            await client.query(`UPDATE almox_lotes SET sku = $2, descricao = $3, produto_id = $4 WHERE id = ANY($1)`,
                [lotes.rows.map((l) => l.id), pr.sku, pr.descricao, pr.id]);
            detalhes.push(`SKU ${lotes.rows[0].sku} -> ${pr.sku}`);
        }
        // Quantidade certa (total do item)
        let diferenca = 0;
        if (precisaQtd) {
            const total = lotes.rows.reduce((a, l) => a + Number(l.quantidade), 0);
            diferenca = qtdNova - total;
            if (diferenca !== 0) {
                const ordem = [...lotes.rows].reverse(); // última caixa primeiro
                if (diferenca > 0) {
                    const l = ordem[0];
                    await client.query(`UPDATE almox_lotes SET quantidade = quantidade + $2, quantidade_inicial = quantidade_inicial + $2 WHERE id = $1`, [l.id, diferenca]);
                } else {
                    let falta = -diferenca;
                    for (const l of ordem) {
                        if (falta <= 0) break;
                        const tira = Math.min(falta, Number(l.quantidade));
                        const fica = Number(l.quantidade) - tira;
                        await client.query(
                            `UPDATE almox_lotes SET quantidade = $2::numeric, quantidade_inicial = $2::numeric, status = CASE WHEN $2::numeric = 0 THEN 'cancelado' ELSE status END WHERE id = $1`,
                            [l.id, fica]);
                        falta -= tira;
                    }
                }
                // o recebido do item da NF acompanha (sem passar de zero)
                await client.query(
                    `UPDATE nf_importacao_itens SET quantidade_recebida = GREATEST(0, quantidade_recebida + $2), atualizado_em = now() WHERE id = $1`,
                    [req.params.nfItemId, diferenca]);
            }
            detalhes.push(`quantidade ${total} -> ${qtdNova}`);
        }
        const texto = [MOTIVOS_DIVERGENCIA[motivo] || 'Divergência', detalhes.join(', '), observacao].filter(Boolean).join(' · ');
        const r = await client.query(
            `UPDATE almox_lotes
                SET status = CASE WHEN status = 'cancelado' THEN status ELSE 'aguardando_conferencia' END,
                    conferencia = COALESCE(conferencia, '{}'::jsonb) || jsonb_build_object('resolucao', jsonb_build_object(
                        'observacao', $2::text, 'operador', $3::text, 'em', now(), 'sku', $4::text, 'quantidade', $5::numeric))
              WHERE id = ANY($1)
              RETURNING id, codigo, status, quantidade, sku`,
            [lotes.rows.map((l) => l.id), texto, operador, precisaSku ? skuNovo : null, precisaQtd ? qtdNova : null]
        );
        await client.query(
            `INSERT INTO almox_lote_movimentos (lote_id, tipo, quantidade, observacao, operador)
             SELECT unnest($1::int[]), 'divergencia_resolvida', $2, $3, $4`,
            [r.rows.map((x) => x.id), diferenca || null, texto, operador]
        );
        await client.query('COMMIT');
        res.json({
            ok: true,
            resumo: detalhes.join(', ') || null,
            lotes: r.rows.filter((x) => x.status !== 'cancelado').map((x) => ({ codigo: x.codigo, quantidade: Number(x.quantidade), sku: x.sku })),
            cancelados: r.rows.filter((x) => x.status === 'cancelado').map((x) => x.codigo),
        });
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(e);
        res.status(500).json({ erro: 'Falha ao resolver a divergência' });
    } finally {
        client.release();
    }
});

// =====================================================================
// Etapa 4 (27/11/2026): GUARDAR NO VERTICAL, no coletor.
// Bipa o lote (precisa estar conferido) -> o sistema sugere a posição:
//   1) posição que já tem o mesmo SKU
//   2) pallet misto com espaço (só quando houver limite configurado)
//   3) posição vazia (andar mais baixo primeiro)
// Bipa a posição para confirmar. Posição diferente da sugerida é aceita
// (com aviso), exceto bloqueada ou acima do limite. Lote já guardado pode
// ser mudado de posição do mesmo jeito (movimento 'mover').
// Limite de caixas por posição: ALMOX_MAX_CAIXAS_POSICAO (0/vazio = sem
// limite - decisão do Dhiefferton: "vai ter limite, mas não agora").
// Sem limite, o pallet misto não tem como medir espaço: depois do mesmo SKU
// a sugestão vai para posição vazia, e só cai no misto quando acabar vaga.
// =====================================================================
const limiteCaixas = () => Math.max(0, parseInt(process.env.ALMOX_MAX_CAIXAS_POSICAO || '0', 10) || 0);

function normalizarCodigoLote(valor) {
    let c = String(valor || '').trim().toUpperCase();
    if (/^\d+$/.test(c)) c = `L${c.padStart(6, '0')}`;
    return c;
}

async function sugerirPosicoes(sku, ignorarEnderecoId, db = pool) {
    const limite = limiteCaixas();
    const { rows } = await db.query(
        `SELECT e.id, e.codigo, e.rua, e.predio, e.andar,
                count(l.id)::int AS caixas,
                count(DISTINCT l.sku)::int AS skus,
                bool_or(l.sku = $1) AS tem_sku
           FROM almox_enderecos e
           LEFT JOIN almox_lotes l ON l.endereco_id = e.id AND l.quantidade > 0
          WHERE NOT e.bloqueado AND e.id IS DISTINCT FROM $2
          GROUP BY e.id
          ORDER BY e.rua, e.predio, e.andar`,
        [sku, ignorarEnderecoId || null]
    );
    const cabe = (p) => !limite || p.caixas < limite;
    const mesmoSku = rows.filter((p) => p.tem_sku && cabe(p)).sort((a, b) => a.caixas - b.caixas)
        .map((p) => ({ ...p, motivo: 'Já tem esse SKU' }));
    const vazias = rows.filter((p) => p.caixas === 0)
        .sort((a, b) => a.andar - b.andar || a.rua.localeCompare(b.rua) || a.predio.localeCompare(b.predio))
        .map((p) => ({ ...p, motivo: 'Posição vazia' }));
    const mistos = rows.filter((p) => p.caixas > 0 && !p.tem_sku && cabe(p))
        .sort((a, b) => (limite ? b.caixas - a.caixas : a.caixas - b.caixas))
        .map((p) => ({ ...p, motivo: 'Pallet misto com espaço' }));
    const ordem = limite ? [...mesmoSku, ...mistos, ...vazias] : [...mesmoSku, ...vazias, ...mistos];
    return ordem.slice(0, 3).map((p) => ({ codigo: p.codigo, motivo: p.motivo, caixas: p.caixas, skus: p.skus }));
}

// GET /almox-vertical/guardar/pendentes - lotes conferidos esperando ir para o vertical
router.get('/guardar/pendentes', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const { rows } = await pool.query(
            `SELECT sku, min(descricao) AS descricao, count(*)::int AS caixas, sum(quantidade) AS total,
                    array_agg(codigo ORDER BY data_entrada, id) AS lotes
               FROM almox_lotes
              WHERE status = 'conferido' AND endereco_id IS NULL AND quantidade > 0
              GROUP BY sku ORDER BY min(data_entrada), sku`
        );
        res.json({ itens: rows.map((r) => ({ ...r, total: Number(r.total) })), limite: limiteCaixas() || null });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao listar' });
    }
});

// GET /almox-vertical/guardar/:lote - valida o lote bipado e sugere a posição
router.get('/guardar/:lote', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const codigo = normalizarCodigoLote(req.params.lote);
        const { rows } = await pool.query(
            `SELECT l.id, l.codigo, l.sku, l.descricao, l.quantidade, l.status, l.endereco_id,
                    to_char(l.data_entrada, 'YYYY-MM-DD') AS data_entrada, e.codigo AS endereco
               FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
              WHERE upper(l.codigo) = $1`,
            [codigo]
        );
        if (rows.length === 0) return res.status(404).json({ erro: `Lote ${codigo} não encontrado` });
        const l = rows[0];
        if (Number(l.quantidade) <= 0) return res.status(400).json({ erro: `Lote ${l.codigo} está zerado` });
        if (l.status === 'aguardando_conferencia') return res.status(400).json({ erro: `Lote ${l.codigo} ainda não foi conferido - confira antes de guardar` });
        if (l.status === 'divergente') return res.status(400).json({ erro: `Lote ${l.codigo} foi marcado como peça diferente - não pode ir para o vertical` });
        const sugestoes = await sugerirPosicoes(l.sku, l.endereco_id);
        // Caixa bin do SKU (para a opção de guardar direto na caixa bin)
        let bin = null;
        try {
            await garantirEtiquetaMestre();
            const b = await pool.query(
                `SELECT COALESCE(em.quantidade, 0) AS saldo, em.codigo AS etiqueta, to_jsonb(p) ->> 'endereco_picking' AS endereco
                   FROM produtos p LEFT JOIN etiquetas_mestre em ON em.produto_id = p.id WHERE p.sku = $1`, [l.sku]);
            if (b.rowCount) bin = { etiqueta: b.rows[0].etiqueta || codigoMestre(l.sku), endereco: b.rows[0].endereco || null, saldo: Number(b.rows[0].saldo) };
        } catch (_) { bin = null; }
        // Onde esse SKU já está no vertical (só informa - o colaborador escolhe a posição, 07/12/2026)
        const jaNoVertical = (await pool.query(
            `SELECT e.codigo, count(*)::int AS caixas, sum(l2.quantidade) AS quantidade
               FROM almox_lotes l2 JOIN almox_enderecos e ON e.id = l2.endereco_id
              WHERE l2.sku = $1 AND l2.status = 'guardado' AND l2.quantidade > 0 AND l2.id <> $2
              GROUP BY e.codigo ORDER BY e.codigo`,
            [l.sku, l.id]
        )).rows.map((r) => ({ codigo: r.codigo, caixas: r.caixas, quantidade: Number(r.quantidade) }));
        res.json({
            lote: { codigo: l.codigo, sku: l.sku, descricao: l.descricao, quantidade: Number(l.quantidade), dataEntrada: l.data_entrada, endereco: l.endereco },
            sugestoes,
            bin,
            jaNoVertical,
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao buscar o lote' });
    }
});

// POST /almox-vertical/guardar { lote, endereco }
router.post('/guardar', async (req, res) => {
    const codigo = normalizarCodigoLote(req.body?.lote);
    const codEndereco = String(req.body?.endereco || '').trim().toUpperCase();
    if (!codigo || !codEndereco) return res.status(400).json({ erro: 'Informe o lote e a posição' });
    await garantirAlmoxVertical();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const lote = await client.query(
            `SELECT l.id, l.codigo, l.sku, l.quantidade, l.status, l.endereco_id, l.nf_item_id, e.codigo AS endereco_atual
               FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
              WHERE upper(l.codigo) = $1 FOR UPDATE OF l`,
            [codigo]
        );
        if (lote.rowCount === 0) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Lote ${codigo} não encontrado` }); }
        const l = lote.rows[0];
        if (!['conferido', 'guardado'].includes(l.status) || Number(l.quantidade) <= 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: `Lote ${l.codigo} não pode ser guardado (situação: ${l.status})` });
        }
        const end = await client.query(`SELECT id, codigo, bloqueado, bloqueio_motivo FROM almox_enderecos WHERE upper(codigo) = $1 FOR UPDATE`, [codEndereco]);
        if (end.rowCount === 0) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Posição ${codEndereco} não existe no almoxarifado (R8/R9)` }); }
        const e = end.rows[0];
        if (e.bloqueado) { await client.query('ROLLBACK'); return res.status(400).json({ erro: `Posição ${e.codigo} bloqueada${e.bloqueio_motivo ? `: ${e.bloqueio_motivo}` : ''}` }); }
        if (l.endereco_id === e.id) { await client.query('ROLLBACK'); return res.status(400).json({ erro: `Lote ${l.codigo} já está em ${e.codigo}` }); }
        const limite = limiteCaixas();
        if (limite) {
            const n = await client.query(`SELECT count(*)::int AS n FROM almox_lotes WHERE endereco_id = $1 AND quantidade > 0`, [e.id]);
            if (n.rows[0].n >= limite) { await client.query('ROLLBACK'); return res.status(400).json({ erro: `Posição ${e.codigo} cheia (${limite} caixas)` }); }
        }
        const sugeridas = (await sugerirPosicoes(l.sku, l.endereco_id, client)).map((s) => s.codigo);
        const operador = req.usuario?.nome || null;
        await client.query(
            `UPDATE almox_lotes SET endereco_id = $2, status = 'guardado', guardado_em = now(), guardado_por = $3 WHERE id = $1`,
            [l.id, e.id, operador]
        );
        await client.query(
            `INSERT INTO almox_lote_movimentos (lote_id, tipo, quantidade, endereco_id, observacao, operador)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [l.id, l.endereco_id ? 'mover' : 'guardar', l.quantidade, e.id, l.endereco_atual ? `de ${l.endereco_atual}` : null, operador]
        );
        // primeira vez no vertical (veio da conferência): no Zen vai do RECEBIMENTO para PEC
        if (!l.endereco_id && l.status === 'conferido') {
            await registrarMovimentoZen(client, { loteId: l.id, nfItemId: l.nf_item_id, sku: l.sku, destino: 'vertical', quantidade: Number(l.quantidade), operador });
        }
        await client.query('COMMIT');
        const zen = !l.endereco_id ? await fecharItemNoZen(l.nf_item_id, req) : null;
        res.json({
            zen,
            ok: true,
            lote: l.codigo,
            endereco: e.codigo,
            movidoDe: l.endereco_atual || null,
            foraDaSugestao: sugeridas.length > 0 && !sugeridas.includes(e.codigo),
        });
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(err);
        res.status(500).json({ erro: 'Falha ao guardar o lote' });
    } finally {
        client.release();
    }
});

// POST /almox-vertical/guardar-bin { lote, quantidade }
// Guardar direto na caixa bin (07/12/2026, pedido do Dhiefferton): na tela "Guardar
// no vertical", o lote conferido pode ir inteiro ou em parte para a caixa bin
// (etiqueta mestre M<sku>); o que sobrar continua no lote e vai para o vertical.
// Lote zerado vira 'esgotado'. O Zen não é tocado (igual à reposição).
router.post('/guardar-bin', async (req, res) => {
    const codigo = normalizarCodigoLote(req.body?.lote);
    const quantidade = Number(req.body?.quantidade);
    if (!codigo) return res.status(400).json({ erro: 'Bipe a etiqueta do lote' });
    if (!Number.isFinite(quantidade) || quantidade <= 0) return res.status(400).json({ erro: 'Informe a quantidade para a caixa bin' });
    await garantirAlmoxVertical();
    await garantirEtiquetaMestre();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query(
            `SELECT l.id, l.codigo, l.sku, l.quantidade, l.status, l.produto_id, l.endereco_id, l.nf_item_id, e.codigo AS endereco
               FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
              WHERE upper(l.codigo) = $1 FOR UPDATE OF l`, [codigo]);
        if (r.rowCount === 0) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Lote ${codigo} não encontrado` }); }
        const l = r.rows[0];
        if (!['conferido', 'guardado'].includes(l.status)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: l.status === 'aguardando_conferencia' ? `Lote ${l.codigo} ainda não foi conferido` : `Lote ${l.codigo} não pode ir para a caixa bin (situação: ${l.status})` });
        }
        if (quantidade > Number(l.quantidade)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: `O lote ${l.codigo} só tem ${Number(l.quantidade)}` });
        }
        let produtoId = l.produto_id;
        if (!produtoId) produtoId = (await client.query(`SELECT id FROM produtos WHERE sku = $1`, [l.sku])).rows[0]?.id;
        if (!produtoId) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Produto ${l.sku} não cadastrado no WMS` }); }
        const operador = req.usuario?.nome || null;
        const saldoLote = Number(l.quantidade) - quantidade;
        await client.query(
            `UPDATE almox_lotes SET quantidade = $2::numeric, status = CASE WHEN $2::numeric = 0 THEN 'esgotado' ELSE status END WHERE id = $1`,
            [l.id, saldoLote]);
        await client.query(
            `INSERT INTO almox_lote_movimentos (lote_id, tipo, quantidade, observacao, operador)
             VALUES ($1, 'guardar_bin', $2, $3, $4)`,
            [l.id, -quantidade, `direto para ${codigoMestre(l.sku)}${l.endereco ? ` (de ${l.endereco})` : ''}`, operador]);
        const mov = await movimentarEtiquetaMestre(client, {
            produtoId, sku: l.sku, delta: quantidade, tipo: 'guardar_bin_almox',
            observacao: `Lote ${l.codigo} guardado direto na caixa bin`, operador, origemTipo: 'almox_lote',
        });
        // veio da conferência (ainda no RECEBIMENTO do Zen): essa parte vai para o endereço do produto (PE...)
        if (!l.endereco_id && l.status === 'conferido') {
            await registrarMovimentoZen(client, { loteId: l.id, nfItemId: l.nf_item_id, sku: l.sku, destino: 'bin', quantidade, operador });
        }
        await client.query('COMMIT');
        const sugestoes = saldoLote > 0 && !l.endereco_id ? await sugerirPosicoes(l.sku, null) : [];
        const zen = !l.endereco_id && saldoLote === 0 ? await fecharItemNoZen(l.nf_item_id, req) : null;
        res.json({ zen, ok: true, lote: l.codigo, saldoLote, esgotado: saldoLote === 0, etiqueta: mov.codigo, saldoBin: mov.saldo, endereco: l.endereco || null, sugestoes });
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(e);
        res.status(e.status || 500).json({ erro: e.status ? e.message : 'Falha ao guardar na caixa bin' });
    } finally {
        client.release();
    }
});

// =====================================================================
// Etapa 5 (27/11/2026): REPOSIÇÃO PARA A CAIXA BIN, no coletor.
// Bipa a caixa bin (M<sku>), o SKU ou um lote -> o sistema indica o lote
// mais antigo guardado no vertical (FIFO por data de entrada) e onde ele
// está. Bipa a etiqueta do lote + quantidade -> sai do lote e soma na
// etiqueta mestre da caixa bin (M<sku>). Lote mais novo que o indicado é
// aceito, com aviso. Lote zerado sai do mapa (status 'esgotado').
// O Zen não é tocado (o saldo lá continua nos endereços PE).
// =====================================================================
async function lotesNoVertical(sku, db = pool) {
    const { rows } = await db.query(
        `SELECT l.id, l.codigo, l.quantidade, to_char(l.data_entrada, 'YYYY-MM-DD') AS data_entrada, e.codigo AS endereco
           FROM almox_lotes l JOIN almox_enderecos e ON e.id = l.endereco_id
          WHERE l.sku = $1 AND l.status = 'guardado' AND l.quantidade > 0
          ORDER BY l.data_entrada, l.id`,
        [sku]
    );
    return rows.map((r) => ({ id: r.id, codigo: r.codigo, quantidade: Number(r.quantidade), dataEntrada: r.data_entrada, endereco: r.endereco }));
}

// GET /almox-vertical/reposicao/:codigo  (M<sku>, SKU ou L000123)
router.get('/reposicao/:codigo', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        await garantirEtiquetaMestre();
        const bruto = String(req.params.codigo || '').trim();
        const cod = bruto.toUpperCase();
        let sku = null;
        let loteBipado = null;
        if (/^L\d+$/.test(cod)) {
            const l = await pool.query(`SELECT codigo, sku, status, quantidade FROM almox_lotes WHERE upper(codigo) = $1`, [normalizarCodigoLote(cod)]);
            if (l.rowCount === 0) return res.status(404).json({ erro: `Lote ${cod} não encontrado` });
            sku = l.rows[0].sku;
            loteBipado = l.rows[0].codigo;
        } else {
            const m = await pool.query(
                `SELECT p.sku FROM etiquetas_mestre em JOIN produtos p ON p.id = em.produto_id WHERE upper(em.codigo) = $1`, [cod]);
            sku = m.rows[0]?.sku || bruto;
        }
        const prod = await pool.query(
            `SELECT p.id, p.sku, p.descricao, COALESCE(em.quantidade, 0) AS saldo_bin, em.codigo AS etiqueta,
                    to_jsonb(p) ->> 'endereco_picking' AS endereco_picking
               FROM produtos p LEFT JOIN etiquetas_mestre em ON em.produto_id = p.id
              WHERE p.sku = $1`, [sku]);
        if (prod.rowCount === 0) return res.status(404).json({ erro: `Produto ${sku} não cadastrado no WMS` });
        const p = prod.rows[0];
        res.json({
            sku: p.sku,
            descricao: p.descricao,
            etiqueta: p.etiqueta || codigoMestre(p.sku),
            enderecoBin: p.endereco_picking || null,
            saldoBin: Number(p.saldo_bin),
            lotes: await lotesNoVertical(p.sku),
            loteBipado,
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao consultar a reposição' });
    }
});

// POST /almox-vertical/reposicao { lote, quantidade }
router.post('/reposicao', async (req, res) => {
    const codigo = normalizarCodigoLote(req.body?.lote);
    const quantidade = Number(req.body?.quantidade);
    if (!codigo) return res.status(400).json({ erro: 'Bipe a etiqueta do lote' });
    if (!Number.isFinite(quantidade) || quantidade <= 0) return res.status(400).json({ erro: 'Informe a quantidade' });
    await garantirAlmoxVertical();
    await garantirEtiquetaMestre();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = await client.query(
            `SELECT l.id, l.codigo, l.sku, l.quantidade, l.status, l.produto_id, l.data_entrada, e.codigo AS endereco
               FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
              WHERE upper(l.codigo) = $1 FOR UPDATE OF l`, [codigo]);
        if (r.rowCount === 0) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Lote ${codigo} não encontrado` }); }
        const l = r.rows[0];
        if (l.status !== 'guardado') {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: `Lote ${l.codigo} não está guardado no vertical (situação: ${l.status})` });
        }
        if (quantidade > Number(l.quantidade)) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: `O lote ${l.codigo} só tem ${Number(l.quantidade)}` });
        }
        let produtoId = l.produto_id;
        if (!produtoId) produtoId = (await client.query(`SELECT id FROM produtos WHERE sku = $1`, [l.sku])).rows[0]?.id;
        if (!produtoId) { await client.query('ROLLBACK'); return res.status(404).json({ erro: `Produto ${l.sku} não cadastrado no WMS` }); }

        const fifo = await lotesNoVertical(l.sku, client);
        const maisAntigo = fifo[0] && fifo[0].codigo !== l.codigo ? fifo[0] : null;
        const operador = req.usuario?.nome || null;
        const saldoLote = Number(l.quantidade) - quantidade;
        await client.query(
            `UPDATE almox_lotes SET quantidade = $2::numeric, status = CASE WHEN $2::numeric = 0 THEN 'esgotado' ELSE status END WHERE id = $1`,
            [l.id, saldoLote]);
        await client.query(
            `INSERT INTO almox_lote_movimentos (lote_id, tipo, quantidade, observacao, operador)
             VALUES ($1, 'reposicao_bin', $2, $3, $4)`,
            [l.id, -quantidade, `para ${codigoMestre(l.sku)}${l.endereco ? ` (de ${l.endereco})` : ''}`, operador]);
        const mov = await movimentarEtiquetaMestre(client, {
            produtoId, sku: l.sku, delta: quantidade, tipo: 'reposicao_vertical',
            observacao: `Lote ${l.codigo}${l.endereco ? ` (${l.endereco})` : ''}`, operador, origemTipo: 'almox_lote',
        });
        // 09/12/2026: no Zen a quantidade sai do PEC e vai para o endereço do produto (PE...)
        await registrarMovimentoZen(client, { loteId: l.id, nfItemId: null, sku: l.sku, destino: 'bin', quantidade, operador, origem: 'PEC' });
        await client.query('COMMIT');
        const zen = await processarMovimentosZen({ sku: l.sku, limiteGrupos: 4, orcamentoMs: 8000, req });
        res.json({
            zen: zen.desligado ? null : { feitos: zen.feitos, erros: zen.erros.map((e) => e.erro).filter(Boolean) },
            ok: true,
            lote: l.codigo,
            saldoLote,
            esgotado: saldoLote === 0,
            etiqueta: mov.codigo,
            saldoBin: mov.saldo,
            foraFifo: maisAntigo ? { codigo: maisAntigo.codigo, endereco: maisAntigo.endereco, dataEntrada: maisAntigo.dataEntrada } : null,
        });
    } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(e);
        res.status(e.status || 500).json({ erro: e.status ? e.message : 'Falha ao repor a caixa bin' });
    } finally {
        client.release();
    }
});

// =====================================================================
// CONFERÊNCIAS DO ALMOXARIFADO (painel, 07/12/2026) - só leitura.
// Lista as conferências feitas no Recebimento por NF do WMS e, junto, as feitas
// na antiga tela Recebimento/Importação do Boxer Operações (buscadas lá).
// =====================================================================
function situacaoWms(statuses, temResolucao) {
    if (statuses.includes('divergente')) return 'travado';
    if (statuses.includes('aguardando_conferencia')) return 'aguardando';
    return temResolucao ? 'resolvido' : 'conferido';
}

async function historicoOperacoes(de, ate) {
    const base = String(process.env.BOXER_OPERACOES_API_URL || '').replace(/\/+$/, '');
    const chave = process.env.BOXER_OPERACOES_API_KEY;
    if (!base || !chave) return { itens: [], extras: [], erro: 'Operações não configurado' };
    try {
        const r = await fetch(`${base}/api/integracoes/wms/rec-imp?de=${encodeURIComponent(de)}&ate=${encodeURIComponent(ate)}`, {
            headers: { Authorization: `Bearer ${chave}` }, signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) return { itens: [], extras: [], erro: `Operações respondeu ${r.status}` };
        return await r.json();
    } catch (e) {
        return { itens: [], extras: [], erro: e.message };
    }
}

// GET /almox-vertical/conferencias?de=AAAA-MM-DD&ate=AAAA-MM-DD
router.get('/conferencias', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const hoje = new Date().toISOString().slice(0, 10);
        const de = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : '2026-09-01';
        const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : hoje;
        const [wms, ops] = await Promise.all([
            pool.query(
                `SELECT l.nf_item_id, min(l.sku) AS sku, min(l.descricao) AS descricao, min(l.nf_numero) AS nf_numero,
                        min(n.fornecedor) AS fornecedor,
                        count(*) FILTER (WHERE l.status <> 'cancelado')::int AS caixas,
                        sum(l.quantidade_inicial) FILTER (WHERE l.status <> 'cancelado') AS quantidade,
                        array_agg(DISTINCT l.status) AS statuses,
                        (array_agg(l.conferencia ORDER BY (l.conferencia ->> 'em') DESC NULLS LAST))[1] AS conferencia,
                        bool_or(l.conferencia ? 'resolucao') AS tem_resolucao,
                        max(l.criado_em) AS recebido_em,
                        (SELECT count(*)::int FROM almox_conferencia_fotos f WHERE f.nf_item_id = l.nf_item_id) AS fotos
                   FROM almox_lotes l LEFT JOIN notas_importacao n ON n.id = l.nota_importacao_id
                  WHERE l.nf_item_id IS NOT NULL
                  GROUP BY l.nf_item_id
                 HAVING max(l.criado_em) >= $1::date AND max(l.criado_em) < ($2::date + 1)
                  ORDER BY max(l.criado_em) DESC`,
                [de, ate]
            ),
            historicoOperacoes(de, ate),
        ]);
        const linhas = wms.rows.map((r) => {
            const c = r.conferencia || {};
            return {
                origem: 'WMS',
                id: r.nf_item_id,
                nf: r.nf_numero,
                fornecedor: r.fornecedor,
                sku: r.sku,
                descricao: r.descricao,
                quantidade: Number(r.quantidade || 0),
                caixas: r.caixas,
                situacao: situacaoWms(r.statuses || [], r.tem_resolucao),
                motivo: c.motivo ? MOTIVOS_DIVERGENCIA[c.motivo] || c.motivo : null,
                observacao: c.observacao || null,
                resolucao: c.resolucao?.observacao || null,
                operador: c.operador || null,
                data: c.em || r.recebido_em,
                fotos: r.fotos,
            };
        });
        for (const i of ops.itens || []) {
            linhas.push({
                origem: 'Operações',
                id: String(i.item_erp_id),
                nf: i.numero || null,
                fornecedor: i.fornecedor,
                sku: i.sku,
                descricao: i.descricao,
                quantidade: Number(i.quantidade || 0),
                caixas: null,
                situacao: i.situacao === 'divergente' ? 'divergente' : i.situacao === 'conferido' ? 'conferido' : 'aguardando',
                motivo: i.situacao === 'divergente' ? 'Divergente' : null,
                observacao: i.observacao || null,
                resolucao: null,
                operador: i.usuario || null,
                data: i.atualizado_em || i.primeira_foto || i.data_nota,
                fotos: (i.fotos || []).length,
                fotosIds: i.fotos || [],
            });
        }
        for (const e of ops.extras || []) {
            linhas.push({
                origem: 'Operações', id: `extra-${e.id}`, nf: e.numero || null, fornecedor: e.fornecedor, sku: e.sku, descricao: e.descricao,
                quantidade: Number(e.quantidade || 0), caixas: null, situacao: 'divergente', motivo: 'Peça a mais (não veio na nota)',
                observacao: e.observacao || null, resolucao: null, operador: e.usuario || null, data: e.created_at, fotos: 0, fotosIds: [],
            });
        }
        linhas.sort((a, b) => String(b.data || '').localeCompare(String(a.data || '')));
        res.json({ linhas, avisoOperacoes: ops.erro || null });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao listar as conferências' });
    }
});

// GET /almox-vertical/conferencias/wms/:nfItemId - detalhe: caixas, fotos e histórico
router.get('/conferencias/wms/:nfItemId', async (req, res) => {
    try {
        await garantirAlmoxVertical();
        const id = req.params.nfItemId;
        const [lotes, fotos, movs] = await Promise.all([
            pool.query(
                `SELECT l.id, l.codigo, l.sku, l.quantidade_inicial, l.quantidade, l.status, l.conferencia, e.codigo AS endereco
                   FROM almox_lotes l LEFT JOIN almox_enderecos e ON e.id = l.endereco_id
                  WHERE l.nf_item_id = $1 ORDER BY l.id`, [id]),
            pool.query(`SELECT id, operador, criado_em FROM almox_conferencia_fotos WHERE nf_item_id = $1 ORDER BY id`, [id]).catch(() =>
                pool.query(`SELECT id FROM almox_conferencia_fotos WHERE nf_item_id = $1 ORDER BY id`, [id])),
            pool.query(
                `SELECT m.tipo, m.quantidade, m.observacao, m.operador, m.criado_em, l.codigo
                   FROM almox_lote_movimentos m JOIN almox_lotes l ON l.id = m.lote_id
                  WHERE l.nf_item_id = $1 ORDER BY m.criado_em, m.id`, [id]),
        ]);
        if (lotes.rowCount === 0) return res.status(404).json({ erro: 'Item não encontrado' });
        res.json({
            lotes: lotes.rows.map((l) => ({ codigo: l.codigo, sku: l.sku, quantidade: Number(l.quantidade_inicial), saldo: Number(l.quantidade), status: l.status, endereco: l.endereco })),
            fotos: fotos.rows.map((f) => Number(f.id)),
            conferencias: lotes.rows.map((l) => l.conferencia).filter(Boolean)
                .filter((c, i, a) => a.findIndex((x) => JSON.stringify(x) === JSON.stringify(c)) === i)
                .map((c) => ({ ...c, motivo: c.motivo ? MOTIVOS_DIVERGENCIA[c.motivo] || c.motivo : null })),
            historico: movs.rows.map((m) => ({ tipo: m.tipo, quantidade: m.quantidade == null ? null : Number(m.quantidade), observacao: m.observacao, operador: m.operador, em: m.criado_em, lote: m.codigo })),
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ erro: 'Falha ao abrir a conferência' });
    }
});

// GET /almox-vertical/conferencias/operacoes-fotos/:id?tam=mini - foto da antiga tela do Operações
router.get('/conferencias/operacoes-fotos/:id', async (req, res) => {
    const base = String(process.env.BOXER_OPERACOES_API_URL || '').replace(/\/+$/, '');
    const chave = process.env.BOXER_OPERACOES_API_KEY;
    if (!base || !chave) return res.status(404).json({ erro: 'Operações não configurado' });
    try {
        const tam = req.query.tam === 'mini' ? '?tam=mini' : '';
        const r = await fetch(`${base}/api/integracoes/wms/rec-imp/fotos/${Number(req.params.id) || 0}${tam}`, {
            headers: { Authorization: `Bearer ${chave}` }, signal: AbortSignal.timeout(20000),
        });
        const tipo = String(r.headers.get('content-type') || '');
        if (!r.ok || !tipo.startsWith('image/')) return res.status(404).json({ erro: 'Foto não encontrada' });
        res.set('Content-Type', tipo.split(';')[0]);
        res.set('Cache-Control', 'private, max-age=86400');
        res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
        res.status(404).json({ erro: 'Foto não encontrada' });
    }
});

module.exports = router;
