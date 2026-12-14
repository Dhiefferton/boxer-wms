const { Pool } = require('pg');
require('dotenv').config();
const { tenantAtual, homologacaoConfigurada } = require('./tenant');

const poolProd = new Pool({ connectionString: process.env.DATABASE_URL });

// Homologação (Sankhya): mesmo banco, schema "homolog", usuário que só enxerga esse schema.
// Criado só na primeira requisição de homologação; sem homologação ligada nada muda.
let poolHomolog = null;
function obterPoolHomolog() {
    if (!poolHomolog) {
        poolHomolog = new Pool({ connectionString: process.env.DATABASE_URL_HOMOLOG, max: 2 });
        poolHomolog.on('error', (e) => console.error('[db] erro no pool (homologação):', e.message));
    }
    return poolHomolog;
}
const poolAtual = () => (tenantAtual() === 'homologacao' && homologacaoConfigurada() ? obterPoolHomolog() : poolProd);

// Tabela/coluna nova (CREATE/ALTER) criada na produção vai também para o schema homolog, para a
// homologação não ficar sem ela. Erro lá só vai para o log: nunca atrapalha a produção.
const ehDdl = (texto) => typeof texto === 'string' && /^\s*(CREATE|ALTER)\s/i.test(texto);
async function query(texto, ...resto) {
    const p = poolAtual();
    const r = await p.query(texto, ...resto);
    if (p === poolProd && homologacaoConfigurada() && ehDdl(texto)) {
        obterPoolHomolog().query(texto, ...resto).catch((e) => console.error('[db] DDL na homologação:', e.message));
    }
    return r;
}

// Mesmo formato do pool de antes (pool.query / pool.connect), seguindo o ambiente da requisição
module.exports = {
    query,
    connect: (...a) => poolAtual().connect(...a),
    on: (...a) => poolProd.on(...a),
    end: () => Promise.all([poolProd.end(), poolHomolog ? poolHomolog.end() : null]),
    get totalCount() { return poolAtual().totalCount; },
    get idleCount() { return poolAtual().idleCount; },
    get waitingCount() { return poolAtual().waitingCount; },
    poolProducao: poolProd,
};
