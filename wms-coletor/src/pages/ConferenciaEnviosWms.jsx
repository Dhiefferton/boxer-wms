import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import BipagemInput from '../components/BipagemInput.jsx';
import { comprimirArquivo, gerarPdfComprovante } from '../lib/comprovanteEnvio.js';

// ============================================================
// Conferência de embarque por ENVIO DO WMS (01/12/2026, pedido do Dhiefferton: "agora precisa vir
// os envios e as etiquetas de volume do WMS, a mesma lógica, mas de lugar diferente").
// Lista os envios abertos (montados no Dashboard > Envios). Dentro do envio, bipa o QR da etiqueta
// de volume 10x5 do WMS ("<envio>-<NF>-<volume>"). Com tudo conferido (ou saída parcial confirmada),
// registra a saída: motorista, placa, coleta e foto da carga -> gera o PDF do comprovante.
// A conferência antiga (envios do Zen / por ordem) continua em /conferencia-erp-antiga.
// ============================================================

const numeroEnvio = (id) => String(id).padStart(6, '0');
const MAX_FOTOS = 3;
const totalDe = (p) => Math.max(1, Number(p.volumes) || 1);

export default function ConferenciaEnviosWms() {
    const navigate = useNavigate();
    const [fila, setFila] = useState(null);
    const [envioId, setEnvioId] = useState(null);
    const [erro, setErro] = useState(null);

    function carregarFila() {
        setErro(null);
        api.get('/envios/coletor/fila').then(setFila).catch((e) => { setErro(e.message); setFila([]); });
    }
    useEffect(carregarFila, []);

    if (envioId) return <EnvioConferencia id={envioId} voltar={() => { setEnvioId(null); carregarFila(); }} />;

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={() => navigate('/')}>←</button>
                <span className="badge accent">Conferência de embarque</span>
            </div>
            <button className="primary" onClick={carregarFila}>Atualizar envios</button>
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
            {fila === null ? <p>Carregando envios...</p> : fila.length === 0 ? (
                <div className="card"><p style={{ fontSize: 13, color: 'var(--text-muted)' }}>Nenhum envio aberto. Os envios são montados no Dashboard, em Envios.</p></div>
            ) : fila.map((e) => {
                const pronto = e.conferidos >= e.total_volumes;
                return (
                    <button key={e.id} className="card" onClick={() => setEnvioId(e.id)} style={{ textAlign: 'left', display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                            <span style={{ fontSize: 18, fontWeight: 700 }}>Envio {numeroEnvio(e.id)}</span>
                            <span className={`badge ${pronto ? 'success' : 'warning'}`}>{pronto ? 'Pronto para sair' : `${e.total_volumes - e.conferidos} p/ conferir`}</span>
                        </div>
                        <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{e.transportadora_nome}</span>
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{e.total_notas} nota(s) · {e.conferidos} de {e.total_volumes} volume(s) conferido(s)</span>
                        <div style={{ height: 6, borderRadius: 3, background: 'var(--border)', overflow: 'hidden', width: '100%' }}>
                            <div style={{ height: '100%', width: `${Math.min(100, (e.conferidos / Math.max(1, e.total_volumes)) * 100)}%`, background: pronto ? 'var(--success-text)' : 'var(--accent-text)' }} />
                        </div>
                    </button>
                );
            })}
            <button onClick={() => navigate('/conferencia-erp-antiga')} style={{ fontSize: 12 }}>Conferência antiga (envios do Zen / por ordem)</button>
        </div>
    );
}

function EnvioConferencia({ id, voltar }) {
    const [envio, setEnvio] = useState(null);
    const [erro, setErro] = useState(null);
    const [leitura, setLeitura] = useState(null); // { ok, texto }
    const [saindo, setSaindo] = useState(false);

    function carregar() { api.get(`/envios/${id}`).then(setEnvio).catch((e) => setErro(e.message)); }
    useEffect(carregar, [id]); // eslint-disable-line react-hooks/exhaustive-deps

    async function bipar(codigo) {
        setErro(null);
        try {
            const r = await api.post(`/envios/${id}/conferir`, { codigo });
            setEnvio(r.envio);
            const rot = r.codigo ? `${r.codigo} (NF ${r.nf} · ${r.volume}/${r.total})` : `NF ${r.nf} · volume ${r.volume}/${r.total}`;
            setLeitura({ ok: !r.jaConferido, texto: r.jaConferido ? `${rot} já tinha sido conferido.` : `${rot} conferido ✓` });
        } catch (e) {
            setLeitura({ ok: false, texto: e.message });
        }
    }

    if (!envio) return <div className="tela">{erro ? <p style={{ color: 'var(--danger-text)' }}>{erro}</p> : <p>Carregando envio...</p>}</div>;
    if (saindo) return <SaidaEnvio envio={envio} voltar={() => setSaindo(false)} concluido={voltar} />;

    const total = envio.pedidos.reduce((t, p) => t + totalDe(p), 0);
    const conferidos = envio.pedidos.reduce((t, p) => t + (p.volumes_conferidos || []).length, 0);
    const completo = conferidos >= total;

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={voltar}>←</button>
                <span className="badge accent">Envio {numeroEnvio(envio.id)}</span>
            </div>
            <div className="card">
                <p style={{ fontSize: 16, fontWeight: 600 }}>{envio.transportadora_nome}</p>
                <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>{envio.pedidos.length} nota(s) · {conferidos} de {total} volume(s) conferido(s)</p>
            </div>
            {envio.status === 'aberto' ? (
                <BipagemInput label="Bipar QR code da etiqueta de volume" onBipar={bipar} />
            ) : (
                <p className="badge success">Envio já saiu</p>
            )}
            {leitura && (
                <p style={{ fontSize: 14, fontWeight: 600, padding: '8px 10px', borderRadius: 8, margin: 0,
                    background: leitura.ok ? 'var(--success-bg)' : 'var(--warning-bg)', color: leitura.ok ? 'var(--success-text)' : 'var(--warning-text)' }}>
                    {leitura.texto}
                </p>
            )}
            {envio.pedidos.map((p) => <NotaConferencia key={p.linha_id} envioId={envio.id} nota={p} aberto={envio.status === 'aberto'} aoMudar={carregar} />)}
            {envio.status === 'aberto' && (
                <button className={completo ? 'primary' : ''}
                    onClick={() => (completo || window.confirm(`Faltam ${total - conferidos} volume(s) para conferir. Registrar a saída mesmo assim (saída parcial)?`)) && setSaindo(true)}>
                    {completo ? 'Registrar saída do envio' : 'Registrar saída parcial'}
                </button>
            )}
        </div>
    );
}

function SaidaEnvio({ envio, voltar, concluido }) {
    const [motorista, setMotorista] = useState('');
    const [placa, setPlaca] = useState('');
    const [coleta, setColeta] = useState('');
    const [fotos, setFotos] = useState([]);
    const [etapa, setEtapa] = useState(null);
    const [erro, setErro] = useState(null);
    const [resultado, setResultado] = useState(null); // { pdfUrl, pdfBlob, nome }
    const inputRef = useRef(null);

    useEffect(() => () => resultado?.pdfUrl && URL.revokeObjectURL(resultado.pdfUrl), [resultado]);

    async function addFoto(e) {
        const arq = e.target.files?.[0];
        e.target.value = '';
        if (!arq) return;
        try { const img = await comprimirArquivo(arq, 1000, 0.6); setFotos((a) => [...a, img].slice(0, MAX_FOTOS)); }
        catch { setErro('Erro ao processar a foto.'); }
    }

    async function confirmar() {
        setErro(null);
        if (!motorista.trim() || !placa.trim()) { setErro('Informe o motorista e a placa.'); return; }
        try {
            setEtapa('Registrando a saída...');
            const e = await api.post(`/envios/${envio.id}/saida`, { motorista: motorista.trim(), placa: placa.trim(), coleta: coleta.trim() });
            for (let i = 0; i < fotos.length; i++) {
                setEtapa(`Enviando foto ${i + 1} de ${fotos.length}...`);
                await api.post(`/envios/${envio.id}/anexo`, { tipo: 'carga', imagemBase64: fotos[i] }).catch(() => {});
            }
            setEtapa('Gerando o PDF...');
            const total = e.pedidos.reduce((t, p) => t + totalDe(p), 0);
            const conf = e.pedidos.reduce((t, p) => t + (p.volumes_conferidos || []).length, 0);
            let pdfBlob = null;
            try {
                pdfBlob = await gerarPdfComprovante({
                    shipmentId: numeroEnvio(e.id), assinaturaId: `ENV${numeroEnvio(e.id)}`,
                    motoristaNome: e.motorista_nome, placa: e.placa, coleta: e.coleta, transportadora: e.transportadora_nome,
                    dataSaida: e.data_saida, colaborador: e.saida_por, parcial: conf < total,
                    totalNotas: e.pedidos.length, totalVolumes: total,
                    notas: e.pedidos.map((p) => ({ numeroErp: `NF ${p.nf_numero || '—'}`, cliente: p.cliente_nome, volumes: `${(p.volumes_conferidos || []).length}/${totalDe(p)}` })),
                    pendentes: e.pedidos.filter((p) => (p.volumes_conferidos || []).length < totalDe(p))
                        .map((p) => ({ numeroNf: p.nf_numero, numeroErp: p.numero_erp, cliente: p.cliente_nome })),
                }, fotos, []);
            } catch { /* PDF é extra: a saída já está registrada */ }
            setResultado({ pdfBlob, pdfUrl: pdfBlob ? URL.createObjectURL(pdfBlob) : null, nome: `envio-${numeroEnvio(e.id)}-${e.placa || ''}.pdf` });
        } catch (e) {
            setErro(e.message);
        } finally {
            setEtapa(null);
        }
    }

    if (resultado) {
        const compartilhar = async () => {
            try { await navigator.share({ files: [new File([resultado.pdfBlob], resultado.nome, { type: 'application/pdf' })], title: `Saída do envio ${numeroEnvio(envio.id)}` }); } catch { /* cancelou */ }
        };
        return (
            <div className="tela">
                <div className="card"><p style={{ fontSize: 16, fontWeight: 600, color: 'var(--success-text)' }}>Saída do envio {numeroEnvio(envio.id)} registrada ✓</p></div>
                {resultado.pdfUrl && <a className="primary" href={resultado.pdfUrl} download={resultado.nome} style={{ textAlign: 'center', padding: 12, borderRadius: 10 }}>Baixar PDF</a>}
                {resultado.pdfBlob && navigator.canShare && <button onClick={compartilhar}>Compartilhar PDF</button>}
                <button className="primary" onClick={concluido}>Concluir</button>
            </div>
        );
    }

    return (
        <div className="tela">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button onClick={voltar} disabled={!!etapa}>←</button>
                <span className="badge accent">Saída do envio {numeroEnvio(envio.id)}</span>
            </div>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Motorista
                <input value={motorista} onChange={(e) => setMotorista(e.target.value)} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Placa
                <input value={placa} onChange={(e) => setPlaca(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8))} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Coleta (opcional)
                <input value={coleta} onChange={(e) => setColeta(e.target.value)} />
            </label>
            <input ref={inputRef} type="file" accept="image/*" capture="environment" onChange={addFoto} style={{ display: 'none' }} />
            {fotos.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {fotos.map((f, i) => (
                        <div key={i} className="card" style={{ padding: 4, width: 90, position: 'relative' }}>
                            <img src={f} alt={`Foto ${i + 1}`} style={{ width: '100%', borderRadius: 6, display: 'block' }} />
                            <button onClick={() => setFotos((a) => a.filter((_, j) => j !== i))} style={{ position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: '50%', border: 'none', background: 'var(--danger-text)', color: '#fff', padding: 0, minHeight: 0 }}>×</button>
                        </div>
                    ))}
                </div>
            )}
            {fotos.length < MAX_FOTOS && <button onClick={() => inputRef.current?.click()} disabled={!!etapa}>📷 {fotos.length ? 'Mais uma foto da carga' : 'Foto da carga (opcional)'}</button>}
            {erro && <p style={{ fontSize: 13, color: 'var(--danger-text)' }}>{erro}</p>}
            <button className="primary" onClick={confirmar} disabled={!!etapa}>{etapa || 'Confirmar saída'}</button>
        </div>
    );
}

// Cada nota do envio: volumes (código único) com o que já foi conferido e fotos da conferência,
// como na conferência antiga (02/12/2026).
function NotaConferencia({ envioId, nota: p, aberto, aoMudar }) {
    const [aberta, setAberta] = useState(false);
    const [enviando, setEnviando] = useState(false);
    const [erro, setErro] = useState(null);
    const [fotoAmpliada, setFotoAmpliada] = useState(null);
    const inputRef = useRef(null);
    const vols = Array.isArray(p.volumes_lista) ? p.volumes_lista : [];
    const t = vols.length || totalDe(p);
    const c = vols.length ? vols.filter((v) => v.conferido).length : (p.volumes_conferidos || []).length;
    const fotos = Array.isArray(p.fotos) ? p.fotos : [];

    async function tirarFoto(e) {
        const arq = e.target.files?.[0];
        e.target.value = '';
        if (!arq) return;
        setEnviando(true);
        setErro(null);
        try {
            const img = await comprimirArquivo(arq, 1000, 0.6);
            await api.post(`/envios/${envioId}/pedidos/${p.linha_id}/foto`, { imagemBase64: img });
            aoMudar();
        } catch (er) {
            setErro(`Não consegui salvar a foto: ${er.message}`);
        } finally {
            setEnviando(false);
        }
    }
    async function verFoto(id) {
        try { const r = await api.get(`/envios/anexos/${id}`); setFotoAmpliada(r.imagemBase64); } catch (er) { setErro(er.message); }
    }

    return (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button onClick={() => setAberta((a) => !a)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, border: 'none', background: 'none', padding: 0, textAlign: 'left', minHeight: 0 }}>
                <div style={{ minWidth: 0 }}>
                    <p style={{ fontSize: 15, fontWeight: 700 }}>NF {p.nf_numero || '—'}{p.numero_erp ? <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}> · ordem {p.numero_erp}</span> : null}</p>
                    <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{p.cliente_nome}{fotos.length ? ` · ${fotos.length} foto(s)` : ''}</p>
                </div>
                <span className={`badge ${c >= t ? 'success' : c > 0 ? 'warning' : 'neutro'}`}>{c}/{t}{c >= t ? ' ✓' : ''} {aberta ? '▴' : '▾'}</span>
            </button>
            {aberta && (
                <>
                    {vols.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {vols.map((v) => (
                                <span key={v.codigo} className={`badge ${v.conferido ? 'success' : 'neutro'}`} style={{ fontFamily: 'monospace' }}>
                                    {v.codigo} · {v.numero}/{v.total}{v.conferido ? ' ✓' : ''}
                                </span>
                            ))}
                        </div>
                    ) : (
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t} volume(s) (etiqueta antiga, sem código de volume)</p>
                    )}
                    <input ref={inputRef} type="file" accept="image/*" capture="environment" onChange={tirarFoto} style={{ display: 'none' }} />
                    {fotos.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {fotos.map((id, i) => <button key={id} onClick={() => verFoto(id)} style={{ fontSize: 12, padding: '4px 8px', minHeight: 0 }}>📷 Foto {i + 1}</button>)}
                        </div>
                    )}
                    {aberto && <button onClick={() => inputRef.current?.click()} disabled={enviando}>{enviando ? 'Salvando foto...' : fotos.length ? '📷 Tirar mais uma foto' : '📷 Tirar foto da conferência'}</button>}
                    {erro && <p style={{ fontSize: 12, color: 'var(--danger-text)' }}>{erro}</p>}
                </>
            )}
            {fotoAmpliada && (
                <div onClick={() => setFotoAmpliada(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.85)', zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
                    <img src={fotoAmpliada} alt="Foto da conferência" style={{ maxWidth: '100%', maxHeight: '100%' }} />
                </div>
            )}
        </div>
    );
}
