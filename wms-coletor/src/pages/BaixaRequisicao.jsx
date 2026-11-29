import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import BipagemInput from '../components/BipagemInput.jsx';

// ============================================================
// Baixa requisição (28/11/2026) - uso e consumo na reserva semanal do Zen.
// 1) digita o nº da reserva da semana  2) bipa qualquer item:
//    serial (#...) = 1 unidade; caixa bin M<sku> / SKU / código de barras = pede a quantidade.
// O WMS aloca no Zen na hora e mostra o que já foi baixado nessa reserva.
// ============================================================
const CHAVE_RESERVA = 'baixa_requisicao_reserva';

export default function BaixaRequisicao() {
    const navigate = useNavigate();
    const [numero, setNumero] = useState(() => {
        try { return localStorage.getItem(CHAVE_RESERVA) || ''; } catch { return ''; }
    });
    const [reserva, setReserva] = useState(null);
    const [baixas, setBaixas] = useState([]);
    const [pendente, setPendente] = useState(null); // produto sem serial aguardando quantidade
    const [qtd, setQtd] = useState('');
    const [aviso, setAviso] = useState(null);
    const [erro, setErro] = useState(null);
    const [ocupado, setOcupado] = useState(false);
    const qtdRef = useRef(null);

    async function abrirReserva(n = numero) {
        setErro(null);
        setAviso(null);
        setOcupado(true);
        try {
            const r = await api.get(`/baixa-requisicao/reserva/${encodeURIComponent(String(n).trim())}`);
            setReserva(r.reserva);
            setBaixas(r.baixas || []);
            try { localStorage.setItem(CHAVE_RESERVA, String(r.reserva.id)); } catch { /* sem storage */ }
        } catch (e) {
            setErro(e.message);
            setReserva(null);
        } finally {
            setOcupado(false);
        }
    }

    async function recarregar() {
        if (!reserva) return;
        try {
            const r = await api.get(`/baixa-requisicao/reserva/${reserva.id}`);
            setBaixas(r.baixas || []);
        } catch { /* mantém a lista */ }
    }

    async function enviar(codigo, quantidade) {
        setErro(null);
        setAviso(null);
        setOcupado(true);
        try {
            const r = await api.post('/baixa-requisicao/bipar', { reserva: reserva.id, codigo, quantidade });
            if (r.precisaQuantidade) {
                setPendente({ codigo, ...r });
                setQtd('');
                setTimeout(() => qtdRef.current?.focus(), 50);
                return;
            }
            setPendente(null);
            setAviso(`${r.sku}${r.numeroSerie ? ` ${r.numeroSerie}` : ''} · ${r.quantidade} un. baixada(s) na reserva ${reserva.id}`
                + (r.saldoEtiqueta != null ? ` · caixa bin ficou com ${r.saldoEtiqueta}` : ''));
            recarregar();
        } catch (e) {
            setErro(e.message);
        } finally {
            setOcupado(false);
        }
    }

    // Desfazer uma baixa bipada errado: tira da reserva no Zen e devolve no WMS
    const [desfazendo, setDesfazendo] = useState(null);
    async function desfazer(b) {
        if (!window.confirm(`Desfazer a baixa de ${b.sku}${b.numero_serie ? ` ${b.numero_serie}` : ''} (${b.quantidade} un.)?\n\nSai da reserva ${reserva.id} no Zen e volta para o estoque do WMS.`)) return;
        setErro(null);
        setAviso(null);
        setDesfazendo(b.id);
        try {
            const r = await api.post(`/baixa-requisicao/desfazer/${b.id}`, {});
            setAviso(`Baixa desfeita: ${r.sku}${r.numeroSerie ? ` ${r.numeroSerie}` : ''} · ${r.quantidade} un. voltaram para o estoque`
                + (r.saldoEtiqueta != null ? ` · caixa bin com ${r.saldoEtiqueta}` : ''));
            recarregar();
        } catch (e) {
            setErro(e.message);
        } finally {
            setDesfazendo(null);
        }
    }

    useEffect(() => {
        if (numero && !reserva) abrirReserva(numero);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    if (!reserva) {
        return (
            <div className="tela">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button onClick={() => navigate('/')}>←</button>
                    <span style={{ fontWeight: 600 }}>Baixa requisição</span>
                    <span />
                </div>
                <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>Nº da reserva semanal do Zen</label>
                <input
                    inputMode="numeric"
                    value={numero}
                    onChange={(e) => setNumero(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') abrirReserva(); }}
                    style={{ textAlign: 'center', fontSize: 22 }}
                    placeholder="ex.: 57120"
                />
                <button className="primary" disabled={ocupado || !numero.trim()} onClick={() => abrirReserva()}>
                    {ocupado ? 'Conferindo no Zen…' : 'Abrir reserva'}
                </button>
                {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
            </div>
        );
    }

    const total = baixas.filter((b) => !b.desfeita_em).reduce((t, b) => t + b.quantidade, 0);

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={() => { setReserva(null); setPendente(null); setErro(null); setAviso(null); }}>←</button>
                <span style={{ fontWeight: 600 }}>Baixa requisição</span>
                <span />
            </div>

            <div className="card">
                <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>Reserva do Zen</p>
                <p style={{ fontSize: 20, fontWeight: 700 }}>#{reserva.id}</p>
                {reserva.descricao && <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{reserva.descricao}</p>}
                <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{baixas.filter((b) => !b.desfeita_em).length} baixa(s) · {total} un. pelo WMS</p>
            </div>

            {!pendente ? (
                <BipagemInput label="Bipe o serial (#...), a caixa bin (M...), o SKU ou o código de barras" onBipar={(c) => enviar(c)} disabled={ocupado} />
            ) : (
                <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <p style={{ fontSize: 14, fontWeight: 600 }}>{pendente.sku}</p>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{pendente.descricao}</p>
                    {pendente.saldoEtiqueta != null && (
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Caixa bin M{pendente.sku}: saldo {pendente.saldoEtiqueta}</p>
                    )}
                    <label style={{ fontSize: 12, color: 'var(--text-muted)' }}>Quantidade</label>
                    <input
                        ref={qtdRef}
                        type="number"
                        value={qtd}
                        onChange={(e) => setQtd(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && Number(qtd) > 0) enviar(pendente.codigo, Number(qtd)); }}
                        style={{ textAlign: 'center', fontSize: 20 }}
                    />
                    <button className="primary" disabled={ocupado || !(Number(qtd) > 0)} onClick={() => enviar(pendente.codigo, Number(qtd))}>
                        {ocupado ? 'Alocando no Zen…' : 'Baixar na reserva'}
                    </button>
                    <button onClick={() => setPendente(null)} style={{ fontSize: 12 }}>Cancelar</button>
                </div>
            )}

            {ocupado && !pendente && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Alocando no Zen…</p>}
            {aviso && (
                <div className="card" style={{ background: 'var(--success-bg)' }}>
                    <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--success-text)' }}>{aviso}</p>
                </div>
            )}
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}

            {baixas.length > 0 && (
                <>
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>Baixados nesta reserva</p>
                    {baixas.map((b) => (
                        <div key={b.id} className="card" style={{ padding: '8px 12px', opacity: b.desfeita_em ? 0.55 : 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <p style={{ fontSize: 13, fontWeight: 600, flex: 1, textDecoration: b.desfeita_em ? 'line-through' : 'none' }}>
                                    {b.sku} · {b.quantidade} un.{b.numero_serie ? ` · ${b.numero_serie}` : ''}
                                </p>
                                {!b.desfeita_em && (
                                    <button onClick={() => desfazer(b)} disabled={!!desfazendo || ocupado}
                                        style={{ minHeight: 0, padding: '4px 10px', fontSize: 12, color: 'var(--danger-text)' }}>
                                        {desfazendo === b.id ? 'Desfazendo…' : 'Desfazer'}
                                    </button>
                                )}
                            </div>
                            {b.desfeita_em && (
                                <p style={{ fontSize: 11, color: 'var(--danger-text)' }}>
                                    Desfeita por {b.desfeita_por || '—'} · {new Date(b.desfeita_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                                </p>
                            )}
                            <p style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{b.descricao}</p>
                            <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                {b.operador || '—'} · {new Date(b.criado_em).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                            </p>
                        </div>
                    ))}
                </>
            )}
        </div>
    );
}
