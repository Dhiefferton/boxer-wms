import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth/AuthContext.jsx';
import EtiquetasTermicas10x5 from '../components/EtiquetaTermica10x5.jsx';

import LinkNfZen from '../components/LinkNfZen';
import { ConferenciaItem } from './AlmoxConferencia.jsx';
import { GuardarLote } from './AlmoxGuardar.jsx';
const DEPOSITOS = ['Maquinas', 'Avarias', 'Verde', 'Vermelho', 'Amarelo'];

// Etiqueta de endereco (QR do pallet + SKU + qtd + endereco) no recebimento: desligada em 19/10/2026.
const GERAR_ETIQUETA_ENDERECO_NO_RECEBIMENTO = false;

// Recebimento por NF de importacao - unico ponto de entrada do
// recebimento no coletor. Fluxo: escolhe a NF -> escolhe o item ->
// informa deposito e quantidade recebida agora -> confirma. O
// backend (PATCH /nf-importacao/itens/:itemId/receber) divide
// automatico em pallets pela capacidade calculada (lastro x
// camadas), escolhe o endereco de cada um, gera a etiqueta propria
// e - pra produto serializado - ja gera o numero de serie de cada
// maquina sozinho (nao e mais a serie real do fabricante, e um
// codigo nosso, estavel e unico por unidade). O operador nao bipa
// nada aqui - so confirma e imprime as etiquetas geradas.
export default function NfImportacao() {
    const navigate = useNavigate();
    const { colaborador, flag } = useAuth();
    // Reverter recebimento (12/11/2026): só administrador e só com a função
    // 'reverter_recebimento_nf' ligada (Controle de acesso > Funções). A API
    // confere os dois de novo - aqui só esconde/mostra o botão.
    const podeReverter = colaborador?.cargo === 'admin' && flag('reverter_recebimento_nf');
    const [reverterConfirmando, setReverterConfirmando] = useState(null);
    const [revertendoId, setRevertendoId] = useState(null);
    const [notas, setNotas] = useState(null);
    const [carregandoNotas, setCarregandoNotas] = useState(true);
    const [filtro, setFiltro] = useState('');
    const [buscaItem, setBuscaItem] = useState('');
    // Peças do almoxarifado (07/12/2026): receber -> conferir -> guardar, um passo abre o outro.
    // { etapa: 'conferir'|'guardar'|'fim', nfItemId, fila: [lotes], idx, avisos: [], divergente }
    const [fluxoAlmox, setFluxoAlmox] = useState(null);
    const [notaSelecionada, setNotaSelecionada] = useState(null);
    const [itens, setItens] = useState(null);
    const [carregandoItens, setCarregandoItens] = useState(false);
    const [itemSelecionado, setItemSelecionado] = useState(null);
    const [deposito, setDeposito] = useState(null);
    const [quantidadeInput, setQuantidadeInput] = useState('');
    // paraPulmaoTeste (30/09/2026, a pedido do Dhiefferton): opção de
    // mandar essa máquina pro Pulmão Teste em vez do vertical, quando
    // ela precisa ser testada antes de subir - mesma área do Estoque
    // Pulmão de sempre, só que não entra sozinha na fila automática
    // pro vertical até alguém aprovar o teste (tela Estoque Pulmão, no
    // dashboard).
    const [paraPulmaoTeste, setParaPulmaoTeste] = useState(false);
    const [confirmando, setConfirmando] = useState(false);
    const [resultado, setResultado] = useState(null);
    const [erro, setErro] = useState(null);
    const [retirando, setRetirando] = useState(false);
    const [retiradoInfo, setRetiradoInfo] = useState(null);
    // Almoxarifado vertical (etapa 2, 26/11/2026): item "almox" recebe por caixa,
    // uma etiqueta de lote por caixa física.
    const [qtdCaixasInput, setQtdCaixasInput] = useState('');
    const [porCaixaInput, setPorCaixaInput] = useState('');
    const [caixas, setCaixas] = useState([]);
    const [lotesReimpressao, setLotesReimpressao] = useState(null); // { itemId, lotes }
    // CORRIGIDO (27/09/2026, a pedido do Dhiefferton - "deixe com a opção
    // de mostrar e não mostrar os arquivados"): a seção de arquivadas
    // começa escondida (só o título com a contagem aparece) - um clique
    // no título mostra a lista, outro clique esconde de novo.
    const [mostrarArquivadas, setMostrarArquivadas] = useState(false);
    // NOVO (04/10/2026, a pedido do Dhiefferton): botão "Devolver pra
    // lista" nos itens marcados "peça (automático)" que na verdade NÃO
    // são do Almoxarifado - desfaz a marcação automática pra o item voltar
    // pendente e dar pra receber normalmente (ver devolverPraLista).
    // devolverConfirmando = id do item esperando o 2º toque de confirmação.
    const [devolverConfirmando, setDevolverConfirmando] = useState(null);
    const [devolvendoId, setDevolvendoId] = useState(null);
    const [avisoDevolucao, setAvisoDevolucao] = useState(null);
    // Inverso (04/10/2026): item pendente que na verdade É do Almoxarifado
    // - botão "Marcar como peça" (ver marcarComoPeca).
    const [pecaConfirmando, setPecaConfirmando] = useState(null);
    const [marcandoId, setMarcandoId] = useState(null);

    useEffect(() => {
        carregarNotas();
    }, []);

    function carregarNotas() {
        setCarregandoNotas(true);
        api
            .get('/nf-importacao')
            .then(setNotas)
            .catch((e) => setErro(e.message))
            .finally(() => setCarregandoNotas(false));
    }

    function abrirNota(nota) {
        setNotaSelecionada(nota);
        setBuscaItem('');
        setItens(null);
        setErro(null);
        setDevolverConfirmando(null);
        setPecaConfirmando(null);
        setAvisoDevolucao(null);
        setCarregandoItens(true);
        api
            .get(`/nf-importacao/${nota.id}/itens`)
            .then((resposta) => setItens(resposta.itens))
            .catch((e) => setErro(e.message))
            .finally(() => setCarregandoItens(false));
    }

    // Devolve pra lista um item que o sistema marcou sozinho como "peça
    // (automático)" mas que não é do Almoxarifado. O backend só aceita
    // item com essa marcação (recebimento real nunca é desfeito) e traz
    // de volta o estado do cadastro do produto, pra avisar aqui o que
    // ainda pode atrapalhar o recebimento normal.
    async function devolverPraLista(item) {
        setDevolvendoId(item.id);
        setErro(null);
        setAvisoDevolucao(null);
        try {
            const resposta = await api.post(`/nf-importacao/itens/${item.id}/devolver-pra-lista`, {});
            setDevolverConfirmando(null);

            const alertas = [];
            if (!item.sku) {
                alertas.push('Esse item da NF não tem SKU identificado - não dá pra gerar pallet por aqui.');
            } else if (!resposta.produto?.cadastrado) {
                alertas.push(`O SKU ${item.sku} não está cadastrado no WMS - cadastre o produto na tela de Produtos do dashboard antes de receber, senão o recebimento vai dar erro.`);
            } else if (resposta.produto.separadoPeloAlmoxarifado) {
                alertas.push(`O produto ${item.sku} está marcado como "separado pelo Almoxarifado" no cadastro - dá pra receber agora, mas as próximas NFs desse SKU vão voltar a cair como peça automática até você desmarcar isso na tela de Produtos do dashboard.`);
            }
            setAvisoDevolucao({
                titulo: `${item.sku || 'Item'} voltou pra lista${resposta.notaReaberta ? ' - NF reaberta' : ''}. Já dá pra receber.`,
                alertas,
            });

            const atualizados = await api.get(`/nf-importacao/${notaSelecionada.id}/itens`);
            setItens(atualizados.itens);
        } catch (e) {
            setErro(e.message);
        } finally {
            setDevolvendoId(null);
        }
    }

    // Inverso de devolverPraLista: o item está pendente na lista, mas é do
    // Almoxarifado (não passa pelo recebimento do WMS) - marca como "peça
    // (automático)" e, se era o último pendente, a NF fecha sozinha. O
    // backend recusa item que já teve recebimento de verdade.
    async function marcarComoPeca(item) {
        setMarcandoId(item.id);
        setErro(null);
        setAvisoDevolucao(null);
        try {
            const resposta = await api.post(`/nf-importacao/itens/${item.id}/marcar-como-peca`, {});
            setPecaConfirmando(null);

            const alertas = [];
            if (resposta.produto?.cadastrado && !resposta.produto.separadoPeloAlmoxarifado) {
                alertas.push(`O produto ${item.sku} está cadastrado no WMS sem a marcação "separado pelo Almoxarifado" - nas próximas NFs ele vai aparecer pra receber de novo. Marque isso no cadastro, na tela de Produtos do dashboard, pra ele já cair como peça automática.`);
            }
            setAvisoDevolucao({
                titulo: `${item.sku || 'Item'} marcado como peça do Almoxarifado${resposta.notaConcluida ? ' - NF concluída' : ''}.`,
                alertas,
            });

            const atualizados = await api.get(`/nf-importacao/${notaSelecionada.id}/itens`);
            setItens(atualizados.itens);
        } catch (e) {
            setErro(e.message);
        } finally {
            setMarcandoId(null);
        }
    }

    // Desfaz um recebimento real (pallet/seriais gerados) pra refazer a
    // entrada. O backend só aceita se nada daquele recebimento foi usado e
    // guarda backup do que apagou. Não mexe no ZenERP.
    async function reverterRecebimento(item) {
        setRevertendoId(item.id);
        setErro(null);
        setAvisoDevolucao(null);
        try {
            const resposta = await api.post(`/nf-importacao/itens/${item.id}/reverter-recebimento`, {});
            setReverterConfirmando(null);
            setAvisoDevolucao({
                titulo: `${item.sku || 'Item'}: recebimento revertido (${resposta.seriaisApagados?.length || 0} serial(is) e ${resposta.palletsApagados || 0} pallet(s) apagados)${resposta.notaReaberta ? ' - NF reaberta' : ''}. Já dá pra receber de novo.`,
                alertas: ['Se a linha de estoque já tinha sido movida pra MAQ no ZenERP, ela continua lá - o ajuste no Zen é manual.'],
            });
            const atualizados = await api.get(`/nf-importacao/${notaSelecionada.id}/itens`);
            setItens(atualizados.itens);
        } catch (e) {
            setErro(e.message);
        } finally {
            setRevertendoId(null);
        }
    }

    function voltarParaNotas() {
        setNotaSelecionada(null);
        setItens(null);
        setItemSelecionado(null);
        setErro(null);
        carregarNotas();
    }

    function abrirItem(item) {
        setItemSelecionado(item);
        setQtdCaixasInput('');
        // Caixa secundária do cadastro do item (10/12/2026): já vem preenchido, dá pra mudar
        setPorCaixaInput(item.pecasPorCaixa ? String(item.pecasPorCaixa) : '');
        setCaixas([]);
        setDeposito(null);
        setQuantidadeInput(String(item.quantidadeEsperada - item.quantidadeRecebida));
        setParaPulmaoTeste(false);
        setResultado(null);
        setErro(null);
    }

    function voltarParaItens() {
        const recarregar = !!fluxoAlmox || !!resultado;
        setItemSelecionado(null);
        setResultado(null);
        setErro(null);
        setRetiradoInfo(null);
        setFluxoAlmox(null);
        if (recarregar && notaSelecionada) recarregarItens();
    }

    function recarregarItens() {
        api.get(`/nf-importacao/${notaSelecionada.id}/itens`)
            .then((resposta) => setItens(resposta.itens))
            .catch(() => {});
    }

    async function filaParaGuardar(nfItemId) {
        const r = await api.get(`/almox-vertical/lotes?nfItemId=${encodeURIComponent(nfItemId)}`);
        return (r.lotes || []).filter((l) => l.status === 'conferido' && Number(l.saldo) > 0).map((l) => l.codigo);
    }

    // Passo 2 -> 3: conferiu, já abre o guardar das caixas desse item
    async function aposConferir(situacao, r) {
        if (situacao !== 'conferido') {
            setFluxoAlmox((f) => ({ ...f, etapa: 'fim', divergente: true, avisos: [`${r.sku}: ${r.lotes} caixa(s) travada(s) por divergência. Só seguem para guardar depois de resolver (botão "Travado - resolver" na lista de itens).`] }));
            return;
        }
        try {
            const fila = await filaParaGuardar(fluxoAlmox.nfItemId);
            setFluxoAlmox((f) => ({ ...f, etapa: fila.length ? 'guardar' : 'fim', fila, idx: 0, avisos: [`${r.sku}: ${r.lotes} caixa(s) conferida(s).`] }));
        } catch (e) {
            setErro(e.message);
        }
    }

    function aposGuardarLote(texto, alerta) {
        setFluxoAlmox((f) => {
            const avisos = [...(f.avisos || []), alerta ? `${texto} ${alerta}` : texto];
            const prox = f.idx + 1;
            return prox < f.fila.length ? { ...f, idx: prox, avisos } : { ...f, etapa: 'fim', avisos };
        });
    }

    // Retomar um item do almoxarifado que ficou no meio (recebido, falta conferir ou guardar)
    async function continuarAlmox(item) {
        setErro(null);
        setItemSelecionado(item);
        setResultado({ almox: true, lotes: [], retomada: true });
        if (item.almoxPendente === 'conferir' || item.almoxPendente === 'travado') {
            setFluxoAlmox({ etapa: 'conferir', nfItemId: item.id, avisos: [] });
            return;
        }
        try {
            const fila = await filaParaGuardar(item.id);
            setFluxoAlmox({ etapa: fila.length ? 'guardar' : 'fim', nfItemId: item.id, fila, idx: 0, avisos: [] });
        } catch (e) {
            setErro(e.message);
        }
    }

    // Monta a lista de caixas (uma linha por caixa, editável) a partir de
    // "quantas caixas" x "quantidade em cada" - a última pode ter menos.
    function montarCaixas(qtdCaixasTxt, porCaixaTxt) {
        const n = Math.min(Math.max(parseInt(qtdCaixasTxt, 10) || 0, 0), 200);
        const por = Number(porCaixaTxt) || 0;
        setCaixas(Array.from({ length: n }, () => (por > 0 ? String(por) : '')));
    }
    const totalCaixas = caixas.reduce((a, q) => a + (Number(q) || 0), 0);
    const faltaAlmox = itemSelecionado ? Number(itemSelecionado.quantidadeEsperada) - Number(itemSelecionado.quantidadeRecebida) : 0;
    const podeConfirmarAlmox =
        caixas.length > 0 && caixas.every((q) => Number(q) > 0) && totalCaixas <= faltaAlmox && !confirmando;

    async function confirmarRecebimentoAlmox() {
        setConfirmando(true);
        setErro(null);
        try {
            const resposta = await api.post(`/nf-importacao/itens/${itemSelecionado.id}/receber-almox`, {
                caixas: caixas.map(Number),
            });
            setResultado(resposta);
            setFluxoAlmox({ etapa: 'conferir', nfItemId: itemSelecionado.id, avisos: [] });
        } catch (e) {
            setErro(e.message);
        } finally {
            setConfirmando(false);
        }
    }

    async function verEtiquetasLote(item) {
        if (lotesReimpressao?.itemId === item.id) {
            setLotesReimpressao(null);
            return;
        }
        try {
            const r = await api.get(`/almox-vertical/lotes?nfItemId=${encodeURIComponent(item.id)}`);
            setLotesReimpressao({ itemId: item.id, lotes: r.lotes || [] });
        } catch (e) {
            setErro(e.message);
        }
    }

    const quantidade = Number(quantidadeInput) || 0;
    const podeConfirmar = deposito && quantidade > 0 && !confirmando;

    async function confirmarRecebimento() {
        setConfirmando(true);
        setErro(null);
        try {
            const resposta = await api.patch(`/nf-importacao/itens/${itemSelecionado.id}/receber`, {
                quantidade,
                deposito,
                paraPulmaoTeste,
            });
            setResultado(resposta);
        } catch (e) {
            setErro(e.message);
        } finally {
            setConfirmando(false);
        }
    }

    // Tira a linha de estoque correspondente do endereço RECEBIMENTO
    // no ZenERP (jogando pra MAQ) - o mesmo passo manual ("Alterar
    // estoque") que o time sempre teve que fazer lá depois de cada
    // recebimento. Best-effort: se der errado, mostra o erro real do
    // Zen e o operador move manualmente dessa vez (não desfaz nada do
    // recebimento, que já terminou).
    async function retirarDoRecebimento() {
        setRetirando(true);
        setRetiradoInfo(null);
        try {
            const resposta = await api.post(`/nf-importacao/itens/${itemSelecionado.id}/retirar-do-recebimento`, {
                quantidade,
            });
            setRetiradoInfo({ ok: true, mensagem: `Retirado do Recebimento - movido pro endereço ${resposta.enderecoFinal} no ZenERP.` });
        } catch (e) {
            setRetiradoInfo({ ok: false, mensagem: e.message });
        } finally {
            setRetirando(false);
        }
    }

    // ------------------------------------------------------------
    // Tela 1: lista de NFs
    // ------------------------------------------------------------
    if (!notaSelecionada) {
        const termo = filtro.trim().toLowerCase();
        const notasFiltradas = notas
            ? notas.filter(
                  (nota) =>
                      // numero vem como numero do ZenERP (nota.number), nao
                      // string - precisa converter antes de comparar, senao
                      // quebra a tela inteira (.toLowerCase nao existe em
                      // number).
                      String(nota.numero ?? '').toLowerCase().includes(termo) ||
                      String(nota.fornecedor ?? '').toLowerCase().includes(termo)
              )
            : [];
        // CORRIGIDO (27/09/2026, a pedido do Dhiefferton - "sempre
        // arquivar os que já foram concluídos"): mesmo padrão de
        // Devolução por NF (NfDevolucao.jsx) - concluída (arquivada=true,
        // vindo do backend) vai numa seção separada no fim da lista, pra
        // não competir com as pendentes/em andamento.
        const notasAtivas = notasFiltradas.filter((nota) => !nota.arquivada);
        const notasArquivadas = notasFiltradas.filter((nota) => nota.arquivada);

        return (
            <div className="tela">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button onClick={() => navigate('/')}>←</button>
                    <span className="badge accent">Recebimento por NF</span>
                </div>

                <input
                    type="text"
                    placeholder="Buscar por número da NF ou fornecedor"
                    value={filtro}
                    onChange={(e) => setFiltro(e.target.value)}
                />

                {carregandoNotas && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Consultando ZenERP...</p>}
                {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}

                {notas && notas.length === 0 && (
                    <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhuma NF de importação encontrada.</p>
                )}

                {notas && notas.length > 0 && notasFiltradas.length === 0 && (
                    <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhuma NF encontrada com essa busca.</p>
                )}

                {notasAtivas.map((nota) => (
                    <button
                        key={nota.id}
                        onClick={() => abrirNota(nota)}
                        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}
                    >
                        <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%' }}>
                            <span style={{ fontWeight: 600 }}>NF {nota.numero}</span>
                            <span
                                className={`badge ${nota.statusRecebimento === 'concluida' ? 'success' : 'warning'}`}
                                style={{ fontSize: 11 }}
                            >
                                {nota.statusRecebimento}
                            </span>
                        </div>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{nota.fornecedor}</span>
                        {nota.notaMae && <span className="badge accent" style={{ fontSize: 11 }}>Filha da NF {nota.notaMae}</span>}
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{nota.data}</span>
                    </button>
                ))}

                {notasArquivadas.length > 0 && (
                    <>
                        <button
                            onClick={() => setMostrarArquivadas((atual) => !atual)}
                            style={{
                                fontSize: 11,
                                color: 'var(--text-muted)',
                                textTransform: 'uppercase',
                                letterSpacing: 0.5,
                                marginTop: 12,
                                borderTop: '1px solid var(--border)',
                                paddingTop: 8,
                                background: 'none',
                                display: 'flex',
                                justifyContent: 'space-between',
                                width: '100%',
                            }}
                        >
                            <span>Arquivadas (concluídas) · {notasArquivadas.length}</span>
                            <span>{mostrarArquivadas ? 'Ocultar ▲' : 'Mostrar ▼'}</span>
                        </button>
                        {mostrarArquivadas && notasArquivadas.map((nota) => (
                            <button
                                key={nota.id}
                                onClick={() => abrirNota(nota)}
                                style={{
                                    display: 'flex',
                                    flexDirection: 'column',
                                    alignItems: 'flex-start',
                                    gap: 2,
                                    opacity: 0.6,
                                }}
                            >
                                <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%' }}>
                                    <span style={{ fontWeight: 600 }}>NF {nota.numero}</span>
                                    <span className="badge success" style={{ fontSize: 11 }}>
                                        {nota.statusRecebimento}
                                    </span>
                                </div>
                                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{nota.fornecedor}</span>
                                {nota.notaMae && <span className="badge accent" style={{ fontSize: 11 }}>Filha da NF {nota.notaMae}</span>}
                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{nota.data}</span>
                            </button>
                        ))}
                    </>
                )}
            </div>
        );
    }

    // ------------------------------------------------------------
    // Tela 2: itens da NF selecionada
    // ------------------------------------------------------------
    const termoItem = buscaItem.trim().toLowerCase();
    const itensVisiveis = !itens ? [] : !termoItem ? itens
        : itens.filter((it) => `${it.sku || ''} ${it.descricao || ''}`.toLowerCase().includes(termoItem));

    if (!itemSelecionado) {
        return (
            <div className="tela">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button onClick={voltarParaNotas}>←</button>
                    <LinkNfZen nota={notaSelecionada} />
                </div>

                <div className="card">
                    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Fornecedor</p>
                    <p style={{ fontSize: 14, fontWeight: 600 }}>{notaSelecionada.fornecedor}</p>
                </div>

                {carregandoItens && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando itens...</p>}
                {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
                {avisoDevolucao && (
                    <div className="card" style={{ background: avisoDevolucao.alertas.length > 0 ? 'var(--warning-bg)' : 'var(--success-bg)' }}>
                        <p style={{ fontSize: 13, fontWeight: 600, color: avisoDevolucao.alertas.length > 0 ? 'var(--warning-text)' : 'var(--success-text)' }}>
                            {avisoDevolucao.titulo}
                        </p>
                        {avisoDevolucao.alertas.map((alerta) => (
                            <p key={alerta} style={{ fontSize: 12, color: 'var(--warning-text)', marginTop: 4 }}>{alerta}</p>
                        ))}
                    </div>
                )}

                {itens && itens.length > 5 && (
                    <input
                        type="text"
                        placeholder="Buscar item por SKU ou descrição"
                        value={buscaItem}
                        onChange={(e) => setBuscaItem(e.target.value)}
                    />
                )}
                {itens && buscaItem.trim() && (
                    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        {itensVisiveis.length} de {itens.length} item(ns)
                    </p>
                )}

                {itens &&
                    itensVisiveis.map((item) => {
                        const completo = item.quantidadeRecebida >= item.quantidadeEsperada;
                        return (
                            <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                <button
                                    disabled={completo}
                                    onClick={() => abrirItem(item)}
                                    style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, opacity: completo ? 0.5 : 1 }}
                                >
                                    <span style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                                        {item.sku}
                                        {item.almox && (
                                            <span style={{ fontSize: 11, fontWeight: 600, padding: '1px 8px', borderRadius: 10, background: 'var(--warning-bg)', color: 'var(--warning-text)' }}>
                                                Almoxarifado
                                            </span>
                                        )}
                                    </span>
                                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.descricao}</span>
                                    <span style={{ fontSize: 12, color: completo ? 'var(--success-text)' : 'var(--text-muted)' }}>
                                        {item.quantidadeRecebida} de {item.quantidadeEsperada} recebido(s)
                                        {completo ? ' · completo' : ''}
                                        {item.recebidoAutomaticamente ? ' · peça (automático)' : ''}
                                    </span>
                                </button>

                                {!item.recebidoAutomaticamente && !completo && Number(item.quantidadeRecebida) === 0 && (
                                    pecaConfirmando === item.id ? (
                                        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                            <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                                                Esse item é do Almoxarifado? Ele fica marcado como peça (automático), com {item.quantidadeEsperada} de {item.quantidadeEsperada} recebido(s), sem gerar pallet nem etiqueta. Se era o último pendente, a NF é concluída.
                                            </p>
                                            <div style={{ display: 'flex', gap: 8 }}>
                                                <button
                                                    style={{ flex: 1 }}
                                                    disabled={marcandoId === item.id}
                                                    onClick={() => setPecaConfirmando(null)}
                                                >
                                                    Cancelar
                                                </button>
                                                <button
                                                    className="primary"
                                                    style={{ flex: 1 }}
                                                    disabled={marcandoId === item.id}
                                                    onClick={() => marcarComoPeca(item)}
                                                >
                                                    {marcandoId === item.id ? 'Marcando...' : 'Marcar como peça'}
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        <button
                                            onClick={() => { setPecaConfirmando(item.id); setAvisoDevolucao(null); }}
                                            style={{ minHeight: 40, padding: '8px 12px', fontSize: 13, color: 'var(--text-secondary)' }}
                                        >
                                            É do Almoxarifado? Marcar como peça
                                        </button>
                                    )
                                )}

                                {item.almox && item.almoxPendente === 'travado' && (
                                    <button
                                        onClick={() => continuarAlmox(item)}
                                        style={{ minHeight: 40, padding: '8px 12px', fontSize: 13, background: 'var(--danger-bg)', color: 'var(--danger-text)', borderColor: 'var(--danger-text)', fontWeight: 700 }}
                                    >
                                        Travado: {{ quantidade: 'quantidade diferente', modelo: 'modelo diferente', nao_veio_na_nota: 'não veio na nota' }[item.almoxMotivo] || 'divergência'} - resolver
                                    </button>
                                )}
                                {item.almox && item.almoxPendente && item.almoxPendente !== 'travado' && (
                                    <button
                                        className="primary"
                                        onClick={() => continuarAlmox(item)}
                                        style={{ minHeight: 40, padding: '8px 12px', fontSize: 13 }}
                                    >
                                        {item.almoxPendente === 'conferir' ? 'Continuar: conferir as caixas' : `Continuar: guardar ${item.almoxGuardar || ''} caixa(s)`}
                                    </button>
                                )}
                                {item.almox && Number(item.quantidadeRecebida) > 0 && (
                                    <>
                                        <button
                                            onClick={() => verEtiquetasLote(item)}
                                            style={{ minHeight: 40, padding: '8px 12px', fontSize: 13, color: 'var(--text-secondary)' }}
                                        >
                                            {lotesReimpressao?.itemId === item.id ? 'Esconder etiquetas de lote' : 'Etiquetas de lote (reimprimir)'}
                                        </button>
                                        {lotesReimpressao?.itemId === item.id && (
                                            <EtiquetasTermicas10x5 etiquetas={lotesReimpressao.lotes.map((l) => ({ tipo: 'lote', ...l }))} />
                                        )}
                                    </>
                                )}

                                {podeReverter && !item.almox && !item.recebidoAutomaticamente && Number(item.quantidadeRecebida) > 0 && (
                                    reverterConfirmando === item.id ? (
                                        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                            <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                                                Reverter o recebimento de {item.quantidadeRecebida} unidade(s)? Apaga os pallets, seriais e movimentações gerados na entrada, e o item volta pra 0 de {item.quantidadeEsperada} pra você receber de novo. Só funciona se nada disso foi usado. Não mexe no ZenERP.
                                            </p>
                                            <div style={{ display: 'flex', gap: 8 }}>
                                                <button
                                                    style={{ flex: 1 }}
                                                    disabled={revertendoId === item.id}
                                                    onClick={() => setReverterConfirmando(null)}
                                                >
                                                    Cancelar
                                                </button>
                                                <button
                                                    className="primary"
                                                    style={{ flex: 1 }}
                                                    disabled={revertendoId === item.id}
                                                    onClick={() => reverterRecebimento(item)}
                                                >
                                                    {revertendoId === item.id ? 'Revertendo...' : 'Reverter recebimento'}
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        <button
                                            onClick={() => { setReverterConfirmando(item.id); setAvisoDevolucao(null); }}
                                            style={{ minHeight: 40, padding: '8px 12px', fontSize: 13, color: 'var(--text-secondary)' }}
                                        >
                                            Reverter recebimento (admin)
                                        </button>
                                    )
                                )}

                                {item.recebidoAutomaticamente && (
                                    devolverConfirmando === item.id ? (
                                        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                            <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                                                Esse item não é do Almoxarifado? Ele volta pra lista como pendente (0 de {item.quantidadeEsperada}) e você recebe normalmente, com depósito e etiqueta.
                                            </p>
                                            <div style={{ display: 'flex', gap: 8 }}>
                                                <button
                                                    style={{ flex: 1 }}
                                                    disabled={devolvendoId === item.id}
                                                    onClick={() => setDevolverConfirmando(null)}
                                                >
                                                    Cancelar
                                                </button>
                                                <button
                                                    className="primary"
                                                    style={{ flex: 1 }}
                                                    disabled={devolvendoId === item.id}
                                                    onClick={() => devolverPraLista(item)}
                                                >
                                                    {devolvendoId === item.id ? 'Devolvendo...' : 'Devolver pra lista'}
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        <button
                                            onClick={() => { setDevolverConfirmando(item.id); setAvisoDevolucao(null); }}
                                            style={{ minHeight: 40, padding: '8px 12px', fontSize: 13, color: 'var(--text-secondary)' }}
                                        >
                                            Não é do Almoxarifado? Devolver pra lista
                                        </button>
                                    )
                                )}
                            </div>
                        );
                    })}
            </div>
        );
    }

    // ------------------------------------------------------------
    // Tela 3: receber o item selecionado
    // ------------------------------------------------------------
    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={voltarParaItens}>←</button>
                <span className="badge accent">{itemSelecionado.sku}</span>
            </div>

            {resultado?.almox ? (
                <>
                    <div className="card" style={{ display: 'flex', gap: 6, alignItems: 'center', justifyContent: 'center', fontSize: 12 }}>
                        {[['receber', '1. Receber'], ['conferir', '2. Conferir'], ['guardar', '3. Guardar']].map(([k, rot], i) => {
                            const ordem = { receber: 0, conferir: 1, guardar: 2, fim: 3 };
                            const atualIdx = ordem[fluxoAlmox?.etapa || 'conferir'];
                            const feito = i < atualIdx || (fluxoAlmox?.etapa === 'fim' && !(fluxoAlmox?.divergente && i === 2));
                            const ativo = i === atualIdx;
                            return (
                                <span key={k} style={{ padding: '3px 10px', borderRadius: 10, fontWeight: ativo ? 700 : 500, background: ativo ? 'var(--warning-bg)' : feito ? 'var(--success-bg)' : 'transparent', color: ativo ? 'var(--warning-text)' : feito ? 'var(--success-text)' : 'var(--text-muted)' }}>
                                    {feito ? '✓ ' : ''}{rot}
                                </span>
                            );
                        })}
                    </div>

                    {!resultado.retomada && resultado.lotes.length > 0 && (
                        <>
                            <div className="card" style={{ background: 'var(--success-bg)' }}>
                                <p style={{ fontSize: 14, fontWeight: 600, color: 'var(--success-text)' }}>
                                    {resultado.lotes.length} lote(s): {resultado.lotes[0].codigo}
                                    {resultado.lotes.length > 1 ? ` a ${resultado.lotes[resultado.lotes.length - 1].codigo}` : ''}
                                </p>
                                <p style={{ fontSize: 12, color: 'var(--success-text)' }}>Cole uma etiqueta em cada caixa.</p>
                                {resultado.notaConcluida && (
                                    <p style={{ fontSize: 12, color: 'var(--success-text)', marginTop: 4 }}>NF concluída - todos os itens foram recebidos.</p>
                                )}
                            </div>
                            {fluxoAlmox?.etapa === 'conferir' && <EtiquetasTermicas10x5 etiquetas={resultado.lotes.map((l) => ({ tipo: 'lote', ...l }))} />}
                        </>
                    )}

                    {fluxoAlmox?.avisos?.length > 0 && fluxoAlmox.etapa !== 'fim' && (
                        <div className="card" style={{ background: 'var(--success-bg)' }}>
                            {fluxoAlmox.avisos.map((a, i) => (
                                <p key={i} style={{ fontSize: 12, color: 'var(--success-text)' }}>{a}</p>
                            ))}
                        </div>
                    )}

                    {fluxoAlmox?.etapa === 'conferir' && (
                        <ConferenciaItem nfItemId={fluxoAlmox.nfItemId} semVoltar onConcluido={aposConferir} />
                    )}

                    {fluxoAlmox?.etapa === 'guardar' && fluxoAlmox.fila.length > 0 && (
                        <>
                            <GuardarLote
                                key={fluxoAlmox.fila[fluxoAlmox.idx]}
                                codigo={fluxoAlmox.fila[fluxoAlmox.idx]}
                                semVoltar
                                rotulo={`Caixa ${fluxoAlmox.idx + 1} de ${fluxoAlmox.fila.length}`}
                                onFeito={aposGuardarLote}
                                onTrocarLote={(c) => {
                                    const i = fluxoAlmox.fila.indexOf(c);
                                    if (i >= 0) setFluxoAlmox((f) => ({ ...f, idx: i }));
                                }}
                            />
                            <button onClick={voltarParaItens} style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                                Guardar o resto depois
                            </button>
                        </>
                    )}

                    {fluxoAlmox?.etapa === 'fim' && (
                        <>
                            <div className="card" style={{ background: fluxoAlmox.divergente ? 'var(--danger-bg)' : 'var(--success-bg)' }}>
                                <p style={{ fontSize: 14, fontWeight: 700, color: fluxoAlmox.divergente ? 'var(--danger-text)' : 'var(--success-text)' }}>
                                    {fluxoAlmox.divergente ? 'Item travado até resolver' : 'Item concluído: recebido, conferido e guardado'}
                                </p>
                                {(fluxoAlmox.avisos || []).map((a, i) => (
                                    <p key={i} style={{ fontSize: 12, color: fluxoAlmox.divergente ? 'var(--danger-text)' : 'var(--success-text)' }}>{a}</p>
                                ))}
                            </div>
                            <button className="primary" style={{ width: '100%' }} onClick={voltarParaItens}>
                                Voltar pros itens
                            </button>
                        </>
                    )}

                    {fluxoAlmox?.etapa === 'conferir' && (
                        <button onClick={voltarParaItens} style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                            Conferir depois
                        </button>
                    )}
                </>
            ) : itemSelecionado.almox ? (
                <>
                    <div className="card">
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Produto</p>
                        <p style={{ fontSize: 14, fontWeight: 600 }}>{itemSelecionado.sku}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{itemSelecionado.descricao}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Falta receber: {faltaAlmox}</p>
                        <span style={{ alignSelf: 'flex-start', fontSize: 11, fontWeight: 600, padding: '1px 8px', borderRadius: 10, background: 'var(--warning-bg)', color: 'var(--warning-text)' }}>
                            Almoxarifado · etiqueta de lote por caixa
                        </span>
                    </div>

                    {/* 09/12/2026: um campo embaixo do outro (antes lado a lado) */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div>
                            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>Quantas caixas?</label>
                            <input
                                type="number"
                                value={qtdCaixasInput}
                                onChange={(e) => { setQtdCaixasInput(e.target.value); montarCaixas(e.target.value, porCaixaInput); }}
                                style={{ textAlign: 'center', fontSize: 20 }}
                            />
                        </div>
                        <div>
                            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>Peças por caixa</label>
                            <input
                                type="number"
                                value={porCaixaInput}
                                onChange={(e) => { setPorCaixaInput(e.target.value); montarCaixas(qtdCaixasInput, e.target.value); }}
                                style={{ textAlign: 'center', fontSize: 20 }}
                            />
                        </div>
                    </div>

                    {caixas.length > 0 && (
                        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Ajuste se alguma caixa tiver quantidade diferente:</p>
                            {caixas.map((q, i) => (
                                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <span style={{ fontSize: 12, width: 70 }}>Caixa {i + 1}</span>
                                    <input
                                        type="number"
                                        value={q}
                                        onChange={(e) => setCaixas((atual) => atual.map((v, j) => (j === i ? e.target.value : v)))}
                                        style={{ flex: 1, textAlign: 'center' }}
                                    />
                                </div>
                            ))}
                            <p style={{ fontSize: 13, fontWeight: 600, color: totalCaixas > faltaAlmox ? 'var(--danger-text)' : 'inherit' }}>
                                Total: {totalCaixas} de {faltaAlmox} que faltam
                                {totalCaixas > faltaAlmox ? ' - passou do esperado' : ''}
                            </p>
                        </div>
                    )}

                    <button className="primary" disabled={!podeConfirmarAlmox} onClick={confirmarRecebimentoAlmox}>
                        {confirmando ? 'Gerando lotes...' : `Confirmar e gerar ${caixas.length || ''} etiqueta(s) de lote`}
                    </button>
                    {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
                </>
            ) : resultado ? (
                <>
                    <div className="card" style={{ background: 'var(--success-bg)' }}>
                        {resultado.palletsGerados.some((p) => p.etiquetaMestre) ? (
                            // Etiqueta mestre (26/11/2026): peça sem serial do PEC só soma no saldo
                            // da etiqueta fixa do cadastro - não gera pallet nem etiqueta nova.
                            <>
                                <p style={{ fontSize: 11, color: 'var(--success-text)' }}>Somado na etiqueta mestre</p>
                                <p style={{ fontSize: 14, fontWeight: 600, color: 'var(--success-text)' }}>
                                    #{resultado.palletsGerados[0].etiquetaCodigo} · saldo {resultado.palletsGerados[resultado.palletsGerados.length - 1].saldoEtiqueta}
                                </p>
                                <p style={{ fontSize: 12, color: 'var(--success-text)' }}>Guardar em: {resultado.palletsGerados[0].enderecoSugerido}</p>
                            </>
                        ) : (
                            <>
                                <p style={{ fontSize: 11, color: 'var(--success-text)' }}>
                                    {resultado.palletsGerados.length > 1
                                        ? `${resultado.palletsGerados.length} pallets gerados`
                                        : 'Pallet gerado'}
                                </p>
                                {resultado.palletsGerados.map((p, i) => (
                                    <p key={p.palletId || i} style={{ fontSize: 14, fontWeight: 600, color: 'var(--success-text)' }}>
                                        {p.enderecoSugerido}
                                        {p.numerosSerieGerados?.length > 0 && ` · ${p.numerosSerieGerados.length} série(s)`}
                                    </p>
                                ))}
                            </>
                        )}
                        {resultado.notaConcluida && (
                            <p style={{ fontSize: 12, color: 'var(--success-text)', marginTop: 4 }}>
                                NF concluída - todos os itens foram recebidos.
                            </p>
                        )}
                    </div>

                    {(() => {
                        // Etiqueta de pallet (endereco): uma por pallet.
                        if (resultado.palletsGerados.some((p) => p.etiquetaMestre)) return null;
                        const etiquetasPallet = resultado.palletsGerados.map((p) => ({
                            tipo: 'endereco',
                            sku: itemSelecionado.sku,
                            descricao: itemSelecionado.descricao,
                            // Quantidade DESSE pallet (11/09/2026) - o
                            // backend devolve isso por pallet (p.quantidade).
                            quantidade: p.quantidade,
                            deposito,
                            etiquetaCodigo: p.etiquetaCodigo,
                            enderecoSugerido: p.enderecoSugerido,
                        }));
                        // Produto serializado: uma etiqueta por maquina, com
                        // o numero de serie que o proprio sistema gerou -
                        // esse numero e o que vai ser bipado depois na
                        // separacao, entao a etiqueta precisa estar na caixa
                        // de cada maquina antes de guardar.
                        const seriesPorPallet = resultado.palletsGerados.map((p) =>
                            (p.numerosSerieGerados || []).map((serie) => ({
                                tipo: 'default',
                                sku: itemSelecionado.sku,
                                descricao: itemSelecionado.descricao,
                                codigoBarras: resultado.produtoCodigoBarras,
                                numeroSerie: serie,
                                palletCodigo: p.etiquetaCodigo,
                                enderecoSugerido: p.enderecoSugerido,
                            }))
                        );
                        // Como sempre foi: UMA lista so, na ordem etiqueta do pallet + as series dele, depois o
                        // proximo pallet + as series dele... (sem abas - todas as etiquetas ja saem juntas).
                        const etiquetasTodas = etiquetasPallet.flatMap((etiquetaPallet, i) => [etiquetaPallet, ...seriesPorPallet[i]]);
                        return <EtiquetasTermicas10x5 etiquetas={etiquetasTodas} />;
                    })()}

                    <button
                        style={{ width: '100%', marginTop: 8 }}
                        disabled={retirando || retiradoInfo?.ok}
                        onClick={retirarDoRecebimento}
                    >
                        {retirando ? 'Retirando do Recebimento...' : retiradoInfo?.ok ? 'Retirado do Recebimento ✓' : 'Retirar do Recebimento'}
                    </button>
                    {retiradoInfo && !retiradoInfo.ok && (
                        <p style={{ fontSize: 12, color: 'var(--danger-text)', marginTop: 4 }}>{retiradoInfo.mensagem}</p>
                    )}

                    <button className="primary" style={{ width: '100%', marginTop: 8 }} onClick={voltarParaItens}>
                        Voltar pros itens
                    </button>
                </>
            ) : (
                <>
                    <div className="card">
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Produto</p>
                        <p style={{ fontSize: 14, fontWeight: 600 }}>{itemSelecionado.sku}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{itemSelecionado.descricao}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            Falta receber: {itemSelecionado.quantidadeEsperada - itemSelecionado.quantidadeRecebida}
                        </p>
                    </div>

                    {!deposito && (
                        <>
                            <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Para qual depósito vai?</p>
                            {DEPOSITOS.map((d) => (
                                <button key={d} onClick={() => setDeposito(d)}>
                                    {d}
                                </button>
                            ))}
                        </>
                    )}

                    {deposito && (
                        <>
                            <div className="card">
                                <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>Depósito</p>
                                <p style={{ fontSize: 14, fontWeight: 600 }}>{deposito}</p>
                            </div>

                            <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>Quantidade recebida agora</label>
                            <input
                                type="number"
                                value={quantidadeInput}
                                onChange={(e) => setQuantidadeInput(e.target.value)}
                                style={{ textAlign: 'center', fontSize: 20 }}
                            />

                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-muted)', margin: '10px 0' }}>
                                <input
                                    type="checkbox"
                                    checked={paraPulmaoTeste}
                                    onChange={(e) => setParaPulmaoTeste(e.target.checked)}
                                />
                                Precisa testar antes de subir (Pulmão Teste)
                            </label>
                            {paraPulmaoTeste && (
                                <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '0 0 10px' }}>
                                    Vai direto pro Pulmão Teste (sem endereço no vertical) - só sobe depois que alguém
                                    aprovar o teste na tela de Estoque Pulmão.
                                </p>
                            )}

                            <button className="primary" disabled={!podeConfirmar} onClick={confirmarRecebimento}>
                                {confirmando ? 'Gerando pallet(s)...' : 'Confirmar recebimento'}
                            </button>
                        </>
                    )}

                    {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
                </>
            )}
        </div>
    );
}