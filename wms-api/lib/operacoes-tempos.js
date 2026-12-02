// ============================================================
// Tempos de separação e conferência -> Boxer Operações (01/12/2026)
// Pedido do Dhiefferton: as planilhas Pedidos.xlsx (Dados Separação) e Conferência.xlsx
// (Dados Conferência) passam a receber os pedidos da Expedição e do Almoxarifado pelo WMS.
// O Operações junta isso com o Pipefy (Suporte, Lojinha, Loja faturada, Orçamento) e com as
// telas da Lojinha e do Orçamento, no mesmo link que o Power Query já usa.
//
// O que vai (a partir de OPERACOES_TEMPOS_DESDE, padrão 2026-11-01 desde 02/12/2026 - o Operações usa o Almoxarifado de novembro e ignora a Expedição antes de 01/12, hora de Brasília):
//   - separação: ordens dos perfis OPERACOES_TEMPOS_PERFIS (padrão EXPEDICAO,ALMOXARIFADO) com a
//     reserva finalizada. Perfil ALMOXARIFADO: todas as bipagens. Outros perfis: só as peças do
//     almoxarifado (produto "separado pelo Almoxarifado"); ordem sem peça do almoxarifado não vai.
//     Início = 1ª bipagem, término = última, separador = quem mais bipou (os demais depois, com vírgula).
//   - conferência: as mesmas ordens com o embarque liberado. Início = 1º volume conferido,
//     término = liberação do embarque, conferente = quem liberou.
// Também vão os perfis LOJINHA, ORCAMENTO e SUPORTE (OPERACOES_TEMPOS_PERFIS_TELAS) - o
// Operações só usa esses para preencher quem separou nas telas da Lojinha e do Orçamento.
//
// Enviado pelo ciclo do poller (até 200 por ciclo), POST {BOXER_OPERACOES_API_URL}/api/integracoes/wms/tempos
// com a chave BOXER_OPERACOES_API_KEY. Cada ordem/tipo vai uma vez (tabela tempos_operacoes_enviados);
// falhou, tenta no próximo ciclo. Desligar: OPERACOES_TEMPOS_DESLIGADO=1.
// ============================================================
const pool = require('../db');

const lista = (v, padrao) => String(v || padrao).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const perfisPrincipais = () => lista(process.env.OPERACOES_TEMPOS_PERFIS, 'EXPEDICAO,ALMOXARIFADO');
const perfisTelas = () => lista(process.env.OPERACOES_TEMPOS_PERFIS_TELAS, 'LOJINHA,ORCAMENTO,SUPORTE');
const desde = () => (/^\d{4}-\d{2}-\d{2}$/.test(process.env.OPERACOES_TEMPOS_DESDE || '') ? process.env.OPERACOES_TEMPOS_DESDE : '2026-11-01');
const configurado = () => !!(process.env.BOXER_OPERACOES_API_URL && process.env.BOXER_OPERACOES_API_KEY);

const ETAPAS_RESERVA_FINALIZADA = ['reserva_finalizada', 'volume_definido', 'romaneio_finalizado', 'nota_liberada', 'embarque_liberado', 'concluido_no_erp'];

let tabela = null;
function garantirTabela() {
    if (!tabela) {
        tabela = pool.query(`
            CREATE TABLE IF NOT EXISTS tempos_operacoes_enviados (
                pedido_id  UUID NOT NULL,
                tipo       TEXT NOT NULL,
                enviado_em TIMESTAMPTZ NOT NULL DEFAULT now(),
                PRIMARY KEY (pedido_id, tipo)
            );
            ALTER TABLE tempos_operacoes_enviados ENABLE ROW LEVEL SECURITY;`).catch((e) => { tabela = null; throw e; });
    }
    return tabela;
}

// Separação pronta e ainda não enviada
async function separacoesPendentes(limite) {
    const todos = [...perfisPrincipais(), ...perfisTelas()];
    const { rows } = await pool.query(
        `WITH alvo AS (
            SELECT p.id, p.numero_erp, UPPER(COALESCE(p.perfil_separacao_codigo, '')) AS perfil
              FROM pedidos p
             WHERE UPPER(COALESCE(p.perfil_separacao_codigo, '')) = ANY($1::text[])
               AND p.etapa_separacao = ANY($2::text[])
               AND NOT EXISTS (SELECT 1 FROM tempos_operacoes_enviados t WHERE t.pedido_id = p.id AND t.tipo = 'separacao')
         ), bips AS (
            SELECT a.id, a.numero_erp, a.perfil, m.criado_em, m.operador
              FROM alvo a
              JOIN movimentacoes m ON m.tipo = 'separacao' AND m.destino_tipo = 'pedido' AND m.destino_id = a.id
              LEFT JOIN produtos pr ON pr.id = m.produto_id
             WHERE a.perfil <> ALL($4::text[]) OR a.perfil = 'ALMOXARIFADO' OR pr.separado_pelo_almoxarifado = true
         ), por_operador AS (
            SELECT id, operador, COUNT(*) AS n FROM bips WHERE operador IS NOT NULL GROUP BY id, operador
         )
         SELECT b.id, b.numero_erp, b.perfil, MIN(b.criado_em) AS inicio, MAX(b.criado_em) AS fim,
                (SELECT string_agg(o.operador, ', ' ORDER BY o.n DESC, o.operador) FROM por_operador o WHERE o.id = b.id) AS colaborador
           FROM bips b
          GROUP BY b.id, b.numero_erp, b.perfil
         HAVING MIN(b.criado_em) >= ($3::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
          ORDER BY MIN(b.criado_em)
          LIMIT $5`,
        [todos, ETAPAS_RESERVA_FINALIZADA, desde(), perfisPrincipais().filter((p) => p !== 'ALMOXARIFADO'), limite]
    );
    return rows.map((r) => ({ tipo: 'separacao', ...r }));
}

// Conferência de embarque liberada e ainda não enviada (só perfis principais; ordem da
// Expedição só se teve peça do almoxarifado)
async function conferenciasPendentes(limite) {
    const { rows } = await pool.query(
        `SELECT p.id, p.numero_erp, UPPER(COALESCE(p.perfil_separacao_codigo, '')) AS perfil,
                COALESCE(
                    LEAST((SELECT MIN(v.conferido_em) FROM volumes_conferidos v WHERE v.pedido_id = p.id),
                          (SELECT MIN(m.criado_em) FROM movimentacoes m WHERE m.tipo = 'conferencia' AND m.origem_id = p.id)),
                    l.liberado_em) AS inicio,
                l.liberado_em AS fim, l.colaborador_nome AS colaborador
           FROM pedidos p
           JOIN LATERAL (SELECT liberado_em, colaborador_nome FROM liberacoes_embarque WHERE pedido_id = p.id ORDER BY liberado_em DESC LIMIT 1) l ON true
          WHERE UPPER(COALESCE(p.perfil_separacao_codigo, '')) = ANY($1::text[])
            AND l.liberado_em >= ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
            AND NOT EXISTS (SELECT 1 FROM tempos_operacoes_enviados t WHERE t.pedido_id = p.id AND t.tipo = 'conferencia')
            AND (UPPER(COALESCE(p.perfil_separacao_codigo, '')) = 'ALMOXARIFADO' OR EXISTS (
                 SELECT 1 FROM itens_pedido i JOIN produtos pr ON pr.id = i.produto_id
                  WHERE i.pedido_id = p.id AND pr.separado_pelo_almoxarifado = true))
          ORDER BY l.liberado_em
          LIMIT $3`,
        [perfisPrincipais(), desde(), limite]
    );
    return rows.map((r) => ({ tipo: 'conferencia', ...r }));
}

async function enviar(registros) {
    const base = String(process.env.BOXER_OPERACOES_API_URL || '').replace(/\/+$/, '');
    const r = await fetch(`${base}/api/integracoes/wms/tempos`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.BOXER_OPERACOES_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ registros }),
        signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.erro || `HTTP ${r.status}`);
    return j;
}

/** Chamado pelo ciclo do poller. Nunca lança. */
async function enviarTemposPendentes({ limite = 200 } = {}) {
    try {
        if (!configurado() || process.env.OPERACOES_TEMPOS_DESLIGADO === '1') return { configurado: false };
        await garantirTabela();
        const pendentes = [...await separacoesPendentes(limite), ...await conferenciasPendentes(limite)];
        if (!pendentes.length) return { enviados: 0 };
        const registros = pendentes.map((p) => ({
            tipo: p.tipo,
            ordem: String(p.numero_erp),
            perfil: p.perfil || null,
            inicio: p.inicio ? new Date(p.inicio).toISOString() : null,
            termino: p.fim ? new Date(p.fim).toISOString() : null,
            colaborador: p.colaborador || null,
        }));
        await enviar(registros);
        await pool.query(
            `INSERT INTO tempos_operacoes_enviados (pedido_id, tipo)
             SELECT * FROM unnest($1::uuid[], $2::text[]) ON CONFLICT DO NOTHING`,
            [pendentes.map((p) => p.id), pendentes.map((p) => p.tipo)]
        );
        return { enviados: pendentes.length };
    } catch (e) {
        console.warn('[operacoes-tempos] envio para o Operações falhou (tenta no próximo ciclo):', e.message);
        return { erro: e.message };
    }
}

module.exports = { enviarTemposPendentes };
