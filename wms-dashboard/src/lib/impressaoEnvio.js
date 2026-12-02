// ============================================================
// lib/impressaoEnvio.js - minuta do envio (A4 paisagem) e etiquetas
// de volume (térmica 10x5), modelo próprio do WMS (30/11/2026).
// Abre uma janela só com o documento e chama a impressão dela -
// não depende do CSS do dashboard.
// ============================================================
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import logoBoxer from '../assets/logo-boxer.svg';

export const REMETENTE = {
    nome: 'Tekweld Importação e Comércio de Máquinas Industriais Ltda',
    cnpj: '13.881.630/0001-64',
    ie: '482.137.383.117',
    endereco: 'Rua Alvino Cristo, 36, Parque Industrial Experts, Nova Odessa - SP',
    telefone: '(19) 3469-1876',
};

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const num = (v, casas = 3) => (v == null || v === '' ? '—' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas }));
const moeda = (v) => (v == null || v === '' ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const dataBr = (v) => (v ? new Date(v).toLocaleDateString('pt-BR') : '');
const dataHoraBr = (v) => (v ? new Date(v).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');
export const numeroEnvio = (id) => String(id).padStart(6, '0');

// 01/12/2026: QR code no lugar do código de barras (minuta e etiquetas), a pedido do Dhiefferton
function qrCode(texto) {
    return renderToStaticMarkup(createElement(QRCodeSVG, { value: String(texto), size: 256, level: 'M', marginSize: 0 }));
}

export function documentoHtml(titulo, css, corpo) {
    return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(titulo)}</title><style>${css}</style></head><body>${corpo}</body></html>`;
}

// window.__envioPreview (só para teste): devolve o HTML em vez de abrir a janela
function abrirEImprimir(titulo, css, corpo) {
    if (window.__envioPreview) { window.__envioPreview(documentoHtml(titulo, css, corpo)); return; }
    const janela = window.open('', '_blank', 'width=1100,height=800');
    if (!janela) {
        alert('O navegador bloqueou a janela de impressão. Libere pop-ups para o WMS e tente de novo.');
        return;
    }
    janela.document.open();
    janela.document.write(documentoHtml(titulo, css, corpo));
    janela.document.close();
    const imagens = Array.from(janela.document.images);
    Promise.all(imagens.map((img) => (img.complete ? null : new Promise((r) => { img.onload = r; img.onerror = r; }))))
        .then(() => setTimeout(() => { janela.focus(); janela.print(); }, 150));
}

const logoUrl = () => new URL(logoBoxer, window.location.href).href;

// Linhas de volume: uma etiqueta por volume de cada ordem
export function totaisEnvio(envio) {
    const ps = envio.pedidos || [];
    const soma = (campo) => ps.reduce((t, p) => t + (Number(p[campo]) || 0), 0);
    return { ordens: ps.length, volumes: soma('volumes'), pesoLiquido: soma('peso_liquido'), pesoBruto: soma('peso_bruto'), valor: soma('valor') };
}

// ------------------------------------------------------------
// Minuta (A4 paisagem)
// ------------------------------------------------------------
const CSS_MINUTA = `
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; font-size: 11px; }
.topo { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px solid #1d3fd6; padding-bottom: 6px; margin-bottom: 8px; }
.topo img { height: 34px; }
.titulo { text-align: center; flex: 1; }
.titulo h1 { margin: 0; font-size: 22px; letter-spacing: .5px; }
.titulo p { margin: 2px 0 0; color: #555; font-size: 11px; }
.cod { text-align: center; width: 120px; }
.cod svg { width: 70px; height: 70px; display: block; margin: 0 auto 2px; }
.cod div { font-weight: 700; font-size: 11px; letter-spacing: 1px; }
.blocos { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
.bloco { border: 1px solid #999; border-radius: 4px; padding: 5px 8px; }
.bloco h3 { margin: 0 0 3px; font-size: 10px; text-transform: uppercase; color: #1d3fd6; letter-spacing: .5px; }
.bloco .nome { font-weight: 700; font-size: 13px; }
.bloco .linha { color: #333; margin-top: 1px; }
.info { display: flex; gap: 18px; margin-bottom: 8px; font-size: 11px; }
.info b { font-size: 12px; }
table { width: 100%; border-collapse: collapse; }
th { background: #eef1fb; text-align: left; font-size: 10px; text-transform: uppercase; padding: 5px 4px; border-bottom: 2px solid #1d3fd6; }
td { padding: 4px; border-bottom: 1px solid #ddd; vertical-align: top; }
tr { page-break-inside: avoid; }
.n { text-align: right; white-space: nowrap; }
.c { text-align: center; }
.nf { font-weight: 700; font-size: 12px; white-space: nowrap; }
tfoot td { font-weight: 700; border-top: 2px solid #111; border-bottom: none; background: #f6f7fb; }
.aviso { color: #b45309; font-size: 9px; }
.controle { display: grid; grid-template-columns: 1.4fr 0.8fr 0.8fr 1fr; gap: 8px; margin-top: 14px; page-break-inside: avoid; }
.campo { border: 1px solid #999; border-radius: 4px; padding: 4px 8px; min-height: 40px; }
.campo span { display: block; font-size: 9px; text-transform: uppercase; color: #555; font-weight: 700; }
.campo b { display: block; font-size: 12px; margin-top: 3px; }
.assinaturas { display: grid; grid-template-columns: 1fr 1fr; gap: 40px; margin-top: 34px; page-break-inside: avoid; }
.assinaturas div { border-top: 1px solid #111; text-align: center; padding-top: 3px; font-size: 10px; }
.rodape { margin-top: 10px; font-size: 9px; color: #777; text-align: right; }
`;

export function imprimirMinuta(envio) {
    const t = totaisEnvio(envio);
    const numero = numeroEnvio(envio.id);
    const linhas = (envio.pedidos || []).map((p, i) => `
        <tr>
            <td class="c">${i + 1}</td>
            <td class="nf">${esc(p.nf_numero || '—')}${p.nota_erro ? `<div class="aviso">${esc(p.nota_erro)}</div>` : ''}</td>
            <td>${esc(p.numero_erp)}</td>
            <td>${esc(p.cliente_nome)}</td>
            <td>${esc(p.cidade || '—')}</td>
            <td class="c">${esc(p.uf || '')}</td>
            <td class="n">${p.volumes ?? '—'}</td>
            <td class="n">${num(p.peso_liquido)}</td>
            <td class="n">${num(p.peso_bruto)}</td>
            <td class="n">${moeda(p.valor)}</td>
            <td>${esc(p.redespacho || '')}</td>
        </tr>`).join('');
    const corpo = `
        <div class="topo">
            <img src="${logoUrl()}" alt="Boxer">
            <div class="titulo"><h1>MINUTA DE EMBARQUE Nº ${numero}</h1><p>Criada em ${dataHoraBr(envio.criado_em)}${envio.criado_por ? ` por ${esc(envio.criado_por)}` : ''}</p></div>
            <div class="cod">${qrCode(`ENV${numero}`)}<div>ENV${numero}</div></div>
        </div>
        <div class="blocos">
            <div class="bloco"><h3>Remetente</h3><div class="nome">${esc(REMETENTE.nome)}</div>
                <div class="linha">CNPJ ${REMETENTE.cnpj} · IE ${REMETENTE.ie}</div>
                <div class="linha">${esc(REMETENTE.endereco)} · ${REMETENTE.telefone}</div></div>
            <div class="bloco"><h3>Transportadora</h3><div class="nome">${esc(envio.transportadora_nome)}</div>
                ${envio.observacao ? `<div class="linha">${esc(envio.observacao)}</div>` : ''}</div>
        </div>
        <div class="info">
            <span>Notas: <b>${t.ordens}</b></span><span>Volumes: <b>${t.volumes}</b></span>
            <span>Peso bruto: <b>${num(t.pesoBruto)} kg</b></span><span>Valor total: <b>${moeda(t.valor)}</b></span>
            <span>Status: <b>${envio.status === 'saiu' ? 'Saiu' : envio.status === 'cancelado' ? 'Cancelado' : 'Aberto'}</b></span>
        </div>
        <table>
            <thead><tr><th class="c">#</th><th>Nota fiscal</th><th>Ordem</th><th>Cliente</th><th>Cidade</th><th class="c">UF</th>
                <th class="n">Volumes</th><th class="n">Peso líq. (kg)</th><th class="n">Peso bruto (kg)</th><th class="n">Valor</th><th>Redespacho</th></tr></thead>
            <tbody>${linhas}</tbody>
            <tfoot><tr><td colspan="6">${t.ordens} nota(s)</td><td class="n">${t.volumes}</td><td class="n">${num(t.pesoLiquido)}</td>
                <td class="n">${num(t.pesoBruto)}</td><td class="n">${moeda(t.valor)}</td><td></td></tr></tfoot>
        </table>
        <div class="controle">
            <div class="campo"><span>Motorista</span><b>${esc(envio.motorista_nome || '')}</b></div>
            <div class="campo"><span>Placa</span><b>${esc(envio.placa || '')}</b></div>
            <div class="campo"><span>Coleta</span><b>${esc(envio.coleta || '')}</b></div>
            <div class="campo"><span>Data da saída</span><b>${dataHoraBr(envio.data_saida)}</b></div>
        </div>
        <div class="assinaturas"><div>Assinatura do motorista (recebi os ${t.volumes} volumes acima)</div><div>Conferente Boxer</div></div>
        <div class="rodape">Boxer WMS · impresso em ${dataHoraBr(new Date())}</div>`;
    abrirEImprimir(`Minuta ${numero}`, CSS_MINUTA, corpo);
}

// ------------------------------------------------------------
// Etiquetas de volume (térmica 10x5, uma por volume)
// ------------------------------------------------------------
const CSS_ETIQUETA = `
@page { size: 10cm 5cm; margin: 0; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; }
.etq { width: 10cm; height: 5cm; padding: 2mm 3mm; overflow: hidden; display: flex; flex-direction: column; page-break-after: always; break-after: page; }
.etq:last-child { page-break-after: auto; break-after: auto; }
.l1 { display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #000; padding-bottom: 1mm; gap: 2mm; }
.l1 img { height: 6mm; }
.l1 .env { font-size: 13px; font-weight: 700; white-space: nowrap; }
.l1 .nf { font-size: 12px; white-space: nowrap; }
.l1 .nf b { font-size: 19px; }
.corpo { flex: 1; min-height: 0; display: flex; gap: 2.5mm; margin-top: 1.5mm; }
.esq { width: 2.9cm; flex-shrink: 0; display: flex; flex-direction: column; align-items: center; }
.qr { width: 2.8cm; height: 2.8cm; }
.qr svg { width: 100%; height: 100%; display: block; }
.cod { margin-top: 1mm; font-family: 'Courier New', monospace; font-weight: 700; font-size: 13px; letter-spacing: .3px; text-align: center; white-space: nowrap; }
.cod.longo { font-size: 9px; letter-spacing: 0; }
.rodape { margin-top: auto; display: flex; justify-content: space-between; align-items: flex-end; gap: 2mm; }
.vol { text-align: right; line-height: 1; }
.vol span { display: block; font-size: 8.5px; font-weight: 700; letter-spacing: .6px; }
.vol b { font-size: 30px; }
.dir { flex: 1; min-width: 0; display: flex; flex-direction: column; border-left: 1px solid #000; padding-left: 2.5mm; }
.rot { font-size: 8px; font-weight: 700; letter-spacing: .6px; color: #333; text-transform: uppercase; }
.cliente { font-size: 16px; font-weight: 700; line-height: 1.15; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; flex-shrink: 0; }
.cliente.longo { font-size: 13px; }
.dir > * { flex-shrink: 0; }
.dir { overflow: hidden; }
.apertada .cidade { font-size: 13px; }
.apertada .transp { font-size: 12px; }
.apertada .bloco { margin-top: .6mm; }
.apertada .rot { font-size: 7px; }
.apertada .vol b { font-size: 24px; }
.apertada .ordem { font-size: 10px; }
.cidade { font-size: 15px; font-weight: 700; margin-top: .4mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bloco { margin-top: 1.3mm; }
.transp { font-size: 14px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ordem { font-size: 11.5px; color: #222; padding-bottom: 1mm; }
`;

export function imprimirEtiquetas(envio, apenasPedidoId = null) {
    const numero = numeroEnvio(envio.id);
    const etiquetas = [];
    for (const p of envio.pedidos || []) {
        if (apenasPedidoId && p.linha_id !== apenasPedidoId && p.id !== apenasPedidoId) continue;
        // 02/12/2026: volumes com código único (V0000123) gerados na Separação / ao entrar no envio
        const lista = Array.isArray(p.volumes_lista) && p.volumes_lista.length
            ? p.volumes_lista
            : Array.from({ length: Math.max(1, Number(p.volumes) || 1) }, (_, i) => ({ numero: i + 1, total: Math.max(1, Number(p.volumes) || 1), codigo: null }));
        for (const vol of lista) {
            const v = vol.numero;
            const total = vol.total || lista.length;
            const codigo = vol.codigo || `${numero}-${p.nf_numero || `OS${p.numero_erp}`}-${v}`;
            etiquetas.push(`
                <div class="etq${String(p.cliente_nome || '').length > 26 && p.redespacho ? ' apertada' : ''}">
                    <div class="l1"><img src="${logoUrl()}" alt="Boxer"><span class="env">ENVIO ${numero}</span><span class="nf">NF <b>${esc(p.nf_numero || '—')}</b></span></div>
                    <div class="corpo">
                        <div class="esq">
                            <div class="qr">${qrCode(codigo)}</div>
                            <div class="cod${String(vol.codigo || codigo).length > 10 ? ' longo' : ''}">${esc(vol.codigo || codigo)}</div>
                        </div>
                        <div class="dir">
                            <div class="rot">Destinatário</div>
                            <div class="cliente${String(p.cliente_nome || '').length > 26 ? ' longo' : ''}">${esc(p.cliente_nome || '—')}</div>
                            <div class="cidade">${esc(p.cidade || '—')}${p.uf ? ` - ${esc(p.uf)}` : ''}</div>
                            <div class="bloco"><div class="rot">Transportadora</div><div class="transp">${esc(envio.transportadora_nome)}</div></div>
                            ${p.redespacho ? `<div class="bloco"><div class="rot">Redespacho</div><div class="transp">${esc(p.redespacho)}</div></div>` : ''}
                            <div class="rodape">
                                <div class="ordem">${p.numero_erp ? `Ordem ${esc(p.numero_erp)}` : ''}</div>
                                <div class="vol"><span>VOLUME</span><b>${v}/${total}</b></div>
                            </div>
                        </div>
                    </div>
                </div>`);
        }
    }
    if (!etiquetas.length) { alert('Nenhum volume para imprimir.'); return; }
    abrirEImprimir(`Etiquetas envio ${numero}`, CSS_ETIQUETA, etiquetas.join(''));
}
