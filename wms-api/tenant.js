// ============================================================
// tenant.js — Ambiente da requisição: produção (padrão) ou homologação (Sankhya)
// ============================================================
// A homologação usa o MESMO banco, num schema separado (homolog), com um usuário de banco que só
// enxerga esse schema (DATABASE_URL_HOMOLOG). O front (Operações) manda "x-ambiente: homologacao";
// vale só com HOMOLOGACAO_LIGADA=1 + DATABASE_URL_HOMOLOG e para cargo admin. O poller e as rotinas
// automáticas não mandam o cabeçalho: rodam sempre na produção. Na homologação o ZenERP fica bloqueado.
// ============================================================
const { AsyncLocalStorage } = require('node:async_hooks');
const axios = require('axios');

const armazem = new AsyncLocalStorage();
const tenantAtual = () => armazem.getStore()?.tenant || 'producao';
const emHomologacao = () => tenantAtual() === 'homologacao';
const homologacaoConfigurada = () => process.env.HOMOLOGACAO_LIGADA === '1' && !!process.env.DATABASE_URL_HOMOLOG;

// Middleware global (antes das rotas). Login continua vindo do token; o resto usa o banco do ambiente.
function ambienteDaRequisicao(req, res, next) {
    const pediu = String(req.headers['x-ambiente'] || '').toLowerCase() === 'homologacao';
    if (!pediu) return next();
    let usuario = null;
    try {
        const [tipo, token] = String(req.headers.authorization || '').split(' ');
        if (tipo === 'Bearer' && token) usuario = require('./auth').verificarToken(token);
    } catch { /* token inválido: as rotas respondem 401 normalmente */ }
    // Chamada do Boxer Operações para o Frotas (Custo de Viagem e Cubagem, 16/12/2026): vem com o segredo
    // FROTAS_API_SECRET, não com login de colaborador; o Operações só manda o cabeçalho quando o admin
    // está na homologação.
    const sistemaFrotas = !!process.env.FROTAS_API_SECRET && /^\/frotas(\/|$)/.test(req.path || '')
        && String(req.headers.authorization || '') === `Bearer ${process.env.FROTAS_API_SECRET}`;
    if (homologacaoConfigurada() && (usuario?.cargo === 'admin' || sistemaFrotas)) {
        res.set('x-ambiente', 'homologacao');
        return armazem.run({ tenant: 'homologacao' }, () => next());
    }
    res.set('x-ambiente', 'producao');
    return next();
}

// ZenERP bloqueado na homologação (axios e fetch)
const ehZen = (url) => {
    const u = String(url || '');
    return /zenerp/i.test(u) || [process.env.ZENERP_BASE_URL, process.env.ZENERP_AUTH_BASE_URL].some((b) => b && u.startsWith(b));
};
axios.interceptors.request.use((config) => {
    if (emHomologacao() && (ehZen(config.url) || ehZen(config.baseURL))) {
        return Promise.reject(new Error('ZenERP bloqueado na homologação (o ERP de teste é o Sankhya).'));
    }
    return config;
});
if (typeof globalThis.fetch === 'function' && !globalThis.__fetchTenant) {
    const original = globalThis.fetch;
    globalThis.fetch = (entrada, ...resto) => {
        if (emHomologacao() && ehZen(typeof entrada === 'string' ? entrada : entrada?.url)) {
            return Promise.reject(new Error('ZenERP bloqueado na homologação (o ERP de teste é o Sankhya).'));
        }
        return original(entrada, ...resto);
    };
    globalThis.__fetchTenant = true;
}

module.exports = { armazem, tenantAtual, emHomologacao, homologacaoConfigurada, ambienteDaRequisicao };
