import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import BipagemInput from '../components/BipagemInput.jsx';
import { useRotulosStatus, rotuloDe } from '../lib/rotulosStatus.js';
import { mostrarImpressao } from '../lib/impressaoOs.js';

// Novo fluxo de Separacao - dispara chamadas reais no ZenERP a cada
// passo: 2 iniciar-reserva -> 3 bipar-serial (unidade por unidade) ->
// 6 foto -> 4 finalizar-reserva -> 7 definir-volume (quantidade
// preenchida manualmente pelo colaborador) -> 5 finalizar-romaneio.
// O outgoingListOpVolumeCreateAuto so funciona com o romaneio ainda
// em PICKED - por isso definir-volume precisa vir ANTES de
// finalizar-romaneio (que muda o status pra PACKED).
const ETAPA_PROXIMA_ACAO = {
    pendente: 'iniciar-reserva',
    reserva_iniciada: 'alocar-estoque',
    estoque_alocado: 'foto',
    reserva_finalizada: 'definir-volume',
    volume_definido: 'finalizar-romaneio', romaneio_finalizado: 'liberar-nota',
};

const ETAPA_LABEL = {
    pendente: 'Aguardando iniciar reserva',
    reserva_iniciada: 'Reserva iniciada',
    estoque_alocado: 'Estoque alocado',
    reserva_finalizada: 'Reserva finalizada',
    volume_definido: 'Volume definido',
    romaneio_finalizado: 'Romaneio finalizado', nota_liberada: 'Nota liberada - concluido',
    concluido_no_erp: 'Reserva finalizada - concluída',
    embarque_liberado: 'Embarque liberado',
    processado_externamente: 'Finalizado no Zen',
    revertido_no_zen: 'OS revertida no Zen',
};

// Rótulo do perfil de separação mostrado como tag (canto inferior direito do card na fila e no detalhe).
const ROTULO_PERFIL = { EXPEDICAO: 'Expedição', BAIXA_ESTOQUE: 'Baixa de estoque' };
function seloPerfil(codigo) {
    if (!codigo) return null;
    return ROTULO_PERFIL[codigo] || codigo;
}

// Tag verde (30/11/2026): todas as peças do almoxarifado do pedido já foram bipadas.
function TagAlmoxConcluido({ ativo }) {
    if (!ativo) return null;
    return (
        <span className="badge" style={{ fontSize: 11, background: '#dcfce7', color: '#166534', border: '1px solid #86efac' }}>
            ✓ Peças do almoxarifado concluídas
        </span>
    );
}

// 25/11/2026: pedido com peças do almoxarifado mostra "<perfil>/Almoxarifado" em amarelo.
function SeloPerfil({ codigo, temAlmox }) {
    const rotulo = seloPerfil(codigo);
    if (!rotulo) return null;
    if (!temAlmox) return <span className="badge neutro" style={{ fontSize: 11 }}>{rotulo}</span>;
    return (
        <span
            className="badge"
            style={{ fontSize: 11, background: 'var(--warning-bg, #fef3c7)', color: 'var(--warning-text, #92400e)', border: '1px solid #fcd34d' }}
            title="Pedido com peças do Almoxarifado"
        >
            {rotulo}/Almoxarifado
        </span>
    );
}

// Data em que o pedido foi incluído no ZenERP (pickingOrder.date,
// gravado em pedidos.criado_em na sincronização) - não é a data em
// que o pedido chegou aqui no coletor, é quando o ZenERP criou a
// ordem de separação.
function formatarData(valor) {
    if (!valor) return null;
    return new Date(valor).toLocaleDateString('pt-BR');
}

export default function SeparacaoErp() {
    // Rótulos de etapa personalizados no painel (Fase 8A). Sem personalização = textos de sempre.
    const rotulosStatus = useRotulosStatus();
    const navigate = useNavigate();
    const [fila, setFila] = useState(null);
    const [filtro, setFiltro] = useState('');
    // Filtro por perfil de separação (Expedição, Baixa de estoque, Almoxarifado…): fica lembrado no coletor
    const [filtroPerfil, setFiltroPerfilState] = useState(() => { try { return localStorage.getItem('sep_filtro_perfil') || ''; } catch { return ''; } });
    const setFiltroPerfil = (v) => { setFiltroPerfilState(v); try { localStorage.setItem('sep_filtro_perfil', v); } catch { /* sem storage */ } };
    const [pedido, setPedido] = useState(null);
    const [carregando, setCarregando] = useState(false);
    const [atualizandoFila, setAtualizandoFila] = useState(false);
    const [erro, setErro] = useState(null);
    const [fotos, setFotos] = useState([]);
    const [comprimindo, setComprimindo] = useState(false);
    const [fotoAmpliada, setFotoAmpliada] = useState(null);
    const [itens, setItens] = useState(null);
    const [ultimaLeitura, setUltimaLeitura] = useState(null);
    // Alocação em lote no Zen (26/11/2026): progresso/erros do "Alocar no Zen"
    const [alocacao, setAlocacao] = useState(null);
    const [quantidadeVolume, setQuantidadeVolume] = useState(''); // 30/11/2026: sem padrão - o operador tem que informar
    const [buscandoOrdem, setBuscandoOrdem] = useState(false);
    // 25/11/2026: card da lista expande pra mostrar os itens e tem o botão de imprimir a OS
    // (mesmo fluxo da tela Imprimir Ordem de Separação).
    const [expandidos, setExpandidos] = useState({});
    const [itensCard, setItensCard] = useState({});
    const [imprimindoId, setImprimindoId] = useState(null);
    const [avisosCard, setAvisosCard] = useState({});

    function alternarItensCard(id) {
        setExpandidos((atual) => ({ ...atual, [id]: !atual[id] }));
        if (!itensCard[id]) {
            setItensCard((atual) => ({ ...atual, [id]: 'carregando' }));
            api.get(`/separacao-erp/${id}/itens`)
                .then((lista) => setItensCard((atual) => ({ ...atual, [id]: lista })))
                .catch((e) => setItensCard((atual) => ({ ...atual, [id]: { erro: e.message } })));
        }
    }

    // Impressão de várias OS de uma vez (30/11/2026): caixas de seleção nos cards + "Imprimir selecionadas".
    // Usa POST /separacao-erp/imprimir-lote (um PDF só com todas as ordens).
    const [selecionados, setSelecionados] = useState({});
    const [imprimindoLote, setImprimindoLote] = useState(false);
    const [avisoLote, setAvisoLote] = useState(null);
    function alternarSelecao(id) { setSelecionados((atual) => { const n = { ...atual }; if (n[id]) delete n[id]; else n[id] = true; return n; }); }
    function imprimirSelecionados(ids) {
        if (!ids.length) return;
        const janelaImpressao = window.open('', '_blank');
        setImprimindoLote(true); setAvisoLote(null);
        api.post('/separacao-erp/imprimir-lote', { pedidoIds: ids })
            .then((resultado) => {
                if (!mostrarImpressao(janelaImpressao, resultado, `${ids.length} ordens de separação`)) {
                    setAvisoLote('O navegador bloqueou a aba de impressão - permita pop-up pra esse site e tente de novo.');
                    return;
                }
                const agora = new Date().toISOString();
                const marcados = new Set(ids);
                setFila((atual) => (atual ? atual.map((x) => (marcados.has(x.id) ? { ...x, impresso_em: agora } : x)) : atual));
                const semTransp = (resultado.transportadoras || []).filter((t) => t.aplicado === false).map((t) => t.numeroErp);
                if (semTransp.length) setAvisoLote(`Não deu pra ajustar a transportadora automaticamente em ${semTransp.join(', ')} - confira no Zen antes de despachar.`);
                setSelecionados({});
            })
            .catch((e) => {
                if (janelaImpressao) janelaImpressao.close();
                setAvisoLote(e.message || 'Falha ao gerar a impressão');
            })
            .finally(() => setImprimindoLote(false));
    }

    function imprimirCard(p) {
        // Aba aberta aqui, dentro do clique, senão o navegador bloqueia como pop-up.
        const janelaImpressao = window.open('', '_blank');
        setImprimindoId(p.id);
        setAvisosCard((atual) => ({ ...atual, [p.id]: null }));
        api.post(`/separacao-erp/${p.id}/preparar-impressao`, {})
            .then((resultado) => {
                if (!mostrarImpressao(janelaImpressao, resultado, `OS ${p.numero_erp}`)) {
                    setAvisosCard((atual) => ({ ...atual, [p.id]: 'O navegador bloqueou a aba de impressão - permita pop-up pra esse site e tente de novo.' }));
                    return;
                }
                const agora = new Date().toISOString();
                setFila((atual) => (atual ? atual.map((x) => (x.id === p.id ? { ...x, impresso_em: agora } : x)) : atual));
                if (resultado.transportadora && resultado.transportadora.aplicado === false) {
                    setAvisosCard((atual) => ({ ...atual, [p.id]: 'Não deu pra ajustar a transportadora automaticamente - confira no Zen antes de despachar.' }));
                }
            })
            .catch((e) => {
                if (janelaImpressao) janelaImpressao.close();
                setAvisosCard((atual) => ({ ...atual, [p.id]: e.message || 'Falha ao gerar a impressão' }));
            })
            .finally(() => setImprimindoId(null));
    }
    const inputFotoRef = useRef(null);

    // Nao carrega a fila sozinho ao montar - o operador clica em
    // "Atualizar" quando quiser buscar os pedidos mais recentes do
    // ZenERP. Isso evita ficar dependendo de uma atualizacao
    // automatica que pode nao refletir um pedido novo na hora.
    // 25/11/2026: a lista vem na hora do banco do WMS; a sincronizacao com o Zen roda em
    // segundo plano e, quando termina, recarrega a lista sem travar a tela.
    const [sincronizandoZen, setSincronizandoZen] = useState(false);
    function buscarFila() {
        return api.get('/separacao-erp/fila').then(setFila);
    }
    function carregarFila({ sincronizar = true } = {}) {
        setAtualizandoFila(true);
        setErro(null);
        buscarFila()
            .catch((e) => setErro(e.message))
            .finally(() => setAtualizandoFila(false));
        if (!sincronizar) return;
        setSincronizandoZen(true);
        api.post('/separacao-erp/sincronizar', {})
            .then(() => buscarFila())
            .catch(() => {})
            .finally(() => setSincronizandoZen(false));
    }

    useEffect(() => {
        if (pedido && ETAPA_PROXIMA_ACAO[pedido.etapa_separacao] === 'alocar-estoque') {
            carregarItens(pedido.id);
        } else {
            setItens(null);
        }
    }, [pedido?.id, pedido?.etapa_separacao]);

    // Ao chegar na etapa da foto sem nenhuma foto na tela (ex.: a tela foi recarregada
    // depois de uma falha ao finalizar a reserva), repoe as fotos que o servidor ja tem
    // salvas pro pedido (POST /foto grava antes do finalizar-reserva). So roda quando o
    // pedido/etapa muda - remover fotos na tela nao dispara de novo.
    useEffect(() => {
        if (
            pedido &&
            ETAPA_PROXIMA_ACAO[pedido.etapa_separacao] === 'foto' &&
            Array.isArray(pedido.fotos_separacao_base64) &&
            pedido.fotos_separacao_base64.length > 0
        ) {
            setFotos((atual) => (atual.length > 0 ? atual : pedido.fotos_separacao_base64));
        }
    }, [pedido?.id, pedido?.etapa_separacao]);

    // manterFotos (19/10/2026, pedido 47522: "tentamos finalizar a reserva,
    // nao foi e sumiu todas as fotos"): a falha em confirmarFotos recarregava o
    // pedido por aqui e o setFotos([]) apagava as fotos tiradas. Nesse caso
    // (manterFotos = true) as fotos ficam na tela.
    function abrirPedido(id, manterFotos = false) {
        // manterFotos tambem preserva a mensagem de erro que acabou de ser mostrada (antes o
        // setErro(null) daqui apagava o motivo da falha na mesma hora, sem o operador ler).
        if (!manterFotos) {
            setErro(null);
            setFotos([]);
        }
        setUltimaLeitura(null);
        setQuantidadeVolume('');
        api.get(`/separacao-erp/${id}`).then(setPedido).catch((e) => setErro(e.message));
    }

    // Bipar o QR da "Ordem de separação NNNNN" (documento impresso
    // pelo ZenERP) - o código lido é só esse número puro. Acha o
    // pedido direto pelo número, sem precisar a fila já estar
    // carregada ou o operador rolar/procurar na lista, e abre a tela
    // de ações dele igual a tocar num item da lista - se a ordem
    // ainda não foi tocada, essa tela já cai na parte de "Executar:
    // iniciar reserva".
    function biparOrdem(codigo) {
        setBuscandoOrdem(true);
        setErro(null);
        api.get(`/separacao-erp/buscar/${encodeURIComponent(codigo)}`)
            .then((encontrado) => abrirPedido(encontrado.id))
            .catch((e) => setErro(e.message))
            .finally(() => setBuscandoOrdem(false));
    }

    function carregarItens(pedidoId) {
        api.get(`/separacao-erp/${pedidoId}/itens`).then(setItens).catch((e) => setErro(e.message));
    }

    function voltarParaLista() {
        setPedido(null);
        setFotos([]);
        setErro(null);
        carregarFila({ sincronizar: false });
    }

    async function executarPasso(nome) {
        setCarregando(true);
        setErro(null);
        try {
            await api.post(`/separacao-erp/${pedido.id}/${nome}`, {});
            abrirPedido(pedido.id);
        } catch (e) {
            setErro(e.message);
        } finally {
            setCarregando(false);
        }
    }

    async function confirmarVolume() {
        const quantidade = Number(quantidadeVolume);
        if (!quantidade || quantidade < 1) {
            setErro('Informe uma quantidade de volume válida (1 ou mais)');
            return;
        }
        setCarregando(true);
        setErro(null);
        try {
            await api.post(`/separacao-erp/${pedido.id}/definir-volume`, { quantidade });
            abrirPedido(pedido.id);
        } catch (e) {
            setErro(e.message);
        } finally {
            setCarregando(false);
        }
    }

    // 25/11/2026: almoxarifado - etiqueta da caixa bin (M<sku>, SKU ou código de barras) de peça
    // sem serial abre a quantidade; qualquer outro código segue como serial.
    const [caixaAlmox, setCaixaAlmox] = useState(null);
    const [qtdAlmox, setQtdAlmox] = useState('');
    function itemDaCaixa(codigo) {
        const c0 = String(codigo || '').trim();
        // aceita "#M<sku>" (30/11/2026) - só tira o # quando vem seguido de M (serial continua com #)
        const c = /^#m/i.test(c0) ? c0.slice(1) : c0;
        const semM = /^m/i.test(c) ? c.slice(1) : null;
        return (itens || []).find((it) => it.almoxarifado && !it.separado_externo && !it.serializado
            && it.status !== 'completo' && (it.sku === c || it.sku === semM || (it.codigo_barras && it.codigo_barras === c)));
    }
    function biparCodigo(codigo) {
        const item = itemDaCaixa(codigo);
        // Etiqueta de caixa (M<sku>) que não abre quantidade: explica o motivo em vez de tentar como serial.
        const c = String(codigo || '').trim().replace(/^#(?=m)/i, '');
        if (!item && /^m\d/i.test(c)) {
            const sku = c.slice(1);
            const doPedido = (itens || []).find((it) => it.sku === sku);
            setUltimaLeitura({
                ok: false,
                mensagem: !doPedido
                    ? `A etiqueta ${c} é da caixa do SKU ${sku}, que não faz parte desta ordem de separação.`
                    : doPedido.quantidade_separada >= doPedido.quantidade_x
                        ? `O item ${sku} já está completo (${doPedido.quantidade_separada}/${doPedido.quantidade_x}) - não precisa bipar.`
                        : doPedido.serializado
                            ? `O item ${sku} tem serial - bipe o serial de cada peça, não a etiqueta da caixa.`
                            : `O item ${sku} não está marcado para bipagem pelo almoxarifado no WMS.`,
            });
            return;
        }
        if (item) {
            setUltimaLeitura(null);
            setCaixaAlmox({ ...item, codigo: String(codigo).trim() });
            setQtdAlmox(String(item.quantidade_x - item.quantidade_separada));
            return;
        }
        biparSerial(codigo);
    }
    async function confirmarAlmox() {
        if (!caixaAlmox) return;
        setCarregando(true);
        setErro(null);
        try {
            const resultado = await api.post(`/separacao-erp/${pedido.id}/bipar-almoxarifado`, { codigo: caixaAlmox.codigo, quantidade: Number(qtdAlmox) });
            setCaixaAlmox(null);
            const aviso = resultado.etiqueta?.semSaldo ? ` · etiqueta ${resultado.etiqueta.codigo} sem saldo suficiente no WMS` : '';
            setUltimaLeitura({ ok: true, ...resultado, aviso });
            await carregarItens(pedido.id);
            if (resultado.tudoBipado) alocarNoZen(pedido.id);
        } catch (e) {
            setUltimaLeitura({ ok: false, mensagem: e.message });
        } finally {
            setCarregando(false);
        }
    }

    async function biparSerial(serial) {
        setCarregando(true);
        setErro(null);
        setUltimaLeitura(null);
        try {
            const resultado = await api.post(`/separacao-erp/${pedido.id}/bipar-serial`, { serial });
            setUltimaLeitura({ ok: true, ...resultado });
            await carregarItens(pedido.id);
            if (resultado.pedidoCompleto) {
                abrirPedido(pedido.id);
            } else if (resultado.emLote && resultado.tudoBipado && resultado.alocacaoPendente > 0) {
                // último item bipado: aloca tudo de uma vez no Zen
                alocarNoZen(pedido.id);
            }
        } catch (e) {
            setUltimaLeitura({ ok: false, mensagem: e.message });
        } finally {
            setCarregando(false);
        }
    }

    // Chama POST /alocar-pendentes em laço (cada chamada aloca um lote) até zerar ou parar de andar.
    async function alocarNoZen(pedidoId) {
        setAlocacao({ rodando: true, pendentes: null, erros: [] });
        let anterior = Infinity;
        try {
            for (let volta = 0; volta < 30; volta++) {
                const r = await api.post(`/separacao-erp/${pedidoId}/alocar-pendentes`, {});
                const avisosConf = (r.conferencia || []).map((c) => `${c.sku}: ${c.detalhe}`);
                setAlocacao({ rodando: true, pendentes: r.pendentes, erros: [...(r.erros || []), ...avisosConf] });
                if (r.pedidoCompleto || r.pendentes === 0) {
                    if (autoAlocRef.current.chave) autoAlocRef.current.feitos.add(autoAlocRef.current.chave);
                    setAlocacao(null);
                    abrirPedido(pedidoId);
                    return;
                }
                if (r.pendentes >= anterior && (r.erros || []).length > 0) {
                    setAlocacao({ rodando: false, pendentes: r.pendentes, erros: r.erros });
                    return;
                }
                anterior = r.pendentes;
            }
            setAlocacao((a) => ({ ...a, rodando: false }));
        } catch (e) {
            setAlocacao((a) => ({ rodando: false, pendentes: a?.pendentes ?? null, erros: [e.message] }));
        }
    }

    // Alocação automática (30/11/2026, pedido do Dhiefferton: "isso tem que ser automático"). Pedido com
    // peças do almoxarifado aloca DUAS vezes: quando terminam as peças do almoxarifado e quando terminam as
    // máquinas da expedição (o que terminar primeiro aloca primeiro). Pedido só de um tipo aloca uma vez, no
    // fim. Também roda ao abrir a ordem / recarregar a tela, e tenta de novo depois de falha (até 3 vezes,
    // 10 s entre elas). O botão "Alocar no Zen" fica só como plano B.
    const autoAlocRef = useRef({ pedidoId: null, chave: null, tentativas: 0, timer: null, feitos: new Set() });
    const [, setAutoTick] = useState(0); // só pra redesenhar quando agenda/dispara a tentativa automática
    useEffect(() => {
        const ctl = autoAlocRef.current;
        if (!pedido || pedido.id !== ctl.pedidoId) {
            clearTimeout(ctl.timer);
            autoAlocRef.current = { pedidoId: pedido?.id ?? null, chave: null, tentativas: 0, timer: null, feitos: new Set() };
        }
        if (!pedido || ETAPA_PROXIMA_ACAO[pedido.etapa_separacao] !== 'alocar-estoque') return undefined;
        if (alocacao?.rodando || !Array.isArray(itens) || itens.length === 0) return undefined;
        const c = autoAlocRef.current;
        const pendentes = alocacao ? alocacao.pendentes : pedido.alocacoes_pendentes;
        const feito = (i) => Number(i.quantidade_separada) >= Number(i.quantidade_x);
        const completo = (lista) => lista.length > 0 && lista.every(feito);
        const almox = itens.filter((i) => i.almoxarifado && !i.separado_externo);
        const expedicao = itens.filter((i) => !i.almoxarifado);
        let chave = null;
        if (completo(itens)) chave = Number(pendentes) > 0 ? 'tudo' : null;
        else if (almox.length && expedicao.length && completo(almox) && !c.feitos.has('almox')) chave = 'almox';
        else if (almox.length && expedicao.length && completo(expedicao) && !c.feitos.has('expedicao')) chave = 'expedicao';
        if (!chave) return undefined;
        if (chave !== c.chave) { clearTimeout(c.timer); c.timer = null; c.chave = chave; c.tentativas = 0; }
        if (c.tentativas >= 3 || c.timer) return undefined;
        const espera = c.tentativas === 0 ? 300 : 10000;
        c.timer = setTimeout(() => {
            c.timer = null;
            c.tentativas += 1;
            setAutoTick((n) => n + 1);
            alocarNoZen(pedido.id);
        }, espera);
        setAutoTick((n) => n + 1);
        return undefined;
    }, [pedido, itens, alocacao]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => () => clearTimeout(autoAlocRef.current.timer), []);

    function abrirCamera() {
        inputFotoRef.current?.click();
    }

    function comprimirImagem(arquivo) {
        return new Promise((resolve, reject) => {
            const leitor = new FileReader();
            leitor.onload = () => {
                const img = new Image();
                img.onload = () => {
                    const MAX_LADO = 1000;
                    let { width, height } = img;
                    if (width > height && width > MAX_LADO) {
                        height = Math.round((height * MAX_LADO) / width);
                        width = MAX_LADO;
                    } else if (height > MAX_LADO) {
                        width = Math.round((width * MAX_LADO) / height);
                        height = MAX_LADO;
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);
                    resolve(canvas.toDataURL('image/jpeg', 0.6));
                };
                img.onerror = reject;
                img.src = leitor.result;
            };
            leitor.onerror = reject;
            leitor.readAsDataURL(arquivo);
        });
    }

    // 30/11/2026 (pedido do Dhiefferton: "deve salvar as fotos sem precisar finalizar a reserva"):
    // cada foto tirada na etapa final vai na hora pro servidor (anexa às fotos da ordem). Dá pra sair da
    // tela e voltar depois: as fotos voltam sozinhas. "Finalizar reserva" só fecha a reserva.
    const [salvandoFoto, setSalvandoFoto] = useState(false);
    function guardarNoPedido(lista) {
        setPedido((atual) => (atual && atual.id === pedido?.id ? { ...atual, fotos_separacao_base64: lista } : atual));
    }
    async function tratarFoto(e) {
        const arquivo = e.target.files?.[0];
        if (!arquivo || !pedido) return;
        setComprimindo(true);
        setErro(null);
        try {
            const dataUrl = await comprimirImagem(arquivo);
            setComprimindo(false);
            setSalvandoFoto(true);
            const anexar = fotos.length > 0;
            const resp = await api.post(`/separacao-erp/${pedido.id}/foto`, { fotosBase64: [dataUrl], anexar });
            const nova = [...(anexar ? fotos : []), dataUrl];
            if (resp?.totalFotos != null && resp.totalFotos !== nova.length) {
                // servidor tinha outra lista (ex.: outra pessoa tirou foto): recarrega do servidor
                const atualizado = await api.get(`/separacao-erp/${pedido.id}`);
                setPedido(atualizado);
                setFotos(Array.isArray(atualizado.fotos_separacao_base64) ? atualizado.fotos_separacao_base64 : nova);
            } else {
                setFotos(nova);
                guardarNoPedido(nova);
            }
        } catch (err) {
            setErro(`Não consegui salvar a foto: ${err.message}. Tire de novo.`);
        } finally {
            setComprimindo(false);
            setSalvandoFoto(false);
            e.target.value = '';
        }
    }

    // Foto das peças do almoxarifado a qualquer momento (30/11/2026, pedido do Dhiefferton: "tem que aparecer
    // sempre"): já na bipagem, cada foto vai direto pro servidor (anexa às fotos da ordem). Na etapa final
    // essas fotos voltam pra tela sozinhas, então dá pra finalizar sem tirar de novo.
    const inputFotoAlmoxRef = useRef(null);
    const [enviandoFotoAlmox, setEnviandoFotoAlmox] = useState(false);
    async function tratarFotoAlmox(e) {
        const arquivo = e.target.files?.[0];
        if (!arquivo || !pedido) return;
        setEnviandoFotoAlmox(true);
        setErro(null);
        try {
            const dataUrl = await comprimirImagem(arquivo);
            const jaTem = Array.isArray(pedido.fotos_separacao_base64) ? pedido.fotos_separacao_base64.length : 0;
            const resp = await api.post(`/separacao-erp/${pedido.id}/foto`, { fotosBase64: [dataUrl], anexar: jaTem > 0 });
            setPedido((atual) => (atual && atual.id === pedido.id
                ? { ...atual, fotos_separacao_base64: [...(jaTem > 0 ? atual.fotos_separacao_base64 : []), dataUrl].slice(0, resp?.totalFotos || 999) }
                : atual));
        } catch (err) {
            setErro(`Não consegui salvar a foto: ${err.message}`);
        } finally {
            setEnviandoFotoAlmox(false);
            e.target.value = '';
        }
    }

    // Remover uma foto regrava a lista no servidor (a primeira substitui, as outras anexam; uma por vez
    // por causa do limite de 4,5 MB da Vercel). Sem nenhuma, zera a lista.
    async function removerFoto(indice) {
        if (!pedido || salvandoFoto) return;
        const resto = fotos.filter((_, i) => i !== indice);
        setSalvandoFoto(true);
        setErro(null);
        try {
            if (resto.length === 0) {
                await api.post(`/separacao-erp/${pedido.id}/foto`, { limpar: true });
            } else {
                for (let i = 0; i < resto.length; i++) {
                    await api.post(`/separacao-erp/${pedido.id}/foto`, { fotosBase64: [resto[i]], anexar: i > 0 });
                }
            }
            setFotos(resto);
            guardarNoPedido(resto);
        } catch (err) {
            setErro(`Não consegui remover a foto: ${err.message}`);
        } finally {
            setSalvandoFoto(false);
        }
    }

    async function confirmarFotos() {
        setCarregando(true);
        setErro(null);
        try {
            // As fotos já foram salvas uma a uma ao tirar (tratarFoto): aqui só fecha a reserva.
            const respFinal = await api.post(`/separacao-erp/${pedido.id}/finalizar-reserva`, {});
            setFotos([]);
            // Ordem de baixa de estoque: o servidor tenta concluir romaneio/volumes/nota no Zen na mesma chamada.
            // Se parou no meio, mostra o motivo (e o botão "Concluir no Zen" aparece na tela da ordem).
            const baixa = respFinal?.baixa;
            if (baixa && !['concluido', 'desligado'].includes(baixa.status)) {
                setErro(baixa.mensagem || 'A baixa não terminou no Zen.');
                abrirPedido(pedido.id, true);
            } else {
                abrirPedido(pedido.id);
            }
        } catch (e) {
            setErro(e.message);
            // CORREÇÃO 17/09/2026 (pedido 43488): se o backend rejeitou o
            // finalizar-reserva por sobrar item incompleto, ele já volta a
            // etapa_separacao pra 'reserva_iniciada' sozinho - recarrega o
            // pedido aqui pra tela voltar pra bipagem automaticamente, em
            // vez do operador ficar preso na tela de foto sem conseguir
            // bipar a etiqueta que falta.
            abrirPedido(pedido.id, true);
        } finally {
            setCarregando(false);
        }
    }

    // Ordem de baixa de estoque que parou no meio: refaz o que falta no Zen (idempotente no servidor).
    async function concluirBaixa() {
        setCarregando(true);
        setErro(null);
        try {
            const resp = await api.post(`/separacao-erp/${pedido.id}/concluir-baixa`, {});
            const baixa = resp?.baixa;
            if (baixa && !['concluido', 'desligado'].includes(baixa.status)) {
                setErro(baixa.mensagem || 'A baixa não terminou no Zen.');
                abrirPedido(pedido.id, true);
            } else {
                abrirPedido(pedido.id);
            }
        } catch (e) {
            setErro(e.message);
        } finally {
            setCarregando(false);
        }
    }

    // ------------------------------------------------------------
    // Tela de lista - a fila so carrega quando o operador clica em
    // "Atualizar" (nao busca sozinha ao entrar na tela), com campo
    // de busca por numero do pedido.
    // ------------------------------------------------------------
    if (!pedido) {
        // Opções do filtro de perfil: os perfis que aparecem na fila + "Almoxarifado" (pedidos com peças do almoxarifado)
        const perfisNaFila = [...new Set((fila || []).map((p) => p.perfil_separacao_codigo).filter(Boolean))]
            .sort((a, b) => (seloPerfil(a) || '').localeCompare(seloPerfil(b) || ''));
        const temAlmoxNaFila = (fila || []).some((p) => p.precisa_duas_vias);
        const passaPerfil = (p) => {
            if (!filtroPerfil) return true;
            if (filtroPerfil === '__ALMOX__') return !!p.precisa_duas_vias;
            return p.perfil_separacao_codigo === filtroPerfil;
        };
        const filaFiltrada = fila
            ? fila.filter((p) => p.numero_erp.toLowerCase().includes(filtro.trim().toLowerCase()) && passaPerfil(p))
            : [];

        return (
            <div className="tela">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button onClick={() => navigate('/')}>←</button>
                    <span className="badge accent">Separação</span>
                </div>

                <button className="primary" onClick={() => carregarFila()} disabled={atualizandoFila}>
                    {atualizandoFila ? 'Atualizando...' : 'Atualizar lista de ordens de separação'}
                </button>
                {sincronizandoZen && (
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>Buscando ordens novas no Zen em segundo plano...</p>
                )}

                <BipagemInput label="Bipar QR da ordem de separação" onBipar={biparOrdem} />
                {buscandoOrdem && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Procurando ordem...</p>}

                <div style={{ display: 'flex', gap: 8 }}>
                    <input
                        type="text"
                        placeholder="Nº da ordem"
                        value={filtro}
                        onChange={(e) => setFiltro(e.target.value)}
                        style={{ flex: 1, minWidth: 0 }}
                    />
                    <select
                        value={filtroPerfil}
                        onChange={(e) => setFiltroPerfil(e.target.value)}
                        title="Filtrar por perfil de separação"
                        style={{ width: 'auto', maxWidth: '45%', flex: '0 0 auto', fontWeight: filtroPerfil ? 700 : 400 }}
                    >
                        <option value="">Perfil: todos</option>
                        {perfisNaFila.map((c) => <option key={c} value={c}>{seloPerfil(c)}</option>)}
                        {filtroPerfil && filtroPerfil !== '__ALMOX__' && !perfisNaFila.includes(filtroPerfil) && (
                            <option value={filtroPerfil}>{seloPerfil(filtroPerfil)}</option>
                        )}
                        {(temAlmoxNaFila || filtroPerfil === '__ALMOX__') && <option value="__ALMOX__">Almoxarifado</option>}
                    </select>
                </div>

                {fila !== null && filaFiltrada.length > 0 && (() => {
                    const idsVisiveis = filaFiltrada.map((p) => p.id);
                    const marcados = idsVisiveis.filter((id) => selecionados[id]);
                    const todos = marcados.length === idsVisiveis.length;
                    return (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer', flex: 1, minWidth: 0 }}>
                                <input
                                    type="checkbox"
                                    checked={todos}
                                    ref={(el) => { if (el) el.indeterminate = marcados.length > 0 && !todos; }}
                                    onChange={() => setSelecionados(todos ? {} : Object.fromEntries(idsVisiveis.map((id) => [id, true])))}
                                    style={{ width: 22, height: 22, minHeight: 0, flex: '0 0 auto' }}
                                />
                                {marcados.length ? `${marcados.length} selecionada${marcados.length === 1 ? '' : 's'}` : 'Selecionar todas'}
                            </label>
                            <button
                                className="primary"
                                style={{ flex: '0 0 auto', width: 'auto', fontSize: 14, padding: '8px 14px', minHeight: 42 }}
                                disabled={!marcados.length || imprimindoLote}
                                onClick={() => imprimirSelecionados(marcados)}
                            >
                                {imprimindoLote ? 'Gerando...' : `🖨 Imprimir${marcados.length ? ` (${marcados.length})` : ''}`}
                            </button>
                        </div>
                    );
                })()}
                {avisoLote && <p style={{ fontSize: 12, color: 'var(--danger, #b91c1c)', margin: 0 }}>{avisoLote}</p>}

                {fila === null && !atualizandoFila && (
                    <p style={{ color: 'var(--text-muted)' }}>Clique em "Atualizar" para carregar as ordens de separação.</p>
                )}

                {fila !== null && filaFiltrada.length === 0 && (
                    <p style={{ color: 'var(--text-muted)' }}>
                        {fila.length === 0 ? 'Nenhuma ordem de separação pendente.' : filtroPerfil ? 'Nenhuma ordem de separação com esse perfil/busca.' : 'Nenhuma ordem de separação encontrada com essa busca.'}
                    </p>
                )}

                {filaFiltrada.map((p) => (
                    <div key={p.id} className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 0, overflow: 'hidden' }}>
                    <div style={{ display: 'flex', alignItems: 'stretch' }}>
                    <label
                        title="Selecionar para imprimir junto"
                        style={{ display: 'flex', alignItems: 'flex-start', padding: '16px 0 0 14px', cursor: 'pointer', flex: '0 0 auto' }}
                    >
                        <input
                            type="checkbox"
                            checked={!!selecionados[p.id]}
                            onChange={() => alternarSelecao(p.id)}
                            style={{ width: 22, height: 22, minHeight: 0 }}
                        />
                    </label>
                    <button
                        onClick={() => abrirPedido(p.id)}
                        style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, border: 'none', borderRadius: 0, boxShadow: 'none', width: '100%', minWidth: 0, paddingLeft: 10 }}
                    >
                        <span style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', width: '100%' }}>
                            <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                                <span style={{ fontWeight: 600 }}>{p.numero_erp}</span>
                                {formatarData(p.criado_em) && (
                                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{formatarData(p.criado_em)}</span>
                                )}
                            </span>
                            {p.transportadora_nome && (
                                <span className="badge neutro" style={{ fontSize: 11 }}>{p.transportadora_nome}</span>
                            )}
                        </span>
                        {p.cliente_nome && (
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{p.cliente_nome}</span>
                        )}
                        <span style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', width: '100%', gap: 8 }}>
                            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                                {rotuloDe(rotulosStatus, 'etapa_pedido', p.etapa_separacao, ETAPA_LABEL[p.etapa_separacao] || p.etapa_separacao)}
                            </span>
                            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                                <SeloPerfil codigo={p.perfil_separacao_codigo} temAlmox={p.precisa_duas_vias} />
                                <TagAlmoxConcluido ativo={p.almox_concluido} />
                            </span>
                        </span>
                    </button>
                    </div>
                    <div style={{ display: 'flex', gap: 8, padding: '0 16px 12px' }}>
                        <button style={{ flex: 1, fontSize: 14, padding: '8px', minHeight: 42 }} onClick={() => alternarItensCard(p.id)}>
                            {expandidos[p.id] ? '▴ Ocultar itens' : '▾ Ver itens'}
                        </button>
                        <button style={{ flex: 1, fontSize: 14, padding: '8px', minHeight: 42 }} onClick={() => imprimirCard(p)} disabled={imprimindoId === p.id}>
                            {imprimindoId === p.id ? 'Gerando...' : p.impresso_em ? '🖨 Reimprimir OS' : '🖨 Imprimir OS'}
                        </button>
                    </div>
                    {avisosCard[p.id] && (
                        <p style={{ fontSize: 12, color: 'var(--danger, #b91c1c)', margin: '0 16px 10px' }}>{avisosCard[p.id]}</p>
                    )}
                    {expandidos[p.id] && (
                        <div style={{ borderTop: '1px solid var(--border, #e5e7eb)', padding: '10px 16px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {itensCard[p.id] === 'carregando' && <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>Carregando itens...</p>}
                            {itensCard[p.id]?.erro && <p style={{ fontSize: 12, color: 'var(--danger, #b91c1c)', margin: 0 }}>{itensCard[p.id].erro}</p>}
                            {Array.isArray(itensCard[p.id]) && itensCard[p.id].length === 0 && (
                                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>Nenhum item.</p>
                            )}
                            {Array.isArray(itensCard[p.id]) && itensCard[p.id].map((item) => (
                                <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                                    <div style={{ minWidth: 0 }}>
                                        <span style={{ fontSize: 13, fontWeight: 600 }}>{item.sku}</span>
                                        {item.separado_externo && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}> · Almoxarifado</span>}
                                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.descricao}</div>
                                    </div>
                                    <span style={{ fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>
                                        {item.quantidade_separada}/{item.quantidade_x}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                    </div>
                ))}

                {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}

                {fila !== null && (
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 'auto' }}>
                        {filaFiltrada.length} de {fila.length} ordem(ns) de separação
                    </p>
                )}
            </div>
        );
    }

    // ------------------------------------------------------------
    // Tela de detalhe/acoes do pedido selecionado
    // ------------------------------------------------------------
    // Ordem de baixa de estoque (perfil que termina na reserva) depois da reserva finalizada: romaneio, volumes e nota
    // são feitos pelo servidor (botão "Concluir no Zen"), nunca pelos passos manuais.
    const baixaPendente = !!pedido.termina_ao_finalizar_reserva
        && ['reserva_finalizada', 'romaneio_finalizado', 'volume_definido'].includes(pedido.etapa_separacao);
    const proximaAcao = baixaPendente ? undefined : ETAPA_PROXIMA_ACAO[pedido.etapa_separacao];

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={voltarParaLista}>←</button>
                <span className="badge accent">Separação</span>
            </div>

            <div className="card">
                <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>Ordem de separação</p>
                <p style={{ fontSize: 18, fontWeight: 600 }}>{pedido.numero_erp}</p>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                    {rotuloDe(rotulosStatus, 'etapa_pedido', pedido.etapa_separacao, ETAPA_LABEL[pedido.etapa_separacao] || pedido.etapa_separacao)}
                </p>
                {pedido.cliente_nome && (
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{pedido.cliente_nome}</p>
                )}
                {formatarData(pedido.criado_em) && (
                    <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                        Incluída no ZenERP em {formatarData(pedido.criado_em)}
                    </p>
                )}
                {seloPerfil(pedido.perfil_separacao_codigo) && (
                    <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                        <SeloPerfil codigo={pedido.perfil_separacao_codigo} temAlmox={pedido.precisa_duas_vias} />
                        <TagAlmoxConcluido ativo={pedido.almox_concluido || (Array.isArray(itens) && itens.some((i) => i.almoxarifado && !i.separado_externo)
                            && itens.filter((i) => i.almoxarifado && !i.separado_externo).every((i) => Number(i.quantidade_separada) >= Number(i.quantidade_x)))} />
                    </div>
                )}
            </div>


            {/* 30/11/2026: com peças do almoxarifado dá para tirar (mais) fotos em qualquer etapa da ordem - na etapa
                da foto vale o quadro próprio dela; depois de finalizar a reserva (volume, romaneio, nota) continua aqui */}
            {pedido.precisa_duas_vias && proximaAcao !== 'foto' && (
                <div className="card" style={{ border: '1px solid #fcd34d', background: 'var(--warning-bg, #fffbeb)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <input ref={inputFotoAlmoxRef} type="file" accept="image/*" capture="environment" onChange={tratarFotoAlmox} style={{ display: 'none' }} />
                    <p style={{ fontSize: 13, fontWeight: 600, margin: 0, color: 'var(--warning-text, #92400e)' }}>Foto das peças do almoxarifado</p>
                    {Array.isArray(pedido.fotos_separacao_base64) && pedido.fotos_separacao_base64.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {pedido.fotos_separacao_base64.map((f, i) => (
                                <img key={i} src={f} alt={`Foto ${i + 1}`} onClick={() => setFotoAmpliada(f)}
                                    style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6, cursor: 'zoom-in' }} />
                            ))}
                        </div>
                    )}
                    <button className="primary" disabled={enviandoFotoAlmox} onClick={() => inputFotoAlmoxRef.current?.click()}>
                        {enviandoFotoAlmox ? 'Salvando foto...' : (pedido.fotos_separacao_base64?.length ? '📷 Tirar mais uma foto das peças' : '📷 Tirar foto das peças do almoxarifado')}
                    </button>
                    <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: 0 }}>
                        {pedido.fotos_separacao_base64?.length ? `${pedido.fotos_separacao_base64.length} foto(s) salva(s) na ordem.`
                            : pedido.fluxo === 'so_reserva' ? 'Opcional neste perfil.' : 'Obrigatória antes de finalizar a reserva.'}
                    </p>
                </div>
            )}

            {/* Conferência da reserva no Zen (10/12/2026): avisa o colaborador quando o Zen reservou a mais ou a menos */}
            {pedido.conferencias_zen?.length > 0 && (() => {
                const grave = pedido.conferencias_zen.some((c) => c.acao === 'sobra_nao_devolvida' || c.acao === 'falta_sem_solucao');
                const rotulo = { sobra_devolvida: 'Corrigido', falta_realocar: 'Realocando', sobra_nao_devolvida: 'Precisa corrigir', falta_sem_solucao: 'Precisa corrigir' };
                return (
                    <div className="card" style={{ background: grave ? 'var(--danger-bg)' : 'var(--warning-bg)', border: `1px solid ${grave ? 'var(--danger-text)' : 'var(--warning-text, #b45309)'}` }}>
                        <p style={{ fontSize: 13, fontWeight: 700, color: grave ? 'var(--danger-text)' : 'var(--warning-text, #b45309)' }}>
                            ⚠ A reserva no ZenERP não bateu com o que foi separado
                        </p>
                        <ul style={{ fontSize: 12, margin: '6px 0 0 16px', display: 'flex', flexDirection: 'column', gap: 4 }}>
                            {pedido.conferencias_zen.slice(0, 8).map((c, i) => (
                                <li key={i}>
                                    <b>{c.sku}</b> · {rotulo[c.acao] || c.acao} · {c.detalhe}
                                    <span style={{ color: 'var(--text-muted)' }}> ({new Date(c.criado_em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})</span>
                                </li>
                            ))}
                        </ul>
                        {grave && <p style={{ fontSize: 12, fontWeight: 600, margin: '6px 0 0', color: 'var(--danger-text)' }}>Avise o responsável: precisa ajustar a reserva no Zen antes de finalizar.</p>}
                    </div>
                );
            })()}

            {proximaAcao === 'alocar-estoque' && (
                <>
                    {/* Alocação em lote no Zen: progresso, erros e botão pra tentar de novo */}
                    {(alocacao || pedido.alocacoes_pendentes > 0) && (
                        <div className="card" style={{ background: alocacao?.erros?.length ? 'var(--warning-bg)' : 'var(--accent-bg, #eef2ff)' }}>
                            <p style={{ fontSize: 13, fontWeight: 600 }}>
                                {alocacao?.rodando
                                    ? `Alocando no ZenERP...${alocacao.pendentes != null ? ` faltam ${alocacao.pendentes}` : ''}`
                                    : `${alocacao?.pendentes ?? pedido.alocacoes_pendentes} unidade(s) bipada(s) aguardando alocação no ZenERP`}
                            </p>
                            {alocacao?.erros?.length > 0 && (
                                <ul style={{ fontSize: 12, color: 'var(--danger-text)', margin: '6px 0 0 16px' }}>
                                    {alocacao.erros.slice(0, 6).map((e, i) => <li key={i}>{e}</li>)}
                                </ul>
                            )}
                            {!alocacao?.rodando && autoAlocRef.current.timer && (
                                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '6px 0 0' }}>Tentando de novo automaticamente...</p>
                            )}
                            {!alocacao?.rodando && !autoAlocRef.current.timer && (
                                <button className="primary" style={{ width: '100%', marginTop: 8 }} onClick={() => { autoAlocRef.current.tentativas = 0; alocarNoZen(pedido.id); }}>
                                    Alocar no Zen
                                </button>
                            )}
                        </div>
                    )}

                    <BipagemInput label="Bipar serial da máquina ou etiqueta da caixa do almoxarifado" onBipar={biparCodigo} />

                    {caixaAlmox && (
                        <div className="card" style={{ border: '2px solid #f59e0b', display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                                <div style={{ minWidth: 0 }}>
                                    <p style={{ fontSize: 15, fontWeight: 700, margin: 0 }}>{caixaAlmox.sku}</p>
                                    <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>{caixaAlmox.descricao}</p>
                                </div>
                                {caixaAlmox.endereco && <span className="badge neutro" style={{ alignSelf: 'flex-start', fontWeight: 700 }}>{caixaAlmox.endereco}</span>}
                            </div>
                            <label style={{ fontSize: 13 }}>
                                Quantidade (falta {caixaAlmox.quantidade_x - caixaAlmox.quantidade_separada})
                                <input
                                    type="number" inputMode="numeric" min="1" max={caixaAlmox.quantidade_x - caixaAlmox.quantidade_separada}
                                    value={qtdAlmox} onChange={(e) => setQtdAlmox(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === 'Enter') confirmarAlmox(); }}
                                    autoFocus style={{ width: '100%', marginTop: 4, fontSize: 20 }}
                                />
                            </label>
                            <div style={{ display: 'flex', gap: 8 }}>
                                <button style={{ flex: 1 }} onClick={() => setCaixaAlmox(null)} disabled={carregando}>Cancelar</button>
                                <button className="primary" style={{ flex: 2 }} onClick={confirmarAlmox} disabled={carregando || !(Number(qtdAlmox) > 0)}>
                                    Confirmar
                                </button>
                            </div>
                        </div>
                    )}

                    {carregando && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Processando...</p>}

                    {ultimaLeitura && (
                        <p style={{ fontSize: 13, color: ultimaLeitura.ok ? 'var(--success-text)' : 'var(--danger-text)' }}>
                            {ultimaLeitura.ok
                                ? `Produto ${ultimaLeitura.produto}: ${ultimaLeitura.quantidadeSeparada}/${ultimaLeitura.quantidadeTotal}${ultimaLeitura.emLote && !ultimaLeitura.tudoBipado ? ' · aloca no Zen no final' : ''}${ultimaLeitura.aviso || ''}`
                                : ultimaLeitura.mensagem}
                        </p>
                    )}

                    <div className="card">
                        <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 8 }}>Itens da ordem de separação</p>
                        {itens === null && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando...</p>}
                        {itens?.map((item) => (
                            <div
                                key={item.id}
                                style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderTop: '1px solid var(--border-color)' }}
                            >
                                <div>
                                    <p style={{ fontSize: 13, fontWeight: 600 }}>{item.sku}</p>
                                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.descricao}</p>
                                    {item.separado_externo && (
                                        <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>Separado pelo almoxarifado - não precisa bipar</p>
                                    )}
                                    {item.almoxarifado && !item.separado_externo && item.status !== 'completo' && item.quantidade_separada < item.quantidade_x && (
                                        <p style={{ fontSize: 11, color: '#92400e', margin: 0 }}>
                                            Almoxarifado{item.endereco ? ` · ${item.endereco}` : ''} · {item.serializado ? 'bipe o serial de cada peça' : 'bipe a etiqueta da caixa'}
                                        </p>
                                    )}
                                </div>
                                <span
                                    className={`badge ${item.separado_externo ? 'neutro' : item.status === 'completo' ? 'accent' : 'warning'}`}
                                    style={{ alignSelf: 'center' }}
                                >
                                    {item.quantidade_separada}/{item.quantidade_x}
                                </span>
                            </div>
                        ))}
                    </div>
                </>
            )}

            {proximaAcao === 'foto' && (
                <>
                    <input
                        ref={inputFotoRef}
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={tratarFoto}
                        style={{ display: 'none' }}
                    />

                    {(comprimindo || salvandoFoto) && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>{comprimindo ? 'Processando foto...' : 'Salvando foto...'}</p>}

                    {/* 30/11/2026: pedido com peça do almoxarifado exige foto das peças, mesmo no perfil "só reserva" */}
                    {pedido.precisa_duas_vias && pedido.fluxo !== 'so_reserva' && (
                        <p style={{ fontSize: 13, margin: 0, padding: '8px 10px', borderRadius: 8, background: 'var(--warning-bg, #fef3c7)', color: 'var(--warning-text, #92400e)', border: '1px solid #fcd34d' }}>
                            Pedido com peças do almoxarifado: tire a foto das peças antes de finalizar.
                        </p>
                    )}

                    {fotos.length === 0 && !comprimindo && pedido.fluxo === 'so_reserva' && (
                        <button className="primary" disabled={carregando} onClick={confirmarFotos}>
                            {carregando ? 'Finalizando...' : 'Finalizar reserva'}
                        </button>
                    )}

                    {fotos.length === 0 && !comprimindo && (
                        <button className={pedido.fluxo === 'so_reserva' ? '' : 'primary'} onClick={abrirCamera} disabled={salvandoFoto}>
                            {pedido.fluxo === 'so_reserva' ? (pedido.precisa_duas_vias ? 'Tirar foto das peças (opcional)' : 'Tirar foto (opcional)')
                                : pedido.precisa_duas_vias ? 'Tirar foto das peças do almoxarifado' : 'Tirar foto de comprovação'}
                        </button>
                    )}

                    {fotos.length > 0 && (
                        <>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                                {fotos.map((f, indice) => (
                                    <div key={indice} className="card" style={{ padding: 4, width: 90, position: 'relative' }}>
                                        <img
                                            src={f}
                                            alt={`Foto de comprovação ${indice + 1}`}
                                            onClick={() => setFotoAmpliada(f)}
                                            style={{ width: '100%', borderRadius: 6, display: 'block', cursor: 'zoom-in' }}
                                        />
                                        <button
                                            onClick={() => removerFoto(indice)}
                                            title="Remover essa foto"
                                            style={{
                                                position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: '50%',
                                                border: 'none', background: 'var(--danger-text)', color: '#fff', fontSize: 12, lineHeight: '22px', padding: 0,
                                            }}
                                        >
                                            ×
                                        </button>
                                    </div>
                                ))}
                            </div>
                            <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                {salvandoFoto ? 'Salvando...' : `${fotos.length} foto(s) salva(s) na ordem — pode sair e finalizar depois.`}
                            </p>
                            <button onClick={abrirCamera} disabled={comprimindo || salvandoFoto} style={{ fontSize: 12 }}>
                                {comprimindo ? 'Processando...' : salvandoFoto ? 'Salvando foto...' : 'Tirar mais uma foto'}
                            </button>
                            <button className="primary" disabled={carregando || salvandoFoto || comprimindo} onClick={confirmarFotos}>
                                {carregando ? 'Finalizando...' : 'Finalizar reserva'}
                            </button>
                        </>
                    )}
                </>
            )}

            {proximaAcao === 'definir-volume' && (
                <>
                    <div className="card">
                        <p style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>Quantos volumes?</p>
                        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 8 }}>
                            Quantidade de volumes (fardos/caixas) usados para embalar esta ordem de separação
                        </p>
                        <input
                            type="number"
                            inputMode="numeric"
                            min="1"
                            placeholder="Digite a quantidade"
                            autoFocus
                            value={quantidadeVolume}
                            onChange={(e) => setQuantidadeVolume(e.target.value)}
                            style={{ fontSize: 20 }}
                            disabled={carregando}
                    />
                </div>
                <button className="primary" disabled={carregando || !(Number(quantidadeVolume) >= 1)} onClick={confirmarVolume}>
                    {carregando ? 'Confirmando...' : 'Confirmar quantidade de volume'}
                </button>
                </>
            )}

            {proximaAcao && proximaAcao !== 'foto' && proximaAcao !== 'alocar-estoque' && proximaAcao !== 'definir-volume' && (
                <button className="primary" disabled={carregando} onClick={() => executarPasso(proximaAcao)}>
                    {carregando ? 'Aguarde...' : `Executar: ${proximaAcao.replace('-', ' ')}`}
                </button>
            )}

            {baixaPendente && (
                <div className="card">
                    <p style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                        Baixa de estoque: falta concluir no Zen (romaneio, volumes e nota). Toque no botão para continuar de onde parou.
                    </p>
                    <button className="primary" disabled={carregando} onClick={concluirBaixa}>
                        {carregando ? 'Concluindo no Zen...' : 'Concluir no Zen'}
                    </button>
                </div>
            )}

            {!proximaAcao && ['nota_liberada', 'concluido_no_erp', 'processado_externamente', 'embarque_liberado'].includes(pedido.etapa_separacao) && (
                <p style={{ fontSize: 13, color: 'var(--success-text)' }}>
                    Separação concluída!{pedido.precisa_duas_vias ? ' Dá para acrescentar fotos das peças no quadro acima.' : ''}
                </p>
            )}

            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}

            {fotoAmpliada && (
                <div
                    onClick={() => setFotoAmpliada(null)}
                    style={{
                        position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000,
                        background: 'rgba(0, 0, 0, 0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        cursor: 'zoom-out', padding: 24,
                    }}
                >
                    <img
                        src={fotoAmpliada}
                        alt="Foto ampliada"
                        style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: 8, boxShadow: '0 8px 32px rgba(0,0,0,0.5)' }}
                    />
                    <button
                        onClick={() => setFotoAmpliada(null)}
                        title="Fechar"
                        style={{
                            position: 'fixed', top: 20, right: 20, width: 40, height: 40, borderRadius: '50%',
                            border: 'none', background: '#fff', color: '#111', fontSize: 20, lineHeight: '40px', padding: 0, cursor: 'pointer',
                        }}
                    >
                        ×
                    </button>
                </div>
            )}
        </div>
    );
}
