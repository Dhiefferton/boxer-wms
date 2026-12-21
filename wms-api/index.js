require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { exigirLogin, exigirCargo, bloquearEscritaSomenteLeitura } = require('./auth');
const authRouter = require('./routes/auth');
const colaboradoresRouter = require('./routes/colaboradores');
const enderecosRouter = require('./routes/enderecos');
const tarefasRouter = require('./routes/tarefas');
const recebimentoRouter = require('./routes/recebimento');
const produtosRouter = require('./routes/produtos');
const pedidosRouter = require('./routes/pedidos');
const inventarioRouter = require('./routes/inventario');
const reconciliarErpRouter = require('./routes/reconciliar-erp');
const unidadesSerializadasRouter = require('./routes/unidades-serializadas');
const movimentacoesRouter = require('./routes/movimentacoes');
const nfImportacaoRouter = require('./routes/nf-importacao');
const nfDevolucaoRouter = require('./routes/nf-devolucao');
const pickingRouter = require('./routes/picking');
const erpCronRouter = require('./routes/erp-cron');
const separacaoErpRouter = require('./routes/separacao-erp');
const backfillPerfilRouter = require('./routes/backfill-perfil');
const conferenciaErpRouter = require('./routes/conferencia-erp');
const historicoRouter = require('./routes/historico');
const controleLoteRouter = require('./routes/controle-lote');
const fluxosRouter = require('./routes/fluxos');
const pulmaoRouter = require('./routes/pulmao');
const transferenciaDepositoRouter = require('./routes/transferencia-deposito');
const relatoriosRouter = require('./routes/relatorios');
const cargaAlmoxarifadoRouter = require('./routes/carga-almoxarifado');
const baixaRequisicaoRouter = require('./routes/baixa-requisicao');
const almoxVerticalRouter = require('./routes/almox-vertical');
const devolucaoEstoqueRouter = require('./routes/devolucao-estoque');
const frotasNotaRouter = require('./routes/frotas-nota');
const planilhasRouter = require('./routes/planilhas');
const operacoesUsuariosRouter = require('./routes/operacoes-usuarios');
const acessosRouter = require('./routes/acessos');
const rotulosStatusRouter = require('./routes/rotulos-status');
const ordensProducaoRouter = require('./routes/ordens-producao');
const enviosRouter = require('./routes/envios');
const pool = require('./db');
const { criarGate, MODULOS } = require('./lib/permissoes');
const { iniciarPollingZenErp } = require('./poller');
const { iniciarAgendaInventario } = require('./agenda-inventario');

const app = express();
app.use(cors({ exposedHeaders: ['Content-Disposition', 'x-ambiente'] }));
// Limite padrao do express.json() e so 100kb - baixo demais pras fotos
// de comprovacao (base64) enviadas por Separacao/Conferencia/Tarefas,
// que mesmo comprimidas no coletor (max 1000px, JPEG 0.6) podem passar
// disso em fotos com mais detalhe. Sem esse limite maior, o upload da
// foto falha com "413 Payload Too Large".
app.use(express.json({ limit: '10mb' }));
// Homologação (Sankhya): "x-ambiente: homologacao" troca o banco desta requisição (ver tenant.js)
app.use(require('./tenant').ambienteDaRequisicao);

// /auth: login é público (a própria rota decide o que exige
// sessão, ex.: /auth/me). Nunca colocar exigirLogin aqui.
app.use('/auth', authRouter);

// /erp: chamado pelo cron job do Supabase (pg_cron + pg_net), não
// por um colaborador logado - tem seu próprio segredo
// (CRON_SECRET) checado dentro da rota. Nunca colocar exigirLogin
// aqui, ou o cron para de funcionar.
app.use('/erp', erpCronRouter);

// /frotas: chamado pelo boxer-frotas (outro sistema/repo, sem login de
// colaborador do WMS) pra buscar dados de nota fiscal no ZenERP - tem
// seu próprio segredo (FROTAS_API_SECRET) checado dentro da rota. Nunca
// colocar exigirLogin aqui, ou o boxer-frotas para de conseguir chamar.
// /frotas/cubagem: medidas dos produtos e itens das notas de importação para a Cubagem do Frotas (10/12/2026), mesmo segredo.
app.use('/frotas/cubagem', require('./routes/frotas-cubagem'));
app.use('/frotas', frotasNotaRouter);
// /planilhas: chamado pelo Boxer Operações (planilhas do Excel), segredo FROTAS_API_SECRET checado na rota.
app.use('/planilhas', planilhasRouter);
// /operacoes: perfil do WMS escolhido no Admin do Boxer Operações (WMS dentro do Operações), segredo FROTAS_API_SECRET na rota.
app.use('/operacoes', operacoesUsuariosRouter);
// /operacoes/pdm-produtos: itens novos do PDM (conferidos no Zen) e descrição/medidas, mandados pelo Boxer Operações (10/12/2026).
app.use('/operacoes', require('./routes/operacoes-pdm'));
// /operacoes/devolucoes: notas de devolução para a tela Devoluções do Boxer Operações (18/12/2026), segredo FROTAS_API_SECRET na rota.
app.use('/operacoes', require('./routes/operacoes-devolucoes'));

// Controle de acesso por permissões (lib/permissoes.js): gate global na
// frente de todos os módulos abaixo. Modo 'legado' = não faz nada; 'sombra'
// (padrão) = só compara com as checagens antigas e registra divergências;
// 'ativo' = decide pelas permissões do painel Controle de acesso.
app.use(Object.keys(MODULOS), exigirLogin, criarGate(pool));

// Daqui pra baixo, toda rota exige login (colaborador ativo com
// token válido). Algumas, além disso, exigem um cargo específico -
// 'admin' sempre passa em qualquer exigirCargo. bloquearEscritaSomenteLeitura
// vai em toda rota que tem alguma escrita (POST/PUT/PATCH/DELETE) -
// bloqueia só o cargo 'engenharia_produtos', sem mudar nada pros
// demais cargos (as que já são admin-only nem precisam dela, esse
// cargo já não é admin). historico e controle-lote são só leitura
// (GET), não precisam.
app.use('/colaboradores', exigirLogin, exigirCargo('admin', 'recebimento_reposicao'), colaboradoresRouter);
app.use('/enderecos', exigirLogin, bloquearEscritaSomenteLeitura, enderecosRouter);
app.use('/tarefas', exigirLogin, bloquearEscritaSomenteLeitura, tarefasRouter);
app.use('/recebimento', exigirLogin, bloquearEscritaSomenteLeitura, recebimentoRouter);
app.use('/produtos', exigirLogin, bloquearEscritaSomenteLeitura, produtosRouter);
app.use('/pedidos', exigirLogin, bloquearEscritaSomenteLeitura, pedidosRouter);
app.use('/inventario', exigirLogin, bloquearEscritaSomenteLeitura, inventarioRouter);
app.use('/reconciliar', exigirLogin, exigirCargo('admin'), reconciliarErpRouter);
app.use('/unidades-serializadas', exigirLogin, bloquearEscritaSomenteLeitura, unidadesSerializadasRouter);
app.use('/movimentacoes', exigirLogin, bloquearEscritaSomenteLeitura, movimentacoesRouter);
app.use('/nf-importacao', exigirLogin, bloquearEscritaSomenteLeitura, nfImportacaoRouter);
app.use('/nf-devolucao', exigirLogin, bloquearEscritaSomenteLeitura, nfDevolucaoRouter);
app.use('/picking', exigirLogin, bloquearEscritaSomenteLeitura, pickingRouter);
app.use('/separacao-erp', exigirLogin, bloquearEscritaSomenteLeitura, separacaoErpRouter);
app.use('/backfill', exigirLogin, exigirCargo('admin'), backfillPerfilRouter);
app.use('/conferencia-erp', exigirLogin, bloquearEscritaSomenteLeitura, conferenciaErpRouter);
app.use('/historico', exigirLogin, historicoRouter);
app.use('/controle-lote', exigirLogin, controleLoteRouter);
app.use('/fluxos', exigirLogin, bloquearEscritaSomenteLeitura, fluxosRouter);
app.use('/pulmao', exigirLogin, bloquearEscritaSomenteLeitura, pulmaoRouter);
app.use('/transferencia-deposito', exigirLogin, bloquearEscritaSomenteLeitura, transferenciaDepositoRouter);
// /relatorios: só leitura (todo POST aqui é "executar/exportar uma
// consulta", nunca grava nada) - mesmo padrão de historico e
// controle-lote, sem bloquearEscritaSomenteLeitura (senão o cargo
// engenharia_produtos, que é só-visualização, ficaria sem poder tirar
// relatório nenhum por causa do método POST).
app.use('/relatorios', exigirLogin, relatoriosRouter);
app.use('/carga-almoxarifado', exigirLogin, exigirCargo('admin'), cargaAlmoxarifadoRouter);
// Baixa de requisição (uso e consumo) na reserva semanal do Zen - coletor (28/11/2026)
app.use('/baixa-requisicao', exigirLogin, bloquearEscritaSomenteLeitura, baixaRequisicaoRouter);
app.use('/almox-vertical', exigirLogin, bloquearEscritaSomenteLeitura, almoxVerticalRouter);
app.use('/devolucao-estoque', exigirLogin, bloquearEscritaSomenteLeitura, devolucaoEstoqueRouter);
// /ordens-producao: OP (componentes -> produto final). Só WMS por enquanto, sem ZenERP.
app.use('/ordens-producao', exigirLogin, bloquearEscritaSomenteLeitura, ordensProducaoRouter);
// /envios: envio (minuta de embarque) próprio do WMS + etiquetas de volume (30/11/2026)
app.use('/envios', exigirLogin, bloquearEscritaSomenteLeitura, enviosRouter);
// /acessos: painel Controle de acesso (modo, banco, perfis, exceções, auditoria).
app.use('/acessos', exigirLogin, exigirCargo('admin'), acessosRouter);
// 21/12/2026: integração Sankhya (homologação) — pedidos de venda viram ordens de separação
app.use('/sankhya', exigirLogin, exigirCargo('admin'), require('./routes/sankhya'));
// /rotulos-status: só leitura, qualquer usuário logado (textos/cores dos status personalizados no painel).
app.use('/rotulos-status', exigirLogin, rotulosStatusRouter);

app.get('/', (req, res) => {
    res.json({ status: 'ok', servico: 'WMS API' });
});

if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => {
        console.log(`WMS API rodando na porta ${PORT}`);
        iniciarPollingZenErp();
        // 03/12/2026: contagem cíclica saiu (pedido do Dhiefferton). A rodada automática do
        // começo do mês só volta com INVENTARIO_CICLICO_AUTOMATICO=1.
        if (process.env.INVENTARIO_CICLICO_AUTOMATICO === '1') iniciarAgendaInventario();
    });
}

module.exports = app;
