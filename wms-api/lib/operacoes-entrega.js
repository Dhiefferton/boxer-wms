// ============================================================
// Cliente que retira (03/12/2026, pedido do Dhiefferton): quando o envio do WMS de uma
// transportadora "Próprio nominal" (ENVIOS_RETIRADA_TRANSPORTADORAS) tem a saída registrada,
// avisa o Boxer Operações com as notas do envio. O Operações acha o card pelo número da NF
// (Orçamentos, Lojinha e Garantia) na coluna "Período de entrega", preenche os campos e move
// para "Concluído".
//
// Chamada: POST {BOXER_OPERACOES_API_URL}/api/integracoes/wms/entrega, mesma chave
// BOXER_OPERACOES_API_KEY (tela "lojinha" liberada na chave). Só vão as notas com todos os
// volumes conferidos (saída parcial não conclui a nota que ficou para trás).
// Nunca trava a saída: falhou, fica em notificacoes_entrega e o ciclo do poller tenta de novo.
// ============================================================
const pool = require('../db');

const semAcento = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const RETIRADA = () => String(process.env.ENVIOS_RETIRADA_TRANSPORTADORAS || 'proprio nominal').split(',').map(semAcento).filter(Boolean);
const ehRetirada = (nome) => { const n = semAcento(nome); return !!n && RETIRADA().some((t) => n.includes(t)); };
const configurado = () => !!(process.env.BOXER_OPERACOES_API_URL && process.env.BOXER_OPERACOES_API_KEY);

let tabela = null;
function garantirTabela() {
    if (!tabela) {
        tabela = pool.query(`
            CREATE TABLE IF NOT EXISTS notificacoes_entrega (
                envio_id    INTEGER PRIMARY KEY,
                corpo       JSONB NOT NULL,
                tentativas  INTEGER NOT NULL DEFAULT 0,
                erro        TEXT,
                enviado_em  TIMESTAMPTZ,
                resposta    JSONB,
                criado_em   TIMESTAMPTZ NOT NULL DEFAULT now()
            );`).catch((e) => { tabela = null; throw e; });
    }
    return tabela;
}

async function enviar(corpo) {
    const base = String(process.env.BOXER_OPERACOES_API_URL || '').replace(/\/+$/, '');
    const r = await fetch(`${base}/api/integracoes/wms/entrega`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.BOXER_OPERACOES_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
        signal: AbortSignal.timeout(25000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.erro || `HTTP ${r.status}`);
    return j;
}

async function tentar(envioId) {
    const { rows } = await pool.query(`SELECT * FROM notificacoes_entrega WHERE envio_id = $1 AND enviado_em IS NULL`, [envioId]);
    const n = rows[0];
    if (!n) return null;
    try {
        const resposta = await enviar(n.corpo);
        await pool.query(`UPDATE notificacoes_entrega SET enviado_em = now(), resposta = $2, erro = NULL, tentativas = tentativas + 1 WHERE envio_id = $1`,
            [envioId, JSON.stringify(resposta)]);
        return resposta;
    } catch (e) {
        await pool.query(`UPDATE notificacoes_entrega SET erro = $2, tentativas = tentativas + 1 WHERE envio_id = $1`, [envioId, e.message]);
        console.warn(`[operacoes-entrega] envio ${envioId}: ${e.message} (tenta de novo no próximo ciclo)`);
        return null;
    }
}

/** Chamado depois de registrar a saída do envio (envio = detalhar(id)). Best-effort, nunca lança. */
async function avisarEntrega(envio) {
    try {
        if (!configurado() || !envio || !ehRetirada(envio.transportadora_nome)) return { ignorado: true };
        const notas = (envio.pedidos || [])
            .filter((p) => p.nf_numero && (p.volumes_conferidos || []).length >= Math.max(1, Number(p.volumes) || 1))
            .map((p) => ({ nf: String(p.nf_numero), cliente: p.cliente_nome || null }));
        if (!notas.length) return { ignorado: true, motivo: 'nenhuma nota com todos os volumes conferidos' };
        const corpo = {
            envio: `ENV${String(envio.id).padStart(6, '0')}`,
            envioId: envio.id,
            transportadora: envio.transportadora_nome,
            dataSaida: envio.data_saida || new Date().toISOString(),
            motorista: envio.motorista_nome || null,
            placa: envio.placa || null,
            notas,
        };
        await garantirTabela();
        await pool.query(
            `INSERT INTO notificacoes_entrega (envio_id, corpo) VALUES ($1, $2)
             ON CONFLICT (envio_id) DO UPDATE SET corpo = EXCLUDED.corpo, enviado_em = NULL, erro = NULL, tentativas = 0`,
            [envio.id, JSON.stringify(corpo)]);
        return await tentar(envio.id);
    } catch (e) {
        console.error('[operacoes-entrega] falha ao avisar:', e.message);
        return null;
    }
}

/** Ciclo do poller: reenvia o que falhou (até 20 vezes). */
async function reenviarPendentes() {
    if (!configurado()) return;
    try {
        await garantirTabela();
        const { rows } = await pool.query(
            `SELECT envio_id FROM notificacoes_entrega WHERE enviado_em IS NULL AND tentativas < 20 ORDER BY criado_em LIMIT 5`);
        for (const r of rows) await tentar(r.envio_id);
    } catch (e) {
        console.error('[operacoes-entrega] reenvio:', e.message);
    }
}

module.exports = { avisarEntrega, reenviarPendentes, ehRetirada };
