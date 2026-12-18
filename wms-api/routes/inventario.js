// ============================================================
// Rotas de inventário
//
// Regra que implementamos:
//   1. Contagem cega (o operador não vê o saldo esperado)
//   2. Se a 1ª contagem bate com o saldo esperado -> fecha
//   3. Se diverge -> dispara automaticamente uma 2ª contagem cega
//   4. Se a 2ª bate com a 1ª -> ajusta o estoque sozinho
//   5. Se a 2ª também diverge -> escala pra aprovação de supervisor
// ============================================================
const express = require('express');
const pool = require('../db');
const { registrarMovimento } = require('../ledger');

const router = express.Router();

// ------------------------------------------------------------
// GERAÇÃO DE TAREFAS DE CONTAGEM
// ------------------------------------------------------------

// Lógica em si, separada da rota, pra poder ser chamada tanto pelo
// botão manual (rota abaixo) quanto pelo agendamento automático
// (primeira semana do mês - ver agenda-inventario.js).
//
// area_atual = 'vertical' (11/09/2026, Estoque Pulmão): essa contagem
// é toda baseada em endereço físico (contagens_inventario.endereco_id
// e o UPDATE por endereco_id lá embaixo, em aplicarAjuste) - pallet no
// Pulmão não tem endereço (área aberta no chão), então nunca entra
// aqui. Fica de fora do inventário cíclico/geral por enquanto.
async function gerarContagemCiclica(quantidade) {
    const { rows } = await pool.query(
        `
        SELECT pv.id AS pallet_id, pv.produto_id, pv.endereco_id, pv.quantidade AS saldo_esperado
        FROM pallets_vertical pv
        WHERE pv.quantidade > 0
          AND pv.area_atual = 'vertical'
          AND NOT EXISTS (
              SELECT 1 FROM contagens_inventario ci
              WHERE ci.endereco_id = pv.endereco_id
                AND ci.status IN ('pendente', 'aguardando_segunda')
          )
        ORDER BY (
            SELECT MAX(concluido_em) FROM contagens_inventario ci2
            WHERE ci2.endereco_id = pv.endereco_id
        ) ASC NULLS FIRST
        LIMIT $1
        `,
        [quantidade]
    );

    const criadas = [];
    for (const item of rows) {
        const inserida = await pool.query(
            `INSERT INTO contagens_inventario
                (tipo, produto_id, endereco_id, saldo_esperado, numero_contagem, status)
             VALUES ('ciclico', $1, $2, $3, 1, 'pendente')
             RETURNING id`,
            [item.produto_id, item.endereco_id, item.saldo_esperado]
        );
        criadas.push(inserida.rows[0].id);
    }

    return criadas;
}

// POST /inventario/gerar-ciclico
// Body: { quantidade } - quantas posições entram nesta rodada.
// Escolhe as posições ocupadas que não são contadas há mais tempo.
router.post('/gerar-ciclico', async (req, res) => {
    const quantidade = Number(req.body.quantidade) || 10;
    try {
        const criadas = await gerarContagemCiclica(quantidade);
        res.json({ criadas: criadas.length, ids: criadas });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gerar contagem cíclica' });
    }
});

// Tipo 'sku' (inventário por produto) - a tabela original só aceitava ciclico/geral.
// Ajusta a regra uma vez por processo (só amplia; não mexe em nenhuma linha).
let tipoSkuOk = null;
function garantirTipoSku() {
    if (!tipoSkuOk) {
        tipoSkuOk = pool.query(`
            ALTER TABLE contagens_inventario DROP CONSTRAINT IF EXISTS contagens_inventario_tipo_check;
            ALTER TABLE contagens_inventario ADD CONSTRAINT contagens_inventario_tipo_check CHECK (tipo IN ('ciclico', 'geral', 'sku', 'aleatorio'));
            -- 03/12/2026: contagem também do picking (andar 1 / unidades_picking), não só do vertical
            ALTER TABLE contagens_inventario ADD COLUMN IF NOT EXISTS local TEXT NOT NULL DEFAULT 'vertical';
        `).catch((erro) => { tipoSkuOk = null; throw erro; });
    }
    return tipoSkuOk;
}

// POST /inventario/gerar-sku
// Body: { skus: "99085, 7005004" } ou ["99085", ...]
// Cria contagem para TODAS as posições do vertical que guardam esses produtos
// (posição que já tem contagem em aberto fica de fora).
router.post('/gerar-sku', async (req, res) => {
    const lista = (Array.isArray(req.body.skus) ? req.body.skus : String(req.body.skus || '').split(/[\s,;]+/))
        .map((x) => String(x).trim().toUpperCase()).filter(Boolean);
    const skus = [...new Set(lista)].slice(0, 200);
    if (!skus.length) return res.status(400).json({ erro: 'Informe pelo menos um SKU.' });
    try {
        await garantirTipoSku();
        const { rows: produtos } = await pool.query(`SELECT id, sku FROM produtos WHERE UPPER(sku) = ANY($1::text[])`, [skus]);
        const achados = new Set(produtos.map((p) => String(p.sku).toUpperCase()));
        const naoEncontrados = skus.filter((s) => !achados.has(s));
        const rows = (await posicoesParaContar(produtos.map((p) => p.id)))
            .map((r) => ({ ...r, sku: produtos.find((p) => String(p.id) === String(r.produto_id))?.sku }));
        const criadas = await criarContagens('sku', rows);
        const comPosicao = new Set(rows.map((r) => String(r.sku).toUpperCase()));
        const semPosicao = [...achados].filter((s) => !comPosicao.has(s));
        res.json({ criadas: criadas.length, ids: criadas, naoEncontrados, semPosicao });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gerar inventário por SKU' });
    }
});

// ------------------------------------------------------------
// NOVO INVENTÁRIO (03/12/2026, pedido do Dhiefferton): o inventário passa a contar
// também o PICKING (unidades_picking), não só o vertical. Duas opções na tela:
//   - estoque todo (geral): todas as posições com saldo, vertical + picking;
//   - item aleatório: o sistema sorteia produto(s) com saldo e gera todas as posições dele(s).
// (Por SKU continua, também com o picking.) Posição que já tem contagem em aberto fica de fora.
// ------------------------------------------------------------
async function posicoesParaContar(produtoIds = null) {
    const filtro = produtoIds ? 'AND x.produto_id = ANY($1::uuid[])' : '';
    const { rows } = await pool.query(
        `SELECT x.* FROM (
             SELECT 'vertical' AS local, pv.produto_id, pv.endereco_id, pv.quantidade AS saldo_esperado
               FROM pallets_vertical pv WHERE pv.quantidade > 0 AND pv.area_atual = 'vertical' AND pv.endereco_id IS NOT NULL
             UNION ALL
             SELECT 'picking', up.produto_id, up.endereco_id, up.quantidade
               FROM unidades_picking up WHERE up.quantidade > 0 AND up.endereco_id IS NOT NULL
         ) x
         WHERE NOT EXISTS (
             SELECT 1 FROM contagens_inventario ci
              WHERE ci.endereco_id = x.endereco_id AND ci.produto_id = x.produto_id
                AND ci.status IN ('pendente', 'aguardando_segunda'))
           ${filtro}`,
        produtoIds ? [produtoIds] : []);
    return rows;
}

async function criarContagens(tipo, posicoes) {
    await garantirTipoSku();
    if (!posicoes.length) return [];
    const { rows } = await pool.query(
        `INSERT INTO contagens_inventario (tipo, produto_id, endereco_id, saldo_esperado, numero_contagem, status, local)
         SELECT $1, x.produto_id, x.endereco_id, x.saldo_esperado, 1, 'pendente', x.local
           FROM jsonb_to_recordset($2::jsonb) AS x(produto_id uuid, endereco_id uuid, saldo_esperado numeric, local text)
         RETURNING id`,
        [tipo, JSON.stringify(posicoes)]);
    return rows.map((r) => r.id);
}

// POST /inventario/gerar-geral - estoque todo (vertical + picking)
router.post('/gerar-geral', async (req, res) => {
    try {
        await garantirTipoSku();
        const posicoes = await posicoesParaContar();
        const ids = await criarContagens('geral', posicoes);
        res.json({ criadas: ids.length, ids,
            vertical: posicoes.filter((p) => p.local === 'vertical').length,
            picking: posicoes.filter((p) => p.local === 'picking').length });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gerar inventário geral' });
    }
});

// POST /inventario/gerar-aleatorio { quantidade } - o sistema sorteia produto(s) com saldo
router.post('/gerar-aleatorio', async (req, res) => {
    const quantidade = Math.min(Math.max(parseInt(req.body?.quantidade, 10) || 1, 1), 50);
    try {
        await garantirTipoSku();
        const disponiveis = await posicoesParaContar();
        const produtos = [...new Set(disponiveis.map((p) => String(p.produto_id)))];
        for (let i = produtos.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [produtos[i], produtos[k]] = [produtos[k], produtos[i]]; }
        const escolhidos = new Set(produtos.slice(0, quantidade));
        const posicoes = disponiveis.filter((p) => escolhidos.has(String(p.produto_id)));
        const ids = await criarContagens('aleatorio', posicoes);
        const { rows: itens } = escolhidos.size
            ? await pool.query(`SELECT sku, descricao FROM produtos WHERE id = ANY($1::uuid[]) ORDER BY sku`, [[...escolhidos]])
            : { rows: [] };
        res.json({ criadas: ids.length, ids, itens });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gerar inventário aleatório' });
    }
});

// ------------------------------------------------------------
// FILA DO COLETOR
// ------------------------------------------------------------

// GET /inventario/tarefas?status=pendente
router.get('/tarefas', async (req, res) => {
    const status = req.query.status || 'pendente';
    try {
        const { rows } = await pool.query(
            `
            SELECT ci.id, ci.tipo, ci.numero_contagem, ci.criado_em,
                   COALESCE(to_jsonb(ci) ->> 'local', 'vertical') AS local,
                   p.sku, p.descricao,
                   e.codigo AS endereco
            FROM contagens_inventario ci
            JOIN produtos p ON p.id = ci.produto_id
            LEFT JOIN enderecos e ON e.id = ci.endereco_id
            WHERE ci.status = $1
            ORDER BY ci.criado_em ASC
            `,
            [status]
        );
        // Nota importante: o saldo_esperado nunca é devolvido aqui de propósito -
        // essa rota alimenta o coletor, e a contagem tem que ser cega.
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar tarefas de inventário' });
    }
});

// POST /inventario/tarefas/:id/confirmar
// Body: { quantidadeContada, operador }
router.post('/tarefas/:id/confirmar', async (req, res) => {
    const { quantidadeContada } = req.body;
    // Quem está logado no coletor (antes vinha fixo "Boxer Soldas" do coletor)
    const operador = req.usuario?.nome || req.body.operador || null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const atualRes = await client.query(
            `SELECT * FROM contagens_inventario WHERE id = $1 FOR UPDATE`,
            [req.params.id]
        );
        if (atualRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: 'Contagem não encontrada' });
        }
        const atual = atualRes.rows[0];

        await client.query(
            `UPDATE contagens_inventario
             SET quantidade_contada = $2, operador = $3, concluido_em = now()
             WHERE id = $1`,
            [atual.id, quantidadeContada, operador]
        );

        // Caso 1: bateu com o saldo esperado -> fecha, sem drama.
        if (Number(quantidadeContada) === Number(atual.saldo_esperado)) {
            await client.query(
                `UPDATE contagens_inventario SET status = 'bateu' WHERE id = $1`,
                [atual.id]
            );
            // 07/12/2026: se é a 2ª contagem, a 1ª (que ficou 'aguardando_segunda') fecha junto -
            // antes a posição continuava "Aguardando 2ª contagem" no acompanhamento.
            if (atual.contagem_pai_id) {
                await client.query(
                    `UPDATE contagens_inventario SET status = 'bateu' WHERE id = $1 AND status = 'aguardando_segunda'`,
                    [atual.contagem_pai_id]
                );
            }
            await client.query('COMMIT');
            return res.json({ status: 'bateu' });
        }

        // Caso 2: é a 1ª contagem e divergiu -> dispara a 2ª, cega, por outro operador.
        if (atual.numero_contagem === 1) {
            await client.query(
                `UPDATE contagens_inventario SET status = 'aguardando_segunda' WHERE id = $1`,
                [atual.id]
            );
            const segunda = await client.query(
                `INSERT INTO contagens_inventario
                    (tipo, produto_id, endereco_id, saldo_esperado, numero_contagem, contagem_pai_id, status, local)
                 VALUES ($1, $2, $3, $4, 2, $5, 'pendente', COALESCE($6, 'vertical'))
                 RETURNING id`,
                [atual.tipo, atual.produto_id, atual.endereco_id, atual.saldo_esperado, atual.id, atual.local || null]
            );
            await client.query('COMMIT');
            return res.json({ status: 'aguardando_segunda', segundaContagemId: segunda.rows[0].id });
        }

        // Caso 3: é a 2ª contagem. Compara com a 1ª (não com o saldo esperado).
        const primeira = await client.query(
            `SELECT quantidade_contada FROM contagens_inventario WHERE id = $1`,
            [atual.contagem_pai_id]
        );
        const bateuComPrimeira =
            Number(quantidadeContada) === Number(primeira.rows[0].quantidade_contada);

        if (bateuComPrimeira) {
            // As duas contagens concordam entre si -> ajuste automático.
            await client.query(
                `UPDATE contagens_inventario SET status = 'ajustado' WHERE id IN ($1, $2)`,
                [atual.id, atual.contagem_pai_id]
            );

            await aplicarAjusteEstoque(client, atual, quantidadeContada);

            await registrarMovimento(client, {
                produtoId: atual.produto_id,
                tipo: 'ajuste_inventario',
                quantidade: quantidadeContada,
                origemTipo: atual.local === 'picking' ? 'flutuante' : 'vertical',
                origemId: atual.endereco_id,
                operador,
            });

            await client.query('COMMIT');

            // Mesmo motivo do fix na reposição: se o ajuste aumentou o
            // saldo, algum pedido parado pode ser liberado agora.
            await pool.query('SELECT processar_alocacao_produto($1)', [atual.produto_id]);

            return res.json({ status: 'ajustado', quantidadeFinal: quantidadeContada });
        }

        // As duas contagens divergem entre si -> escala pra supervisor.
        await client.query(
            `UPDATE contagens_inventario SET status = 'escalonado' WHERE id IN ($1, $2)`,
            [atual.id, atual.contagem_pai_id]
        );
        await client.query('COMMIT');
        res.json({ status: 'escalonado' });
    } catch (erro) {
        await client.query('ROLLBACK');
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao confirmar a contagem' });
    } finally {
        client.release();
    }
});

// ------------------------------------------------------------
// APROVAÇÃO DE DIVERGÊNCIA (supervisor)
// ------------------------------------------------------------

// GET /inventario/acompanhamento?rodada=AAAA-MM-DD|tipo
// Acompanhamento em tempo real (painel, não o coletor): cada posição da rodada com a
// 1ª e a 2ª contagem, quem contou, quando, e a situação. Rodada = contagens geradas
// no mesmo dia e do mesmo tipo (cíclico/geral). Sem rodada: a mais recente.
router.get('/acompanhamento', async (req, res) => {
    try {
        const { rows: rodadas } = await pool.query(
            `SELECT to_char(criado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') AS dia, tipo, COUNT(*)::int AS posicoes
             FROM contagens_inventario WHERE numero_contagem = 1
             GROUP BY 1, 2 ORDER BY MAX(criado_em) DESC LIMIT 30`
        );
        const [diaQ, tipoQ] = String(req.query.rodada || '').split('|');
        const rodada = rodadas.find((r) => r.dia === diaQ && r.tipo === tipoQ) || rodadas[0] || null;
        if (!rodada) return res.json({ rodadas: [], rodada: null, itens: [], resumo: null, agora: new Date().toISOString() });

        const { rows: itens } = await pool.query(
            `SELECT pai.id, pai.tipo, pai.status AS status_primeira, pai.saldo_esperado,
                    pai.quantidade_contada AS primeira, pai.operador AS operador_primeira, pai.concluido_em AS em_primeira,
                    filha.status AS status_segunda, filha.quantidade_contada AS segunda,
                    filha.operador AS operador_segunda, filha.concluido_em AS em_segunda,
                    ap.quantidade_aprovada, ap.supervisor, ap.criado_em AS aprovado_em,
                    p.sku, p.descricao, e.codigo AS endereco, pai.criado_em,
                    COALESCE(to_jsonb(pai) ->> 'local', 'vertical') AS local
             FROM contagens_inventario pai
             JOIN produtos p ON p.id = pai.produto_id
             LEFT JOIN enderecos e ON e.id = pai.endereco_id
             LEFT JOIN LATERAL (
                 SELECT * FROM contagens_inventario f WHERE f.contagem_pai_id = pai.id ORDER BY f.criado_em DESC LIMIT 1
             ) filha ON true
             LEFT JOIN LATERAL (
                 SELECT a.quantidade_aprovada, a.supervisor, a.criado_em FROM aprovacoes_divergencia a
                 WHERE a.contagem_id IN (pai.id, filha.id) ORDER BY a.criado_em DESC LIMIT 1
             ) ap ON true
             WHERE pai.numero_contagem = 1 AND pai.tipo = $1
               AND to_char(pai.criado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = $2
             ORDER BY e.codigo NULLS LAST, p.sku`,
            [rodada.tipo, rodada.dia]
        );

        // Situação de cada posição
        const situacaoDe = (i) => {
            const st = i.status_segunda && i.status_primeira !== 'bateu' ? i.status_segunda : i.status_primeira;
            if (i.status_primeira === 'pendente') return 'pendente';
            if (i.status_primeira === 'bateu') return 'bateu';
            if (i.status_segunda === 'bateu') return 'bateu';
            if (i.status_primeira === 'encerrado' || (i.status_primeira === 'aguardando_segunda' && i.status_segunda === 'encerrado')) return 'encerrado';
            if (i.status_primeira === 'aguardando_segunda') return 'segunda';
            if (st === 'bateu') return 'bateu';
            return ['ajustado', 'escalonado', 'aprovado'].includes(st) ? st : 'segunda';
        };
        const lista = itens.map((i) => ({ ...i, situacao: situacaoDe(i) }));
        const conta = (s) => lista.filter((i) => i.situacao === s).length;
        const resumo = {
            total: lista.length,
            pendente: conta('pendente'),
            bateu: conta('bateu'),
            segunda: conta('segunda'),
            ajustado: conta('ajustado'),
            escalonado: conta('escalonado'),
            aprovado: conta('aprovado'),
            encerrado: conta('encerrado'),
            ultima: lista.map((i) => i.em_segunda || i.em_primeira).filter(Boolean).sort().pop() || null,
            operadores: [...new Set(lista.flatMap((i) => [i.operador_primeira, i.operador_segunda]).filter(Boolean))],
        };
        resumo.contadas = resumo.total - resumo.pendente - lista.filter((i) => i.situacao === 'encerrado' && i.primeira == null).length;
        // Conclusão da rodada (07/12/2026): Concluído / Concluído com divergência
        let concl = [];
        try {
            await garantirConclusao();
            ({ rows: concl } = await pool.query(
                `SELECT dia, tipo, resultado, observacao, usuario, concluido_em FROM inventario_rodadas_conclusao`
            ));
        } catch (erroConcl) {
            console.error('[inventario] conclusão indisponível:', erroConcl.message);
        }
        const conclusaoDe = (d, t) => concl.find((c) => c.dia === d && c.tipo === t) || null;
        rodadas.forEach((x) => { x.conclusao = conclusaoDe(x.dia, x.tipo); });
        const conclusao = conclusaoDe(rodada.dia, rodada.tipo);
        // Estoque atual do Zen (máquinas) pelo Boxer Operações, por SKU da rodada
        const { estoqueZenMaquinas } = require('../lib/estoque-operacoes');
        const zenEst = await estoqueZenMaquinas();
        const skus = [...new Set(lista.map((i) => String(i.sku || '').trim().toUpperCase()))];
        const zen = {
            configurado: zenEst.configurado,
            erro: zenEst.erro || null,
            sincronizado_em: zenEst.sincronizado_em,
            porSku: Object.fromEntries(skus.map((k) => [k, k in zenEst.saldos ? zenEst.saldos[k] : null])),
        };
        res.json({ rodadas, rodada, itens: lista, resumo, zen, conclusao, agora: new Date().toISOString() });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar o acompanhamento do inventário' });
    }
});

// Conclusão da rodada (07/12/2026, pedido do Dhiefferton): botões "Concluído" e
// "Concluído com divergência" no acompanhamento. Tabela própria + status 'encerrado'
// para as tarefas que ainda estavam abertas (saem do coletor). Só amplia a regra.
let conclusaoOk = null;
function garantirConclusao() {
    if (!conclusaoOk) {
        conclusaoOk = pool.query(`
            CREATE TABLE IF NOT EXISTS inventario_rodadas_conclusao (
                dia          TEXT NOT NULL,
                tipo         TEXT NOT NULL,
                resultado    TEXT NOT NULL CHECK (resultado IN ('concluido', 'concluido_divergencia')),
                observacao   TEXT,
                resumo       JSONB,
                usuario      TEXT,
                concluido_em TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (dia, tipo)
            );
            ALTER TABLE contagens_inventario DROP CONSTRAINT IF EXISTS contagens_inventario_status_check;
            ALTER TABLE contagens_inventario ADD CONSTRAINT contagens_inventario_status_check CHECK (status IN (
                'pendente', 'bateu', 'aguardando_segunda', 'ajustado', 'escalonado', 'aprovado', 'encerrado'));
        `).catch((erro) => { conclusaoOk = null; throw erro; });
    }
    return conclusaoOk;
}

// POST /inventario/concluir-rodada  { dia, tipo, resultado: 'concluido'|'concluido_divergencia', observacao }
// Fecha o inventário: grava quem concluiu, o resultado e a observação (obrigatória com divergência).
// Posição ainda não contada / esperando 2ª contagem vira 'encerrado' (sai do coletor).
// Não mexe em estoque: o que já foi ajustado continua, o que não foi não é ajustado.
router.post('/concluir-rodada', async (req, res) => {
    const dia = String(req.body?.dia || '');
    const tipo = String(req.body?.tipo || '');
    const resultado = String(req.body?.resultado || '');
    const observacao = String(req.body?.observacao || '').trim() || null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || !tipo) return res.status(400).json({ erro: 'Informe a rodada (dia e tipo)' });
    if (!['concluido', 'concluido_divergencia'].includes(resultado)) return res.status(400).json({ erro: 'Resultado inválido' });
    if (resultado === 'concluido_divergencia' && !observacao) return res.status(400).json({ erro: 'Descreva a divergência na observação' });
    try { await garantirConclusao(); } catch (erro) { console.error(erro); return res.status(500).json({ erro: 'Falha ao preparar a conclusão do inventário' }); }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { rows: pais } = await client.query(
            `SELECT id, status FROM contagens_inventario
              WHERE numero_contagem = 1 AND tipo = $1
                AND to_char(criado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = $2
              FOR UPDATE`,
            [tipo, dia]
        );
        if (pais.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: 'Inventário não encontrado' });
        }
        const ja = await client.query(`SELECT 1 FROM inventario_rodadas_conclusao WHERE dia = $1 AND tipo = $2`, [dia, tipo]);
        if (ja.rowCount) {
            await client.query('ROLLBACK');
            return res.status(400).json({ erro: 'Esse inventário já foi concluído' });
        }
        const idsPais = pais.map((p) => p.id);
        // 1ª contagem esperando a 2ª, mas a 2ª já bateu com o sistema -> fecha como 'bateu'
        await client.query(
            `UPDATE contagens_inventario pai SET status = 'bateu'
              WHERE pai.id = ANY($1::uuid[]) AND pai.status = 'aguardando_segunda'
                AND EXISTS (SELECT 1 FROM contagens_inventario f WHERE f.contagem_pai_id = pai.id AND f.status = 'bateu')`,
            [idsPais]
        );
        const enc = await client.query(
            `UPDATE contagens_inventario SET status = 'encerrado', concluido_em = COALESCE(concluido_em, now())
              WHERE (id = ANY($1::uuid[]) OR contagem_pai_id = ANY($1::uuid[]))
                AND status IN ('pendente', 'aguardando_segunda')
              RETURNING id`,
            [idsPais]
        );
        const { rows: [resumo] } = await client.query(
            `SELECT COUNT(*)::int AS posicoes,
                    COUNT(*) FILTER (WHERE status = 'bateu')::int AS conferiu,
                    COUNT(*) FILTER (WHERE status = 'ajustado')::int AS ajustado,
                    COUNT(*) FILTER (WHERE status = 'escalonado')::int AS divergencia,
                    COUNT(*) FILTER (WHERE status = 'aprovado')::int AS aprovado,
                    COUNT(*) FILTER (WHERE status = 'encerrado')::int AS encerrado
               FROM contagens_inventario WHERE id = ANY($1::uuid[])`,
            [idsPais]
        );
        resumo.tarefas_encerradas = enc.rowCount;
        await client.query(
            `INSERT INTO inventario_rodadas_conclusao (dia, tipo, resultado, observacao, resumo, usuario)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
            [dia, tipo, resultado, observacao, JSON.stringify(resumo), req.usuario?.nome || null]
        );
        await client.query('COMMIT');
        console.log(`[inventario] rodada ${dia}|${tipo} ${resultado} por ${req.usuario?.nome || '?'}: ${JSON.stringify(resumo)}`);
        res.json({ ok: true, resultado, resumo });
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao concluir o inventário' });
    } finally {
        client.release();
    }
});

// POST /inventario/excluir-rodada  { dia: 'AAAA-MM-DD', tipo }
// Exclui um inventário EM ANDAMENTO (a rodada = contagens geradas no mesmo dia e tipo):
// as tarefas somem do coletor e o acompanhamento deixa de mostrar a rodada.
// 18/12/2026: vale para rodada em andamento E concluída.
// Ajuste de estoque que já foi aplicado por essa rodada NÃO é desfeito
// (o histórico de movimentações continua) - a tela avisa antes.
router.post('/excluir-rodada', async (req, res) => {
    const dia = String(req.body?.dia || '');
    const tipo = String(req.body?.tipo || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || !tipo) return res.status(400).json({ erro: 'Informe a rodada (dia e tipo)' });
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { rows: pais } = await client.query(
            `SELECT id FROM contagens_inventario
              WHERE numero_contagem = 1 AND tipo = $1
                AND to_char(criado_em AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM-DD') = $2
              FOR UPDATE`,
            [tipo, dia]
        );
        if (pais.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: 'Inventário não encontrado' });
        }
        const idsPais = pais.map((p) => p.id);
        const { rows: todos } = await client.query(
            `SELECT id, status FROM contagens_inventario WHERE id = ANY($1::uuid[]) OR contagem_pai_id = ANY($1::uuid[])`,
            [idsPais]
        );
        const ids = todos.map((t) => t.id);
        // 18/12/2026 (pedido do Dhiefferton): dá para excluir também o inventário já concluído
        const ajustados = todos.filter((t) => ['ajustado', 'aprovado'].includes(t.status)).length;
        await client.query(`DELETE FROM aprovacoes_divergencia WHERE contagem_id = ANY($1::uuid[])`, [ids]);
        await client.query(`DELETE FROM contagens_inventario WHERE contagem_pai_id = ANY($1::uuid[])`, [idsPais]);
        await client.query(`DELETE FROM contagens_inventario WHERE id = ANY($1::uuid[])`, [idsPais]);
        // conclusão da rodada (se existir a tabela): sai junto, para não sobrar inventário "concluído" vazio
        await client.query('SAVEPOINT sem_conclusao');
        try {
            await client.query(`DELETE FROM inventario_rodadas_conclusao WHERE dia = $1 AND tipo = $2`, [dia, tipo]);
        } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT sem_conclusao');
        }
        await client.query('COMMIT');
        console.log(`[inventario] rodada ${dia}|${tipo} excluída por ${req.usuario?.nome || '?'}: ${idsPais.length} posições, ${ids.length} contagens, ${ajustados} ajuste(s) já aplicados mantidos`);
        res.json({ ok: true, posicoes: idsPais.length, contagens: ids.length, ajustesMantidos: ajustados });
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao excluir o inventário' });
    } finally {
        client.release();
    }
});

// GET /inventario/divergencias
// Lista as contagens escalonadas, já com a 1ª e a 2ª contagem lado a lado.
router.get('/divergencias', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `
            SELECT
                filha.id AS contagem_id,
                p.sku, p.descricao,
                e.codigo AS endereco,
                filha.saldo_esperado,
                pai.quantidade_contada AS primeira_contagem,
                filha.quantidade_contada AS segunda_contagem
            FROM contagens_inventario filha
            JOIN contagens_inventario pai ON pai.id = filha.contagem_pai_id
            JOIN produtos p ON p.id = filha.produto_id
            LEFT JOIN enderecos e ON e.id = filha.endereco_id
            WHERE filha.status = 'escalonado'
            ORDER BY filha.criado_em ASC
            `
        );
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar divergências' });
    }
});

// POST /inventario/divergencias/:contagemId/aprovar
// Body: { quantidadeAprovada, supervisor, observacao }
router.post('/divergencias/:contagemId/aprovar', async (req, res) => {
    const { quantidadeAprovada, supervisor, observacao } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const filhaRes = await client.query(
            `SELECT * FROM contagens_inventario WHERE id = $1 FOR UPDATE`,
            [req.params.contagemId]
        );
        if (filhaRes.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ erro: 'Contagem não encontrada' });
        }
        const filha = filhaRes.rows[0];

        await client.query(
            `INSERT INTO aprovacoes_divergencia (contagem_id, quantidade_aprovada, supervisor, observacao)
             VALUES ($1, $2, $3, $4)`,
            [filha.id, quantidadeAprovada, supervisor, observacao || null]
        );

        await client.query(
            `UPDATE contagens_inventario SET status = 'aprovado' WHERE id IN ($1, $2)`,
            [filha.id, filha.contagem_pai_id]
        );

        await aplicarAjusteEstoque(client, filha, quantidadeAprovada);

        await registrarMovimento(client, {
            produtoId: filha.produto_id,
            tipo: 'ajuste_inventario',
            quantidade: quantidadeAprovada,
            origemTipo: filha.local === 'picking' ? 'flutuante' : 'vertical',
            origemId: filha.endereco_id,
            operador: supervisor,
        });

        await client.query('COMMIT');

        await pool.query('SELECT processar_alocacao_produto($1)', [filha.produto_id]);

        res.json({ status: 'aprovado' });
    } catch (erro) {
        await client.query('ROLLBACK');
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao aprovar a divergência' });
    } finally {
        client.release();
    }
});

// ------------------------------------------------------------
// Aplica o valor final da contagem no saldo físico (pallet do
// vertical no endereço contado). Função interna, não é rota.
// ------------------------------------------------------------
async function aplicarAjusteEstoque(client, contagem, quantidadeFinal) {
    // Picking (03/12/2026): o saldo fica em unidades_picking
    if (contagem.local === 'picking') {
        await client.query(
            `UPDATE unidades_picking SET quantidade = $3, atualizado_em = now()
             WHERE endereco_id = $1 AND produto_id = $2`,
            [contagem.endereco_id, contagem.produto_id, quantidadeFinal]);
        return;
    }
    await client.query(
        `UPDATE pallets_vertical
         SET quantidade = $2
         WHERE endereco_id = $1 AND produto_id = $3`,
        [contagem.endereco_id, quantidadeFinal, contagem.produto_id]
    );
}

module.exports = router;
module.exports.gerarContagemCiclica = gerarContagemCiclica;
