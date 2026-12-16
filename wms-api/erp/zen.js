// ============================================================
// erp/zen.js — Adaptador ZenERP da camada única do ERP (ver erp/index.js)
// ============================================================
// Mesmas chamadas de antes (mesmo cliente, mesmos parâmetros, mesma resposta do axios),
// só agrupadas por assunto. Mudar aqui é mudar a produção.
// ============================================================
const { zenErpGet, zenErpPost } = require('../poller');

// Notas fiscais de entrada (NF de importação, devolução, Frotas/Cubagem, planilhas)
const notasEntrada = {
    /** Lista notas de entrada (filtro RSQL do Zen em params.q, max, order...). */
    listar: (params) => zenErpGet('/fiscal/incomingInvoice', params),
    /** Uma nota de entrada pelo id do ERP. */
    porId: (id) => zenErpGet(`/fiscal/incomingInvoice/${id}`),
    /** Itens fiscais de notas de entrada (ex.: { q: 'invoice.id==123', max: 200 }). */
    itens: (params) => zenErpGet('/fiscal/incomingInvoiceItem', params),
    /** Itens da lista de recebimento (endereço/lote do que entrou no estoque). */
    itensRecebimento: (params) => zenErpGet('/material/incomingListItem', params),
};

// Cadastros: pessoas do ERP (clientes, transportadoras, vendedores, fornecedores)
const cadastros = {
    /** Lista pessoas (filtro RSQL em params.q; ex.: tags==shipping para transportadora). */
    pessoas: (params) => zenErpGet('/catalog/person/person', params),
    /** Uma pessoa pelo id do ERP. */
    pessoa: (id) => zenErpGet(`/catalog/person/person/${id}`),
};

// Impressão: relatórios prontos do ERP
const impressao = {
    /** Formulário da ordem de separação (devolve { uri } com o link assinado do HTML). */
    ordemSeparacao: (ids) => zenErpPost('/system/report/reportOpPrint', {
        code: '/material/report/pickingOrderForm',
        parameters: { ids },
    }),
    /** Etiqueta de estoque em PDF (devolve { content (base64), contentType }). */
    etiquetaEstoque: (stockIds) => zenErpPost('/system/report/reportOpPrint', {
        code: '/material/report/stockLabel',
        format: 'PDF',
        parameters: { stockIds },
    }),
};

// Estoque: linhas de estoque, endereços e cadastro do produto (só leitura nesta parte)
const estoque = {
    /** Linhas de estoque (filtro RSQL em params.q: reserva, endereço, serial, id, SKU...). */
    linhas: (params) => zenErpGet('/material/stock', params),
    /** Endereços de estoque (ex.: { q: "code=='MAQ'" }). */
    enderecos: (params) => zenErpGet('/material/address', params),
    /** Cadastro do produto (dimensões, embalagem...). */
    produtos: (params) => zenErpGet('/material/product', params),
    /** Embalagens do produto (productPacking). */
    embalagens: (params) => zenErpGet('/material/productPacking', params),
    /** GRAVA: atualiza uma linha de estoque (ex.: { addressId } para mudar de endereço; lote/serial/quantidade). */
    atualizarLinha: (stockId, dados) => zenErpPost(`/material/stockOpUpdate/${stockId}`, dados),
};

// Expedição: envios (shipment) do Zen
const expedicao = {
    /** Lista envios (ex.: { q: 'status=="PREPARING"', max, order }). */
    envios: (params) => zenErpGet('/shipping/shipment', params),
    /** GRAVA: "Finalizar" o envio (PREPARING -> PREPARED). */
    preparar: (shipmentId) => zenErpPost(`/shipping/shipmentOpPrepare/${shipmentId}`, {}),
    /** GRAVA: "Aprovar" o envio (PREPARED -> APPROVED). */
    aprovar: (shipmentId) => zenErpPost(`/shipping/shipmentOpApprove/${shipmentId}`, {}),
};

// Notas fiscais de saída (leitura nesta parte)
const notasSaida = {
    /** Lista notas de saída (filtro RSQL em params.q: número, romaneio, envio, data...). */
    listar: (params) => zenErpGet('/fiscal/outgoingInvoice', params),
    /** Uma nota de saída pelo id do ERP. */
    porId: (id, params) => zenErpGet(`/fiscal/outgoingInvoice/${id}`, params),
    /** Itens das notas de saída (ex.: { q: 'invoice.id==123', max }). */
    itens: (params) => zenErpGet('/fiscal/outgoingInvoiceItem', params),
    /** GRAVA: salva a nota inteira (PUT com o objeto completo, ex.: frete ou observação). */
    salvar: (notaCompleta) => zenErpPost('/fiscal/outgoingInvoice', notaCompleta, 'PUT'),
};

// Romaneio (outgoingList) e volumes (leitura nesta parte)
const romaneio = {
    /** Um romaneio pelo id (status: PREPARING, PACKED...). */
    porId: (id) => zenErpGet(`/material/outgoingList/${id}`),
    /** Volumes de romaneios (ex.: { q: 'outgoingList.id==123' }). */
    volumes: (params) => zenErpGet('/material/volume', params),
    /** GRAVA: cria volumes automaticamente (ex.: { quantity: 3 }). */
    criarVolumes: (id, dados) => zenErpPost(`/material/outgoingListOpVolumeCreateAuto/${id}`, dados),
    /** GRAVA: marca o romaneio como embalado (PACKED). */
    embalar: (id) => zenErpPost(`/material/outgoingListOpPacked/${id}`, {}),
    /** GRAVA: gera a nota fiscal de saída do romaneio (dados: perfil fiscal/série; {} = padrão). */
    gerarNota: (id, dados = {}) => zenErpPost(`/material/outgoingListOpOutgoingInvoiceCreate/${id}`, dados),
};

module.exports = { notasEntrada, cadastros, impressao, estoque, expedicao, notasSaida, romaneio };
