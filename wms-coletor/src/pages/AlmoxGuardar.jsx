import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import BipagemInput from '../components/BipagemInput.jsx';

// ============================================================
// Guardar - Almoxarifado (etapa 4, 27/11/2026)
// 1) bipa a etiqueta do lote (precisa estar conferido)
// 2) o colaborador escolhe onde guarda: caixa bin (lote inteiro ou parte) e/ou
// 3) vertical - bipa a etiqueta da posição (R8-A-A1...). Sem sugestão automática
//    de posição desde 07/12/2026 (o colaborador diz onde guarda).
// Lote já guardado bipado aqui = mudar de posição.
// 07/12/2026: caixa bin direto; o componente GuardarLote também é usado no
// Recebimento por NF (passo 3, abre sozinho depois da conferência).
// ============================================================

// Resultado da troca de endereço no Zen (RECEBIMENTO -> PE.../PEC), quando o item terminou de ser guardado.
function textoZen(zen) {
    if (!zen || zen.desligado) return { ok: null, alerta: null };
    if (zen.erros && zen.erros.length) return { ok: null, alerta: `Zen: ${zen.erros.map((e) => e.erro).join(' · ')} (o sistema tenta de novo sozinho).` };
    return { ok: zen.feitos ? ' Endereço trocado no Zen.' : null, alerta: null };
}

// Guarda UM lote (caixa bin e/ou vertical). onFeito(texto, alerta) quando o lote termina.
export function GuardarLote({ codigo, onFeito, onVoltar, onTrocarLote, semVoltar, rotulo }) {
    const [atual, setAtual] = useState(null); // { lote, sugestoes, bin }
    const [erro, setErro] = useState(null);
    const [aviso, setAviso] = useState(null);
    const [gravando, setGravando] = useState(false);
    const [qtdBin, setQtdBin] = useState('');
    const [destino, setDestino] = useState(null); // 'bin' | 'vertical' - o colaborador escolhe (07/12/2026)

    useEffect(() => {
        let vivo = true;
        setAtual(null);
        setErro(null);
        setAviso(null);
        setQtdBin('');
        setDestino(null);
        api.get(`/almox-vertical/guardar/${encodeURIComponent(String(codigo).trim())}`)
            .then((r) => { if (vivo) setAtual(r); })
            .catch((e) => { if (vivo) setErro(e.message); });
        return () => { vivo = false; };
    }, [codigo]);

    async function biparPosicao(cod) {
        if (!atual || gravando) return;
        const endereco = cod.trim().toUpperCase();
        // Bipou outra etiqueta de lote no lugar da posição: troca de lote.
        if (/^L\d{6}$/.test(endereco)) {
            if (onTrocarLote) onTrocarLote(endereco);
            return;
        }
        setGravando(true);
        setErro(null);
        try {
            const r = await api.post('/almox-vertical/guardar', { lote: atual.lote.codigo, endereco });
            const z = textoZen(r.zen);
            onFeito(
                (r.movidoDe ? `${r.lote} mudado de ${r.movidoDe} para ${r.endereco}.` : `${r.lote} guardado em ${r.endereco}.`) + (z.ok || ''),
                z.alerta || null
            );
        } catch (e) {
            setErro(e.message);
        } finally {
            setGravando(false);
        }
    }

    async function guardarNaBin(inteiro) {
        if (!atual || gravando) return;
        const q = inteiro ? atual.lote.quantidade : Number(String(qtdBin).replace(',', '.'));
        if (!q || q <= 0) { setErro('Informe a quantidade para a caixa bin'); return; }
        if (q > atual.lote.quantidade) { setErro(`O lote só tem ${atual.lote.quantidade}`); return; }
        setGravando(true);
        setErro(null);
        try {
            const r = await api.post('/almox-vertical/guardar-bin', { lote: atual.lote.codigo, quantidade: q });
            if (r.esgotado) {
                const z = textoZen(r.zen);
                onFeito(`${r.lote}: ${q} na caixa bin ${r.etiqueta} (saldo da caixa: ${r.saldoBin}). Lote todo guardado.${z.ok || ''}`, z.alerta);
            } else {
                setAviso({
                    texto: `${q} na caixa bin ${r.etiqueta} (saldo da caixa: ${r.saldoBin}).`,
                    alerta: r.endereco ? `Sobraram ${r.saldoLote} no lote, que continua em ${r.endereco}.` : `Sobraram ${r.saldoLote} no lote: guarde no vertical bipando a posição.`,
                });
                setAtual({ ...atual, lote: { ...atual.lote, quantidade: r.saldoLote }, sugestoes: r.endereco ? atual.sugestoes : r.sugestoes || atual.sugestoes, bin: { ...(atual.bin || {}), etiqueta: r.etiqueta, saldo: r.saldoBin } });
                setQtdBin('');
                setDestino(null);
            }
        } catch (e) {
            setErro(e.message);
        } finally {
            setGravando(false);
        }
    }

    if (!atual) {
        return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {!semVoltar && <button onClick={onVoltar} style={{ alignSelf: 'flex-start' }}>←</button>}
                {erro ? <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p> : <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando o lote…</p>}
            </div>
        );
    }

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {!semVoltar && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <button onClick={onVoltar}>←</button>
                    <span style={{ fontWeight: 600 }}>Guardar</span>
                    <span />
                </div>
            )}

            {aviso && (
                <div className="card" style={{ background: 'var(--warning-bg)' }}>
                    <p style={{ fontSize: 14, fontWeight: 600, color: 'var(--warning-text)' }}>{aviso.texto}</p>
                    {aviso.alerta && <p style={{ fontSize: 12, color: 'var(--warning-text)' }}>{aviso.alerta}</p>}
                </div>
            )}

            <div className="card">
                <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>{rotulo || 'Lote'}</p>
                <p style={{ fontSize: 16, fontWeight: 700 }}>{atual.lote.codigo}</p>
                <p style={{ fontSize: 13, fontWeight: 600 }}>{atual.lote.sku}</p>
                <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{atual.lote.descricao}</p>
                <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    Qtd {atual.lote.quantidade}
                    {atual.lote.endereco ? ` · hoje em ${atual.lote.endereco} (vai mudar de posição)` : ''}
                </p>
            </div>

            {atual.jaNoVertical && atual.jaNoVertical.length > 0 && (
                <div className="card" style={{ background: 'var(--warning-bg)' }}>
                    <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--warning-text)' }}>Esse item já está no vertical:</p>
                    {atual.jaNoVertical.map((p) => (
                        <p key={p.codigo} style={{ fontSize: 13, color: 'var(--warning-text)' }}>
                            <b>{p.codigo}</b> · {p.caixas} caixa(s) · {p.quantidade} peça(s)
                        </p>
                    ))}
                </div>
            )}

            <p style={{ fontSize: 15, fontWeight: 700, textAlign: 'center' }}>Onde vai guardar{atual.lote.endereco ? '' : ' o que tem no lote'}?</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <button className={destino === 'bin' ? 'primary' : ''} disabled={gravando} onClick={() => { setDestino('bin'); setErro(null); }}>
                    Caixa bin
                </button>
                <button className={destino === 'vertical' ? 'primary' : ''} disabled={gravando} onClick={() => { setDestino('vertical'); setErro(null); }}>
                    Vertical
                </button>
            </div>

            {destino === 'bin' && (
                <div className="card">
                    <p style={{ fontSize: 13, fontWeight: 700 }}>Guardar na caixa bin</p>
                    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        {atual.bin?.etiqueta || `M${atual.lote.sku}`}
                        {atual.bin?.endereco ? ` · ${atual.bin.endereco}` : ''} · saldo {atual.bin?.saldo ?? 0}
                    </p>
                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                        <input
                            type="number"
                            inputMode="decimal"
                            min="0"
                            placeholder="Qtd"
                            value={qtdBin}
                            onChange={(e) => setQtdBin(e.target.value)}
                            style={{ flex: 1, minWidth: 0, fontSize: 16 }}
                        />
                        <button disabled={gravando} onClick={() => guardarNaBin(false)} style={{ whiteSpace: 'nowrap' }}>
                            Guardar parte
                        </button>
                    </div>
                    <button className="primary" disabled={gravando} onClick={() => guardarNaBin(true)} style={{ width: '100%', marginTop: 8 }}>
                        Lote inteiro na caixa bin ({atual.lote.quantidade})
                    </button>
                </div>
            )}

            {destino === 'vertical' && (
                <>

                    <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        {atual.lote.endereco ? `Hoje em ${atual.lote.endereco}. ` : ''}Bipe a etiqueta da posição onde está guardando (R8 ou R9).
                    </p>
                    <BipagemInput label="Bipe a etiqueta da posição" onBipar={biparPosicao} disabled={gravando} />
                </>
            )}

            {gravando && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Gravando…</p>}
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
        </div>
    );
}

export default function AlmoxGuardar() {
    const navigate = useNavigate();
    const [pendentes, setPendentes] = useState(null);
    const [codigo, setCodigo] = useState(null);
    const [erro, setErro] = useState(null);
    const [aviso, setAviso] = useState(null);

    async function carregar() {
        try {
            const r = await api.get('/almox-vertical/guardar/pendentes');
            setPendentes(r.itens || []);
        } catch (e) {
            setErro(e.message);
        }
    }
    useEffect(() => {
        carregar();
    }, []);

    if (codigo) {
        return (
            <div className="tela">
                <GuardarLote
                    codigo={codigo}
                    onVoltar={() => setCodigo(null)}
                    onTrocarLote={(c) => setCodigo(c)}
                    onFeito={(texto, alerta) => {
                        setAviso({ texto, alerta });
                        setCodigo(null);
                        carregar();
                    }}
                />
            </div>
        );
    }

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={() => navigate('/')}>←</button>
                <span style={{ fontWeight: 600 }}>Guardar no vertical</span>
                <span />
            </div>

            {aviso && (
                <div className="card" style={{ background: aviso.alerta ? 'var(--warning-bg)' : 'var(--success-bg)' }}>
                    <p style={{ fontSize: 14, fontWeight: 600, color: aviso.alerta ? 'var(--warning-text)' : 'var(--success-text)' }}>{aviso.texto}</p>
                    {aviso.alerta && <p style={{ fontSize: 12, color: 'var(--warning-text)' }}>{aviso.alerta}</p>}
                </div>
            )}

            <BipagemInput label="1. Bipe a etiqueta do lote (L000…)" onBipar={(c) => { setErro(null); setAviso(null); setCodigo(c.trim()); }} />
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}

            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8 }}>Conferidos aguardando guardar</p>
            {pendentes === null && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Carregando…</p>}
            {pendentes && pendentes.length === 0 && <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nada aguardando.</p>}
            {pendentes &&
                pendentes.map((p) => (
                    <div key={p.sku} className="card">
                        <p style={{ fontWeight: 600 }}>{p.sku}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{p.descricao}</p>
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {p.caixas} caixa(s) · {p.total} peça(s)
                        </p>
                        <p style={{ fontSize: 11, color: 'var(--text-muted)' }}>{p.lotes.join(', ')}</p>
                    </div>
                ))}
        </div>
    );
}
