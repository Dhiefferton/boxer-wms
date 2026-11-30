import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Search, RotateCw, RefreshCw, Trash2, Plus, Pencil, Archive, Boxes } from 'lucide-react';
import { api } from '../api';
import { useAuth } from '../auth/AuthContext.jsx';
import SkuPill from '../components/SkuPill.jsx';
import MenuAcoes from '../components/MenuAcoes.jsx';
import { useDefinirTitulo } from '../contexts/TituloPaginaContext.jsx';

export default function Produtos() {
    useDefinirTitulo('Produtos');
    const navigate = useNavigate();
    const { pode, colaborador } = useAuth();
    const verDeposito = colaborador?.cargo === 'admin';
    const somenteLeitura = !pode('produtos.editar');
    const podeExcluir = pode('produtos.excluir');
    const [produtos, setProdutos] = useState([]);
    const [busca, setBusca] = useState('');
    const [selecionados, setSelecionados] = useState(new Set());
    const [excluindoVarios, setExcluindoVarios] = useState(false);
    const [mensagem, setMensagem] = useState(null);
    // Saldo do Zen consultado pelo menu "⋮", mostrado na propria linha:
    // { [produtoId]: { carregando } | { saldo } | { erro } }
    const [saldosZen, setSaldosZen] = useState({});

    // Sincronizacao em massa
    const [sincronizando, setSincronizando] = useState(false);
    const [progressoSync, setProgressoSync] = useState(null);
    const [resultadosSync, setResultadosSync] = useState(null);

    function carregar() {
        api.get('/produtos').then(setProdutos);
    }

    useEffect(carregar, []);

    const produtosFiltrados = produtos.filter((p) => {
        if (!busca) return true;
        const termo = busca.toLowerCase();
        return (
            p.sku.toLowerCase().includes(termo) ||
            p.descricao.toLowerCase().includes(termo) ||
            (p.codigo_barras || '').toLowerCase().includes(termo) ||
            (p.endereco_picking || '').toLowerCase().includes(termo) ||
            (p.deposito || '').toLowerCase() === termo
        );
    });

    function alternarSelecao(id) {
        setSelecionados((atual) => {
            const novo = new Set(atual);
            if (novo.has(id)) novo.delete(id);
            else novo.add(id);
            return novo;
        });
    }

    function alternarSelecaoTodos() {
        setSelecionados((atual) =>
            atual.size === produtosFiltrados.length ? new Set() : new Set(produtosFiltrados.map((p) => p.id))
        );
    }

    async function sincronizarDimensoesEmMassa() {
        if (!confirm('Sincronizar dimensões de TODOS os produtos com o ZenERP? Isso pode levar alguns minutos.')) {
            return;
        }
        setSincronizando(true);
        setProgressoSync({ processados: 0, total: null });
        setResultadosSync(null);

        let offset = 0;
        let concluido = false;
        const acumulado = [];

        try {
            while (!concluido) {
                const resposta = await api.post(`/produtos/sincronizar-dimensoes-zenerp?limit=20&offset=${offset}`);
                acumulado.push(...resposta.resultados);
                setProgressoSync({ processados: resposta.proximoOffset, total: resposta.totalAtivos });
                offset = resposta.proximoOffset;
                concluido = resposta.concluido;
            }

            const atualizados = acumulado.filter((r) => r.status === 'atualizado').length;
            const naoEncontrados = acumulado.filter((r) => r.status === 'nao_encontrado').length;
            const erros = acumulado.filter((r) => r.status === 'erro').length;
            setResultadosSync({ atualizados, naoEncontrados, erros, total: acumulado.length });
            carregar();
        } catch (e) {
            setMensagem(`Erro na sincronização em massa: ${e.message}`);
        } finally {
            setSincronizando(false);
        }
    }

    // Exclui direto da linha da lista (menu "⋮"), sem precisar abrir
    // o produto pra edição primeiro.
    async function excluir(produtoAlvo) {
        if (!confirm(`Excluir o produto "${produtoAlvo.sku}"? Essa ação não pode ser desfeita.`)) {
            return;
        }
        setMensagem(null);
        try {
            await api.delete(`/produtos/${produtoAlvo.id}`);
            carregar();
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        }
    }

    // Consulta (somente leitura) o saldo do produto no ZenERP direto da
    // linha da lista - mesmo endpoint do botao "Consultar" da tela de edicao.
    async function consultarSaldoZen(produtoAlvo) {
        setSaldosZen((atual) => ({ ...atual, [produtoAlvo.id]: { carregando: true } }));
        try {
            const resposta = await api.get(`/produtos/${produtoAlvo.id}/saldo-zenerp`);
            setSaldosZen((atual) => ({ ...atual, [produtoAlvo.id]: { saldo: resposta.saldo } }));
        } catch (e) {
            setSaldosZen((atual) => ({ ...atual, [produtoAlvo.id]: { erro: e.message } }));
        }
    }

    function fecharSaldoZen(id) {
        setSaldosZen((atual) => {
            const novo = { ...atual };
            delete novo[id];
            return novo;
        });
    }

    async function excluirSelecionados() {
        if (selecionados.size === 0) return;
        if (!confirm(`Excluir ${selecionados.size} produto(s) selecionado(s)? Essa ação não pode ser desfeita.`)) {
            return;
        }
        setExcluindoVarios(true);
        setMensagem(null);
        try {
            const resposta = await api.post('/produtos/excluir-varios', { ids: [...selecionados] });
            if (resposta.bloqueados.length > 0) {
                setMensagem(
                    `${resposta.excluidos.length} excluído(s). ${resposta.bloqueados.length} bloqueado(s) por ainda ter estoque físico.`
                );
            } else {
                setMensagem(`${resposta.excluidos.length} produto(s) excluído(s).`);
            }
            setSelecionados(new Set());
            carregar();
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        } finally {
            setExcluindoVarios(false);
        }
    }

    return (
        <div>
            {sincronizando && progressoSync && (
                <div className="card" style={{ padding: '10px 14px', marginBottom: 12 }}>
                    <p style={{ fontSize: 13, margin: 0 }}>
                        Sincronizando: {progressoSync.processados} / {progressoSync.total ?? '...'}
                    </p>
                    <div style={{ height: 6, background: 'var(--border)', borderRadius: 4, marginTop: 6, overflow: 'hidden' }}>
                        <div
                            style={{
                                height: '100%',
                                background: 'var(--accent)',
                                width: progressoSync.total ? `${(progressoSync.processados / progressoSync.total) * 100}%` : '0%',
                                transition: 'width 0.3s',
                            }}
                        />
                    </div>
                </div>
            )}

            {resultadosSync && (
                <div className="card" style={{ padding: '10px 14px', marginBottom: 12 }}>
                    <p style={{ fontSize: 13, margin: 0 }}>
                        Sincronização concluída: {resultadosSync.atualizados} atualizado(s), {resultadosSync.naoEncontrados} não
                        encontrado(s) no ERP, {resultadosSync.erros} erro(s). Total processado: {resultadosSync.total}.
                    </p>
                </div>
            )}

            {mensagem && (
                <div className="card" style={{ padding: '10px 14px', marginBottom: 12 }}>
                    <p style={{ fontSize: 13, margin: 0 }}>{mensagem}</p>
                </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column' }}>
                    <div className="card wms-toolbar" style={{ marginBottom: 10 }}>
                        <Search size={16} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                        <input
                            type="text"
                            className="wms-toolbar-input"
                            placeholder="Buscar por código, descrição ou código de barras ou endereço"
                            value={busca}
                            onChange={(e) => setBusca(e.target.value)}
                        />
                        <button type="button" className="wms-toolbar-btn" title="Atualizar lista" onClick={carregar}>
                            <RotateCw size={16} />
                        </button>
                        {!somenteLeitura && (
                            <>
                                <button
                                    type="button"
                                    className="wms-toolbar-btn"
                                    title={sincronizando ? 'Sincronizando dimensões...' : 'Sincronizar dimensões (todos)'}
                                    disabled={sincronizando}
                                    onClick={sincronizarDimensoesEmMassa}
                                >
                                    <RefreshCw size={16} />
                                </button>
                                <button
                                    type="button"
                                    className="wms-toolbar-btn"
                                    title="Produtos excluídos (reativar)"
                                    onClick={() => navigate('/produtos/excluidos')}
                                >
                                    <Archive size={16} />
                                </button>
                                <div className="wms-toolbar-sep" />
                                <button
                                    type="button"
                                    className="wms-toolbar-btn primary"
                                    title="Novo produto"
                                    onClick={() => navigate('/produtos/novo')}
                                >
                                    <Plus size={16} />
                                </button>
                            </>
                        )}
                    </div>

                    {podeExcluir && selecionados.size > 0 && (
                        <div
                            className="card"
                            style={{
                                padding: '8px 12px',
                                marginBottom: 10,
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                            }}
                        >
                            <span style={{ fontSize: 13 }}>{selecionados.size} selecionado(s)</span>
                            <button
                                style={{ color: 'var(--danger-text)', borderColor: 'var(--danger-text)', fontSize: 13 }}
                                disabled={excluindoVarios}
                                onClick={excluirSelecionados}
                            >
                                {excluindoVarios ? 'Excluindo...' : 'Excluir selecionados'}
                            </button>
                        </div>
                    )}

                    <div className="card" style={{ padding: 0, overflow: 'hidden', flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
                        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'auto' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                                <thead>
                                    <tr style={{ borderBottom: '1px solid var(--border)', position: 'sticky', top: 0, background: 'var(--bg-card)' }}>
                                        {podeExcluir && (
                                            <th style={{ padding: 10, width: 32 }}>
                                                <input
                                                    type="checkbox"
                                                    checked={selecionados.size > 0 && selecionados.size === produtosFiltrados.length}
                                                    onChange={alternarSelecaoTodos}
                                                />
                                            </th>
                                        )}
                                        <th style={{ padding: 10, width: 36 }}></th>
                                        <th style={{ textAlign: 'left', padding: 10 }}>SKU</th>
                                        <th style={{ textAlign: 'left', padding: 10 }}>Descrição</th>
                                        <th style={{ textAlign: 'left', padding: 10 }}>Endereço</th>
                                        {verDeposito && <th style={{ textAlign: 'left', padding: 10 }}>Depósito</th>}
                                        <th style={{ textAlign: 'right', padding: 10 }} title="Saldo do estoque no WMS (vertical + picking; com serial: unidades em estoque)">Saldo WMS</th>
                                        <th style={{ textAlign: 'right', padding: 10 }}>Mín.</th>
                                        <th style={{ textAlign: 'right', padding: 10 }}>Qtd/Pallet</th>
                                        <th style={{ textAlign: 'center', padding: 10 }}>Serial.</th>
                                        <th style={{ textAlign: 'center', padding: 10 }}>Almox.</th>
                                        <th style={{ padding: 10, width: 44 }}></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {produtosFiltrados.map((p) => (
                                        <tr
                                            key={p.id}
                                            style={{
                                                borderBottom: '1px solid var(--border)',
                                                cursor: 'pointer',
                                            }}
                                        >
                                            {podeExcluir && (
                                                <td style={{ padding: 10 }} onClick={(e) => e.stopPropagation()}>
                                                    <input
                                                        type="checkbox"
                                                        checked={selecionados.has(p.id)}
                                                        onChange={() => alternarSelecao(p.id)}
                                                    />
                                                </td>
                                            )}
                                            <td style={{ padding: 10 }} onClick={(e) => e.stopPropagation()}>
                                                <button
                                                    type="button"
                                                    className="wms-toolbar-btn"
                                                    title="Editar produto"
                                                    onClick={() => navigate(`/produtos/${p.id}/editar`)}
                                                    style={{ width: 28, height: 28 }}
                                                >
                                                    <Pencil size={14} />
                                                </button>
                                            </td>
                                            <td style={{ padding: 10 }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                <SkuPill>{p.sku}</SkuPill>
                                            </td>
                                            <td style={{ padding: 10 }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                {p.descricao}
                                                {saldosZen[p.id] && (
                                                    <div
                                                        style={{ fontSize: 12, marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, color: saldosZen[p.id].erro ? 'var(--danger-text)' : 'var(--text-muted)' }}
                                                        onClick={(e) => e.stopPropagation()}
                                                    >
                                                        <span>
                                                            {saldosZen[p.id].carregando && 'Consultando saldo no ZenERP...'}
                                                            {saldosZen[p.id].erro && `Erro ao consultar o ZenERP: ${saldosZen[p.id].erro}`}
                                                            {saldosZen[p.id].saldo !== undefined && (
                                                                <>Saldo estoque atual (ZenERP): <strong style={{ color: 'var(--text-primary)' }}>{saldosZen[p.id].saldo}</strong></>
                                                            )}
                                                        </span>
                                                        {!saldosZen[p.id].carregando && (
                                                            <button
                                                                type="button"
                                                                title="Fechar"
                                                                onClick={() => fecharSaldoZen(p.id)}
                                                                style={{ border: 'none', background: 'none', cursor: 'pointer', padding: 0, fontSize: 14, lineHeight: 1, color: 'inherit' }}
                                                            >
                                                                ×
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </td>
                                            <td style={{ padding: 10, whiteSpace: 'nowrap', fontWeight: p.endereco_picking ? 600 : 400, color: p.endereco_picking ? 'var(--text-primary)' : 'var(--text-muted)' }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                {p.endereco_picking || '—'}
                                            </td>
                                            {verDeposito && (
                                                <td style={{ padding: 10, color: p.deposito ? 'var(--text-primary)' : 'var(--text-muted)' }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                    {p.deposito || '—'}
                                                </td>
                                            )}
                                            <td
                                                style={{ padding: 10, textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 700, color: p.saldo_wms == null ? 'var(--text-muted)' : Number(p.saldo_wms) <= 0 ? 'var(--text-muted)' : Number(p.saldo_wms) < Number(p.estoque_minimo || 0) ? 'var(--danger, #dc2626)' : 'var(--text-primary)' }}
                                                title={p.saldo_wms_detalhe ? Object.entries(p.saldo_wms_detalhe).map(([k, v]) => `${{ serial: 'Unidades com serial em estoque', picking: 'Picking', vertical: 'Vertical' }[k] || k}: ${Number(v).toLocaleString('pt-BR')}`).join('\n') : 'Saldo indisponível'}
                                                onClick={() => navigate(`/produtos/${p.id}/editar`)}
                                            >
                                                {p.saldo_wms == null ? '—' : Number(p.saldo_wms).toLocaleString('pt-BR', { maximumFractionDigits: 3 })}
                                            </td>
                                            <td style={{ padding: 10, textAlign: 'right' }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>{p.estoque_minimo}</td>
                                            <td style={{ padding: 10, textAlign: 'right' }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                {p.quantidade_por_pallet ?? '—'}
                                            </td>
                                            <td style={{ padding: 10, textAlign: 'center' }} onClick={() => navigate(`/produtos/${p.id}/editar`)}>
                                                {p.serializado ? '✓' : ''}
                                            </td>
                                            <td style={{ padding: 10, textAlign: 'center' }} onClick={() => navigate(`/produtos/${p.id}/editar`)} title="Separado pelo Almoxarifado - pedido novo já entra completo, sem bipagem">
                                                {p.separado_pelo_almoxarifado ? '✓' : ''}
                                            </td>
                                            <td style={{ padding: 10 }}>
                                                <MenuAcoes
                                                    itens={[
                                                        { label: 'Consultar saldo no Zen', Icone: Boxes, onClick: () => consultarSaldoZen(p) },
                                                        podeExcluir && { label: 'Excluir', Icone: Trash2, perigo: true, onClick: () => excluir(p) },
                                                    ]}
                                                />
                                            </td>
                                        </tr>
                                    ))}
                                    {produtosFiltrados.length === 0 && (
                                        <tr>
                                            <td colSpan={verDeposito ? 12 : 11} style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)' }}>
                                                Nenhum produto encontrado.
                                            </td>
                                        </tr>
                                    )}
                                </tbody>
                            </table>
                        </div>
                    </div>
            </div>
        </div>
    );
}