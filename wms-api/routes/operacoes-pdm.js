// ============================================================
// /operacoes/pdm-produtos — produtos vindos do PDM (10/12/2026)
// ============================================================
// O Boxer Operações lê o PDM todo dia (só leitura), confere no ZenERP e manda para cá:
//  • itens novos (só os que existem no Zen) → cadastro no WMS;
//  • itens que já existem → atualiza descrição e medidas/peso com os dados do PDM.
// Peça nova: "separado pelo almoxarifado" + depósito PEC. Máquina (perfil MAQ no Zen): serializada.
// Segredo FROTAS_API_SECRET (servidor com servidor). Nunca colocar exigirLogin aqui.
//
// POST /operacoes/pdm-produtos { itens: [{ sku, descricao, maquina, novo, comprimentoCm, larguraCm, alturaCm, pesoKg }], simular }
//   → { criados, atualizados, ignorados, exemplos }
// POST /operacoes/pdm-produtos { itens: [{ sku }], apenasFaltantes: true } → { faltam: [skus que não existem no WMS] }
// Tudo em lote (um INSERT e um UPDATE), dentro de uma transação.
// ============================================================
const express = require('express');
const pool = require('../db');

const router = express.Router();

function autorizado(req, res, next) {
    const segredo = process.env.FROTAS_API_SECRET;
    if (!segredo || (req.headers.authorization || '') !== `Bearer ${segredo}`) return res.status(401).json({ erro: 'Não autorizado' });
    next();
}

const num = (v) => (v === null || v === undefined || v === '' || !(Number(v) > 0) ? null : Number(v));
const txt = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;

router.post('/pdm-produtos', autorizado, async (req, res) => {
    const simular = req.body?.simular === true;
    const entrada = Array.isArray(req.body?.itens) ? req.body.itens : [];
    const itens = [];
    const vistos = new Set();
    for (const i of entrada) {
        const sku = txt(i?.sku, 60);
        if (!sku || vistos.has(sku)) continue;
        vistos.add(sku);
        itens.push({
            sku, descricao: txt(i.descricao, 255), maquina: i.maquina === true, novo: i.novo === true,
            comprimento_cm: num(i.comprimentoCm), largura_cm: num(i.larguraCm), altura_cm: num(i.alturaCm), peso_kg: num(i.pesoKg),
        });
    }
    if (!itens.length) return res.json({ criados: 0, atualizados: 0, ignorados: 0, exemplos: {} });
    // Só consulta: quais desses SKUs ainda não existem no WMS (ativos ou não)
    if (req.body?.apenasFaltantes === true) {
        const r = await pool.query(`SELECT sku FROM produtos WHERE sku = ANY($1::text[])`, [itens.map((i) => i.sku)]);
        const tem = new Set(r.rows.map((x) => x.sku));
        return res.json({ faltam: itens.map((i) => i.sku).filter((s) => !tem.has(s)) });
    }

    const client = await pool.connect();
    try {
        await client.query(`ALTER TABLE produtos ADD COLUMN IF NOT EXISTS deposito VARCHAR(10)`);
        await client.query('BEGIN');
        const atuais = await client.query(
            `SELECT p.sku, p.ativo, p.descricao, p.comprimento_cm, p.largura_cm, p.altura_cm, p.peso_kg
               FROM produtos p WHERE p.sku = ANY($1::text[])`, [itens.map((i) => i.sku)]);
        const porSku = new Map(atuais.rows.map((r) => [r.sku, r]));
        const igual = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(Number(a) - Number(b)) < 0.001);

        const novos = itens.filter((i) => i.novo && i.descricao && !porSku.has(i.sku));
        const inativos = itens.filter((i) => porSku.get(i.sku)?.ativo === false).map((i) => i.sku);
        const mudar = itens.filter((i) => {
            const a = porSku.get(i.sku);
            if (!a || a.ativo === false) return false;
            return (i.descricao && i.descricao !== a.descricao)
                || (i.comprimento_cm != null && !igual(i.comprimento_cm, a.comprimento_cm))
                || (i.largura_cm != null && !igual(i.largura_cm, a.largura_cm))
                || (i.altura_cm != null && !igual(i.altura_cm, a.altura_cm))
                || (i.peso_kg != null && !igual(i.peso_kg, a.peso_kg));
        });

        if (!simular) {
            if (novos.length) {
                await client.query(
                    `INSERT INTO produtos (sku, descricao, estoque_minimo, serializado, comprimento_cm, largura_cm, altura_cm, peso_kg,
                                           separado_pelo_almoxarifado, deposito)
                     SELECT x.sku, x.descricao, 0, x.maquina, x.comprimento_cm, x.largura_cm, x.altura_cm, x.peso_kg,
                            NOT x.maquina, CASE WHEN x.maquina THEN NULL ELSE 'PEC' END
                       FROM jsonb_to_recordset($1::jsonb) AS x(sku text, descricao text, maquina boolean,
                            comprimento_cm numeric, largura_cm numeric, altura_cm numeric, peso_kg numeric)
                     ON CONFLICT (sku) DO NOTHING`,
                    [JSON.stringify(novos)]
                );
            }
            if (mudar.length) {
                await client.query(
                    `UPDATE produtos p SET
                        descricao = COALESCE(x.descricao, p.descricao),
                        comprimento_cm = COALESCE(x.comprimento_cm, p.comprimento_cm),
                        largura_cm = COALESCE(x.largura_cm, p.largura_cm),
                        altura_cm = COALESCE(x.altura_cm, p.altura_cm),
                        peso_kg = COALESCE(x.peso_kg, p.peso_kg),
                        atualizado_em = now()
                       FROM jsonb_to_recordset($1::jsonb) AS x(sku text, descricao text,
                            comprimento_cm numeric, largura_cm numeric, altura_cm numeric, peso_kg numeric)
                      WHERE p.sku = x.sku AND p.ativo = true`,
                    [JSON.stringify(mudar)]
                );
            }
        }
        await client.query(simular ? 'ROLLBACK' : 'COMMIT');
        res.json({
            criados: novos.length,
            atualizados: mudar.length,
            ignorados: inativos.length,
            exemplos: {
                criados: novos.slice(0, 10).map((i) => `${i.sku} ${i.descricao}`),
                atualizados: mudar.slice(0, 10).map((i) => {
                    const a = porSku.get(i.sku);
                    return i.descricao && i.descricao !== a.descricao ? `${i.sku}: "${a.descricao}" → "${i.descricao}"` : `${i.sku}: medidas/peso`;
                }),
                inativos: inativos.slice(0, 10),
            },
        });
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('[operacoes/pdm-produtos]', erro);
        res.status(500).json({ erro: 'Falha ao gravar os produtos do PDM no WMS' });
    } finally {
        client.release();
    }
});

module.exports = router;
