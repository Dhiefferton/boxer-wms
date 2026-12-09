import { useEffect, useMemo, useState } from 'react';
import { Search, RotateCw, X } from 'lucide-react';
import { api } from '../api';
import { useDefinirTitulo } from '../contexts/TituloPaginaContext.jsx';

// ============================================================
// Conferências do almoxarifado (07/12/2026) - só leitura.
// Fotos, Sim/Não, motivo da divergência e como foi resolvido, de cada item
// conferido no Recebimento por NF do WMS e na antiga tela Recebimento/Importação
// do Boxer Operações (que saiu em 07/12/2026).
// ============================================================

const SITUACOES = {
    travado: { rotulo: 'Travado', bg: 'var(--danger-bg)', cor: 'var(--danger-text)' },
    divergente: { rotulo: 'Divergente', bg: 'var(--danger-bg)', cor: 'var(--danger-text)' },
    resolvido: { rotulo: 'Resolvido', bg: 'var(--warning-bg)', cor: 'var(--warning-text)' },
    conferido: { rotulo: 'Conferido', bg: 'var(--success-bg)', cor: 'var(--success-text)' },
    aguardando: { rotulo: 'Aguardando conferência', bg: 'var(--bg-page)', cor: 'var(--text-secondary)' },
};
const TIPOS_MOV = {
    recebimento: 'Recebido (caixa criada)', conferencia: 'Conferido - veio tudo certo', conferencia_divergente: 'Divergência registrada',
    divergencia_resolvida: 'Divergência resolvida', guardar: 'Guardado no vertical', mover: 'Mudado de posição', guardar_bin: 'Guardado na caixa bin',
    reposicao_bin: 'Reposição para a caixa bin',
};

function dataIso(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function quando(v) {
    if (!v) return '—';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

const cacheImg = new Map();
function Imagem({ caminho, alt, onClick, style }) {
    const [src, setSrc] = useState(cacheImg.get(caminho));
    const [falhou, setFalhou] = useState(false);
    useEffect(() => {
        let vivo = true;
        if (cacheImg.has(caminho)) { setSrc(cacheImg.get(caminho)); return undefined; }
        setSrc(null);
        setFalhou(false);
        api.imagem(caminho)
            .then((u) => { cacheImg.set(caminho, u); if (vivo) setSrc(u); })
            .catch(() => { if (vivo) setFalhou(true); });
        return () => { vivo = false; };
    }, [caminho]);
    const base = { width: '100%', aspectRatio: '1 / 1', objectFit: 'contain', background: '#000', borderRadius: 10, border: '1px solid var(--border)', ...style };
    if (falhou) return <div style={{ ...base, background: 'var(--bg-page)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)' }}>sem foto</div>;
    if (!src) return <div style={{ ...base, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: '#aaa' }}>carregando…</div>;
    return <img src={src} alt={alt} style={{ ...base, cursor: onClick ? 'zoom-in' : 'default' }} onClick={onClick} />;
}

function Selo({ situacao }) {
    const s = SITUACOES[situacao] || SITUACOES.aguardando;
    return <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 9px', borderRadius: 10, background: s.bg, color: s.cor, whiteSpace: 'nowrap' }}>{s.rotulo}</span>;
}

function Detalhe({ linha, onFechar }) {
    const [det, setDet] = useState(null);
    const [erro, setErro] = useState(null);
    const [ampliada, setAmpliada] = useState(null);
    useEffect(() => {
        if (linha.origem !== 'WMS') return;
        api.get(`/almox-vertical/conferencias/wms/${linha.id}`).then(setDet).catch((e) => setErro(e.message));
    }, [linha]);
    const fotos = linha.origem === 'WMS'
        ? (det?.fotos || []).map((id) => `/almox-vertical/fotos/${id}`)
        : (linha.fotosIds || []).map((id) => `/almox-vertical/conferencias/operacoes-fotos/${id}`);
    const catalogo = linha.sku ? `/almox-vertical/catalogo/${encodeURIComponent(linha.sku)}/foto` : null;
    return (
        <div onClick={onFechar} style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.45)', zIndex: 60, display: 'flex', justifyContent: 'flex-end' }}>
            <div onClick={(e) => e.stopPropagation()} style={{ width: 'min(760px, 100%)', height: '100%', overflowY: 'auto', background: 'var(--bg-card)', padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ flex: 1 }}>
                        <div style={{ fontSize: 18, fontWeight: 700 }}>{linha.sku} <Selo situacao={linha.situacao} /></div>
                        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{linha.descricao}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                            NF {linha.nf || '—'} · {linha.fornecedor || '—'} · {linha.quantidade} peça(s){linha.caixas ? ` em ${linha.caixas} caixa(s)` : ''} · {linha.origem === 'WMS' ? 'WMS (Recebimento por NF)' : 'Operações (tela antiga)'}
                        </div>
                    </div>
                    <button type="button" onClick={onFechar} title="Fechar" style={{ padding: 6 }}><X size={18} /></button>
                </div>

                {(linha.motivo || linha.observacao || linha.resolucao) && (
                    <div className="card" style={{ background: linha.situacao === 'conferido' ? 'var(--bg-page)' : SITUACOES[linha.situacao]?.bg }}>
                        {linha.motivo && <div style={{ fontWeight: 700, fontSize: 13 }}>{linha.motivo}</div>}
                        {linha.observacao && <div style={{ fontSize: 13 }}>{linha.observacao}</div>}
                        {linha.resolucao && <div style={{ fontSize: 13, marginTop: 6 }}><b>Resolução:</b> {linha.resolucao}</div>}
                    </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 10 }}>
                    {catalogo && (
                        <div>
                            <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>CATÁLOGO (PDM)</div>
                            <Imagem caminho={catalogo} alt="Catálogo" onClick={() => setAmpliada(catalogo)} />
                        </div>
                    )}
                    {fotos.map((f, i) => (
                        <div key={f}>
                            <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>RECEBIDO {fotos.length > 1 ? i + 1 : ''}</div>
                            <Imagem caminho={`${f}?tam=mini`} alt="Recebido" onClick={() => setAmpliada(f)} />
                        </div>
                    ))}
                </div>
                {fotos.length === 0 && linha.origem !== 'WMS' && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Sem foto do recebido.</p>}

                {linha.origem === 'WMS' && (
                    <>
                        {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
                        {!det && !erro && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando…</p>}
                        {det && (
                            <>
                                <div>
                                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Caixas</div>
                                    <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                                        <thead><tr style={{ background: 'var(--bg-page)' }}>
                                            <th style={{ textAlign: 'left', padding: 6 }}>Lote</th><th style={{ textAlign: 'left', padding: 6 }}>SKU</th>
                                            <th style={{ textAlign: 'right', padding: 6 }}>Qtd</th><th style={{ textAlign: 'right', padding: 6 }}>Saldo</th>
                                            <th style={{ textAlign: 'left', padding: 6 }}>Situação</th><th style={{ textAlign: 'left', padding: 6 }}>Posição</th>
                                        </tr></thead>
                                        <tbody>
                                            {det.lotes.map((l) => (
                                                <tr key={l.codigo} style={{ borderBottom: '1px solid var(--border)' }}>
                                                    <td style={{ padding: 6 }}>{l.codigo}</td><td style={{ padding: 6 }}>{l.sku}</td>
                                                    <td style={{ padding: 6, textAlign: 'right' }}>{l.quantidade}</td><td style={{ padding: 6, textAlign: 'right' }}>{l.saldo}</td>
                                                    <td style={{ padding: 6 }}>{l.status}</td><td style={{ padding: 6 }}>{l.endereco || '—'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table></div>
                                </div>
                                <div>
                                    <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6 }}>Histórico</div>
                                    {det.historico.length === 0 && <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Sem movimentos.</p>}
                                    {det.historico.map((h, i) => (
                                        <div key={i} style={{ display: 'flex', gap: 10, fontSize: 13, padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                                            <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap', minWidth: 110 }}>{quando(h.em)}</span>
                                            <span style={{ flex: 1 }}>
                                                <b>{TIPOS_MOV[h.tipo] || h.tipo}</b> · {h.lote}{h.quantidade != null ? ` · ${h.quantidade}` : ''}
                                                {h.observacao ? <span style={{ color: 'var(--text-secondary)' }}> · {h.observacao}</span> : null}
                                            </span>
                                            <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{h.operador || ''}</span>
                                        </div>
                                    ))}
                                </div>
                            </>
                        )}
                    </>
                )}
                {linha.origem !== 'WMS' && (
                    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Conferido por {linha.operador || '—'} em {quando(linha.data)}.</p>
                )}
            </div>

            {ampliada && (
                <div onClick={(e) => { e.stopPropagation(); setAmpliada(null); }} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.9)', zIndex: 70, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
                    <Imagem caminho={ampliada} alt="" style={{ width: 'auto', maxWidth: '92vw', maxHeight: '92vh', aspectRatio: 'auto', border: 'none' }} />
                </div>
            )}
        </div>
    );
}

export default function ConferenciasAlmox() {
    useDefinirTitulo('Conferências do almoxarifado');
    const hoje = new Date();
    const [de, setDe] = useState(dataIso(new Date(hoje.getFullYear(), hoje.getMonth() - 1, hoje.getDate())));
    const [ate, setAte] = useState(dataIso(hoje));
    const [busca, setBusca] = useState('');
    const [situacao, setSituacao] = useState('');
    const [origem, setOrigem] = useState('');
    const [linhas, setLinhas] = useState(null);
    const [aviso, setAviso] = useState(null);
    const [erro, setErro] = useState(null);
    const [carregando, setCarregando] = useState(false);
    const [aberta, setAberta] = useState(null);

    async function buscar() {
        setCarregando(true);
        setErro(null);
        try {
            const r = await api.get(`/almox-vertical/conferencias?de=${de}&ate=${ate}`);
            setLinhas(r.linhas || []);
            setAviso(r.avisoOperacoes ? `Não consegui trazer as conferências antigas do Operações (${r.avisoOperacoes}).` : null);
        } catch (e) {
            setErro(e.message);
        } finally {
            setCarregando(false);
        }
    }
    useEffect(() => { buscar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

    const visiveis = useMemo(() => {
        const t = busca.trim().toLowerCase();
        return (linhas || []).filter((l) =>
            (!situacao || l.situacao === situacao || (situacao === 'problema' && ['travado', 'divergente', 'resolvido'].includes(l.situacao))) &&
            (!origem || l.origem === origem) &&
            (!t || `${l.nf || ''} ${l.sku || ''} ${l.descricao || ''} ${l.fornecedor || ''}`.toLowerCase().includes(t)));
    }, [linhas, busca, situacao, origem]);
    const contagem = useMemo(() => {
        const c = {};
        (linhas || []).forEach((l) => { c[l.situacao] = (c[l.situacao] || 0) + 1; });
        return c;
    }, [linhas]);
    const celula = { padding: 10, fontSize: 13, verticalAlign: 'top' };

    return (
        <div>
            <div className="card wms-toolbar" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>De <input type="date" value={de} onChange={(e) => setDe(e.target.value)} /></label>
                <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>Até <input type="date" value={ate} onChange={(e) => setAte(e.target.value)} /></label>
                <select value={situacao} onChange={(e) => setSituacao(e.target.value)}>
                    <option value="">Todas as situações</option>
                    <option value="problema">Com divergência (travado, divergente ou resolvido)</option>
                    {Object.entries(SITUACOES).map(([k, s]) => <option key={k} value={k}>{s.rotulo}</option>)}
                </select>
                <select value={origem} onChange={(e) => setOrigem(e.target.value)}>
                    <option value="">WMS e Operações</option>
                    <option value="WMS">Só WMS</option>
                    <option value="Operações">Só Operações (tela antiga)</option>
                </select>
                <Search size={16} style={{ color: 'var(--text-muted)' }} />
                <input type="text" className="wms-toolbar-input" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar por NF, SKU, descrição ou fornecedor" />
                <button type="button" className="wms-toolbar-btn primary" title="Atualizar" onClick={buscar} disabled={carregando}><RotateCw size={16} /></button>
            </div>

            {linhas && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12, fontSize: 12 }}>
                    {Object.entries(SITUACOES).filter(([k]) => contagem[k]).map(([k]) => (
                        <button key={k} type="button" onClick={() => setSituacao(situacao === k ? '' : k)} style={{ border: situacao === k ? '2px solid var(--boxer-vibrante)' : '1px solid var(--border)', borderRadius: 999, padding: '3px 10px', background: 'transparent' }}>
                            <Selo situacao={k} /> <b>{contagem[k]}</b>
                        </button>
                    ))}
                </div>
            )}
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)', marginBottom: 12 }}>{erro}</p>}
            {aviso && <p style={{ fontSize: 13, color: 'var(--warning-text)', marginBottom: 12 }}>{aviso}</p>}

            <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
                <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                            <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-page)' }}>
                                {['Data', 'Origem', 'NF', 'SKU', 'Descrição', 'Qtd', 'Situação', 'Motivo / observação', 'Fotos', 'Quem'].map((t) => (
                                    <th key={t} style={{ textAlign: t === 'Qtd' || t === 'Fotos' ? 'right' : 'left', padding: 10, fontSize: 12, whiteSpace: 'nowrap' }}>{t}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {linhas === null && <tr><td colSpan={10} style={celula}>Carregando…</td></tr>}
                            {linhas && visiveis.length === 0 && <tr><td colSpan={10} style={{ ...celula, color: 'var(--text-muted)' }}>Nenhuma conferência no período.</td></tr>}
                            {visiveis.map((l) => (
                                <tr key={`${l.origem}-${l.id}`} onClick={() => setAberta(l)} style={{ borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                                    <td style={{ ...celula, whiteSpace: 'nowrap' }}>{quando(l.data)}</td>
                                    <td style={{ ...celula, whiteSpace: 'nowrap', color: 'var(--text-secondary)' }}>{l.origem}</td>
                                    <td style={{ ...celula, whiteSpace: 'nowrap' }}>{l.nf || '—'}</td>
                                    <td style={{ ...celula, whiteSpace: 'nowrap', fontWeight: 600 }}>{l.sku}</td>
                                    <td style={celula}>{l.descricao}</td>
                                    <td style={{ ...celula, textAlign: 'right' }}>{l.quantidade}</td>
                                    <td style={celula}><Selo situacao={l.situacao} /></td>
                                    <td style={{ ...celula, maxWidth: 320 }}>
                                        {l.motivo && <b>{l.motivo}</b>}{l.motivo && l.observacao ? ' · ' : ''}{l.observacao}
                                        {l.resolucao && <div style={{ color: 'var(--text-secondary)' }}>Resolução: {l.resolucao}</div>}
                                    </td>
                                    <td style={{ ...celula, textAlign: 'right' }}>{l.fotos || 0}</td>
                                    <td style={{ ...celula, whiteSpace: 'nowrap', color: 'var(--text-secondary)' }}>{l.operador || '—'}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>

            {aberta && <Detalhe linha={aberta} onFechar={() => setAberta(null)} />}
        </div>
    );
}
