// ============================================================
// routes/envios.js - Envio (minuta de embarque) próprio do WMS
// ============================================================
// 30/11/2026, pedido do Dhiefferton: "vamos criar nosso próprio envio".
// O envio deixa de ser montado no Zen: no Dashboard (tela Envios) a pessoa
// escolhe a transportadora, marca as ordens já faturadas e cria o envio. O WMS
// imprime a minuta (modelo próprio, com o número das notas) e as etiquetas de
// volume 10x5. Nada é gravado no Zen - só lemos a nota de saída de cada ordem
// (pelo romaneio) para pegar número da NF, cidade/UF, pesos e valor.
//
// Rotas (prefixo /envios):
//   GET    /disponiveis                ordens faturadas desde FATURADOS_DESDE que ainda não estão em envio
//   GET    /                            envios recentes (?status=aberto|saiu|cancelado|todos)
//   POST   /                            { transportadora, pedidoIds[] } cria o envio
//   GET    /:id                         envio + ordens (dados da nota gravados)
//   POST   /:id/pedidos                 { pedidoIds[] } acrescenta ordens (envio aberto)
//   DELETE /:id/pedidos/:pedidoId       tira uma ordem (envio aberto)
//   POST   /:id/atualizar-notas         relê as notas no Zen
//   POST   /:id/saida                   { motorista, placa, coleta } marca que saiu
//   POST   /:id/reabrir                 volta para aberto
//   POST   /:id/cancelar                cancela e libera as ordens
//   GET    /:id/nota-bruta/:pedidoId    JSON cru da nota no Zen (diagnóstico)
//
// Tabelas novas (só adicionam, nada existente é alterado): envios, envio_pedidos.
// ============================================================

const express = require('express');
const pool = require('../db');
const { zenErpGet } = require('../poller');

const router = express.Router();

// Etapas em que a ordem já tem romaneio/nota (pode entrar num envio)
const ETAPAS_FATURADAS = ['romaneio_finalizado', 'nota_liberada', 'embarque_liberado', 'concluido_no_erp', 'processado_externamente'];
const SQL_ETAPAS = `(${ETAPAS_FATURADAS.map((e) => `'${e}'`).join(', ')})`;
// 01/12/2026 (pedido do Dhiefferton: "deixe somente os faturados a partir de hoje"): "Montar envio" só mostra
// ordens que chegaram na etapa faturada a partir desta data. pedidos.faturado_em é gravado por um gatilho no
// banco quando a etapa muda para uma das ETAPAS_FATURADAS; para quem já estava liberado antes do gatilho
// existir, vale a data da liberação do embarque. Variável ENVIOS_FATURADOS_DESDE (AAAA-MM-DD) muda a data.
const FATURADOS_DESDE = /^\d{4}-\d{2}-\d{2}$/.test(process.env.ENVIOS_FATURADOS_DESDE || '') ? process.env.ENVIOS_FATURADOS_DESDE : '2026-12-01';

let estruturaPromessa = null;
function garantirEstrutura() {
    if (!estruturaPromessa) {
        estruturaPromessa = pool.query(`
            CREATE TABLE IF NOT EXISTS envios (
                id SERIAL PRIMARY KEY,
                transportadora_nome TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'aberto',
                observacao TEXT,
                motorista_nome TEXT,
                placa TEXT,
                coleta TEXT,
                data_saida TIMESTAMPTZ,
                criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                criado_por TEXT,
                atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE TABLE IF NOT EXISTS envio_pedidos (
                id SERIAL PRIMARY KEY,
                envio_id INTEGER NOT NULL REFERENCES envios(id) ON DELETE CASCADE,
                pedido_id UUID NOT NULL UNIQUE REFERENCES pedidos(id) ON DELETE CASCADE,
                numero_erp TEXT,
                cliente_nome TEXT,
                nf_id BIGINT,
                nf_numero TEXT,
                nf_serie TEXT,
                cidade TEXT,
                uf TEXT,
                volumes INTEGER,
                peso_liquido NUMERIC,
                peso_bruto NUMERIC,
                valor NUMERIC,
                redespacho TEXT,
                nota_lida_em TIMESTAMPTZ,
                nota_erro TEXT,
                criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_envio_pedidos_envio ON envio_pedidos(envio_id);
            ALTER TABLE envios ENABLE ROW LEVEL SECURITY;
            ALTER TABLE envio_pedidos ENABLE ROW LEVEL SECURITY;
            CREATE TABLE IF NOT EXISTS pedido_notas_cache (
                pedido_id UUID PRIMARY KEY REFERENCES pedidos(id) ON DELETE CASCADE,
                nf_id BIGINT,
                nf_numero TEXT,
                lido_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            ALTER TABLE pedido_notas_cache ENABLE ROW LEVEL SECURITY;
            ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS faturado_em TIMESTAMPTZ;
            CREATE OR REPLACE FUNCTION wms_marca_faturado_em() RETURNS trigger LANGUAGE plpgsql AS $f$
            BEGIN
                IF NEW.faturado_em IS NULL AND NEW.etapa_separacao IN ${SQL_ETAPAS}
                   AND (TG_OP = 'INSERT' OR OLD.etapa_separacao IS DISTINCT FROM NEW.etapa_separacao) THEN
                    NEW.faturado_em := NOW();
                END IF;
                RETURN NEW;
            END $f$;
            DO $d$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_pedidos_faturado_em') THEN
                    CREATE TRIGGER trg_pedidos_faturado_em BEFORE INSERT OR UPDATE OF etapa_separacao ON pedidos
                        FOR EACH ROW EXECUTE FUNCTION wms_marca_faturado_em();
                END IF;
            END $d$;
        `).catch((e) => { estruturaPromessa = null; throw e; });
    }
    return estruturaPromessa;
}

// ---- leitura da nota no Zen ------------------------------------------------
// Os nomes dos campos da nota de saída no Zen não estão documentados: procura
// pelos nomes mais prováveis em qualquer nível do JSON (até 4 níveis).
function achar(obj, chaves, tipo, prof = 0) {
    if (!obj || typeof obj !== 'object' || prof > 4) return null;
    for (const k of chaves) {
        const v = obj[k];
        if (v == null || v === '') continue;
        if (tipo === 'num') { const n = Number(v); if (Number.isFinite(n)) return n; }
        else if (typeof v === 'string' || typeof v === 'number') return String(v);
    }
    for (const v of Object.values(obj)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
            const r = achar(v, chaves, tipo, prof + 1);
            if (r != null) return r;
        }
    }
    return null;
}
const primeiro = (...vs) => vs.find((v) => v != null && v !== '') ?? null;
const nomeDe = (o) => (o && typeof o === 'object' ? primeiro(o.name, o.description, o.tradeName, o.person?.name) : (typeof o === 'string' ? o : null));

async function notaDaOrdem(outgoingListId) {
    const r = await zenErpGet('/fiscal/outgoingInvoice', { q: `outgoingList.id==${outgoingListId}`, max: 5 });
    const lista = r.data?.data || r.data || [];
    const notas = (Array.isArray(lista) ? lista : []).filter((n) => !/CANCEL/i.test(String(n?.status || '')));
    const resumo = notas[0] || (Array.isArray(lista) ? lista[0] : null);
    if (!resumo) return null;
    // a listagem pode vir resumida: busca a nota completa (best effort)
    let nota = resumo;
    if (resumo.id) {
        try { const d = await zenErpGet(`/fiscal/outgoingInvoice/${resumo.id}`, {}); nota = { ...resumo, ...(d.data?.data || d.data || {}) }; }
        catch { /* fica com o resumo */ }
    }
    return nota;
}

const numeroDaNota = (n) => {
    const v = primeiro(n?.number, n?.invoiceNumber, n?.documentNumber, n?.numero);
    return v != null ? String(v) : null;
};

// Número da NF de cada ordem da lista "Montar envio" (01/12/2026): guarda em pedido_notas_cache.
// Só a listagem do Zen (1 chamada por ordem), 4 em paralelo, até `limite` ordens e `orcamentoMs`.
// Ordem sem nota ainda é reconsultada depois de 3 minutos.
async function preencherNumerosNf(linhas, { limite = 40, orcamentoMs = 15000 } = {}) {
    const fim = Date.now() + orcamentoMs;
    const alvo = linhas.filter((l) => !l.nf_numero && l.outgoing_list_id
        && (!l.nf_lido_em || Date.now() - new Date(l.nf_lido_em).getTime() > 3 * 60 * 1000)).slice(0, limite);
    let i = 0;
    async function trabalhador() {
        while (i < alvo.length && Date.now() < fim) {
            const l = alvo[i];
            i += 1;
            try {
                const r = await zenErpGet('/fiscal/outgoingInvoice', { q: `outgoingList.id==${l.outgoing_list_id}`, max: 5 });
                const lista = r.data?.data || r.data || [];
                const notas = (Array.isArray(lista) ? lista : []).filter((n) => !/CANCEL/i.test(String(n?.status || '')));
                const nota = notas[0] || null;
                l.nf_numero = nota ? numeroDaNota(nota) : null;
                await pool.query(
                    `INSERT INTO pedido_notas_cache (pedido_id, nf_id, nf_numero, lido_em) VALUES ($1, $2, $3, NOW())
                     ON CONFLICT (pedido_id) DO UPDATE SET nf_id = EXCLUDED.nf_id, nf_numero = EXCLUDED.nf_numero, lido_em = NOW()`,
                    [l.id, nota?.id ?? null, l.nf_numero]
                );
            } catch (erro) {
                console.warn(`[envios] numero da NF da ordem ${l.numero_erp}:`, erro?.response?.data || erro.message);
            }
        }
    }
    await Promise.all([trabalhador(), trabalhador(), trabalhador(), trabalhador()]);
}

function extrairDadosNota(nota) {
    const pessoa = nota.person || nota.customer || nota.recipient || nota.receiver || {};
    const endereco = nota.deliveryAddress || nota.shippingAddress || pessoa.address || pessoa.mainAddress || nota.address || {};
    const cidade = primeiro(nomeDe(endereco.city), nomeDe(endereco.municipality), endereco.cityName,
        achar(nota, ['cityName', 'municipalityName']), nomeDe(achar(pessoa, ['city'])));
    const uf = primeiro(endereco.state?.abbreviation, endereco.state?.code, endereco.city?.state?.abbreviation, endereco.city?.state?.code,
        endereco.uf, typeof endereco.state === 'string' ? endereco.state : null,
        achar(nota, ['stateAbbreviation', 'uf', 'abbreviation']));
    const redespacho = primeiro(nomeDe(nota.redispatchCarrier), nomeDe(nota.redispatch), nomeDe(nota.redeliveryCarrier), nomeDe(nota.secondCarrier));
    return {
        nf_id: nota.id ?? null,
        nf_numero: primeiro(nota.number, nota.invoiceNumber, nota.documentNumber, nota.numero) != null
            ? String(primeiro(nota.number, nota.invoiceNumber, nota.documentNumber, nota.numero)) : null,
        nf_serie: primeiro(nota.series, nota.serie, nota.serialNumber) != null ? String(primeiro(nota.series, nota.serie, nota.serialNumber)) : null,
        cidade: cidade ? String(cidade) : null,
        uf: uf ? String(uf).slice(0, 2).toUpperCase() : null,
        volumes: achar(nota, ['volumeQuantity', 'volumesQuantity', 'quantityVolumes', 'volumes', 'packageQuantity'], 'num'),
        peso_liquido: achar(nota, ['netWeight', 'totalNetWeight', 'netWeightKg', 'pesoLiquido'], 'num'),
        peso_bruto: achar(nota, ['grossWeight', 'totalGrossWeight', 'grossWeightKg', 'pesoBruto'], 'num'),
        valor: achar(nota, ['totalValue', 'invoiceTotal', 'totalInvoiceValue', 'total', 'valorTotal'], 'num'),
        redespacho: redespacho ? String(redespacho) : null,
    };
}

// Lê a nota de cada ordem do envio no Zen e grava em envio_pedidos (4 em paralelo)
async function lerNotas(linhas) {
    let i = 0;
    async function trabalhador() {
        while (i < linhas.length) {
            const l = linhas[i];
            i += 1;
            if (!l.outgoing_list_id) {
                await pool.query(`UPDATE envio_pedidos SET nota_erro = 'Ordem sem romaneio', nota_lida_em = NOW() WHERE id = $1`, [l.id]);
                continue;
            }
            try {
                const nota = await notaDaOrdem(l.outgoing_list_id);
                if (!nota) {
                    await pool.query(`UPDATE envio_pedidos SET nota_erro = 'Nota não encontrada no Zen', nota_lida_em = NOW() WHERE id = $1`, [l.id]);
                    continue;
                }
                const d = extrairDadosNota(nota);
                await pool.query(
                    `UPDATE envio_pedidos SET nf_id = $2, nf_numero = $3, nf_serie = $4, cidade = $5, uf = $6,
                            volumes = COALESCE($7, volumes), peso_liquido = $8, peso_bruto = $9, valor = $10, redespacho = $11,
                            nota_erro = NULL, nota_lida_em = NOW()
                      WHERE id = $1`,
                    [l.id, d.nf_id, d.nf_numero, d.nf_serie, d.cidade, d.uf, d.volumes, d.peso_liquido, d.peso_bruto, d.valor, d.redespacho]
                );
                if (l.pedido_id) {
                    await pool.query(
                        `INSERT INTO pedido_notas_cache (pedido_id, nf_id, nf_numero, lido_em) VALUES ($1, $2, $3, NOW())
                         ON CONFLICT (pedido_id) DO UPDATE SET nf_id = EXCLUDED.nf_id, nf_numero = EXCLUDED.nf_numero, lido_em = NOW()`,
                        [l.pedido_id, d.nf_id, d.nf_numero]
                    ).catch(() => {});
                }
            } catch (erro) {
                console.warn(`[envios] nota da ordem ${l.numero_erp}:`, erro?.response?.data || erro.message);
                await pool.query(`UPDATE envio_pedidos SET nota_erro = $2, nota_lida_em = NOW() WHERE id = $1`,
                    [l.id, 'Zen indisponível ao ler a nota']);
            }
        }
    }
    await Promise.all([trabalhador(), trabalhador(), trabalhador(), trabalhador()]);
}

async function inserirPedidos(envioId, pedidoIds) {
    const { rows } = await pool.query(
        `INSERT INTO envio_pedidos (envio_id, pedido_id, numero_erp, cliente_nome, volumes)
         SELECT $1, p.id, p.numero_erp, p.cliente_nome,
                COALESCE(p.volume_quantidade, (SELECT COUNT(*) FROM volumes_conferidos v WHERE v.pedido_id = p.id))::int
           FROM pedidos p
          WHERE p.id = ANY($2::uuid[])
         ON CONFLICT (pedido_id) DO NOTHING
         RETURNING id, pedido_id, numero_erp`,
        [envioId, pedidoIds]
    );
    if (!rows.length) return [];
    const { rows: comRomaneio } = await pool.query(
        `SELECT ep.id, ep.pedido_id, ep.numero_erp, p.outgoing_list_id FROM envio_pedidos ep JOIN pedidos p ON p.id = ep.pedido_id WHERE ep.id = ANY($1::int[])`,
        [rows.map((r) => r.id)]
    );
    await lerNotas(comRomaneio);
    return rows;
}

async function detalhar(id) {
    const { rows: [envio] } = await pool.query(`SELECT * FROM envios WHERE id = $1`, [id]);
    if (!envio) return null;
    const { rows: pedidos } = await pool.query(
        `SELECT ep.*, p.transportadora_nome, p.etapa_separacao
           FROM envio_pedidos ep JOIN pedidos p ON p.id = ep.pedido_id
          WHERE ep.envio_id = $1
          ORDER BY ep.nf_numero NULLS LAST, ep.numero_erp`,
        [id]
    );
    return { ...envio, pedidos };
}

const ehAberto = (envio) => envio && envio.status === 'aberto';
const quem = (req) => req.usuario?.nome || req.usuario?.email || null;
const listaIds = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x)) : []);

router.use(async (req, res, next) => {
    try { await garantirEstrutura(); next(); }
    catch (erro) { console.error('[envios] estrutura:', erro.message); res.status(500).json({ erro: 'Não consegui preparar as tabelas de envio.' }); }
});

router.get('/disponiveis', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT p.id, p.numero_erp, p.cliente_nome, COALESCE(NULLIF(TRIM(p.transportadora_nome), ''), 'Sem transportadora') AS transportadora_nome,
                    p.etapa_separacao, p.outgoing_list_id, p.criado_em, nc.nf_numero, nc.lido_em AS nf_lido_em,
                    COALESCE(p.volume_quantidade, (SELECT COUNT(*) FROM volumes_conferidos v WHERE v.pedido_id = p.id))::int AS volumes
               FROM pedidos p
               LEFT JOIN pedido_notas_cache nc ON nc.pedido_id = p.id
              WHERE p.etapa_separacao = ANY($1::text[])
                AND p.outgoing_list_id IS NOT NULL
                AND COALESCE(p.faturado_em, (SELECT MAX(l.liberado_em) FROM liberacoes_embarque l WHERE l.pedido_id = p.id))
                    >= ($2::date::timestamp AT TIME ZONE 'America/Sao_Paulo')
                AND NOT EXISTS (SELECT 1 FROM envio_pedidos ep WHERE ep.pedido_id = p.id)
              ORDER BY transportadora_nome, p.criado_em`,
            [ETAPAS_FATURADAS, FATURADOS_DESDE]
        );
        await preencherNumerosNf(rows);
        res.json(rows.map(({ nf_lido_em, outgoing_list_id, ...r }) => r));
    } catch (erro) {
        console.error('[envios] disponiveis:', erro);
        res.status(500).json({ erro: 'Falha ao listar as ordens disponíveis.' });
    }
});

router.get('/', async (req, res) => {
    try {
        const status = String(req.query.status || 'recentes');
        const { rows } = await pool.query(
            `SELECT e.*, COUNT(ep.id)::int AS total_ordens, COALESCE(SUM(ep.volumes), 0)::int AS total_volumes,
                    COALESCE(SUM(ep.valor), 0)::float AS total_valor
               FROM envios e LEFT JOIN envio_pedidos ep ON ep.envio_id = e.id
              WHERE ($1 = 'todos' OR ($1 = 'recentes' AND (e.status = 'aberto' OR e.criado_em > NOW() - INTERVAL '30 days')) OR e.status = $1)
              GROUP BY e.id
              ORDER BY e.id DESC
              LIMIT 200`,
            [status]
        );
        res.json(rows);
    } catch (erro) {
        console.error('[envios] listar:', erro);
        res.status(500).json({ erro: 'Falha ao listar os envios.' });
    }
});

router.post('/', async (req, res) => {
    const transportadora = String(req.body?.transportadora || '').trim();
    const ids = listaIds(req.body?.pedidoIds);
    if (!transportadora) return res.status(400).json({ erro: 'Informe a transportadora.' });
    if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos uma ordem.' });
    try {
        const { rows: [envio] } = await pool.query(
            `INSERT INTO envios (transportadora_nome, observacao, criado_por) VALUES ($1, $2, $3) RETURNING id`,
            [transportadora, req.body?.observacao || null, quem(req)]
        );
        const inseridos = await inserirPedidos(envio.id, ids);
        if (!inseridos.length) {
            await pool.query(`DELETE FROM envios WHERE id = $1`, [envio.id]);
            return res.status(409).json({ erro: 'Essas ordens já estão em outro envio.' });
        }
        res.status(201).json(await detalhar(envio.id));
    } catch (erro) {
        console.error('[envios] criar:', erro);
        res.status(500).json({ erro: 'Falha ao criar o envio.' });
    }
});

router.get('/:id', async (req, res) => {
    try {
        const envio = await detalhar(parseInt(req.params.id, 10));
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        res.json(envio);
    } catch (erro) {
        console.error('[envios] detalhar:', erro);
        res.status(500).json({ erro: 'Falha ao abrir o envio.' });
    }
});

router.post('/:id/pedidos', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'Só dá para mexer em envio aberto.' });
        const ids = listaIds(req.body?.pedidoIds);
        if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos uma ordem.' });
        await inserirPedidos(id, ids);
        await pool.query(`UPDATE envios SET atualizado_em = NOW() WHERE id = $1`, [id]);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] acrescentar:', erro);
        res.status(500).json({ erro: 'Falha ao acrescentar as ordens.' });
    }
});

router.delete('/:id/pedidos/:pedidoId', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'Só dá para mexer em envio aberto.' });
        await pool.query(`DELETE FROM envio_pedidos WHERE envio_id = $1 AND pedido_id = $2`, [id, req.params.pedidoId]);
        await pool.query(`UPDATE envios SET atualizado_em = NOW() WHERE id = $1`, [id]);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] retirar:', erro);
        res.status(500).json({ erro: 'Falha ao tirar a ordem do envio.' });
    }
});

router.post('/:id/atualizar-notas', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { rows } = await pool.query(
            `SELECT ep.id, ep.pedido_id, ep.numero_erp, p.outgoing_list_id FROM envio_pedidos ep JOIN pedidos p ON p.id = ep.pedido_id WHERE ep.envio_id = $1`, [id]);
        if (!rows.length) return res.status(404).json({ erro: 'Envio sem ordens.' });
        await lerNotas(rows);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] atualizar-notas:', erro);
        res.status(500).json({ erro: 'Falha ao ler as notas no Zen.' });
    }
});

router.post('/:id/saida', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { rowCount } = await pool.query(
            `UPDATE envios SET status = 'saiu', motorista_nome = $2, placa = $3, coleta = $4, data_saida = NOW(), atualizado_em = NOW()
              WHERE id = $1 AND status = 'aberto'`,
            [id, req.body?.motorista || null, req.body?.placa ? String(req.body.placa).toUpperCase() : null, req.body?.coleta || null]
        );
        if (!rowCount) return res.status(400).json({ erro: 'Envio não está aberto.' });
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] saida:', erro);
        res.status(500).json({ erro: 'Falha ao registrar a saída.' });
    }
});

router.post('/:id/reabrir', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { rowCount } = await pool.query(
            `UPDATE envios SET status = 'aberto', data_saida = NULL, atualizado_em = NOW() WHERE id = $1 AND status = 'saiu'`, [id]);
        if (!rowCount) return res.status(400).json({ erro: 'Só dá para reabrir envio que já saiu.' });
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] reabrir:', erro);
        res.status(500).json({ erro: 'Falha ao reabrir o envio.' });
    }
});

router.post('/:id/cancelar', async (req, res) => {
    let cliente;
    try {
        cliente = await pool.connect();
        const id = parseInt(req.params.id, 10);
        await cliente.query('BEGIN');
        const { rowCount } = await cliente.query(
            `UPDATE envios SET status = 'cancelado', atualizado_em = NOW() WHERE id = $1 AND status = 'aberto'`, [id]);
        if (!rowCount) { await cliente.query('ROLLBACK'); return res.status(400).json({ erro: 'Só dá para cancelar envio aberto.' }); }
        await cliente.query(`DELETE FROM envio_pedidos WHERE envio_id = $1`, [id]);
        await cliente.query('COMMIT');
        res.json({ status: 'cancelado' });
    } catch (erro) {
        if (cliente) await cliente.query('ROLLBACK').catch(() => {});
        console.error('[envios] cancelar:', erro);
        res.status(500).json({ erro: 'Falha ao cancelar o envio.' });
    } finally {
        if (cliente) cliente.release();
    }
});

// Diagnóstico: JSON cru da nota no Zen (para acertar nomes de campos)
router.get('/:id/nota-bruta/:pedidoId', async (req, res) => {
    try {
        const { rows: [p] } = await pool.query(`SELECT outgoing_list_id FROM pedidos WHERE id = $1`, [req.params.pedidoId]);
        if (!p?.outgoing_list_id) return res.status(404).json({ erro: 'Ordem sem romaneio.' });
        const nota = await notaDaOrdem(p.outgoing_list_id);
        res.json({ extraido: nota ? extrairDadosNota(nota) : null, nota });
    } catch (erro) {
        res.status(502).json({ erro: erro?.response?.data || erro.message });
    }
});

module.exports = router;
module.exports.extrairDadosNota = extrairDadosNota;
