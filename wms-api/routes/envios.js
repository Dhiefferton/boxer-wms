// ============================================================
// routes/envios.js - Envio (minuta de embarque) próprio do WMS
// ============================================================
// 30/11/2026, pedido do Dhiefferton: "vamos criar nosso próprio envio". O envio não é mais
// montado no Zen: no Dashboard (tela Envios) a pessoa escolhe a transportadora, marca as notas
// e cria o envio; o WMS imprime a minuta e as etiquetas de volume 10x5 (QR).
//
// 01/12/2026: a lista "Montar envio" vem das NOTAS DE SAÍDA do Zen (não mais das ordens do WMS),
// agrupadas pela transportadora da nota. Ficam de fora as notas das transportadoras Correio e
// Próprio nominal (ENVIOS_TRANSPORTADORAS_FORA), canceladas/sem número e de marketplace.
// Nota que entrou num envio sai da lista. A conferência no coletor passou a ser por envio do WMS:
// bipa o QR da etiqueta de volume, e a saída (motorista/placa/coleta/fotos) fica no envio.
//
// Nada é gravado no Zen - só lemos as notas de saída.
//
// Rotas (prefixo /envios):
//   GET    /disponiveis                 notas faturadas (desde ENVIOS_FATURADOS_DESDE) fora de envio
//   GET    /                            envios (?status=recentes|aberto|saiu|cancelado|todos)
//   POST   /                            { transportadora, notaIds[] } cria o envio
//   GET    /coletor/fila                envios abertos com o andamento da conferência (coletor)
//   GET    /transportadoras             lista para transferir nota (inclui Tekweld)
//   POST   /notas/:nfId/transportadora  { transportadora } transfere a nota (vazio = a da nota)
//   GET    /:id                         envio + notas (+ volumes conferidos)
//   POST   /:id/pedidos                 { notaIds[] } acrescenta notas (envio aberto)
//   DELETE /:id/pedidos/:linhaId        tira uma nota (envio aberto)
//   POST   /:id/atualizar-notas         relê as notas no Zen
//   POST   /:id/conferir                { codigo } bipagem do QR da etiqueta de volume (coletor)
//   POST   /:id/saida                   { motorista, placa, coleta } registra a saída
//   POST   /:id/anexo                   { tipo, imagemBase64 } foto da carga / minuta impressa
//   POST   /:id/reabrir                 volta para aberto
//   POST   /:id/cancelar                cancela e libera as notas
//   GET    /nota-bruta/:nfId            JSON cru da nota no Zen (diagnóstico)
// ============================================================

const express = require('express');
const pool = require('../db');
const { zenErpGet } = require('../poller');
const volumesWms = require('../lib/volumes-wms');

const router = express.Router();

const FATURADOS_DESDE = /^\d{4}-\d{2}-\d{2}$/.test(process.env.ENVIOS_FATURADOS_DESDE || '') ? process.env.ENVIOS_FATURADOS_DESDE : '2026-12-01';
const semAcento = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// Transportadoras que não entram em envio (trecho do nome, sem acento). Padrão: Correio.
// 03/12/2026: Próprio nominal (cliente que retira) passou a entrar em envio - a saída conclui os cards no Operações.
const TRANSPORTADORAS_FORA = String(process.env.ENVIOS_TRANSPORTADORAS_FORA || 'correio')
    .split(',').map(semAcento).filter(Boolean);
const foraDoEnvio = (nome) => { const n = semAcento(nome); return !!n && TRANSPORTADORAS_FORA.some((t) => n.includes(t)); };
const MARKETPLACE = /mercado ?livre|shopee|magalu|amazon|americanas/i;
// Perfis fiscais que não entram em envio (02/12/2026: notas de baixa de estoque). ENVIOS_PERFIS_FORA, trechos sem acento.
const PERFIS_FORA = String(process.env.ENVIOS_PERFIS_FORA || 'baixaestoque,baixa estoque').split(',').map(semAcento).filter(Boolean);
const perfilFora = (perfil) => { const n = semAcento(perfil); return !!n && PERFIS_FORA.some((t) => n.includes(t)); };
const STATUS_FORA = /CANCEL|PREPAR|DENIED|DENEG|INUTIL|ERROR|REJECT/i;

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
            ALTER TABLE envios ADD COLUMN IF NOT EXISTS saida_por TEXT;
            ALTER TABLE envios ADD COLUMN IF NOT EXISTS saida_parcial BOOLEAN;
            CREATE TABLE IF NOT EXISTS envio_pedidos (
                id SERIAL PRIMARY KEY,
                envio_id INTEGER NOT NULL REFERENCES envios(id) ON DELETE CASCADE,
                pedido_id UUID UNIQUE REFERENCES pedidos(id) ON DELETE CASCADE,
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
            ALTER TABLE envio_pedidos ALTER COLUMN pedido_id DROP NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_envio_pedidos_envio ON envio_pedidos(envio_id);
            CREATE TABLE IF NOT EXISTS notas_saida_envio (
                nf_id BIGINT PRIMARY KEY,
                numero TEXT,
                serie TEXT,
                data DATE,
                status TEXT,
                tags TEXT,
                transportadora TEXT,
                cliente TEXT,
                cidade TEXT,
                uf TEXT,
                volumes INTEGER,
                peso_liquido NUMERIC,
                peso_bruto NUMERIC,
                valor NUMERIC,
                redespacho TEXT,
                outgoing_list_id BIGINT,
                detalhe_lido BOOLEAN NOT NULL DEFAULT false,
                lido_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS transportadora_manual TEXT;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS reler_pendente BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS tipo_frete TEXT;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS perfil_fiscal TEXT;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS oculta_em TIMESTAMPTZ;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS oculta_por TEXT;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS transportadora_manual_por TEXT;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS incluida_manual TIMESTAMPTZ;
            ALTER TABLE notas_saida_envio ADD COLUMN IF NOT EXISTS incluida_por TEXT;
            CREATE INDEX IF NOT EXISTS idx_notas_saida_envio_data ON notas_saida_envio(data);
            CREATE TABLE IF NOT EXISTS envios_sync (id INTEGER PRIMARY KEY, ultimo_dia DATE, atualizado_em TIMESTAMPTZ);
            ALTER TABLE envios_sync ADD COLUMN IF NOT EXISTS releu_frete BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE envios_sync ADD COLUMN IF NOT EXISTS versao_copia INTEGER NOT NULL DEFAULT 0;
            CREATE TABLE IF NOT EXISTS envio_volumes_conferidos (
                id SERIAL PRIMARY KEY,
                envio_pedido_id INTEGER NOT NULL REFERENCES envio_pedidos(id) ON DELETE CASCADE,
                volume INTEGER NOT NULL,
                conferido_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                colaborador TEXT,
                UNIQUE (envio_pedido_id, volume)
            );
            CREATE TABLE IF NOT EXISTS envio_anexos (
                id SERIAL PRIMARY KEY,
                envio_id INTEGER NOT NULL REFERENCES envios(id) ON DELETE CASCADE,
                tipo TEXT NOT NULL,
                imagem_base64 TEXT NOT NULL,
                colaborador TEXT,
                criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );
            ALTER TABLE envio_anexos ADD COLUMN IF NOT EXISTS envio_pedido_id INTEGER;
            ALTER TABLE envios ENABLE ROW LEVEL SECURITY;
            ALTER TABLE envio_pedidos ENABLE ROW LEVEL SECURITY;
            ALTER TABLE notas_saida_envio ENABLE ROW LEVEL SECURITY;
            ALTER TABLE envio_volumes_conferidos ENABLE ROW LEVEL SECURITY;
            ALTER TABLE envio_anexos ENABLE ROW LEVEL SECURITY;
            DO $d$ BEGIN
                CREATE UNIQUE INDEX IF NOT EXISTS ux_envio_pedidos_nf ON envio_pedidos(nf_id) WHERE nf_id IS NOT NULL;
            EXCEPTION WHEN others THEN RAISE NOTICE 'ux_envio_pedidos_nf: %', SQLERRM;
            END $d$;
        `).catch((e) => { estruturaPromessa = null; throw e; });
    }
    return estruturaPromessa;
}

// ---- leitura da nota no Zen ------------------------------------------------
const primeiro = (...vs) => vs.find((v) => v != null && v !== '') ?? null;
const nomeDe = (o) => (o && typeof o === 'object'
    ? primeiro(o.fantasyName, o.name, o.tradeName, o.description, o.person?.fantasyName, o.person?.name)
    : (typeof o === 'string' ? o : null));
const num = (...vs) => { for (const v of vs) { const n = Number(v); if (v != null && v !== '' && Number.isFinite(n)) return n; } return null; };

// Os nomes dos campos da nota de saída no Zen não estão documentados: lê os mais prováveis.
function extrairDadosNota(nota) {
    const pessoa = nota.person || nota.customer || nota.recipient || nota.receiver || {};
    const endereco = nota.deliveryAddress || nota.shippingAddress || nota.personAddress || pessoa.address || pessoa.mainAddress
        || (Array.isArray(pessoa.addresses) ? pessoa.addresses[0] : null) || {};
    const cidade = primeiro(nomeDe(endereco.city), nomeDe(endereco.municipality), endereco.cityName, pessoa.city?.name, pessoa.cityName);
    const uf = primeiro(endereco.state?.abbreviation, endereco.state?.code, endereco.city?.state?.abbreviation, endereco.city?.state?.code,
        endereco.uf, endereco.stateAbbreviation, typeof endereco.state === 'string' ? endereco.state : null, pessoa.state?.abbreviation);
    const transporte = nota.transport || nota.shipping || nota.freight || {};
    const transportadora = primeiro(nomeDe(nota.personShipping), nomeDe(nota.carrier), nomeDe(nota.shippingCompany), nomeDe(nota.transporter),
        nomeDe(nota.shippingPerson), nomeDe(transporte.carrier), nomeDe(transporte.personShipping), nomeDe(transporte.transporter));
    const redespacho = primeiro(nomeDe(nota.redispatchCarrier), nomeDe(nota.personRedispatch), nomeDe(nota.redispatch), nomeDe(nota.redeliveryCarrier));
    const numero = primeiro(nota.number, nota.invoiceNumber, nota.documentNumber);
    return {
        nf_id: nota.id ?? null,
        numero: numero != null ? String(numero) : null,
        serie: primeiro(nota.invoiceSeries?.code, nota.series, nota.serie) != null ? String(primeiro(nota.invoiceSeries?.code, nota.series, nota.serie)) : null,
        data: nota.date ? String(nota.date).slice(0, 10) : (nota.issueDate ? String(nota.issueDate).slice(0, 10) : null),
        status: nota.status || null,
        tags: Array.isArray(nota.tags) ? nota.tags.join(',') : (nota.tags || null),
        transportadora: transportadora ? String(transportadora).trim() : null,
        perfil_fiscal: primeiro(nota.fiscalProfileOperation?.code, nota.fiscalProfileOperation?.description, nota.fiscalProfile?.code) != null
            ? String(primeiro(nota.fiscalProfileOperation?.code, nota.fiscalProfileOperation?.description, nota.fiscalProfile?.code)) : null,
        tipo_frete: primeiro(nota.freightType, transporte.freightType, nota.shippingType, nota.freightModality) != null
            ? String(primeiro(nota.freightType, transporte.freightType, nota.shippingType, nota.freightModality)).toUpperCase() : null,
        cliente: nomeDe(pessoa),
        cidade: cidade ? String(cidade) : null,
        uf: uf ? String(uf).slice(0, 2).toUpperCase() : null,
        volumes: num(nota.volumeQuantity, nota.volumesQuantity, nota.quantityVolumes, transporte.volumeQuantity, transporte.volumes),
        peso_liquido: num(nota.netWeight, nota.totalNetWeight, transporte.netWeight),
        peso_bruto: num(nota.grossWeight, nota.totalGrossWeight, transporte.grossWeight),
        valor: num(nota.totalValue, nota.invoiceTotal, nota.totalInvoiceValue, nota.total),
        redespacho: redespacho ? String(redespacho) : null,
        outgoing_list_id: nota.outgoingList?.id ?? null,
    };
}

// Peso líquido / bruto (03/12/2026): a nota de saída do Zen não traz o total pronto (o "Peso
// líquido" da tela do Zen é calculado pelos itens - mesmo achado de routes/frotas-nota.js).
// Soma quantidade x peso do produto (netWeightKg / grossWeightKg) de cada item. Em LOTE:
// uma consulta de itens para várias notas (invoice.id=in=(...)), paginada.
async function pesosDasNotas(nfIds) {
    const ids = [...new Set((nfIds || []).map(Number).filter((x) => Number.isSafeInteger(x) && x > 0))];
    const pesos = new Map();
    for (let i = 0; i < ids.length; i += 40) {
        const lote = ids.slice(i, i + 40);
        let pagina = 0;
        for (;;) {
            const r = await zenErpGet('/fiscal/outgoingInvoiceItem', { q: `invoice.id=in=(${lote.join(',')})`, max: 500, first: pagina * 500 });
            const itens = Array.isArray(r.data) ? r.data : (r.data?.data || []);
            for (const it of itens) {
                const nf = Number(it.invoice?.id ?? it.outgoingInvoice?.id);
                if (!nf) continue;
                const prod = it.productPacking?.product || it.product || {};
                const qtd = Number(it.quantity);
                if (!Number.isFinite(qtd)) continue;
                const p = pesos.get(nf) || { liquido: null, bruto: null };
                const liq = Number(prod.netWeightKg), bru = Number(prod.grossWeightKg);
                if (prod.netWeightKg != null && Number.isFinite(liq)) p.liquido = (p.liquido || 0) + liq * qtd;
                if (prod.grossWeightKg != null && Number.isFinite(bru)) p.bruto = (p.bruto || 0) + bru * qtd;
                pesos.set(nf, p);
            }
            if (itens.length < 500) break;
            pagina += 1;
        }
    }
    for (const p of pesos.values()) {
        if (p.liquido != null) p.liquido = Math.round(p.liquido * 1000) / 1000;
        if (p.bruto != null) p.bruto = Math.round(p.bruto * 1000) / 1000;
        if (p.bruto == null && p.liquido != null) p.bruto = p.liquido; // produto sem peso bruto: usa o líquido
    }
    return pesos;
}

// Preenche o peso das notas do envio que ainda estão sem peso (ou todas, com forcar). Nunca lança.
async function completarPesosDoEnvio(envioId, forcar = false) {
    try {
        const { rows } = await pool.query(
            `SELECT id, nf_id FROM envio_pedidos WHERE envio_id = $1 AND nf_id IS NOT NULL
               AND ($2 OR peso_liquido IS NULL OR peso_bruto IS NULL OR peso_liquido = 0)`, [envioId, forcar]);
        if (!rows.length) return;
        const pesos = await pesosDasNotas(rows.map((r) => r.nf_id));
        for (const l of rows) {
            const p = pesos.get(Number(l.nf_id));
            if (!p || (p.liquido == null && p.bruto == null)) continue;
            await pool.query(`UPDATE envio_pedidos SET peso_liquido = COALESCE($2, peso_liquido), peso_bruto = COALESCE($3, peso_bruto) WHERE id = $1`,
                [l.id, p.liquido, p.bruto]);
            await pool.query(`UPDATE notas_saida_envio SET peso_liquido = COALESCE($2, peso_liquido), peso_bruto = COALESCE($3, peso_bruto) WHERE nf_id = $1`,
                [l.nf_id, p.liquido, p.bruto]);
        }
    } catch (e) {
        console.warn('[envios] peso das notas:', e?.response?.data || e.message);
    }
}

async function lerDetalheNota(nfId) {
    const r = await zenErpGet(`/fiscal/outgoingInvoice/${nfId}`, {});
    return r.data?.data || r.data || null;
}

// Grava várias notas de uma vez (1 comando só - antes era 1 por nota e a tela demorava)
async function gravarNotas(lista, detalheLido, substituirTransporte = false) {
    const dados = lista.filter((d) => d && d.nf_id);
    if (!dados.length) return;
    await pool.query(
        `INSERT INTO notas_saida_envio (nf_id, numero, serie, data, status, tags, transportadora, tipo_frete, perfil_fiscal, cliente, cidade, uf, volumes,
                                        peso_liquido, peso_bruto, valor, redespacho, outgoing_list_id, detalhe_lido, lido_em)
         SELECT nf_id, numero, serie, data, status, tags, transportadora, tipo_frete, perfil_fiscal, cliente, cidade, uf, volumes,
                peso_liquido, peso_bruto, valor, redespacho, outgoing_list_id, $2, NOW()
           FROM jsonb_to_recordset($1::jsonb) AS x(nf_id bigint, numero text, serie text, data date, status text, tags text,
                transportadora text, tipo_frete text, perfil_fiscal text, cliente text, cidade text, uf text, volumes int, peso_liquido numeric, peso_bruto numeric,
                valor numeric, redespacho text, outgoing_list_id bigint)
         ON CONFLICT (nf_id) DO UPDATE SET numero = EXCLUDED.numero, serie = COALESCE(EXCLUDED.serie, notas_saida_envio.serie),
           data = COALESCE(EXCLUDED.data, notas_saida_envio.data), status = COALESCE(EXCLUDED.status, notas_saida_envio.status),
           tags = COALESCE(EXCLUDED.tags, notas_saida_envio.tags),
           transportadora = CASE WHEN $3 THEN EXCLUDED.transportadora ELSE COALESCE(EXCLUDED.transportadora, notas_saida_envio.transportadora) END,
           tipo_frete = CASE WHEN $3 THEN EXCLUDED.tipo_frete ELSE COALESCE(EXCLUDED.tipo_frete, notas_saida_envio.tipo_frete) END,
           perfil_fiscal = COALESCE(EXCLUDED.perfil_fiscal, notas_saida_envio.perfil_fiscal),
           cliente = COALESCE(EXCLUDED.cliente, notas_saida_envio.cliente),
           cidade = COALESCE(EXCLUDED.cidade, notas_saida_envio.cidade), uf = COALESCE(EXCLUDED.uf, notas_saida_envio.uf),
           volumes = COALESCE(EXCLUDED.volumes, notas_saida_envio.volumes),
           peso_liquido = COALESCE(EXCLUDED.peso_liquido, notas_saida_envio.peso_liquido),
           peso_bruto = COALESCE(EXCLUDED.peso_bruto, notas_saida_envio.peso_bruto),
           valor = COALESCE(EXCLUDED.valor, notas_saida_envio.valor),
           redespacho = CASE WHEN $3 THEN EXCLUDED.redespacho ELSE COALESCE(EXCLUDED.redespacho, notas_saida_envio.redespacho) END,
           outgoing_list_id = COALESCE(EXCLUDED.outgoing_list_id, notas_saida_envio.outgoing_list_id),
           detalhe_lido = notas_saida_envio.detalhe_lido OR EXCLUDED.detalhe_lido, lido_em = NOW()`,
        [JSON.stringify(dados), !!detalheLido, !!substituirTransporte]
    );
}
async function gravarNota(d, detalheLido) { await gravarNotas([d], detalheLido); }

// Copia do Zen as notas de saída, um dia por vez (igual à planilha de Faturamento: date=ge;date=le),
// desde o último dia já copiado (refaz sempre os 2 últimos) até hoje. Respeita um tempo máximo por
// chamada: o que não deu tempo continua na próxima. Depois lê por inteiro as notas novas (até 24).
// No máx. 1x a cada 2 min (o botão atualizar força).
const hojeSP = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const somarDias = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const VERSAO_COPIA = 2;
let sincronizando = null;
let ultimaSync = 0;
function sincronizarNotas({ forcar = false, orcamentoMs = 9000 } = {}) {
    if (sincronizando) return sincronizando;
    if (!forcar && Date.now() - ultimaSync < 2 * 60 * 1000) return Promise.resolve();
    const fim = Date.now() + orcamentoMs;
    sincronizando = (async () => {
        try {
            const { rows: [st] } = await pool.query(`SELECT ultimo_dia::text AS ultimo_dia, versao_copia FROM envios_sync WHERE id = 1`);
            const hoje = hojeSP();
            let dia = st?.ultimo_dia ? somarDias(st.ultimo_dia, -1) : FATURADOS_DESDE;
            // 02/12/2026: notas copiadas antes de existir o tipo de frete são relidas UMA vez (listagem desde o
            // início + detalhe de novo das que ficaram sem tipo de frete)
            // (02/12/2026: versão 2 = tipo de frete + perfil fiscal)
            if (st && (st.versao_copia || 0) < VERSAO_COPIA) {
                dia = FATURADOS_DESDE;
                await pool.query(`UPDATE notas_saida_envio SET detalhe_lido = false WHERE (tipo_frete IS NULL OR perfil_fiscal IS NULL) AND detalhe_lido`);
                // marca já e volta o "último dia" para o início: a releitura segue nas próximas chamadas como a cópia normal
                await pool.query(`UPDATE envios_sync SET versao_copia = $2, ultimo_dia = $1::date WHERE id = 1`, [FATURADOS_DESDE, VERSAO_COPIA]);
            }
            if (dia < FATURADOS_DESDE) dia = FATURADOS_DESDE;
            let completo = true;
            for (; dia <= hoje; dia = somarDias(dia, 1)) {
                if (Date.now() > fim) { completo = false; break; }
                const lista = [];
                for (let first = 0; first < 2000; first += 100) {
                    const r = await zenErpGet('/fiscal/outgoingInvoice', { q: `date=ge=${dia};date=le=${dia}`, first, max: 100 });
                    const pagina = r.data?.data || r.data || [];
                    if (!Array.isArray(pagina)) break;
                    lista.push(...pagina);
                    if (pagina.length < 100) break;
                }
                await gravarNotas(lista.filter((n) => n?.id).map(extrairDadosNota), false);
                await pool.query(
                    `INSERT INTO envios_sync (id, ultimo_dia, atualizado_em) VALUES (1, $1, NOW())
                     ON CONFLICT (id) DO UPDATE SET ultimo_dia = GREATEST(envios_sync.ultimo_dia, EXCLUDED.ultimo_dia), atualizado_em = NOW()`, [dia]);
            }
            const restante = fim - Date.now();
            if (restante > 1500) {
                const { rows: faltam } = await pool.query(
                    `SELECT nf_id FROM notas_saida_envio
                      WHERE NOT detalhe_lido AND numero IS NOT NULL AND data >= $1::date
                        AND NOT EXISTS (SELECT 1 FROM envio_pedidos ep WHERE ep.nf_id = notas_saida_envio.nf_id)
                      ORDER BY data DESC LIMIT 24`, [FATURADOS_DESDE]);
                let i = 0;
                const lidas = [];
                const trabalhador = async () => {
                    while (i < faltam.length && Date.now() < fim) {
                        const { nf_id: id } = faltam[i];
                        i += 1;
                        try { const d = await lerDetalheNota(id); if (d) lidas.push({ ...extrairDadosNota(d), nf_id: id }); }
                        catch (e) { console.warn(`[envios] detalhe da nota ${id}:`, e?.response?.status || e.message); }
                    }
                };
                await Promise.all([1, 2, 3, 4, 5, 6].map(trabalhador));
                await gravarNotas(lidas, true);
            }
            if (completo) ultimaSync = Date.now();
        } catch (e) {
            console.warn('[envios] sincronizar notas de saída:', e?.response?.data || e.message);
        } finally {
            sincronizando = null;
        }
    })();
    return sincronizando;
}

// Notas disponíveis (fora de envio) com a transportadora final: a da nota (ou a trocada à mão) — não usa a da ordem
const SQL_NOTAS = `
    SELECT n.nf_id, n.numero AS nf_numero, n.serie AS nf_serie, n.data, n.status, n.tags, n.perfil_fiscal,
           -- 07/12/2026 (pedido do Dhiefferton): a transportadora vem SÓ da nota (ou da troca manual), nunca da ordem
           COALESCE(NULLIF(TRIM(n.transportadora_manual), ''), NULLIF(TRIM(n.transportadora), ''),
                    CASE WHEN n.tipo_frete ~ '(RECIP|DESTIN|RECEIV)' THEN 'Próprio (cliente retira)' END,
                    'Sem transportadora') AS transportadora_nome,
           n.tipo_frete,
           n.transportadora AS transportadora_nota, n.transportadora_manual,
           COALESCE(n.cliente, p.cliente_nome) AS cliente_nome, n.cidade, n.uf,
           COALESCE(NULLIF((SELECT COUNT(*) FROM volumes_wms w WHERE w.pedido_id = p.id)::int, 0), n.volumes, p.volume_quantidade, NULLIF((SELECT COUNT(*) FROM volumes_conferidos v WHERE v.pedido_id = p.id)::int, 0)) AS volumes,
           n.peso_liquido, n.peso_bruto, n.valor, n.redespacho, p.id AS pedido_id, p.numero_erp
      FROM notas_saida_envio n
      LEFT JOIN LATERAL (SELECT * FROM pedidos p WHERE n.outgoing_list_id IS NOT NULL AND p.outgoing_list_id = n.outgoing_list_id
                          ORDER BY p.criado_em DESC LIMIT 1) p ON true`;

async function notasDisponiveis(ids = null) {
    const { rows } = await pool.query(
        `${SQL_NOTAS}
          WHERE n.numero IS NOT NULL AND (n.data >= $1::date OR n.incluida_manual IS NOT NULL) AND n.oculta_em IS NULL
            AND NOT EXISTS (SELECT 1 FROM envio_pedidos ep WHERE ep.nf_id = n.nf_id)
            AND ($2::bigint[] IS NULL OR n.nf_id = ANY($2::bigint[]))
          ORDER BY n.data, n.numero`,
        [FATURADOS_DESDE, ids]
    );
    // 02/12/2026: nota sem transportadora com frete por conta do EMITENTE não entra
    const emitenteSemTransp = (n) => !String(n.transportadora_manual || '').trim() && !String(n.transportadora_nota || '').trim()
        && /ISSUER|EMIT|SENDER/.test(String(n.tipo_frete || ''));
    return rows.filter((n) => !emitenteSemTransp(n) && !perfilFora(n.perfil_fiscal) && !STATUS_FORA.test(String(n.status || '')) && !MARKETPLACE.test(String(n.tags || ''))
        && !foraDoEnvio(n.transportadora_nome));
}

async function inserirNotas(envioId, notaIds) {
    const notas = await notasDisponiveis(notaIds);
    const inseridas = [];
    for (const n of notas) {
        const { rows } = await pool.query(
            `INSERT INTO envio_pedidos (envio_id, pedido_id, numero_erp, cliente_nome, nf_id, nf_numero, nf_serie, cidade, uf, volumes,
                                        peso_liquido, peso_bruto, valor, redespacho, nota_lida_em)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())
             ON CONFLICT DO NOTHING RETURNING id`,
            [envioId, n.pedido_id, n.numero_erp, n.cliente_nome, n.nf_id, n.nf_numero, n.nf_serie, n.cidade, n.uf, n.volumes,
             n.peso_liquido, n.peso_bruto, n.valor, n.redespacho]
        ).catch((e) => { if (e.code === '23505') return { rows: [] }; throw e; });
        if (rows[0]) inseridas.push(rows[0].id);
    }
    await volumesWms.vincularVolumesNasLinhas(inseridas);
    return inseridas;
}

async function detalhar(id) {
    const { rows: [envio] } = await pool.query(`SELECT * FROM envios WHERE id = $1`, [id]);
    if (!envio) return null;
    const { rows: pedidos } = await pool.query(
        `SELECT ep.*, ep.id AS linha_id,
                COALESCE((SELECT array_agg(v.volume ORDER BY v.volume) FROM envio_volumes_conferidos v WHERE v.envio_pedido_id = ep.id), '{}') AS volumes_conferidos,
                COALESCE((SELECT json_agg(json_build_object('codigo', w.codigo, 'numero', w.numero, 'total', w.total,
                                  'conferido', EXISTS (SELECT 1 FROM envio_volumes_conferidos c WHERE c.envio_pedido_id = ep.id AND c.volume = w.numero))
                                  ORDER BY w.numero)
                            FROM volumes_wms w WHERE w.envio_pedido_id = ep.id), '[]'::json) AS volumes_lista,
                COALESCE((SELECT json_agg(a.id ORDER BY a.id) FROM envio_anexos a WHERE a.envio_pedido_id = ep.id), '[]'::json) AS fotos
           FROM envio_pedidos ep
          WHERE ep.envio_id = $1
          ORDER BY ep.nf_numero NULLS LAST, ep.numero_erp`,
        [id]
    );
    const { rows: anexos } = await pool.query(`SELECT id, tipo, criado_em FROM envio_anexos WHERE envio_id = $1 ORDER BY id`, [id]);
    return { ...envio, pedidos, anexos };
}

const ehAberto = (envio) => envio && envio.status === 'aberto';
const quem = (req) => req.usuario?.nome || req.usuario?.email || null;
const listaNumeros = (v) => (Array.isArray(v) ? v.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0) : []);

router.use(async (req, res, next) => {
    try { await garantirEstrutura(); await volumesWms.garantirTabela(); next(); }
    catch (erro) { console.error('[envios] estrutura:', erro.message); res.status(500).json({ erro: 'Não consegui preparar as tabelas de envio.' }); }
});

router.get('/disponiveis', async (req, res) => {
    try {
        await sincronizarNotas({ forcar: req.query.atualizar === '1' });
        const notas = await notasDisponiveis();
        res.json(notas.map(({ status, tags, ...n }) => n));
    } catch (erro) {
        console.error('[envios] disponiveis:', erro);
        res.status(500).json({ erro: 'Falha ao listar as notas disponíveis.' });
    }
});

// POST /envios/disponiveis/reler { iniciar? } — botão "Reler notas" (07/12/2026): lê de novo no Zen, nota por nota,
// as notas da lista "Montar envio" (fora de envio, só de ONTEM e HOJE, para não pesar) e grava o que está na nota AGORA
// (transportadora, tipo de frete, redespacho - inclusive se ficou em branco). Em partes: chamar até faltam = 0.
router.post('/disponiveis/reler', async (req, res) => {
    try {
        if (req.body?.iniciar) {
            const ontem = somarDias(hojeSP(), -1); // dia anterior e o dia atual (horário de Brasília)
            await pool.query(
                `UPDATE notas_saida_envio n SET reler_pendente = true
                  WHERE n.numero IS NOT NULL AND n.data >= GREATEST($1::date, $2::date)
                    AND NOT EXISTS (SELECT 1 FROM envio_pedidos ep WHERE ep.nf_id = n.nf_id)`, [FATURADOS_DESDE, ontem]);
        }
        const fim = Date.now() + 8500;
        const { rows: lote } = await pool.query(`SELECT nf_id FROM notas_saida_envio WHERE reler_pendente ORDER BY data DESC, nf_id DESC LIMIT 60`);
        let i = 0;
        const lidas = [], falhas = [], feitas = [];
        const trabalhador = async () => {
            while (i < lote.length && Date.now() < fim) {
                const { nf_id: id } = lote[i];
                i += 1;
                try { const d = await lerDetalheNota(id); if (d) lidas.push({ ...extrairDadosNota(d), nf_id: id }); feitas.push(id); }
                catch (e) { falhas.push(id); console.warn(`[envios] reler nota ${id}:`, e?.response?.status || e.message); }
            }
        };
        await Promise.all([1, 2, 3, 4, 5, 6].map(trabalhador));
        await gravarNotas(lidas, true, true);
        // lidas e as que falharam saem da fila (falha não trava o botão; dá para reler de novo)
        const ids = [...feitas, ...falhas];
        if (ids.length) await pool.query(`UPDATE notas_saida_envio SET reler_pendente = false WHERE nf_id = ANY($1::bigint[])`, [ids]);
        const { rows: [f] } = await pool.query(`SELECT COUNT(*)::int AS n FROM notas_saida_envio WHERE reler_pendente`);
        res.json({ lidas: lidas.length, falhas: falhas.length, faltam: f.n });
    } catch (erro) {
        console.error('[envios] reler notas:', erro);
        res.status(500).json({ erro: 'Falha ao reler as notas no Zen.' });
    }
});

router.get('/', async (req, res) => {
    try {
        const status = String(req.query.status || 'recentes');
        // Busca (09/12/2026): nº do envio, transportadora, nota fiscal, ordem/pedido ou cliente - em todos os envios
        const q = String(req.query.q || '').trim().slice(0, 80);
        const termo = q ? `%${q.replace(/[%_]/g, '')}%` : null;
        const numeroEnvio = /^\d+$/.test(q) ? Number(q) : null;
        const { rows } = await pool.query(
            `SELECT e.*, COUNT(ep.id)::int AS total_ordens, COALESCE(SUM(ep.volumes), 0)::int AS total_volumes,
                    COALESCE(SUM(ep.valor), 0)::float AS total_valor,
                    CASE WHEN $2::text IS NULL THEN NULL ELSE
                      (SELECT string_agg(DISTINCT 'NF ' || x.nf_numero || COALESCE(' · ' || x.cliente_nome, ''), ', ')
                         FROM envio_pedidos x WHERE x.envio_id = e.id
                          AND (x.nf_numero ILIKE $2 OR x.numero_erp ILIKE $2 OR x.cliente_nome ILIKE $2)) END AS achado
               FROM envios e LEFT JOIN envio_pedidos ep ON ep.envio_id = e.id
              WHERE (CASE WHEN $2::text IS NOT NULL THEN
                       e.id = $3::int OR e.transportadora_nome ILIKE $2 OR e.observacao ILIKE $2 OR e.motorista_nome ILIKE $2 OR e.placa ILIKE $2
                       OR EXISTS (SELECT 1 FROM envio_pedidos x WHERE x.envio_id = e.id
                                   AND (x.nf_numero ILIKE $2 OR x.numero_erp ILIKE $2 OR x.cliente_nome ILIKE $2))
                     ELSE ($1 = 'todos' OR ($1 = 'recentes' AND (e.status = 'aberto' OR e.criado_em > NOW() - INTERVAL '30 days')) OR e.status = $1) END)
              GROUP BY e.id
              ORDER BY e.id DESC
              LIMIT 200`,
            [status, termo, numeroEnvio]
        );
        res.json(rows);
    } catch (erro) {
        console.error('[envios] listar:', erro);
        res.status(500).json({ erro: 'Falha ao listar os envios.' });
    }
});

router.post('/', async (req, res) => {
    const transportadora = String(req.body?.transportadora || '').trim();
    const ids = listaNumeros(req.body?.notaIds);
    if (!transportadora) return res.status(400).json({ erro: 'Informe a transportadora.' });
    if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos uma nota.' });
    try {
        const { rows: [envio] } = await pool.query(
            `INSERT INTO envios (transportadora_nome, observacao, criado_por) VALUES ($1, $2, $3) RETURNING id`,
            [transportadora, req.body?.observacao || null, quem(req)]
        );
        const inseridas = await inserirNotas(envio.id, ids);
        if (!inseridas.length) {
            await pool.query(`DELETE FROM envios WHERE id = $1`, [envio.id]);
            return res.status(409).json({ erro: 'Essas notas já estão em outro envio (ou não estão mais disponíveis).' });
        }
        await completarPesosDoEnvio(envio.id);
        res.status(201).json(await detalhar(envio.id));
    } catch (erro) {
        console.error('[envios] criar:', erro);
        res.status(500).json({ erro: 'Falha ao criar o envio.' });
    }
});

// Lista de transportadoras para "Transferir nota" (as das notas, dos envios e Tekweld)
const TRANSPORTADORAS_FIXAS = String(process.env.ENVIOS_TRANSPORTADORAS_EXTRAS || 'Tekweld').split(',').map((t) => t.trim()).filter(Boolean);
router.get('/transportadoras', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT nome FROM (
                SELECT NULLIF(TRIM(transportadora), '') AS nome FROM notas_saida_envio
                UNION SELECT NULLIF(TRIM(transportadora_manual), '') FROM notas_saida_envio
                UNION SELECT NULLIF(TRIM(transportadora_nome), '') FROM envios
                UNION SELECT NULLIF(TRIM(transportadora_nome), '') FROM pedidos WHERE criado_em > NOW() - INTERVAL '120 days'
             ) t WHERE nome IS NOT NULL`);
        const nomes = new Map();
        [...TRANSPORTADORAS_FIXAS, ...rows.map((r) => r.nome)].forEach((n) => { const k = semAcento(n); if (!nomes.has(k)) nomes.set(k, n); });
        res.json([...nomes.values()].sort((a, b) => a.localeCompare(b, 'pt-BR')));
    } catch (erro) {
        console.error('[envios] transportadoras:', erro);
        res.status(500).json({ erro: 'Falha ao listar as transportadoras.' });
    }
});

// Transferir a nota para outra transportadora (só no WMS; vazio = volta para a da nota)
router.post('/notas/:nfId(\\d+)/transportadora', async (req, res) => {
    try {
        const nome = String(req.body?.transportadora || '').trim().slice(0, 150) || null;
        const { rowCount } = await pool.query(
            `UPDATE notas_saida_envio SET transportadora_manual = $2, transportadora_manual_por = $3 WHERE nf_id = $1`,
            [req.params.nfId, nome, nome ? quem(req) : null]);
        if (!rowCount) return res.status(404).json({ erro: 'Nota não encontrada.' });
        res.json({ nfId: Number(req.params.nfId), transportadora: nome });
    } catch (erro) {
        console.error('[envios] transferir:', erro);
        res.status(500).json({ erro: 'Falha ao transferir a nota.' });
    }
});

// Ocultar notas da lista "Montar envio" (02/12/2026) / mostrar de novo. { nfIds: [...], ocultar: true|false }
router.post('/notas/ocultar', async (req, res) => {
    try {
        const ids = listaNumeros(req.body?.nfIds);
        if (!ids.length) return res.status(400).json({ erro: 'Informe as notas.' });
        const ocultar = req.body?.ocultar !== false;
        const { rowCount } = await pool.query(
            `UPDATE notas_saida_envio SET oculta_em = CASE WHEN $2 THEN NOW() END, oculta_por = CASE WHEN $2 THEN $3 END
              WHERE nf_id = ANY($1::bigint[])`, [ids, ocultar, quem(req)]);
        res.json({ alteradas: rowCount, ocultar });
    } catch (erro) {
        console.error('[envios] ocultar:', erro);
        res.status(500).json({ erro: 'Falha ao ocultar as notas.' });
    }
});

// POST /envios/notas/buscar { numero } — "Adicionar nota antiga" (09/12/2026, pedido do Dhiefferton):
// busca no Zen SÓ essa nota (mesmo de antes de ENVIOS_FATURADOS_DESDE), grava e põe na lista do Montar envio.
router.post('/notas/buscar', async (req, res) => {
    const numero = String(req.body?.numero || '').replace(/\D/g, '');
    if (!numero) return res.status(400).json({ erro: 'Informe o número da nota.' });
    try {
        const r = await zenErpGet('/fiscal/outgoingInvoice', { q: `number==${numero}`, first: 0, max: 20 });
        const achadas = (r.data?.data || r.data || []).filter((n) => n?.id && String(primeiro(n.number, n.invoiceNumber, n.documentNumber)) === numero);
        if (!achadas.length) return res.status(404).json({ erro: `Não achei a nota ${numero} no Zen.` });
        const lidas = [];
        for (const n of achadas) {
            const d = await lerDetalheNota(n.id).catch(() => null);
            lidas.push({ ...extrairDadosNota(d || n), nf_id: n.id });
        }
        await gravarNotas(lidas, true, true);
        const ids = lidas.map((d) => d.nf_id);
        await pool.query(`UPDATE notas_saida_envio SET incluida_manual = NOW(), incluida_por = $2, oculta_em = NULL, oculta_por = NULL
                           WHERE nf_id = ANY($1::bigint[])`, [ids, quem(req)]);
        const { rows: emEnvio } = await pool.query(
            `SELECT ep.nf_id, ep.envio_id, e.status, e.transportadora_nome FROM envio_pedidos ep JOIN envios e ON e.id = ep.envio_id WHERE ep.nf_id = ANY($1::bigint[])`, [ids]);
        if (emEnvio.length) {
            const e = emEnvio[0];
            return res.status(409).json({ erro: `A nota ${numero} já está no envio #${e.envio_id} (${e.transportadora_nome}, ${e.status}).` });
        }
        const disponiveis = await notasDisponiveis(ids);
        if (!disponiveis.length) {
            const d = lidas[0];
            const motivo = STATUS_FORA.test(String(d.status || '')) ? `a nota está com status ${d.status} no Zen`
                : MARKETPLACE.test(String(d.tags || '')) ? 'é nota de marketplace'
                : perfilFora(d.perfil_fiscal) ? 'é nota de baixa de estoque'
                : foraDoEnvio(d.transportadora) ? `a transportadora (${d.transportadora}) não entra em envio`
                : (!String(d.transportadora || '').trim() && /ISSUER|EMIT|SENDER/.test(String(d.tipo_frete || ''))) ? 'está sem transportadora e com frete por conta do emitente'
                : 'ela não passa nas regras da lista';
            return res.status(422).json({ erro: `Achei a nota ${numero}, mas ela não entra no Montar envio: ${motivo}.` });
        }
        const n = disponiveis[0];
        res.json({ ok: true, nota: { nf_id: n.nf_id, nf_numero: n.nf_numero, data: n.data, cliente_nome: n.cliente_nome, transportadora_nome: n.transportadora_nome } });
    } catch (erro) {
        console.error('[envios] buscar nota:', erro?.response?.data || erro);
        res.status(502).json({ erro: `Falha ao buscar a nota no Zen: ${erro?.response?.data?.message || erro.message}` });
    }
});

// Notas ocultas (para mostrar de novo)
router.get('/notas/ocultas', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT nf_id, numero AS nf_numero, cliente AS cliente_nome, data, oculta_em, oculta_por FROM notas_saida_envio
              WHERE oculta_em IS NOT NULL AND data >= $1::date ORDER BY oculta_em DESC LIMIT 300`, [FATURADOS_DESDE]);
        res.json(rows);
    } catch (erro) {
        res.status(500).json({ erro: 'Falha ao listar as notas ocultas.' });
    }
});

// Coletor: envios abertos com o andamento da conferência
router.get('/coletor/fila', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT e.id, e.transportadora_nome, e.status, e.criado_em,
                    COUNT(ep.id)::int AS total_notas,
                    COALESCE(SUM(GREATEST(COALESCE(ep.volumes, 1), 1)), 0)::int AS total_volumes,
                    (SELECT COUNT(*) FROM envio_volumes_conferidos v JOIN envio_pedidos x ON x.id = v.envio_pedido_id WHERE x.envio_id = e.id)::int AS conferidos
               FROM envios e LEFT JOIN envio_pedidos ep ON ep.envio_id = e.id
              WHERE e.status = 'aberto'
              GROUP BY e.id
              ORDER BY e.id`
        );
        res.json(rows);
    } catch (erro) {
        console.error('[envios] coletor/fila:', erro);
        res.status(500).json({ erro: 'Falha ao listar os envios.' });
    }
});

// Diagnóstico: JSON cru da nota no Zen (para acertar nomes de campos)
router.get('/nota-bruta/:nfId(\\d+)', async (req, res) => {
    try {
        const nota = await lerDetalheNota(req.params.nfId);
        res.json({ extraido: nota ? extrairDadosNota(nota) : null, nota });
    } catch (erro) {
        res.status(502).json({ erro: erro?.response?.data || erro.message });
    }
});

router.get('/:id(\\d+)', async (req, res) => {
    try {
        const envio = await detalhar(parseInt(req.params.id, 10));
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        res.json(envio);
    } catch (erro) {
        console.error('[envios] detalhar:', erro);
        res.status(500).json({ erro: 'Falha ao abrir o envio.' });
    }
});

router.post('/:id(\\d+)/pedidos', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'Só dá para mexer em envio aberto.' });
        const ids = listaNumeros(req.body?.notaIds);
        if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos uma nota.' });
        await inserirNotas(id, ids);
        await pool.query(`UPDATE envios SET atualizado_em = NOW() WHERE id = $1`, [id]);
        await completarPesosDoEnvio(id);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] acrescentar:', erro);
        res.status(500).json({ erro: 'Falha ao acrescentar as notas.' });
    }
});

router.delete('/:id(\\d+)/pedidos/:linhaId(\\d+)', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'Só dá para mexer em envio aberto.' });
        const linhaId = parseInt(req.params.linhaId, 10);
        if (!envio.pedidos.some((p) => p.id === linhaId)) return res.status(404).json({ erro: 'Nota não está neste envio.' });
        await volumesWms.desvincularVolumes([linhaId]);
        await pool.query(`DELETE FROM envio_pedidos WHERE envio_id = $1 AND id = $2`, [id, linhaId]);
        await pool.query(`UPDATE envios SET atualizado_em = NOW() WHERE id = $1`, [id]);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] retirar:', erro);
        res.status(500).json({ erro: 'Falha ao tirar a nota do envio.' });
    }
});

router.post('/:id(\\d+)/atualizar-notas', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { rows } = await pool.query(`SELECT id, nf_id FROM envio_pedidos WHERE envio_id = $1 AND nf_id IS NOT NULL`, [id]);
        let i = 0;
        const trabalhador = async () => {
            while (i < rows.length) {
                const l = rows[i];
                i += 1;
                try {
                    const nota = await lerDetalheNota(l.nf_id);
                    if (!nota) continue;
                    const d = extrairDadosNota(nota);
                    await gravarNota({ ...d, nf_id: l.nf_id }, true);
                    await pool.query(
                        `UPDATE envio_pedidos SET nf_numero = COALESCE($2, nf_numero), cidade = COALESCE($3, cidade), uf = COALESCE($4, uf),
                                volumes = COALESCE($5, volumes), peso_liquido = COALESCE($6, peso_liquido), peso_bruto = COALESCE($7, peso_bruto),
                                valor = COALESCE($8, valor), redespacho = COALESCE($9, redespacho), cliente_nome = COALESCE($10, cliente_nome),
                                nota_erro = NULL, nota_lida_em = NOW()
                          WHERE id = $1`,
                        [l.id, d.numero, d.cidade, d.uf, d.volumes, d.peso_liquido, d.peso_bruto, d.valor, d.redespacho, d.cliente]);
                } catch (e) {
                    await pool.query(`UPDATE envio_pedidos SET nota_erro = 'Zen indisponível ao ler a nota', nota_lida_em = NOW() WHERE id = $1`, [l.id]);
                }
            }
        };
        await Promise.all([trabalhador(), trabalhador(), trabalhador(), trabalhador()]);
        await completarPesosDoEnvio(id, true);
        res.json(await detalhar(id));
    } catch (erro) {
        console.error('[envios] atualizar-notas:', erro);
        res.status(500).json({ erro: 'Falha ao ler as notas no Zen.' });
    }
});

// Coletor: bipagem do QR da etiqueta de volume: "<envio>-<NF ou OS<ordem>>-<volume>" (ex.: 000012-154012-3)
router.post('/:id(\\d+)/conferir', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'Este envio não está aberto.' });
        const codigo = String(req.body?.codigo || '').trim();
        // Etiqueta nova (02/12/2026): código único do volume (V0000123)
        if (/^v\d{3,}$/i.test(codigo)) {
            const { rows: [vol] } = await pool.query(
                `SELECT w.numero, w.total, w.envio_pedido_id, ep.envio_id, ep.nf_numero, ep.numero_erp
                   FROM volumes_wms w LEFT JOIN envio_pedidos ep ON ep.id = w.envio_pedido_id
                  WHERE w.codigo = $1`, [codigo.toUpperCase()]);
            if (!vol) return res.status(404).json({ erro: `Volume ${codigo.toUpperCase()} não encontrado.` });
            if (!vol.envio_pedido_id) return res.status(409).json({ erro: `O volume ${codigo.toUpperCase()} (ordem ${vol.numero_erp || '—'}) não está em nenhum envio.` });
            if (vol.envio_id !== id) return res.status(409).json({ erro: `O volume ${codigo.toUpperCase()} é do envio ${String(vol.envio_id).padStart(6, '0')}, não deste.` });
            const { rowCount } = await pool.query(
                `INSERT INTO envio_volumes_conferidos (envio_pedido_id, volume, colaborador) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                [vol.envio_pedido_id, vol.numero, quem(req)]);
            return res.json({ jaConferido: rowCount === 0, nf: vol.nf_numero || `ordem ${vol.numero_erp}`, volume: vol.numero, total: vol.total,
                codigo: codigo.toUpperCase(), envio: await detalhar(id) });
        }
        const m = /^(\d{1,9})-(.+)-(\d{1,4})$/.exec(codigo);
        if (!m) return res.status(400).json({ erro: `"${codigo}" não é uma etiqueta de volume do WMS.` });
        if (Number(m[1]) !== id) return res.status(409).json({ erro: `Esta etiqueta é do envio ${m[1].padStart(6, '0')}, não deste.` });
        const doc = m[2];
        const volume = Number(m[3]);
        const linha = envio.pedidos.find((p) => (p.nf_numero && String(p.nf_numero) === doc) || (p.numero_erp && `OS${p.numero_erp}` === doc));
        if (!linha) return res.status(404).json({ erro: `A nota ${doc} não está neste envio.` });
        const total = Math.max(1, Number(linha.volumes) || 1);
        if (volume < 1 || volume > total) return res.status(400).json({ erro: `Volume ${volume} não existe (a nota ${doc} tem ${total}).` });
        const { rowCount } = await pool.query(
            `INSERT INTO envio_volumes_conferidos (envio_pedido_id, volume, colaborador) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [linha.id, volume, quem(req)]);
        const atualizado = await detalhar(id);
        res.json({ jaConferido: rowCount === 0, nf: doc, volume, total, envio: atualizado });
    } catch (erro) {
        console.error('[envios] conferir:', erro);
        res.status(500).json({ erro: 'Falha ao conferir o volume.' });
    }
});

router.post('/:id(\\d+)/saida', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        const total = envio.pedidos.reduce((t, p) => t + Math.max(1, Number(p.volumes) || 1), 0);
        const conferidos = envio.pedidos.reduce((t, p) => t + (p.volumes_conferidos || []).length, 0);
        const { rowCount } = await pool.query(
            `UPDATE envios SET status = 'saiu', motorista_nome = $2, placa = $3, coleta = $4, data_saida = NOW(),
                    saida_por = $5, saida_parcial = $6, atualizado_em = NOW()
              WHERE id = $1 AND status = 'aberto'`,
            [id, req.body?.motorista || null, req.body?.placa ? String(req.body.placa).toUpperCase() : null, req.body?.coleta || null,
             quem(req), conferidos < total]
        );
        if (!rowCount) return res.status(400).json({ erro: 'Envio não está aberto.' });
        const detalhe = await detalhar(id);
        // Cliente que retira (Próprio nominal): conclui os cards no Operações pela NF (03/12/2026)
        let entrega = null;
        try { entrega = await require('../lib/operacoes-entrega').avisarEntrega(detalhe); } catch { /* nunca trava a saída */ }
        res.json({ ...detalhe, entrega_operacoes: entrega });
    } catch (erro) {
        console.error('[envios] saida:', erro);
        res.status(500).json({ erro: 'Falha ao registrar a saída.' });
    }
});

router.post('/:id(\\d+)/anexo', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const tipo = ['carga', 'minuta_impressa'].includes(req.body?.tipo) ? req.body.tipo : null;
        const img = String(req.body?.imagemBase64 || '');
        if (!tipo || !/^data:image\/(jpeg|png|webp);base64,/.test(img)) return res.status(400).json({ erro: 'Informe tipo e imagemBase64.' });
        const { rows: [e] } = await pool.query(`SELECT id FROM envios WHERE id = $1`, [id]);
        if (!e) return res.status(404).json({ erro: 'Envio não encontrado.' });
        const { rows: [a] } = await pool.query(
            `INSERT INTO envio_anexos (envio_id, tipo, imagem_base64, colaborador) VALUES ($1, $2, $3, $4) RETURNING id`, [id, tipo, img, quem(req)]);
        res.status(201).json({ id: a.id });
    } catch (erro) {
        console.error('[envios] anexo:', erro);
        res.status(500).json({ erro: 'Falha ao salvar a foto.' });
    }
});

// Corrigir a quantidade de volumes de uma nota (envio aberto). Volumes antigos (sem código) ganham os códigos.
router.post('/:id(\\d+)/pedidos/:linhaId(\\d+)/volumes', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const linhaId = parseInt(req.params.linhaId, 10);
        const quantidade = Number(req.body?.quantidade);
        if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 500) return res.status(400).json({ erro: 'Informe a quantidade de volumes (1 a 500).' });
        const envio = await detalhar(id);
        if (!envio) return res.status(404).json({ erro: 'Envio não encontrado.' });
        if (!ehAberto(envio)) return res.status(400).json({ erro: 'O envio já saiu: reabra o envio para corrigir os volumes.' });
        if (!envio.pedidos.some((p) => p.id === linhaId)) return res.status(404).json({ erro: 'Nota não está neste envio.' });
        await volumesWms.vincularVolumesNasLinhas([linhaId]); // nota antiga sem volumes com código: cria antes
        const r = await volumesWms.ajustarVolumesDaLinha(linhaId, quantidade);
        await pool.query(`UPDATE envios SET atualizado_em = NOW() WHERE id = $1`, [id]);
        res.json({ ...r, envio: await detalhar(id) });
    } catch (erro) {
        console.error('[envios] corrigir volumes:', erro);
        res.status(500).json({ erro: 'Falha ao corrigir os volumes.' });
    }
});

// Foto da conferência dentro de cada nota (como na conferência antiga). Também vai para as fotos de
// conferência da ordem (pedidos.fotos_conferencia_base64), quando a nota tem ordem no WMS.
router.post('/:id(\\d+)/pedidos/:linhaId(\\d+)/foto', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const linhaId = parseInt(req.params.linhaId, 10);
        const img = String(req.body?.imagemBase64 || '');
        if (!/^data:image\/(jpeg|png|webp);base64,/.test(img)) return res.status(400).json({ erro: 'Envie a foto (imagemBase64).' });
        const { rows: [l] } = await pool.query(`SELECT id, pedido_id FROM envio_pedidos WHERE id = $1 AND envio_id = $2`, [linhaId, id]);
        if (!l) return res.status(404).json({ erro: 'Nota não está neste envio.' });
        const { rows: [a] } = await pool.query(
            `INSERT INTO envio_anexos (envio_id, envio_pedido_id, tipo, imagem_base64, colaborador) VALUES ($1, $2, 'conferencia', $3, $4) RETURNING id`,
            [id, linhaId, img, quem(req)]);
        if (l.pedido_id) {
            await pool.query(
                `UPDATE pedidos SET fotos_conferencia_base64 = COALESCE(fotos_conferencia_base64, '[]'::jsonb) || jsonb_build_array($2::text) WHERE id = $1`,
                [l.pedido_id, img]).catch((e) => console.warn('[envios] foto na ordem:', e.message));
        }
        res.status(201).json({ id: a.id });
    } catch (erro) {
        console.error('[envios] foto da nota:', erro);
        res.status(500).json({ erro: 'Falha ao salvar a foto.' });
    }
});

router.get('/anexos/:anexoId(\\d+)', async (req, res) => {
    try {
        const { rows: [a] } = await pool.query(`SELECT imagem_base64 FROM envio_anexos WHERE id = $1`, [req.params.anexoId]);
        if (!a) return res.status(404).json({ erro: 'Foto não encontrada.' });
        res.json({ imagemBase64: a.imagem_base64 });
    } catch (erro) {
        res.status(500).json({ erro: 'Falha ao abrir a foto.' });
    }
});

router.post('/:id(\\d+)/reabrir', async (req, res) => {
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

router.post('/:id(\\d+)/cancelar', async (req, res) => {
    let cliente;
    try {
        cliente = await pool.connect();
        const id = parseInt(req.params.id, 10);
        await cliente.query('BEGIN');
        const { rowCount } = await cliente.query(
            `UPDATE envios SET status = 'cancelado', atualizado_em = NOW() WHERE id = $1 AND status = 'aberto'`, [id]);
        if (!rowCount) { await cliente.query('ROLLBACK'); return res.status(400).json({ erro: 'Só dá para cancelar envio aberto.' }); }
        await cliente.query(`DELETE FROM volumes_wms WHERE pedido_id IS NULL AND envio_pedido_id IN (SELECT id FROM envio_pedidos WHERE envio_id = $1)`, [id]);
        await cliente.query(`UPDATE volumes_wms SET envio_pedido_id = NULL WHERE envio_pedido_id IN (SELECT id FROM envio_pedidos WHERE envio_id = $1)`, [id]);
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

module.exports = router;
module.exports.extrairDadosNota = extrairDadosNota;
