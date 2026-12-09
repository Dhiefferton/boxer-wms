import { useEffect, useMemo, useState } from 'react';
import { Truck, RotateCw, Printer, Tags, Plus, X, ArrowLeft, RefreshCw, Ban, Undo2, Send, FileSearch, Shuffle, Pencil, Eye, EyeOff } from 'lucide-react';
import { api } from '../api.js';
import { useDefinirTitulo } from '../contexts/TituloPaginaContext.jsx';
import { imprimirMinuta, imprimirEtiquetas, totaisEnvio, numeroEnvio } from '../lib/impressaoEnvio.js';

// ============================================================
// Envios (30/11/2026) - minuta de embarque própria do WMS.
// "Montar envio": ordens já faturadas (romaneio/nota), agrupadas por
// transportadora; marca as ordens e cria o envio. Na tela do envio:
// imprimir minuta (A4) e etiquetas de volume (10x5), acrescentar/tirar
// ordens, reler as notas no Zen, registrar a saída, cancelar.
// Nada é gravado no Zen.
// ============================================================

const STATUS = {
    aberto: { classe: 'accent', texto: 'Aberto' },
    saiu: { classe: 'success', texto: 'Saiu' },
    cancelado: { classe: 'neutro', texto: 'Cancelado' },
};
const moeda = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const kg = (v) => (v == null ? '—' : `${Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 3 })}`);
const dataHora = (v) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');

export default function Envios() {
    useDefinirTitulo('Envios');
    const [aba, setAba] = useState('montar');
    const [envioId, setEnvioId] = useState(null);

    if (envioId) return <DetalheEnvio id={envioId} voltar={() => setEnvioId(null)} />;
    const abas = (
        <>
            <button className={aba === 'montar' ? 'primary' : ''} onClick={() => setAba('montar')}><Plus size={14} /> Montar envio</button>
            <button className={aba === 'lista' ? 'primary' : ''} onClick={() => setAba('lista')}><Truck size={14} /> Envios</button>
        </>
    );
    return aba === 'montar' ? <MontarEnvio abrir={setEnvioId} abas={abas} /> : <ListaEnvios abrir={setEnvioId} abas={abas} />;
}

// ------------------------------------------------------------
function MontarEnvio({ abrir, abas }) {
    const [ordens, setOrdens] = useState(null);
    const [erro, setErro] = useState(null);
    const [transp, setTransp] = useState('');
    const [marcadas, setMarcadas] = useState(new Set());
    const [busca, setBusca] = useState('');
    const [criando, setCriando] = useState(false);
    const [atualizando, setAtualizando] = useState(false);
    const [transportadoras, setTransportadoras] = useState([]);
    const [transferir, setTransferir] = useState(null); // { ids: [...], destino }

    // Mantém a lista na tela enquanto busca as notas novas (01/12/2026: a 1ª carga demorava)
    function carregar(forcar = false) {
        setErro(null);
        setAtualizando(true);
        return api.get(`/envios/disponiveis${forcar ? '?atualizar=1' : ''}`)
            .then(setOrdens)
            .catch((e) => { setErro(e.message); setOrdens((o) => o || []); })
            .finally(() => setAtualizando(false));
    }
    useEffect(() => { carregar(); }, []);

    // Botão "Reler notas" (07/12/2026): lê de novo no Zen cada nota da lista e grava o que está nela agora
    // (transportadora, tipo de frete, redespacho - inclusive se ficou em branco). Em partes, com andamento.
    const [relendo, setRelendo] = useState(null);
    async function relerNotas() {
        setErro(null);
        setRelendo({ lidas: 0, faltam: null });
        try {
            let r = await api.post('/envios/disponiveis/reler', { iniciar: true });
            let total = r.lidas || 0;
            for (let i = 0; i < 100 && r.faltam > 0; i++) {
                setRelendo({ lidas: total, faltam: r.faltam });
                r = await api.post('/envios/disponiveis/reler', {});
                total += r.lidas || 0;
            }
            await carregar();
        } catch (e) {
            setErro(e.message);
        } finally {
            setRelendo(null);
        }
    }

    // Lista de transportadoras: carrega ao abrir a transferência (tenta de novo a cada abertura) e
    // junta com as da tela + Tekweld, para nunca ficar vazia (01/12/2026: aparecia vazia)
    function abrirTransferencia(ids) {
        setTransferir({ ids, destino: '' });
        api.get('/envios/transportadoras').then(setTransportadoras)
            .catch((e) => setErro(`Não consegui carregar todas as transportadoras (${e.message}). Mostrando as da tela.`));
    }

    // Ocultar nota(s) da lista (02/12/2026) e mostrar de novo as ocultas
    const [ocultas, setOcultas] = useState(null);
    async function ocultarNotas(ids) {
        if (!ids.length || !window.confirm(`Tirar ${ids.length} nota(s) da lista "Montar envio"? Dá para mostrar de novo em "Notas ocultas".`)) return;
        setErro(null);
        try {
            await api.post('/envios/notas/ocultar', { nfIds: ids, ocultar: true });
            setMarcadas(new Set());
            await carregar();
        } catch (e) { setErro(e.message); }
    }
    async function verOcultas() {
        if (ocultas) { setOcultas(null); return; }
        try { setOcultas(await api.get('/envios/notas/ocultas')); } catch (e) { setErro(e.message); }
    }
    async function mostrarDeNovo(id) {
        try {
            await api.post('/envios/notas/ocultar', { nfIds: [id], ocultar: false });
            setOcultas((l) => (l || []).filter((n) => n.nf_id !== id));
            await carregar();
        } catch (e) { setErro(e.message); }
    }

    // Adicionar nota antiga (09/12/2026): busca no Zen só essa nota, mesmo de antes da data de início da lista
    const [notaAntiga, setNotaAntiga] = useState('');
    const [buscandoNota, setBuscandoNota] = useState(false);
    async function adicionarNotaAntiga() {
        const numero = notaAntiga.replace(/\D/g, '');
        if (!numero) return;
        setBuscandoNota(true); setErro(null);
        try {
            const r = await api.post('/envios/notas/buscar', { numero });
            setNotaAntiga('');
            await carregar();
            if (r?.nota?.transportadora_nome) setTransp(r.nota.transportadora_nome);
            setBusca(String(r?.nota?.nf_numero || numero));
        } catch (e) { setErro(e.message); }
        finally { setBuscandoNota(false); }
    }

    // Transferir nota(s) para outra transportadora: entram na lista da transportadora escolhida, já marcadas
    async function confirmarTransferencia() {
        if (!transferir?.destino || !transferir.ids.length) return;
        setErro(null);
        try {
            for (const id of transferir.ids) await api.post(`/envios/notas/${id}/transportadora`, { transportadora: transferir.destino });
            const destino = transferir.destino;
            const ids = transferir.ids;
            setTransferir(null);
            await carregar();
            setTransp(destino);
            setMarcadas(new Set(ids));
        } catch (e) {
            setErro(e.message);
        }
    }

    const porTransp = useMemo(() => {
        const m = new Map();
        (ordens || []).forEach((o) => { if (!m.has(o.transportadora_nome)) m.set(o.transportadora_nome, []); m.get(o.transportadora_nome).push(o); });
        return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
    }, [ordens]);
    useEffect(() => { if (!transp && porTransp.length) setTransp(porTransp[0][0]); }, [porTransp]); // eslint-disable-line react-hooks/exhaustive-deps
    const opcoesTransferencia = useMemo(() => {
        const m = new Map();
        ['Tekweld', ...transportadoras, ...porTransp.map(([n]) => n)].forEach((n) => {
            const k = String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
            if (k && k !== 'sem transportadora' && !m.has(k)) m.set(k, n);
        });
        return [...m.values()].filter((n) => n !== transp).sort((a, b) => a.localeCompare(b, 'pt-BR'));
    }, [transportadoras, porTransp, transp]);

    const lista = useMemo(() => {
        const t = busca.trim().toLowerCase();
        return (porTransp.find(([n]) => n === transp)?.[1] || [])
            .filter((o) => !t || String(o.numero_erp || '').includes(t) || String(o.nf_numero || '').includes(t) || String(o.cliente_nome || '').toLowerCase().includes(t));
    }, [porTransp, transp, busca]);
    const todasMarcadas = lista.length > 0 && lista.every((o) => marcadas.has(o.nf_id));
    const volumesMarcados = (ordens || []).filter((o) => marcadas.has(o.nf_id)).reduce((t, o) => t + (o.volumes || 0), 0);

    function alternar(id) {
        setMarcadas((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
    }
    function trocarTransp(nome) { setTransp(nome); setMarcadas(new Set()); }

    async function criar() {
        if (!marcadas.size) return;
        setCriando(true);
        setErro(null);
        try {
            const envio = await api.post('/envios', { transportadora: transp, notaIds: [...marcadas] });
            abrir(envio.id);
        } catch (e) {
            setErro(e.message);
        } finally {
            setCriando(false);
        }
    }

    return (
        <div>
            {/* 01/12/2026: transportadoras numa caixa suspensa ao lado dos botões (antes eram botões, um por transportadora) */}
            <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' }}>
                {abas}
                {porTransp.length > 0 && (
                    <select value={transp} onChange={(e) => trocarTransp(e.target.value)} title="Transportadora"
                        style={{ minWidth: 280, maxWidth: '100%' }}>
                        {porTransp.map(([nome, os]) => <option key={nome} value={nome}>{nome} ({os.length})</option>)}
                    </select>
                )}
                <button onClick={() => carregar(true)} title="Buscar notas novas no Zen" disabled={atualizando}><RotateCw size={14} /></button>
                <button onClick={relerNotas} disabled={!!relendo || atualizando} title="Ler de novo no Zen as notas de ontem e de hoje desta lista (transportadora e frete como estão na nota agora)"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <FileSearch size={14} />
                    {relendo ? `Relendo... ${relendo.lidas}${relendo.faltam != null ? ` (faltam ${relendo.faltam})` : ''}` : 'Reler notas'}
                </button>
                <button onClick={verOcultas} title="Notas tiradas da lista">{ocultas ? 'Fechar ocultas' : 'Notas ocultas'}</button>
                <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }} title="Nota de antes do início da lista (ex.: novembro): busca só ela no Zen e põe aqui">
                    <input value={notaAntiga} onChange={(e) => setNotaAntiga(e.target.value)} placeholder="Nº da nota antiga" inputMode="numeric"
                        onKeyDown={(e) => { if (e.key === 'Enter') adicionarNotaAntiga(); }} style={{ width: 150 }} />
                    <button onClick={adicionarNotaAntiga} disabled={buscandoNota || !notaAntiga.trim()}>{buscandoNota ? 'Buscando no Zen...' : 'Adicionar nota antiga'}</button>
                </span>
                {atualizando && ordens !== null && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Buscando notas novas no Zen...</span>}
            </div>
            {erro && <div className="card" style={{ color: 'var(--danger-text)', marginBottom: 12 }}>{erro}</div>}
            {ocultas && (
                <div className="card" style={{ marginBottom: 12 }}>
                    <b style={{ fontSize: 13 }}>Notas ocultas ({ocultas.length})</b>
                    {ocultas.length === 0 ? <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '6px 0 0' }}>Nenhuma.</p> : ocultas.map((n) => (
                        <div key={n.nf_id} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, padding: '4px 0', borderTop: '1px solid var(--border)' }}>
                            <b>NF {n.nf_numero}</b><span style={{ flex: 1 }}>{n.cliente_nome || '—'}</span>
                            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{n.oculta_por || ''}</span>
                            <button onClick={() => mostrarDeNovo(n.nf_id)} style={{ padding: '2px 8px' }}><Eye size={13} /> Mostrar de novo</button>
                        </div>
                    ))}
                </div>
            )}
            {transferir && (
                <div className="card" style={{ marginBottom: 12, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', border: '1px solid var(--accent-text)' }}>
                    <b style={{ fontSize: 13 }}>Transferir {transferir.ids.length} nota(s) para:</b>
                    <select value={transferir.destino} onChange={(e) => setTransferir((t) => ({ ...t, destino: e.target.value }))} style={{ minWidth: 280 }} autoFocus>
                        <option value="">Escolha a transportadora</option>
                        {opcoesTransferencia.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                    <button className="primary" disabled={!transferir.destino} onClick={confirmarTransferencia}>Transferir</button>
                    <button onClick={() => setTransferir(null)}>Cancelar</button>
                </div>
            )}
            {ordens === null ? <p>Carregando as notas de saída do Zen (a primeira vez pode levar alguns segundos)...</p> : porTransp.length === 0 ? (
                <div className="card">
                    <p style={{ margin: 0, color: 'var(--text-muted)' }}>Nenhuma nota de saída (a partir de 01/12/2026) fora de envio. Correio e Próprio nominal não entram.</p>
                </div>
            ) : (
                <>
                    <div className="card" style={{ padding: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap' }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                                <input type="checkbox" checked={todasMarcadas} onChange={() => setMarcadas((s) => {
                                    const n = new Set(s);
                                    lista.forEach((o) => (todasMarcadas ? n.delete(o.nf_id) : n.add(o.nf_id)));
                                    return n;
                                })} />
                                Selecionar todas
                            </label>
                            <input placeholder="Buscar nota, ordem ou cliente" value={busca} onChange={(e) => setBusca(e.target.value)} style={{ flex: 1, minWidth: 180 }} />
                            <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>{marcadas.size} nota(s) · {volumesMarcados} volume(s)</span>
                            <button disabled={!marcadas.size} onClick={() => ocultarNotas([...marcadas])} title="Tirar as notas marcadas da lista">
                                <EyeOff size={14} /> Ocultar ({marcadas.size})
                            </button>
                            <button disabled={!marcadas.size} onClick={() => abrirTransferencia([...marcadas])} title="Passar as notas marcadas para outra transportadora">
                                <Shuffle size={14} /> Transferir ({marcadas.size})
                            </button>
                            <button className="primary" disabled={!marcadas.size || criando} onClick={criar}>
                                <Send size={14} /> {criando ? 'Criando e lendo as notas...' : `Criar envio (${marcadas.size})`}
                            </button>
                        </div>
                        <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                            <thead>
                                <tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 11, textTransform: 'uppercase' }}>
                                    <th style={{ padding: '8px 14px', width: 30 }} />
                                    <th style={{ padding: 8 }}>Nota fiscal</th><th style={{ padding: 8 }}>Ordem</th><th style={{ padding: 8 }}>Cliente</th>
                                    <th style={{ padding: 8 }}>Cidade/UF</th><th style={{ padding: 8, textAlign: 'right' }}>Volumes</th>
                                    <th style={{ padding: 8 }}>Emissão</th>
                                    <th style={{ padding: 8 }} />
                                </tr>
                            </thead>
                            <tbody>
                                {lista.map((o) => (
                                    <tr key={o.nf_id} onClick={() => alternar(o.nf_id)} style={{ borderTop: '1px solid var(--border)', cursor: 'pointer', background: marcadas.has(o.nf_id) ? 'var(--accent-bg)' : undefined }}>
                                        <td style={{ padding: '8px 14px' }}><input type="checkbox" checked={marcadas.has(o.nf_id)} readOnly /></td>
                                        <td style={{ padding: 8, fontWeight: 700 }}>{o.nf_numero}</td>
                                        <td style={{ padding: 8 }}>{o.numero_erp || <span style={{ color: 'var(--text-muted)' }}>—</span>}</td>
                                        <td style={{ padding: 8 }}>{o.cliente_nome || '—'}</td>
                                        <td style={{ padding: 8 }}>{[o.cidade, o.uf].filter(Boolean).join(' - ') || '—'}</td>
                                        <td style={{ padding: 8, textAlign: 'right' }}>{o.volumes || '—'}</td>
                                        <td style={{ padding: 8, color: 'var(--text-muted)' }}>{o.data ? new Date(`${String(o.data).slice(0, 10)}T12:00:00`).toLocaleDateString('pt-BR') : '—'}</td>
                                        <td style={{ padding: 8, textAlign: 'right', whiteSpace: 'nowrap' }}>
                                            {o.transportadora_manual && <span className="badge accent" title={`Na nota: ${o.transportadora_nota || 'sem transportadora'}`} style={{ marginRight: 6 }}>transferida</span>}
                                            <button title="Ocultar esta nota da lista" style={{ padding: '4px 8px', marginRight: 4 }}
                                                onClick={(e) => { e.stopPropagation(); ocultarNotas([o.nf_id]); }}><EyeOff size={13} /></button>
                                            <button title="Transferir para outra transportadora" style={{ padding: '4px 8px' }}
                                                onClick={(e) => { e.stopPropagation(); abrirTransferencia([o.nf_id]); }}><Shuffle size={13} /></button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table></div>
                    </div>
                </>
            )}
        </div>
    );
}

// ------------------------------------------------------------
function ListaEnvios({ abrir, abas }) {
    const [envios, setEnvios] = useState(null);
    const [status, setStatus] = useState('recentes');
    const [erro, setErro] = useState(null);
    // Busca (09/12/2026): nº do envio, transportadora, NF, ordem ou cliente - procura em todos os envios
    const [busca, setBusca] = useState('');
    const [termo, setTermo] = useState('');
    useEffect(() => { const t = setTimeout(() => setTermo(busca.trim().replace(/^0+(?=\d)/, '')), 400); return () => clearTimeout(t); }, [busca]);
    useEffect(() => {
        setEnvios(null);
        api.get(`/envios?status=${status}${termo ? `&q=${encodeURIComponent(termo)}` : ''}`).then(setEnvios).catch((e) => { setErro(e.message); setEnvios([]); });
    }, [status, termo]);
    return (
        <div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>{abas}</div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                {[['recentes', 'Recentes'], ['aberto', 'Abertos'], ['saiu', 'Saíram'], ['cancelado', 'Cancelados'], ['todos', 'Todos']].map(([v, t]) => (
                    <button key={v} className={status === v && !termo ? 'primary' : ''} onClick={() => { setStatus(v); setBusca(''); }}>{t}</button>
                ))}
                <input value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar envio, NF, ordem, cliente ou transportadora"
                    style={{ flex: 1, minWidth: 260 }} />
            </div>
            {termo && <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 8px' }}>Buscando em todos os envios por "{termo}".</p>}
            {erro && <div className="card" style={{ color: 'var(--danger-text)' }}>{erro}</div>}
            {envios === null ? <p>Carregando envios...</p> : envios.length === 0 ? <p style={{ color: 'var(--text-muted)' }}>Nenhum envio.</p> : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {envios.map((e) => (
                        <button key={e.id} className="card" onClick={() => abrir(e.id)} style={{ textAlign: 'left', display: 'flex', alignItems: 'center', gap: 14, cursor: 'pointer' }}>
                            <div style={{ minWidth: 110 }}>
                                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Envio</div>
                                <div style={{ fontSize: 18, fontWeight: 700 }}>{numeroEnvio(e.id)}</div>
                            </div>
                            <div style={{ flex: 1 }}>
                                <div style={{ fontWeight: 600 }}>{e.transportadora_nome}</div>
                                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                    {e.total_ordens} nota(s) · {e.total_volumes} volume(s) · {moeda(e.total_valor)} · criado {dataHora(e.criado_em)}
                                    {e.data_saida ? ` · saiu ${dataHora(e.data_saida)}` : ''}
                                </div>
                                {e.achado && <div style={{ fontSize: 12, color: 'var(--accent-text)', marginTop: 2 }}>{e.achado}</div>}
                            </div>
                            <span className={`badge ${STATUS[e.status]?.classe || 'neutro'}`}>{STATUS[e.status]?.texto || e.status}</span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
}

// ------------------------------------------------------------
function DetalheEnvio({ id, voltar }) {
    const [envio, setEnvio] = useState(null);
    const [erro, setErro] = useState(null);
    const [ocupado, setOcupado] = useState('');
    const [acrescentar, setAcrescentar] = useState(null); // lista de disponíveis da mesma transportadora
    const [marcadas, setMarcadas] = useState(new Set());
    const [saida, setSaida] = useState(null); // { motorista, placa, coleta }

    function carregar() { api.get(`/envios/${id}`).then(setEnvio).catch((e) => setErro(e.message)); }
    useEffect(carregar, [id]); // eslint-disable-line react-hooks/exhaustive-deps

    async function executar(rotulo, fn) {
        setOcupado(rotulo);
        setErro(null);
        try { const r = await fn(); if (r && r.id) setEnvio(r); }
        catch (e) { setErro(e.message); }
        finally { setOcupado(''); }
    }

    if (!envio) return <div>{erro ? <p style={{ color: 'var(--danger-text)' }}>{erro}</p> : <p>Carregando envio...</p>}</div>;
    const t = totaisEnvio(envio);
    const aberto = envio.status === 'aberto';
    const semNota = envio.pedidos.filter((p) => !p.nf_numero).length;

    // Corrigir volumes depois da minuta pronta (02/12/2026). Depois reimprime as etiquetas da nota.
    async function corrigirVolumes(p) {
        const atual = p.volumes ?? 1;
        const txt = window.prompt(`NF ${p.nf_numero || p.numero_erp}: quantos volumes? (hoje: ${atual})`, String(atual));
        if (txt == null) return;
        const quantidade = parseInt(txt, 10);
        if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 500) { setErro('Quantidade inválida (1 a 500).'); return; }
        if (quantidade === atual) return;
        if (quantidade < atual && (p.volumes_conferidos || []).some((v) => v > quantidade)
            && !window.confirm(`Os volumes acima de ${quantidade} já foram conferidos e a conferência deles será apagada. Continuar?`)) return;
        await executar('volumes', async () => {
            const r = await api.post(`/envios/${id}/pedidos/${p.linha_id}/volumes`, { quantidade });
            if (window.confirm(`Volumes da NF ${p.nf_numero || p.numero_erp}: ${r.anterior} → ${r.novo}. Imprimir as etiquetas desta nota de novo?`)) {
                const linha = r.envio.pedidos.find((x) => x.linha_id === p.linha_id);
                if (linha) imprimirEtiquetas(r.envio, linha.linha_id);
            }
            return r.envio;
        });
    }

    // Diagnóstico (01/12/2026): mostra o JSON da nota que veio do Zen, para acertar os campos que vieram vazios
    async function verNotaBruta(p) {
        const janela = window.open('', '_blank', 'width=900,height=700');
        if (!janela) { alert('Libere pop-ups para o WMS.'); return; }
        janela.document.write('<pre style="font:12px monospace;white-space:pre-wrap">Carregando...</pre>');
        try {
            const r = await api.get(`/envios/nota-bruta/${p.nf_id}`);
            janela.document.body.innerHTML = '';
            const pre = janela.document.createElement('pre');
            pre.style.cssText = 'font:12px monospace;white-space:pre-wrap';
            pre.textContent = `NF ${p.nf_numero} · ordem ${p.numero_erp}\n\n` + JSON.stringify(r, null, 2);
            janela.document.body.appendChild(pre);
        } catch (e) {
            janela.document.body.textContent = e.message;
        }
    }

    async function abrirAcrescentar() {
        setMarcadas(new Set());
        const todas = await api.get('/envios/disponiveis').catch((e) => { setErro(e.message); return []; });
        setAcrescentar(todas.filter((o) => o.transportadora_nome === envio.transportadora_nome));
    }

    return (
        <div>
            <button onClick={voltar} style={{ marginBottom: 12 }}><ArrowLeft size={14} /> Envios</button>
            <div className="card" style={{ marginBottom: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Envio</div>
                        <div style={{ fontSize: 24, fontWeight: 700 }}>{numeroEnvio(envio.id)}</div>
                    </div>
                    <div style={{ flex: 1, minWidth: 220 }}>
                        <div style={{ fontWeight: 600, fontSize: 16 }}>{envio.transportadora_nome}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {t.ordens} nota(s) · {t.volumes} volume(s) · {kg(t.pesoBruto)} kg · {moeda(t.valor)} · criado {dataHora(envio.criado_em)}{envio.criado_por ? ` por ${envio.criado_por}` : ''}
                        </div>
                        {envio.status === 'saiu' && (
                            <div style={{ fontSize: 12, marginTop: 2 }}>Saiu {dataHora(envio.data_saida)} · {envio.motorista_nome || '—'} · {envio.placa || '—'}{envio.coleta ? ` · coleta ${envio.coleta}` : ''}</div>
                        )}
                    </div>
                    <span className={`badge ${STATUS[envio.status]?.classe}`}>{STATUS[envio.status]?.texto}</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
                    <button className="primary" onClick={() => imprimirMinuta(envio)} disabled={!envio.pedidos.length}><Printer size={14} /> Imprimir minuta</button>
                    <button className="primary" onClick={() => imprimirEtiquetas(envio)} disabled={!envio.pedidos.length}><Tags size={14} /> Etiquetas de volume ({t.volumes})</button>
                    <button onClick={() => executar('notas', () => api.post(`/envios/${id}/atualizar-notas`, {}))} disabled={!!ocupado}>
                        <RefreshCw size={14} /> {ocupado === 'notas' ? 'Lendo notas no Zen...' : 'Reler notas no Zen'}
                    </button>
                    {aberto && <button onClick={abrirAcrescentar} disabled={!!ocupado}><Plus size={14} /> Acrescentar notas</button>}
                    {aberto && <button onClick={() => setSaida({ motorista: '', placa: '', coleta: '' })} disabled={!!ocupado}><Truck size={14} /> Registrar saída</button>}
                    {envio.status === 'saiu' && <button onClick={() => executar('reabrir', () => api.post(`/envios/${id}/reabrir`, {}))} disabled={!!ocupado}><Undo2 size={14} /> Reabrir</button>}
                    {aberto && (
                        <button style={{ color: 'var(--danger-text)' }} disabled={!!ocupado}
                            onClick={() => window.confirm(`Cancelar o envio ${numeroEnvio(envio.id)}? As notas voltam para "Montar envio".`)
                                && executar('cancelar', async () => { await api.post(`/envios/${id}/cancelar`, {}); voltar(); })}>
                            <Ban size={14} /> Cancelar envio
                        </button>
                    )}
                </div>
                {semNota > 0 && (
                    <p style={{ fontSize: 12, margin: '10px 0 0', color: 'var(--warning-text)' }}>
                        {semNota} linha(s) sem número de nota.
                    </p>
                )}
                {erro && <p style={{ fontSize: 13, margin: '10px 0 0', color: 'var(--danger-text)' }}>{erro}</p>}
            </div>

            {saida && (
                <div className="card" style={{ marginBottom: 12, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                    {[['motorista', 'Motorista', 220], ['placa', 'Placa', 110], ['coleta', 'Coleta', 140]].map(([k, r, w]) => (
                        <label key={k} style={{ fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>{r}
                            <input value={saida[k]} onChange={(e) => setSaida((s) => ({ ...s, [k]: e.target.value }))} style={{ width: w }} />
                        </label>
                    ))}
                    <button className="primary" disabled={!!ocupado} onClick={() => executar('saida', async () => { const r = await api.post(`/envios/${id}/saida`, saida); setSaida(null); return r; })}>
                        Confirmar saída
                    </button>
                    <button onClick={() => setSaida(null)}>Cancelar</button>
                </div>
            )}

            {acrescentar && (
                <div className="card" style={{ marginBottom: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                        <b style={{ flex: 1 }}>Notas de {envio.transportadora_nome} fora de envio</b>
                        <button className="primary" disabled={!marcadas.size || !!ocupado}
                            onClick={() => executar('acrescentar', async () => { const r = await api.post(`/envios/${id}/pedidos`, { notaIds: [...marcadas] }); setAcrescentar(null); return r; })}>
                            {ocupado === 'acrescentar' ? 'Acrescentando...' : `Acrescentar (${marcadas.size})`}
                        </button>
                        <button onClick={() => setAcrescentar(null)}><X size={14} /></button>
                    </div>
                    {acrescentar.length === 0 ? <p style={{ margin: 0, color: 'var(--text-muted)', fontSize: 13 }}>Nenhuma nota disponível dessa transportadora.</p> : acrescentar.map((o) => (
                        <label key={o.nf_id} style={{ display: 'flex', gap: 8, fontSize: 13, padding: '4px 0', cursor: 'pointer' }}>
                            <input type="checkbox" checked={marcadas.has(o.nf_id)} onChange={() => setMarcadas((s) => { const n = new Set(s); if (n.has(o.nf_id)) n.delete(o.nf_id); else n.add(o.nf_id); return n; })} />
                            <b>NF {o.nf_numero}</b>{o.numero_erp ? ` · ordem ${o.numero_erp}` : ''} · {o.cliente_nome} · {o.volumes || 0} vol.
                        </label>
                    ))}
                </div>
            )}

            <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                    <thead>
                        <tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 11, textTransform: 'uppercase' }}>
                            <th style={{ padding: '8px 14px' }}>Nota fiscal</th><th style={{ padding: 8 }}>Ordem</th><th style={{ padding: 8 }}>Cliente</th>
                            <th style={{ padding: 8 }}>Cidade/UF</th><th style={{ padding: 8, textAlign: 'right' }}>Volumes</th>
                            <th style={{ padding: 8, textAlign: 'right' }}>Peso bruto</th><th style={{ padding: 8, textAlign: 'right' }}>Valor</th>
                            <th style={{ padding: 8 }}>Redespacho</th><th style={{ padding: 8 }} />
                        </tr>
                    </thead>
                    <tbody>
                        {envio.pedidos.map((p) => (
                            <tr key={p.linha_id} style={{ borderTop: '1px solid var(--border)' }}>
                                <td style={{ padding: '8px 14px', fontWeight: 700 }}>
                                    {p.nf_numero || <span style={{ color: 'var(--warning-text)', fontWeight: 400 }}>{p.nota_erro || 'sem nota'}</span>}
                                </td>
                                <td style={{ padding: 8 }}>{p.numero_erp}</td>
                                <td style={{ padding: 8 }}>{p.cliente_nome}</td>
                                <td style={{ padding: 8 }}>{[p.cidade, p.uf].filter(Boolean).join(' - ') || '—'}</td>
                                <td style={{ padding: 8, textAlign: 'right', whiteSpace: 'nowrap' }}>
                                    {p.volumes ?? '—'}
                                    {aberto && (
                                        <button title="Corrigir a quantidade de volumes desta nota" style={{ padding: '2px 6px', marginLeft: 6 }} disabled={!!ocupado}
                                            onClick={() => corrigirVolumes(p)}><Pencil size={12} /></button>
                                    )}
                                    {(p.volumes_conferidos || []).length > 0 && <div style={{ fontSize: 11, color: 'var(--success-text)' }}>{p.volumes_conferidos.length} conferido(s)</div>}
                                </td>
                                <td style={{ padding: 8, textAlign: 'right' }}>{kg(p.peso_bruto)}</td>
                                <td style={{ padding: 8, textAlign: 'right' }}>{p.valor != null ? moeda(p.valor) : '—'}</td>
                                <td style={{ padding: 8 }}>{p.redespacho || ''}</td>
                                <td style={{ padding: 8, whiteSpace: 'nowrap', textAlign: 'right' }}>
                                    {(!p.cidade || p.valor == null) && p.nf_id && (
                                        <button title="Ver os dados da nota no Zen (diagnóstico)" onClick={() => verNotaBruta(p)} style={{ padding: '4px 8px', marginRight: 4 }}><FileSearch size={13} /></button>
                                    )}
                                    <button title="Etiquetas desta nota" onClick={() => imprimirEtiquetas(envio, p.linha_id)} style={{ padding: '4px 8px' }}><Tags size={13} /></button>
                                    {aberto && (
                                        <button title="Tirar do envio" disabled={!!ocupado} style={{ padding: '4px 8px', marginLeft: 4, color: 'var(--danger-text)' }}
                                            onClick={() => window.confirm(`Tirar a NF ${p.nf_numero || p.numero_erp} do envio?`)
                                                && executar('tirar', () => api.delete(`/envios/${id}/pedidos/${p.linha_id}`))}>
                                            <X size={13} />
                                        </button>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
