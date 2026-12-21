// ============================================================
// lib/sankhya.js — cliente da API do Sankhya (Gateway) no WMS (21/12/2026, homologação)
// ============================================================
// Igual ao do Operações (backend/src/integrations/sankhyaGateway.js):
//   POST {SANKHYA_BASE_URL}/authenticate (client_credentials + X-Token) -> access_token
//   REST GET {base}/v1/...   |   Serviços POST {base}/gateway/v1/{mge|mgecom}/service.sbr
// Variáveis na Vercel do WMS (o Dhiefferton cadastra): SANKHYA_BASE_URL, SANKHYA_CLIENT_ID,
// SANKHYA_CLIENT_SECRET, SANKHYA_X_TOKEN. Usuário de integração: 51 INTEGRACAO.WMS — cada serviço
// precisa estar liberado para ele na tela "Autorização de Api" do Sankhya. Por enquanto só leitura.
// ============================================================
const TIMEOUT_MS = 20000;
let tokenCache = null;

function configurado() {
    const faltam = ['SANKHYA_BASE_URL', 'SANKHYA_CLIENT_ID', 'SANKHYA_CLIENT_SECRET', 'SANKHYA_X_TOKEN'].filter((k) => !process.env[k]);
    return { ok: faltam.length === 0, faltam };
}
const base = () => String(process.env.SANKHYA_BASE_URL || '').replace(/\/+$/, '');

async function comTempo(url, opcoes, ms = TIMEOUT_MS) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    try { return await fetch(url, { ...opcoes, signal: ctrl.signal }); }
    catch (e) { throw new Error(e.name === 'AbortError' ? `Sankhya não respondeu em ${ms / 1000} s` : `Sankhya: ${e.message}`); }
    finally { clearTimeout(t); }
}
async function lerResposta(r) { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } }

function textoErro(corpo) {
    if (corpo == null) return '(sem corpo)';
    if (typeof corpo === 'string') return corpo.slice(0, 400);
    const partes = [];
    const visitar = (v) => {
        if (v == null) return;
        if (typeof v === 'string' || typeof v === 'number') { partes.push(String(v)); return; }
        if (typeof v === 'object') for (const k of ['code', 'codigo', 'error_description', 'statusMessage', 'message', 'mensagem', 'error', 'detail', 'details']) if (k in v) visitar(v[k]);
    };
    visitar(corpo);
    return ([...new Set(partes)].join(' - ') || JSON.stringify(corpo)).slice(0, 400);
}
function erroSankhya(etapa, status, corpo) {
    const e = new Error(`Sankhya (${etapa}) respondeu ${status}: ${textoErro(corpo)}`);
    e.status = 502; e.corpo = corpo;
    return e;
}

async function obterToken(forcar = false) {
    const cfg = configurado();
    if (!cfg.ok) throw Object.assign(new Error(`Sankhya não configurado na Vercel do WMS (faltam: ${cfg.faltam.join(', ')})`), { status: 409 });
    if (!forcar && tokenCache && Date.now() < tokenCache.vence) return tokenCache.token;
    const r = await comTempo(`${base()}/authenticate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-Token': process.env.SANKHYA_X_TOKEN },
        body: new URLSearchParams({ client_id: process.env.SANKHYA_CLIENT_ID, client_secret: process.env.SANKHYA_CLIENT_SECRET, grant_type: 'client_credentials' }).toString(),
    });
    const dados = await lerResposta(r);
    if (!r.ok || !dados?.access_token) throw erroSankhya('autenticação', r.status, dados);
    const vida = Math.max(60, Number(dados.expires_in) || 300);
    tokenCache = { token: dados.access_token, vence: Date.now() + (vida - 60) * 1000 };
    return tokenCache.token;
}
async function comToken(fazer) {
    let r = await fazer(await obterToken());
    if (r.status === 401) r = await fazer(await obterToken(true));
    return r;
}

async function get(caminho, params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null)).toString();
    const r = await comToken((token) => comTempo(`${base()}${caminho}${qs ? `?${qs}` : ''}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }));
    const dados = await lerResposta(r);
    if (!r.ok) throw erroSankhya(`GET ${caminho}`, r.status, dados);
    return dados;
}

async function servico(modulo, serviceName, requestBody = {}) {
    const url = `${base()}/gateway/v1/${modulo}/service.sbr?serviceName=${encodeURIComponent(serviceName)}&outputType=json`;
    const r = await comToken((token) => comTempo(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ serviceName, requestBody }),
    }));
    const dados = await lerResposta(r);
    if (!r.ok || (dados && typeof dados === 'object' && String(dados.status) === '0')) throw erroSankhya(serviceName, r.status, dados);
    return dados?.responseBody ?? dados;
}

/** CRUDServiceProvider.loadRecords -> { linhas: [{CAMPO: valor}], temMais } */
async function carregar(entidade, { criterio = '', campos = [], pagina = 0 } = {}) {
    const dataSet = { rootEntity: entidade, includePresentationFields: 'N', offsetPage: String(pagina) };
    if (criterio) dataSet.criteria = { expression: { $: criterio } };
    if (campos.length) dataSet.entity = { fieldset: { list: campos.join(',') } };
    const resp = await servico('mge', 'CRUDServiceProvider.loadRecords', { dataSet });
    const ent = resp?.entities || {};
    const nomes = [].concat(ent.metadata?.fields?.field || []).map((f) => f.name);
    const linhas = [].concat(ent.entity || []).map((e) => Object.fromEntries(nomes.map((c, i) => [c, e?.[`f${i}`]?.$ ?? null])));
    return { linhas, temMais: String(ent.hasMoreResult) === 'true' };
}

/** Todas as páginas de um loadRecords (com limite de páginas) */
async function carregarTudo(entidade, opcoes = {}, maxPaginas = 20) {
    const todas = [];
    for (let pagina = 0; pagina < maxPaginas; pagina++) {
        const { linhas, temMais } = await carregar(entidade, { ...opcoes, pagina });
        todas.push(...linhas);
        if (!temMais || !linhas.length) break;
    }
    return todas;
}

module.exports = { configurado, obterToken, get, servico, carregar, carregarTudo };
