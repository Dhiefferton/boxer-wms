// ============================================================
// erp/sankhya.js — Adaptador Sankhya da camada única do ERP (homologação, 22/12/2026)
// ============================================================
// Devolve os dados no MESMO formato do adaptador do Zen (erp/zen.js), para as telas e rotas
// não mudarem. Assunto que ainda não existe aqui continua bloqueado com o aviso da homologação.
//
// Notas de entrada (Recebimento NF, Frotas/Cubagem): CabecalhoNota TIPMOV 'C'. Importação =
// TOP 1408 (COMPRA - NACIONALIZAÇÃO), que é o "fiscalProfilePerson 1164 (exterior)" do Zen.
// Ids: o WMS guarda o id do ERP em colunas BIGINT únicas que já têm ids do Zen. Para não
// misturar, o id da nota é 9.000.000.000 + NUNOTA e o do item 9.000.000.000.000 + NUNOTA*1000 +
// SEQUENCIA. Os filtros que chegam no formato do Zen (q) são traduzidos aqui.
// ============================================================
const sankhya = require('../lib/sankhya');

const TOP_IMPORTACAO = 1408;
const FISCAL_PROFILE_PERSON_EXTERIOR = 1164;
const BASE_NOTA = 9000000000;
const BASE_ITEM = 9000000000000;

const nunotaDe = (id) => { const n = Number(id); return n > BASE_NOTA ? n - BASE_NOTA : n; };
const idNota = (nunota) => BASE_NOTA + Number(nunota);
const idItem = (nunota, seq) => BASE_ITEM + Number(nunota) * 1000 + Number(seq);
const numero = (v) => (v == null || v === '' ? null : Number(v));
const positivo = (v) => (Number(v) > 0 ? Number(v) : null);
const inteiros = (lista) => [...new Set(lista.map((v) => Math.trunc(Number(v))).filter((v) => Number.isFinite(v) && v > 0))];
const STATUS = { L: 'Confirmada', A: 'Em andamento', P: 'Pendente' };

// "30/09/2026" ou "30/09/2026 10:06:51" -> ISO (horário de Brasília)
function dataIso(v) {
    const m = String(v || '').match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
    return m ? `${m[3]}-${m[2]}-${m[1]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}-03:00` : null;
}
function dataSankhya(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function semSuporte(q) {
    const e = new Error(`Homologação: este filtro de nota de entrada ainda não foi ligado no Sankhya (${q || 'sem filtro'}).`);
    e.status = 409; e.homologacao = true;
    return e;
}

const CAMPOS_NOTA = ['NUNOTA', 'NUMNOTA', 'CODPARC', 'DTNEG', 'VLRNOTA', 'STATUSNOTA', 'CODTIPOPER', 'OBSERVACAO'];

async function nomesParceiros(codigos) {
    const lista = inteiros(codigos);
    if (!lista.length) return new Map();
    const linhas = await sankhya.carregarTudo('Parceiro', { criterio: `this.CODPARC IN (${lista.join(',')})`, campos: ['CODPARC', 'NOMEPARC', 'RAZAOSOCIAL'] }, 5);
    return new Map(linhas.map((p) => [String(p.CODPARC), p.NOMEPARC || p.RAZAOSOCIAL || null]));
}

// Cabeçalho do Sankhya -> nota no formato do Zen
async function montarNotas(linhas) {
    const nomes = await nomesParceiros(linhas.map((l) => l.CODPARC));
    return linhas.map((l) => ({
        id: idNota(l.NUNOTA),
        nunota: Number(l.NUNOTA),
        number: l.NUMNOTA != null ? String(l.NUMNOTA) : null,
        date: dataIso(l.DTNEG),
        person: { id: numero(l.CODPARC), description: nomes.get(String(l.CODPARC)) || null },
        totalValue: numero(l.VLRNOTA),
        status: { description: STATUS[l.STATUSNOTA] || l.STATUSNOTA || null },
        observation: l.OBSERVACAO || null,
        operationType: numero(l.CODTIPOPER),
    }));
}

async function cabecalhos(criterio, maxPaginas = 5) {
    return sankhya.carregarTudo('CabecalhoNota', { criterio, campos: CAMPOS_NOTA }, maxPaginas);
}

// Traduz o "q" do Zen para o critério do Sankhya (só os filtros que o WMS usa)
function criterioDoFiltro(q) {
    const s = String(q || '').trim();
    let m;
    if ((m = s.match(/^fiscalProfilePerson\.id==(\d+)$/)) && Number(m[1]) === FISCAL_PROFILE_PERSON_EXTERIOR) {
        // Importação: últimos 6 meses (a tela ainda corta pela data de início do sistema)
        const desde = new Date(Date.now() - 183 * 86400000);
        return `this.TIPMOV = 'C' AND this.CODTIPOPER = ${TOP_IMPORTACAO} AND this.DTNEG >= TO_DATE('${dataSankhya(desde)}','DD/MM/YYYY')`;
    }
    if ((m = s.match(/^number==["']?(\d+)["']?$/))) return `this.TIPMOV = 'C' AND this.NUMNOTA = ${Number(m[1])}`;
    if ((m = s.match(/^id=in=\(([^)]*)\)$/))) {
        const ids = inteiros(m[1].split(',').map(nunotaDe));
        return ids.length ? `this.NUNOTA IN (${ids.join(',')})` : null;
    }
    if ((m = s.match(/^id==(\d+)$/))) return `this.NUNOTA = ${nunotaDe(m[1])}`;
    throw semSuporte(s);
}

const notasEntrada = {
    /** Lista notas de entrada (q no formato do Zen; order '-date' e max respeitados). */
    listar: async (params = {}) => {
        const criterio = criterioDoFiltro(params.q);
        if (!criterio) return { data: [] };
        const notas = await montarNotas(await cabecalhos(criterio));
        notas.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || b.nunota - a.nunota);
        if (params.order && !String(params.order).startsWith('-')) notas.reverse();
        const inicio = Number(params.first) || 0;
        const max = Number(params.max) || notas.length;
        return { data: notas.slice(inicio, inicio + max) };
    },
    /** Uma nota de entrada pelo id do ERP (aceita o id do WMS ou o NUNOTA). */
    porId: async (id) => {
        const [nota] = await montarNotas(await cabecalhos(`this.NUNOTA = ${nunotaDe(id)}`, 1));
        if (!nota) { const e = new Error(`Nota ${nunotaDe(id)} não encontrada no Sankhya`); e.status = 404; throw e; }
        return { data: nota };
    },
    /** Itens das notas (q: 'invoice.id==123'). */
    itens: async (params = {}) => {
        const m = String(params.q || '').match(/^invoice\.id==(\d+)$/);
        if (!m) throw semSuporte(params.q);
        const nunota = nunotaDe(m[1]);
        const itens = await sankhya.carregarTudo('ItemNota', {
            criterio: `this.NUNOTA = ${nunota}`,
            campos: ['NUNOTA', 'SEQUENCIA', 'CODPROD', 'QTDNEG', 'VLRUNIT', 'CODVOL', 'CONTROLE'],
        }, 10);
        const codigos = inteiros(itens.map((i) => i.CODPROD));
        const produtos = new Map();
        for (let i = 0; i < codigos.length; i += 200) {
            const bloco = codigos.slice(i, i + 200);
            const linhas = await sankhya.carregarTudo('Produto', { criterio: `this.CODPROD IN (${bloco.join(',')})`, campos: ['CODPROD', 'DESCRPROD', 'PESOLIQ', 'PESOBRUTO'] }, 5);
            for (const p of linhas) produtos.set(String(p.CODPROD), p);
        }
        const data = itens
            .sort((a, b) => Number(a.SEQUENCIA) - Number(b.SEQUENCIA))
            .map((i) => {
                const p = produtos.get(String(i.CODPROD)) || {};
                return {
                    id: idItem(i.NUNOTA, i.SEQUENCIA),
                    sequence: Number(i.SEQUENCIA),
                    quantity: numero(i.QTDNEG),
                    unitValue: numero(i.VLRUNIT),
                    unit: { code: i.CODVOL || null },
                    lot: i.CONTROLE ? String(i.CONTROLE).trim() || null : null,
                    productPacking: {
                        product: {
                            code: i.CODPROD != null ? String(i.CODPROD) : null,
                            description: p.DESCRPROD || null,
                            netWeightKg: positivo(p.PESOLIQ),
                            grossWeightKg: positivo(p.PESOBRUTO),
                        },
                    },
                };
            });
        return { data: data.slice(0, Number(params.max) || data.length) };
    },
};

module.exports = { notasEntrada, nunotaDe, idNota };
