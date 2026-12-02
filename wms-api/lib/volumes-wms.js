// ============================================================
// Volumes do WMS com número único (02/12/2026, pedido do Dhiefferton)
// Na Separação, quando o colaborador informa "Quantos volumes?", o WMS cria um volume por unidade
// com código único (V0000001, V0000002...) e grava na ordem. Quando a nota entra num envio, os
// volumes da ordem vão para dentro da nota no envio; nota sem ordem no WMS (feita direto no Zen)
// ganha os volumes na hora pela quantidade de volumes da nota. A etiqueta de volume (QR) leva o
// código e a Conferência de embarque bipa esse código.
// Tudo em lote (skill zen-em-lote): um comando por etapa, nunca volume por volume.
// ============================================================
const pool = require('../db');

const MAX_VOLUMES = 500;

let estrutura = null;
function garantirTabela(db = pool) {
    if (!estrutura) {
        estrutura = db.query(`
            CREATE SEQUENCE IF NOT EXISTS volume_wms_seq;
            CREATE TABLE IF NOT EXISTS volumes_wms (
                id SERIAL PRIMARY KEY,
                codigo TEXT NOT NULL UNIQUE,
                numero INTEGER NOT NULL,
                total INTEGER NOT NULL,
                pedido_id UUID REFERENCES pedidos(id) ON DELETE SET NULL,
                nf_id BIGINT,
                envio_pedido_id INTEGER,
                criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_volumes_wms_pedido ON volumes_wms(pedido_id);
            CREATE INDEX IF NOT EXISTS idx_volumes_wms_linha ON volumes_wms(envio_pedido_id);
            ALTER TABLE volumes_wms ENABLE ROW LEVEL SECURITY;`).catch((e) => { estrutura = null; throw e; });
    }
    return estrutura;
}

const SQL_CODIGO = `'V' || lpad(nextval('volume_wms_seq')::text, 7, '0')`;

/** Gera os volumes da ordem (Separação > Quantos volumes?). Se a quantidade mudar, refaz os que ainda
 *  não entraram num envio. Devolve a lista de códigos. Nunca lança. */
async function gerarVolumesDoPedido(pedidoId, quantidade) {
    try {
        await garantirTabela();
        const total = Math.min(Math.max(1, Math.floor(Number(quantidade) || 1)), MAX_VOLUMES);
        const { rows: atuais } = await pool.query(
            `SELECT codigo, envio_pedido_id FROM volumes_wms WHERE pedido_id = $1 ORDER BY numero`, [pedidoId]);
        if (atuais.some((v) => v.envio_pedido_id)) return atuais.map((v) => v.codigo); // já está num envio: não mexe
        if (atuais.length === total) return atuais.map((v) => v.codigo);
        await pool.query(`DELETE FROM volumes_wms WHERE pedido_id = $1 AND envio_pedido_id IS NULL`, [pedidoId]);
        const { rows } = await pool.query(
            `INSERT INTO volumes_wms (codigo, numero, total, pedido_id)
             SELECT ${SQL_CODIGO}, g, $2, $1 FROM generate_series(1, $2) g
             RETURNING codigo`, [pedidoId, total]);
        return rows.map((r) => r.codigo);
    } catch (e) {
        console.warn('[volumes-wms] gerar volumes da ordem:', e.message);
        return [];
    }
}

/** Leva os volumes para dentro das notas do envio (linhas de envio_pedidos), em lote:
 *  1) volumes já gerados na Separação da ordem; 2) para quem não tem, gera pela quantidade da nota. */
async function vincularVolumesNasLinhas(linhaIds) {
    if (!linhaIds.length) return;
    await garantirTabela();
    await pool.query(
        `UPDATE volumes_wms v SET envio_pedido_id = ep.id, nf_id = ep.nf_id
           FROM envio_pedidos ep
          WHERE ep.id = ANY($1::int[]) AND ep.pedido_id IS NOT NULL AND v.pedido_id = ep.pedido_id AND v.envio_pedido_id IS NULL`,
        [linhaIds]);
    await pool.query(
        `INSERT INTO volumes_wms (codigo, numero, total, pedido_id, nf_id, envio_pedido_id)
         SELECT ${SQL_CODIGO}, s.g, s.total, s.pedido_id, s.nf_id, s.id FROM (
             SELECT ep.id, ep.pedido_id, ep.nf_id, t.total, g
               FROM envio_pedidos ep
               CROSS JOIN LATERAL (SELECT LEAST(GREATEST(COALESCE(ep.volumes, 1), 1), ${MAX_VOLUMES}) AS total) t
               CROSS JOIN LATERAL generate_series(1, t.total) g
              WHERE ep.id = ANY($1::int[]) AND NOT EXISTS (SELECT 1 FROM volumes_wms v WHERE v.envio_pedido_id = ep.id)
              ORDER BY ep.id, g) s`,
        [linhaIds]);
    await pool.query(
        `UPDATE envio_pedidos ep SET volumes = (SELECT COUNT(*) FROM volumes_wms v WHERE v.envio_pedido_id = ep.id)
          WHERE ep.id = ANY($1::int[])`, [linhaIds]);
}

/** Nota saiu do envio (ou envio cancelado): volumes da ordem voltam a ficar só na ordem; os gerados
 *  só para a nota são apagados. */
async function desvincularVolumes(linhaIds) {
    if (!linhaIds.length) return;
    await garantirTabela();
    await pool.query(`DELETE FROM volumes_wms WHERE envio_pedido_id = ANY($1::int[]) AND pedido_id IS NULL`, [linhaIds]);
    await pool.query(`UPDATE volumes_wms SET envio_pedido_id = NULL WHERE envio_pedido_id = ANY($1::int[])`, [linhaIds]);
}

/** Corrige a quantidade de volumes de uma nota já no envio (02/12/2026: "às vezes a minuta já está
 *  pronta e pedem para corrigir o volume"). Aumentar: cria os volumes que faltam (próximos números);
 *  diminuir: apaga os últimos (e a conferência deles). Os códigos que ficam não mudam; o total (x/y) é
 *  atualizado em todos - reimprimir as etiquetas da nota. Tudo em lote. */
async function ajustarVolumesDaLinha(linhaId, quantidade) {
    await garantirTabela();
    const novo = Math.min(Math.max(1, Math.floor(Number(quantidade) || 0)), MAX_VOLUMES);
    const { rows: [l] } = await pool.query(`SELECT id, pedido_id, nf_id FROM envio_pedidos WHERE id = $1`, [linhaId]);
    if (!l) throw new Error('Nota não encontrada no envio.');
    const { rows: [{ atual }] } = await pool.query(`SELECT COUNT(*)::int AS atual FROM volumes_wms WHERE envio_pedido_id = $1`, [linhaId]);
    if (novo > atual) {
        await pool.query(
            `INSERT INTO volumes_wms (codigo, numero, total, pedido_id, nf_id, envio_pedido_id)
             SELECT ${SQL_CODIGO}, s.g, $2, $3, $4, $1 FROM (SELECT g FROM generate_series($5::int + 1, $2::int) g ORDER BY g) s`,
            [linhaId, novo, l.pedido_id, l.nf_id, atual]);
    } else if (novo < atual) {
        await pool.query(`DELETE FROM envio_volumes_conferidos WHERE envio_pedido_id = $1 AND volume > $2`, [linhaId, novo]);
        await pool.query(`DELETE FROM volumes_wms WHERE envio_pedido_id = $1 AND numero > $2`, [linhaId, novo]);
    }
    await pool.query(`UPDATE volumes_wms SET total = $2 WHERE envio_pedido_id = $1`, [linhaId, novo]);
    await pool.query(`UPDATE envio_pedidos SET volumes = $2 WHERE id = $1`, [linhaId, novo]);
    return { anterior: atual, novo };
}

module.exports = { garantirTabela, gerarVolumesDoPedido, vincularVolumesNasLinhas, desvincularVolumes, ajustarVolumesDaLinha };
