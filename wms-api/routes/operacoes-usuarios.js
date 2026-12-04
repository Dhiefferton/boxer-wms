// ============================================================
// /operacoes/usuario — acesso ao WMS escolhido no Boxer Operações (Admin › Usuários)
// ============================================================
// 04/12/2026: o WMS abre dentro do Boxer Operações, igual ao Frotas: a pessoa entra só pelo login do
// Operações e o perfil dela no WMS é escolhido no Admin de lá. O colaborador do WMS é criado/atualizado
// aqui pelo e-mail (sem senha própria: recebe uma senha aleatória que ninguém usa).
// Chamado servidor com servidor pelo Boxer Operações, com o segredo FROTAS_API_SECRET
// (o mesmo de /planilhas e /frotas). Nunca colocar exigirLogin aqui.
//
// GET /operacoes/usuario?email=  → { colaborador | null, perfis: [...] }
// PUT /operacoes/usuario { email, nome, perfil }  (perfil 'nenhum' = desativa o colaborador)
// ============================================================
const crypto = require('crypto');
const express = require('express');
const pool = require('../db');
const { gerarHashSenha } = require('../auth');
const { CARGOS_SISTEMA, lerEstado, listarPerfis, auditar, limparCache } = require('../lib/permissoes');

const router = express.Router();
const CARGO_BASE_PERFIL_PERSONALIZADO = 'engenharia_produtos';

function autorizado(req) {
    const segredo = process.env.FROTAS_API_SECRET;
    return Boolean(segredo) && (req.headers.authorization || '') === `Bearer ${segredo}`;
}
const reqOperacoes = (req) => ({ ...req, usuario: { id: null, nome: `Boxer Operações (${String(req.body?.ator || 'Admin')})` } });

async function resolverPerfil(valor) {
    if (CARGOS_SISTEMA.includes(valor)) return { cargoColuna: valor, perfilPersonalizado: null, perfil: valor };
    const estado = await lerEstado(pool);
    if (!estado.preparado || typeof valor !== 'string') return null;
    const r = await pool.query(`SELECT chave FROM perfis_acesso WHERE chave = $1 AND sistema = false`, [valor]);
    if (r.rowCount === 0) return null;
    return { cargoColuna: CARGO_BASE_PERFIL_PERSONALIZADO, perfilPersonalizado: valor, perfil: valor };
}

async function lerColaborador(email) {
    const { rows } = await pool.query(`SELECT id, nome, email, cargo, ativo FROM colaboradores WHERE email = $1`, [email]);
    if (!rows[0]) return null;
    const c = rows[0];
    const estado = await lerEstado(pool);
    let perfil = c.cargo;
    if (estado.preparado) {
        const p = await pool.query(`SELECT perfil FROM colaborador_perfil WHERE colaborador_id = $1`, [c.id]);
        if (p.rows[0]) perfil = p.rows[0].perfil;
    }
    return { ...c, perfil };
}

router.get('/usuario', async (req, res) => {
    if (!autorizado(req)) return res.status(401).json({ erro: 'Não autorizado' });
    try {
        const email = String(req.query.email || '').trim().toLowerCase();
        if (!email) return res.status(400).json({ erro: 'Informe o e-mail' });
        res.json({ colaborador: await lerColaborador(email), perfis: await listarPerfis(pool) });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar o colaborador do WMS' });
    }
});

router.put('/usuario', async (req, res) => {
    if (!autorizado(req)) return res.status(401).json({ erro: 'Não autorizado' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const nome = String(req.body?.nome || '').trim() || email;
    const pedido = String(req.body?.perfil || '').trim();
    if (!email || !pedido) return res.status(400).json({ erro: 'Informe e-mail e perfil' });

    const client = await pool.connect();
    try {
        const atual = await lerColaborador(email);

        if (pedido === 'nenhum') {
            if (!atual || !atual.ativo) return res.json({ colaborador: atual });
            if (atual.cargo === 'admin') {
                const outros = await pool.query(`SELECT COUNT(*)::int AS n FROM colaboradores WHERE cargo = 'admin' AND ativo = true AND id <> $1`, [atual.id]);
                if (outros.rows[0].n === 0) return res.status(409).json({ erro: 'É o último administrador ativo do WMS - não dá para tirar o acesso.' });
            }
            await pool.query(`UPDATE colaboradores SET ativo = false, atualizado_em = NOW() WHERE id = $1`, [atual.id]);
            limparCache();
            await auditar(pool, reqOperacoes(req), 'colaborador_desativado', { tela: 'operacoes', alvo: `${atual.nome} (#${atual.id})`, antes: { ativo: true }, depois: { ativo: false } });
            return res.json({ colaborador: await lerColaborador(email) });
        }

        const destino = await resolverPerfil(pedido);
        if (!destino) return res.status(400).json({ erro: 'Perfil do WMS inválido.' });

        if (atual && atual.cargo === 'admin' && destino.cargoColuna !== 'admin') {
            const outros = await pool.query(`SELECT COUNT(*)::int AS n FROM colaboradores WHERE cargo = 'admin' AND ativo = true AND id <> $1`, [atual.id]);
            if (outros.rows[0].n === 0) return res.status(409).json({ erro: 'É o último administrador ativo do WMS - não dá para trocar o perfil.' });
        }

        await client.query('BEGIN');
        let id;
        if (atual) {
            id = atual.id;
            await client.query(`UPDATE colaboradores SET cargo = $2, ativo = true, atualizado_em = NOW() WHERE id = $1`, [id, destino.cargoColuna]);
        } else {
            const senhaHash = await gerarHashSenha(crypto.randomBytes(24).toString('hex'));
            const { rows } = await client.query(
                `INSERT INTO colaboradores (nome, email, senha_hash, cargo, senha_temporaria) VALUES ($1, $2, $3, $4, false) RETURNING id`,
                [nome, email, senhaHash, destino.cargoColuna]
            );
            id = rows[0].id;
        }
        const estado = await lerEstado(pool);
        if (estado.preparado) {
            if (destino.perfilPersonalizado) {
                await client.query(
                    `INSERT INTO colaborador_perfil (colaborador_id, perfil) VALUES ($1, $2)
                     ON CONFLICT (colaborador_id) DO UPDATE SET perfil = EXCLUDED.perfil`,
                    [id, destino.perfilPersonalizado]
                );
            } else {
                await client.query(`DELETE FROM colaborador_perfil WHERE colaborador_id = $1`, [id]);
            }
        }
        await client.query('COMMIT');
        limparCache();
        await auditar(pool, reqOperacoes(req), atual ? 'colaborador_alterado' : 'colaborador_criado', {
            tela: 'operacoes', alvo: `${nome} (#${id})`, antes: atual ? { perfil: atual.perfil, ativo: atual.ativo } : undefined, depois: { email, perfil: destino.perfil },
        });
        res.json({ colaborador: await lerColaborador(email) });
    } catch (erro) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao gravar o colaborador do WMS' });
    } finally {
        client.release();
    }
});

module.exports = router;
