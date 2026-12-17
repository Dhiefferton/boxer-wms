const { Pool } = require('pg');
require('dotenv').config();
const { tenantAtual, homologacaoConfigurada } = require('./tenant');

// CORRIGIDO (17/12/2026, "EMAXCONNSESSION max clients reached in session mode - pool_size: 15"):
// cada instância da Vercel abria até 10 conexões (padrão do pg) e as deixava paradas enquanto a
// instância "dorme" - poucas instâncias já lotavam as 15 vagas do pooler. Agora no máximo 3 por
// instância (DB_POOL_MAX muda), solta conexão parada em 5 s e erro de conexão derrubada não
// derruba o processo. Pronto também para o pooler de transação (porta 6543).
const poolProd = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.DB_POOL_MAX) || 3,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
    allowExitOnIdle: true,
});
poolProd.on('error', (e) => console.error('[db] erro no pool (produção):', e.message));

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
