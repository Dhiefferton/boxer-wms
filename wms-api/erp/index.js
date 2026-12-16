// ============================================================
// erp/index.js — Camada única do ERP (16/12/2026, etapa E1b da homologação Sankhya)
// ============================================================
// Todas as chamadas ao ERP passam por aqui, separadas por assunto, com nomes de negócio.
// Quem escolhe o ERP é o ambiente da requisição (tenant.js):
//   - produção    → ZenERP (adaptador erp/zen.js, que usa o cliente de sempre: poller.js)
//   - homologação → Sankhya quando existir; até lá, bloqueado com aviso claro
// Migração aos poucos, um assunto por vez, sem mudar o comportamento da produção.
// Assuntos: notasEntrada, cadastros, impressao, estoque, expedicao, notasSaida, romaneio, ordensSeparacao,
// reservas, pedidosVenda (todas as chamadas ao Zen do WMS passam por aqui desde 16/12/2026).
// ============================================================
const { emHomologacao } = require('../tenant');
const zen = require('./zen');

class ErroErpHomologacao extends Error {
    constructor() {
        super('Homologação: o ERP de teste (Sankhya) ainda não está ligado - o Zen fica bloqueado aqui.');
        this.status = 409;
        this.homologacao = true;
    }
}

// Adaptador do ambiente atual. Quando o Sankhya existir: return require('./sankhya').
function adaptador() {
    if (emHomologacao()) throw new ErroErpHomologacao();
    return zen;
}

// Cada assunto repassa ao adaptador na hora da chamada (o ambiente é o da requisição em andamento)
const assunto = (nome) => new Proxy({}, {
    get: (_, funcao) => async (...args) => adaptador()[nome][funcao](...args),
});

module.exports = {
    notasEntrada: assunto('notasEntrada'),
    cadastros: assunto('cadastros'),
    impressao: assunto('impressao'),
    estoque: assunto('estoque'),
    expedicao: assunto('expedicao'),
    notasSaida: assunto('notasSaida'),
    romaneio: assunto('romaneio'),
    ordensSeparacao: assunto('ordensSeparacao'),
    reservas: assunto('reservas'),
    pedidosVenda: assunto('pedidosVenda'),
    ErroErpHomologacao,
};
