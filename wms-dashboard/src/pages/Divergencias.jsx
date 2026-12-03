import { useEffect, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../auth/AuthContext.jsx';
import { useDefinirTitulo, useAcoesTopo } from '../contexts/TituloPaginaContext.jsx';
import AcompanhamentoInventario from '../components/AcompanhamentoInventario.jsx';

export default function Divergencias() {
    useDefinirTitulo('Inventário');
    const { pode, colaborador } = useAuth();
    const somenteLeitura = !pode('inventario.gerenciar');
    const [lista, setLista] = useState([]);
    const [selecionada, setSelecionada] = useState(null);
    const [valorAprovado, setValorAprovado] = useState('');
    const [observacao, setObservacao] = useState('');
    const [mensagem, setMensagem] = useState(null);
    const [novoAberto, setNovoAberto] = useState(false); // pop-up "Novo inventário"
    const [qtdAleatorio, setQtdAleatorio] = useState(1);
    const [gerando, setGerando] = useState(null);
    const [skusInventario, setSkusInventario] = useState('');
    const [versaoAcomp, setVersaoAcomp] = useState(0); // gerou rodada nova: o acompanhamento abre nela
    // Botão discreto "Novo inventário" no topo, ao lado do Buscar (03/12/2026)
    useAcoesTopo(somenteLeitura ? null : (
        <button type="button" onClick={() => { setMensagem(null); setNovoAberto(true); }} title="Novo inventário"
            style={{ display: 'flex', alignItems: 'center', gap: 6, height: 34, padding: '0 12px', width: 'auto', minHeight: 'auto',
                border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-secondary)', borderRadius: 8, fontSize: 13, fontWeight: 500, cursor: 'pointer' }}>
            + Novo inventário
        </button>
    ), [somenteLeitura]);

    function carregar() {
        api.get('/inventario/divergencias').then(setLista);
    }

    useEffect(carregar, []);

    async function gerarAleatorio() {
        setGerando('aleatorio');
        setMensagem(null);
        try {
            const r = await api.post('/inventario/gerar-aleatorio', { quantidade: Number(qtdAleatorio) || 1 });
            const itens = (r.itens || []).map((x) => `${x.sku} - ${x.descricao}`).join(' · ');
            setMensagem(r.criadas ? `Item sorteado: ${itens} (${r.criadas} posição(ões) para contar).` : 'Nenhum item com saldo disponível para contar.');
            setVersaoAcomp((v) => v + 1);
            if (r.criadas) setNovoAberto(false);
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        } finally {
            setGerando(null);
        }
    }

    async function gerarPorSku() {
        if (!skusInventario.trim()) return;
        setGerando('sku');
        setMensagem(null);
        try {
            const r = await api.post('/inventario/gerar-sku', { skus: skusInventario });
            const avisos = [];
            if (r.naoEncontrados?.length) avisos.push(`não encontrados no WMS: ${r.naoEncontrados.join(', ')}`);
            if (r.semPosicao?.length) avisos.push(`sem pallet no vertical (ou já em contagem): ${r.semPosicao.join(', ')}`);
            setMensagem(`${r.criadas} posição(ões) para contar por SKU.${avisos.length ? ` Atenção: ${avisos.join(' · ')}.` : ''}`);
            if (r.criadas) { setSkusInventario(''); setNovoAberto(false); }
            setVersaoAcomp((v) => v + 1);
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        } finally {
            setGerando(null);
        }
    }

    async function gerarGeral() {
        if (!confirm('Contar o estoque todo cria uma tarefa para TODAS as posições com saldo (vertical e picking). Confirma?')) {
            return;
        }
        setGerando('geral');
        setMensagem(null);
        try {
            const resposta = await api.post('/inventario/gerar-geral');
            setMensagem(`${resposta.criadas} posição(ões) para contar (vertical ${resposta.vertical ?? 0} · picking ${resposta.picking ?? 0}).`); setVersaoAcomp((v) => v + 1);
            if (resposta.criadas) setNovoAberto(false);
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        } finally {
            setGerando(null);
        }
    }

    function selecionar(item) {
        setSelecionada(item);
        setValorAprovado('');
        setObservacao('');
        setMensagem(null);
    }

    async function aprovar() {
        try {
            await api.post(`/inventario/divergencias/${selecionada.contagem_id}/aprovar`, {
                quantidadeAprovada: Number(valorAprovado),
                supervisor: colaborador?.nome || 'Supervisor',
                observacao,
            });
            setMensagem('Ajuste aprovado e aplicado.');
            setSelecionada(null);
            carregar();
        } catch (e) {
            setMensagem(`Erro: ${e.message}`);
        }
    }

    return (
        <div style={{ maxWidth: 1200, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
            <AcompanhamentoInventario key={versaoAcomp} />
            {mensagem && !novoAberto && !selecionada && (
                <p style={{ fontSize: 13, margin: 0, padding: '8px 12px', borderRadius: 8, background: 'var(--bg-card)', border: '1px solid var(--border)' }}>{mensagem}</p>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 16, alignItems: 'start' }}>
                {novoAberto && (
                    <div onClick={() => !gerando && setNovoAberto(false)} style={{
                        position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(0,8,59,0.45)',
                        display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '10vh 12px 0',
                    }}>
                        <div role="dialog" aria-label="Novo inventário" className="card" onClick={(e) => e.stopPropagation()}
                            style={{ width: '100%', maxWidth: 460, display: 'flex', flexDirection: 'column', gap: 14 }}>
                            <div style={{ display: 'flex', alignItems: 'center' }}>
                                <p style={{ fontSize: 16, fontWeight: 700, margin: 0, flex: 1 }}>Novo inventário</p>
                                <button onClick={() => setNovoAberto(false)} disabled={!!gerando} aria-label="Fechar"
                                    style={{ width: 'auto', padding: '0 10px', background: 'transparent', color: 'var(--text-secondary)' }}>✕</button>
                            </div>

                            <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12 }}>
                                <p style={{ fontSize: 14, fontWeight: 700, margin: '0 0 2px' }}>Contar o estoque todo</p>
                                <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 0 10px' }}>Todas as posições com saldo: vertical e picking.</p>
                                <button disabled={!!gerando} onClick={gerarGeral} style={{ width: '100%' }}>
                                    {gerando === 'geral' ? 'Gerando...' : 'Gerar inventário do estoque todo'}
                                </button>
                            </div>

                            <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12 }}>
                                <p style={{ fontSize: 14, fontWeight: 700, margin: '0 0 2px' }}>Item aleatório</p>
                                <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '0 0 10px' }}>O sistema sorteia um item com saldo e gera todas as posições dele (vertical e picking).</p>
                                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                    <input type="number" min="1" max="50" value={qtdAleatorio} onChange={(e) => setQtdAleatorio(e.target.value)}
                                        style={{ width: 80 }} title="Quantos itens sortear" />
                                    <button disabled={!!gerando} onClick={gerarAleatorio} style={{ flex: 1 }}>
                                        {gerando === 'aleatorio' ? 'Sorteando...' : Number(qtdAleatorio) > 1 ? `Sortear ${qtdAleatorio} itens` : 'Sortear item'}
                                    </button>
                                </div>
                            </div>

                            <div>
                                <p style={{ fontSize: 11, color: 'var(--text-secondary)', margin: '0 0 4px' }}>Ou escolha o SKU (todas as posições desse produto)</p>
                                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                    <input value={skusInventario} onChange={(e) => setSkusInventario(e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Enter') gerarPorSku(); }}
                                        placeholder="Ex.: 99085, 7005004" style={{ flex: 1, minWidth: 0 }} />
                                    <button disabled={!!gerando || !skusInventario.trim()} onClick={gerarPorSku} style={{ width: 'auto', padding: '0 14px' }}>
                                        {gerando === 'sku' ? 'Gerando...' : 'Gerar'}
                                    </button>
                                </div>
                            </div>
                            {mensagem && <p style={{ fontSize: 13, margin: 0 }}>{mensagem}</p>}
                        </div>
                    </div>
                )}

                <div className="card">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                        <p style={{ fontSize: 15, fontWeight: 700, margin: 0, flex: 1 }}>Divergências pendentes de aprovação</p>
                        {lista.length > 0 && <span className="badge danger">{lista.length}</span>}
                    </div>

                    {lista.length === 0 && <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>Nenhuma divergência pendente.</p>}

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {lista.map((item) => (
                            <div
                                key={item.contagem_id}
                                onClick={() => selecionar(item)}
                                style={{
                                    cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
                                    padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)',
                                    background: selecionada?.contagem_id === item.contagem_id ? 'var(--accent-bg)' : undefined,
                                }}
                            >
                                <div style={{ minWidth: 0 }}>
                                    <p style={{ fontWeight: 600, margin: 0, fontSize: 13 }}>{item.endereco} · {item.sku}</p>
                                    <p style={{ fontSize: 12, color: 'var(--text-secondary)', margin: 0 }}>{item.descricao}</p>
                                </div>
                                <span className="badge danger">Aprovar</span>
                            </div>
                        ))}
                    </div>

                    {selecionada && (
                        <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                            <p style={{ fontWeight: 600, margin: '0 0 10px' }}>{selecionada.endereco} · {selecionada.sku}</p>
                            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 8, marginBottom: 12 }}>
                                {[['Sistema esperava', selecionada.saldo_esperado], ['1ª contagem', selecionada.primeira_contagem], ['2ª contagem', selecionada.segunda_contagem]].map(([r, v]) => (
                                    <div key={r} style={{ textAlign: 'center', padding: 8, borderRadius: 8, background: 'var(--neutro-bg)' }}>
                                        <p style={{ fontSize: 11, color: 'var(--text-secondary)', margin: 0 }}>{r}</p>
                                        <p style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>{v}</p>
                                    </div>
                                ))}
                            </div>
                            {!somenteLeitura && (
                                <>
                                    <input
                                        type="number"
                                        placeholder="Valor final aprovado"
                                        value={valorAprovado}
                                        onChange={(e) => setValorAprovado(e.target.value)}
                                        style={{ width: '100%', marginBottom: 8 }}
                                    />
                                    <textarea
                                        placeholder="Observação (opcional)"
                                        value={observacao}
                                        onChange={(e) => setObservacao(e.target.value)}
                                        style={{ width: '100%', minHeight: 60, marginBottom: 8 }}
                                    />
                                    <button className="primary" style={{ width: '100%' }} disabled={!valorAprovado} onClick={aprovar}>
                                        Aprovar ajuste
                                    </button>
                                </>
                            )}
                        </div>
                    )}
                    {somenteLeitura && mensagem && <p style={{ fontSize: 13, margin: '12px 0 0' }}>{mensagem}</p>}
                </div>
            </div>
        </div>
    );
}
