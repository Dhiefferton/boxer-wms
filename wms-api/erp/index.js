// ============================================================
// erp/index.js — Camada única do ERP (16/12/2026, etapa E1b da homologação Sankhya)
// ============================================================
// Todas as chamadas ao ERP passam por aqui, separadas por assunto, com nomes de negócio.
// Quem escolhe o ERP é o ambiente da requisição (tenant.js):
//   - produção    → ZenERP (adaptador erp/zen.js, que usa o cliente de sempre: poller.js)
//   - homologação → Sankhya (erp/sankhya.js) no que já foi ligado; o resto bloqueado com aviso claro
// Migração aos poucos, um assunto por vez, sem mudar o comportamento da produção.
// Assuntos: notasEntrada, cadastros, impressao, estoque, expedicao, notasSaida, romaneio, ordensSeparacao,
// reservas, pedidosVenda (todas as chamadas ao Zen do WMS passam por aqui desde 16/12/2026).
// ============================================================
const { emHomologacao } = require('../tenant');
const zen = require('./zen');

class ErroErpHomologacao extends Error {
    constructor() {
        super('Homologação: esta ação ainda não foi ligada no Sankhya.');
        this.status = 409;
        this.homologacao = true;
    }
}

// Adaptador do ambiente atual. Homologação: Sankhya (erp/sankhya.js) para o que já foi ligado
// (22/12/2026: notasEntrada listar/porId/itens); o resto continua bloqueado com o aviso.
function funcaoDoAdaptador(nome, funcao) {
    if (emHomologacao()) {
        const f = require('./sankhya')[nome]?.[funcao];
        if (typeof f !== 'function') throw new ErroErpHomologacao();
        return f;
    }
    return zen[nome][funcao];
}

// Cada assunto repassa ao adaptador na hora da chamada (o ambiente é o da requisição em andamento)
const assunto = (nome) => new Proxy({}, {
    get: (_, funcao) => async (...args) => funcaoDoAdaptador(nome, funcao)(...args),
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
