import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, RotateCw, Filter } from 'lucide-react';
import { api } from '../api';
import { useDefinirTitulo } from '../contexts/TituloPaginaContext.jsx';

const TIPO_LABEL = {
    recebimento: 'Recebimento',
    separacao: 'Separação',
    reposicao: 'Reposição',
    conferencia: 'Conferência',
    embarque: 'Embarque',
    transferencia_deposito: 'Transferência de Depósito',
    transferencia_deposito_retorno: 'Transferência de Depósito (retorno)',
    ajuste_inventario: 'Ajuste de inventário',
    ajuste_manual: 'Ajuste manual',
    devolucao_avaria: 'Devolução (avaria)',
    devolucao_estoque: 'Devolução (Estoque Devolução)',
    devolucao_picking: 'Devolução (Estoque Devolução → picking)',
    devolucao_alocacao_zen: 'Devolução (alocação ZenERP)',
    cancelamento_separacao: 'Cancelamento de separação (devolvido ao estoque)',
    op_consumo: 'Ordem de produção (componente consumido)',
    op_producao: 'Ordem de produção (produto gerado)',
};

// As cores usavam nomes de variavel que nao existem no CSS (--azul,
// --vibrante, --vermelho, --muted em vez de --boxer-azul,
// --boxer-vibrante, --boxer-vermelho, --text-muted - ver global.css) -
// o "var(...)" invalido era ignorado pelo navegador, entao so
// Recebimento (unica cor certa, --boxer-cyan) saia colorido; os outros
// tipos ficavam sem fundo nenhum, so o texto branco em negrito.
const TIPO_COR = {
    recebimento: 'var(--boxer-cyan)',
    separacao: 'var(--boxer-azul)',
    reposicao: 'var(--boxer-vibrante)',
    conferencia: 'var(--boxer-azul)',
    embarque: 'var(--boxer-vibrante)',
    transferencia_deposito: 'var(--boxer-vibrante)',
    transferencia_deposito_retorno: 'var(--success-text)',
    ajuste_inventario: 'var(--boxer-vermelho)',
    ajuste_manual: 'var(--text-muted)',
    devolucao_avaria: 'var(--boxer-vermelho)',
    devolucao_estoque: 'var(--devolucao-text)',
    devolucao_picking: 'var(--devolucao-text)',
    devolucao_alocacao_zen: 'var(--devolucao-text)',
    cancelamento_separacao: 'var(--success-text)',
    op_consumo: 'var(--boxer-azul)',
    op_producao: 'var(--success-text)',
};

function formatarLocal(tipo, enderecoCodigo, areaNome, numeroPedido, numeroNota, reservaZenId, numeroNotaDevolucao) {
    if (tipo === 'vertical' || tipo === 'picking') return enderecoCodigo || '—';
    if (tipo === 'pulmao') return 'Estoque Pulmão';
    if (tipo === 'flutuante') return areaNome || '—';
    if (tipo === 'externo') return 'Externo';
    // Reserva da Transferência de Depósito / Devolução no ZenERP -
    // reservaZenId vem de movimentacoes.reserva_zen_id (gravado por
    // linha, ver ledger.js/transferencia-deposito.js), não é mais um
    // número fixo aqui.
    // CORREÇÃO 28/09/2026: até aqui todo mundo caía sempre na mesma
    // reserva (22919), então um número fixo no label nunca dava
    // errado. A partir de agora Showroom/Assistência Técnica/
    // Engenharia usam a reserva 48981 (Mercado Livre/Almoxarifado
    // continuam na 22919) - por isso o número tem que vir do banco;
    // o fallback pra 22919 só cobre linha antiga que porventura não
    // tenha sido migrada.
    // CORREÇÃO 17/09/2026: além de Mercado Livre (tipo original
    // 'reserva_zen', mantido como estava), agora existem Showroom e
    // Assistência Técnica como depósito de destino (ver DESTINOS em
    // transferencia-deposito.js), só o rótulo aqui muda pra dizer qual.
    // CORREÇÃO 21/09/2026: acrescentado Almoxarifado.
    // CORREÇÃO 27/09/2026: acrescentado Engenharia.
    if (tipo === 'reserva_zen') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Mercado Livre`;
    if (tipo === 'reserva_zen_showroom') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Showroom`;
    if (tipo === 'reserva_zen_assistencia_tecnica') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Assistência Técnica`;
    if (tipo === 'reserva_zen_almoxarifado') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Almoxarifado`;
    if (tipo === 'reserva_zen_engenharia') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Engenharia`;
    // Estoque Devolução (26/09/2026): mesma reserva 22919 do ZenERP até
    // aqui, agora também lida via reserva_zen_id (ainda sempre 22919
    // na prática, mas usa o mesmo mecanismo acima por consistência) -
    // um rótulo por depósito escolhido (Máquinas/Verde/Amarelo/
    // Vermelho/Avarias), igual ao padrão já usado acima pra
    // Transferência de Depósito.
    if (tipo === 'reserva_zen_devolucao_maquinas') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Devolução Máquinas`;
    if (tipo === 'reserva_zen_devolucao_verde') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Devolução Verde`;
    if (tipo === 'reserva_zen_devolucao_amarelo') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Devolução Amarelo`;
    if (tipo === 'reserva_zen_devolucao_vermelho') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Devolução Vermelho`;
    if (tipo === 'reserva_zen_devolucao_avarias') return `Reserva ${reservaZenId ?? 22919} (ZenERP) — Devolução Avarias`;
    if (tipo === 'pedido') return numeroPedido ? `Ordem de separação ${numeroPedido}` : 'Ordem de separação';
    if (tipo === 'nota_importacao') return numeroNota ? `NF ${numeroNota}` : 'NF';
    if (tipo === 'nota_devolucao') return numeroNotaDevolucao ? `Devolução ${numeroNotaDevolucao}` : 'Devolução';
    // 'devolucao': uma das 4 posições fixas do Estoque Devolução -
    // origem/destino_id aponta pro endereco.id dela (mesma tabela de
    // 'vertical'/'picking' - ver JOIN em movimentacoes.js/historico.js),
    // por isso usa enderecoCodigo igual aos outros tipos baseados em
    // endereço.
    if (tipo === 'devolucao') return enderecoCodigo ? `Estoque Devolução (${enderecoCodigo})` : 'Estoque Devolução';
    if (tipo === 'conferencia') return 'Conferência';
    if (tipo === 'embarque') return 'Embarque';
    return '—';
}

// Endereço do ZenERP (mesmo usado no Boxer Operações)
const ZEN_APP_URL = 'https://boxer.zenerp.app.br';

export default function Historico() {
    useDefinirTitulo('Histórico de movimentações');
    const [searchParams, setSearchParams] = useSearchParams();
    const [busca, setBusca] = useState(
        searchParams.get('busca') || searchParams.get('sku') || searchParams.get('numeroSerie') || ''
    );
    const [tipo, setTipo] = useState(searchParams.get('tipo') || '');
    const [lista, setLista] = useState([]);
    const [carregando, setCarregando] = useState(false);
    const [temMais, setTemMais] = useState(false);
    const [erroBusca, setErroBusca] = useState(null);
    const pagina = 50;

    // Guarda qual foi a ULTIMA busca disparada. Sem isso, se o usuario
    // trocar o filtro e clicar em Buscar antes da busca anterior (ex: a
    // carga inicial da tela, sem filtro nenhum) terminar de responder, a
    // resposta antiga podia chegar DEPOIS e sobrescrever a lista - dando
    // a impressao de que o filtro "nao fazia nada". Agora, ao voltar
    // qualquer resposta, so aplicamos se ela ainda for a busca mais
    // recente; uma resposta atrasada de uma busca ja superada e ignorada.
    const buscaAtualRef = useRef(0);

    // Controla se ja fizemos a carga inicial (sem filtro nenhum). A
    // primeira busca dispara na hora; as buscas seguintes (quando o
    // usuario troca SKU/serie/tipo) esperam um pouquinho (debounce) pra
    // nao disparar uma chamada a cada letra digitada.
    const primeiraCargaRef = useRef(true);

    // Clica no numero do pedido ou da NF (coluna Origem/Destino) -> joga
    // esse numero na propria barra de busca, que ja filtra a tabela de
    // baixo (rota /movimentacoes busca por numero do pedido/nota tambem).
    // Texto = link que abre no ZenERP (nova aba); o funil ao lado filtra a tabela por esse número.
    function celulaLink(numero, texto, titulo, urlZen) {
        return (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {urlZen ? (
                    <a href={urlZen} target="_blank" rel="noreferrer" title="Abrir no ZenERP"
                        style={{ color: 'var(--accent-text)', textDecoration: 'underline' }}>
                        {texto}
                    </a>
                ) : <span>{texto}</span>}
                <button
                    type="button"
                    onClick={() => setBusca(numero)}
                    title={titulo}
                    aria-label={titulo}
                    style={{ background: 'none', border: 'none', padding: 0, minHeight: 'auto', width: 'auto', color: 'var(--text-muted)', cursor: 'pointer', display: 'inline-flex' }}
                >
                    <Filter size={12} />
                </button>
            </span>
        );
    }

    function celulaLocal(tipoLocal, enderecoCodigo, areaNome, numeroPedido, numeroNota, reservaId, numeroNotaDevolucao, notaErpId, notaDevolucaoErpId) {
        if (tipoLocal === 'pedido' && numeroPedido) {
            // numero_erp do pedido = id da ordem de separação (pickingOrder) no Zen
            return celulaLink(numeroPedido, `Ordem de separação ${numeroPedido}`, `Filtrar pela ordem de separação ${numeroPedido}`,
                /^\d+$/.test(String(numeroPedido)) ? `${ZEN_APP_URL}/material/pickingOrder?q=id==${numeroPedido}` : null);
        }
        if (tipoLocal === 'nota_importacao' && numeroNota) {
            return celulaLink(numeroNota, `NF ${numeroNota}`, `Filtrar pela NF ${numeroNota}`,
                notaErpId ? `${ZEN_APP_URL}/fiscal/incomingInvoice.html?q=id==${notaErpId}` : null);
        }
        if (tipoLocal === 'nota_devolucao' && numeroNotaDevolucao) {
            return celulaLink(numeroNotaDevolucao, `Devolução ${numeroNotaDevolucao}`, `Filtrar pela devolução ${numeroNotaDevolucao}`,
                notaDevolucaoErpId ? `${ZEN_APP_URL}/fiscal/incomingInvoice.html?q=id==${notaDevolucaoErpId}` : null);
        }
        return formatarLocal(tipoLocal, enderecoCodigo, areaNome, numeroPedido, numeroNota, reservaId, numeroNotaDevolucao);
    }

    async function buscar(proximaPagina = false) {
        const idDestaBusca = ++buscaAtualRef.current;
        setCarregando(true);
        setErroBusca(null);
        try {
            const first = proximaPagina ? lista.length : 0;
            const params = new URLSearchParams();
            if (busca.trim()) params.set('texto', busca.trim());
            if (tipo) params.set('tipo', tipo);
            params.set('first', first);
            params.set('max', pagina);

            const resposta = await api.get(`/movimentacoes?${params.toString()}`);

            if (idDestaBusca !== buscaAtualRef.current) return; // resposta atrasada de uma busca ja superada

            setLista(proximaPagina ? [...lista, ...resposta] : resposta);
            setTemMais(resposta.length === pagina);

            const paramsUrl = new URLSearchParams();
            if (busca.trim()) paramsUrl.set('busca', busca.trim());
            if (tipo) paramsUrl.set('tipo', tipo);
            setSearchParams(paramsUrl, { replace: true });
        } catch (e) {
            if (idDestaBusca !== buscaAtualRef.current) return; // busca ja superada, ignora o erro tambem
            // Nao deixa a lista antiga (de outro filtro) na tela em caso de
            // falha - melhor mostrar vazio + o erro do que dado que nao
            // corresponde ao filtro atual.
            if (!proximaPagina) setLista([]);
            setErroBusca(e.message || 'Falha ao consultar o historico');
        } finally {
            if (idDestaBusca === buscaAtualRef.current) {
                setCarregando(false);
            }
        }
    }

    // Busca automatica: dispara sozinha sempre que o termo de busca ou
    // o tipo mudam - nao precisa mais clicar em "Buscar" pra o filtro
    // fazer efeito. A carga inicial (montagem da tela) roda na hora; as
    // trocas de filtro esperam 400ms sem nova digitacao antes de buscar,
    // pra nao lotar a API enquanto o usuario ainda esta digitando.
    useEffect(() => {
        if (primeiraCargaRef.current) {
            primeiraCargaRef.current = false;
            buscar();
            return;
        }
        const temporizador = setTimeout(() => {
            buscar(false);
        }, 400);
        return () => clearTimeout(temporizador);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [busca, tipo]);

    return (
        <div>
            <div className="card wms-toolbar" style={{ marginBottom: 16 }}>
                <button
                    type="button"
                    className="wms-toolbar-btn"
                    title="Buscar"
                    aria-label="Buscar"
                    onClick={() => buscar(false)}
                >
                    <Search size={16} />
                </button>
                <input
                    type="text"
                    className="wms-toolbar-input"
                    value={busca}
                    onChange={(e) => setBusca(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && buscar(false)}
                    placeholder="Buscar por SKU, descrição, número de série ou nº da ordem de separação"
                />
                <select value={tipo} onChange={(e) => setTipo(e.target.value)} style={{ width: 170 }}>
                    <option value="">Todos os tipos</option>
                    {Object.entries(TIPO_LABEL).map(([valor, label]) => (
                        <option key={valor} value={valor}>{label}</option>
                    ))}
                </select>
                <button type="button" className="wms-toolbar-btn primary" title="Buscar" onClick={() => buscar(false)} disabled={carregando}>
                    <RotateCw size={16} />
                </button>
            </div>

            {erroBusca && (
                <p style={{ fontSize: 13, color: 'var(--danger-text)', marginBottom: 16 }}>{erroBusca}</p>
            )}

            <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                        <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-page)' }}>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Data/hora</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Tipo</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Produto</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Série</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }} title="Serial (e linha de estoque) do ZenERP usados nessa movimentação">Serial Zen</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Pallet</th>
                            <th style={{ textAlign: 'right', padding: 10, fontSize: 12 }}>Qtd</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Origem</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Destino</th>
                            <th style={{ textAlign: 'left', padding: 10, fontSize: 12 }}>Operador</th>
                        </tr>
                    </thead>
                    <tbody>
                        {lista.map((m) => (
                            <tr key={m.id} style={{ borderBottom: '1px solid var(--border)' }}>
                                <td style={{ padding: 10, fontSize: 13, whiteSpace: 'nowrap' }}>
                                    {new Date(m.criado_em).toLocaleString('pt-BR')}
                                </td>
                                <td style={{ padding: 10 }}>
                                    <span
                                        style={{
                                            fontSize: 11,
                                            fontWeight: 600,
                                            padding: '3px 8px',
                                            borderRadius: 20,
                                            color: '#fff',
                                            background: TIPO_COR[m.tipo] || 'var(--text-muted)',
                                        }}
                                    >
                                        {TIPO_LABEL[m.tipo] || m.tipo}
                                    </span>
                                </td>
                                <td style={{ padding: 10, fontSize: 13 }}>
                                    {m.sku}
                                    {m.descricao && <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{m.descricao}</div>}
                                </td>
                                <td style={{ padding: 10, fontSize: 13 }}>{m.numero_serie_snapshot || '—'}</td>
                                <td style={{ padding: 10, fontSize: 13 }}>
                                    {m.serial_zen || (m.zen_stock_id ? <span style={{ color: 'var(--text-secondary)' }}>sem serial no Zen</span> : '—')}
                                    {m.zen_stock_id && (
                                        <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>estoque Zen #{m.zen_stock_id}</div>
                                    )}
                                </td>
                                <td style={{ padding: 10, fontSize: 13 }}>{m.pallet_etiqueta_codigo || '—'}</td>
                                <td style={{ padding: 10, fontSize: 13, textAlign: 'right' }}>{m.quantidade}</td>
                                <td style={{ padding: 10, fontSize: 13 }}>
                                    {m.tipo === 'op_producao' && !m.origem_tipo ? (m.op_numero || 'Ordem de produção')
                                        : m.tipo === 'op_consumo' && m.origem_tipo === 'picking' && !m.origem_endereco_codigo ? 'Picking'
                                        : celulaLocal(m.origem_tipo, m.origem_endereco_codigo, m.origem_area_nome, m.origem_pedido_numero, m.origem_nota_numero, m.reserva_zen_id, m.origem_nota_devolucao_numero, m.origem_nota_erp_id, m.origem_nota_devolucao_erp_id)}
                                </td>
                                <td style={{ padding: 10, fontSize: 13 }}>
                                    {m.tipo === 'op_consumo' && !m.destino_tipo ? (m.op_numero || 'Ordem de produção')
                                        : celulaLocal(m.destino_tipo, m.destino_endereco_codigo, m.destino_area_nome, m.destino_pedido_numero, null, m.reserva_zen_id)}
                                </td>
                                <td style={{ padding: 10, fontSize: 13 }}>{m.operador || '—'}</td>
                            </tr>
                        ))}
                        {lista.length === 0 && !carregando && (
                            <tr>
                                <td colSpan={10} style={{ padding: 20, textAlign: 'center', color: 'var(--text-secondary)' }}>
                                    Nenhuma movimentação encontrada com esse filtro.
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>

            {temMais && (
                <button style={{ marginTop: 12 }} onClick={() => buscar(true)} disabled={carregando}>
                    {carregando ? 'Carregando...' : 'Carregar mais'}
                </button>
            )}
        </div>
    );
}
