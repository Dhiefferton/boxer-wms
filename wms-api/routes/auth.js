// ============================================================
// Rotas de autenticacao
// Login por e-mail/senha e consulta da sessao atual. Nao ha
// cadastro publico aqui - colaboradores sao criados por um admin
// na tela de gestao (ver routes/colaboradores.js).
// ============================================================
const express = require('express');
const pool = require('../db');
const { conferirSenha, gerarHashSenha, gerarToken, exigirLogin } = require('../auth');
const { infoAcessoParaFront } = require('../lib/permissoes');

const router = express.Router();

// 09/12/2026 (pedido do Dhiefferton): o login do WMS é SEMPRE pelo Boxer Operações (/auth/sso).
// O login por e-mail/senha e a busca de nomes da tela de login antiga ficam desligados.
// Para religar em emergência: variável WMS_LOGIN_SENHA_LIGADO=1 na Vercel da API.
const loginSenhaLigado = () => process.env.WMS_LOGIN_SENHA_LIGADO === '1';
const MSG_SO_OPERACOES = 'O WMS agora abre só pelo Boxer Operações (https://boxer-operacoes.vercel.app/wms).';

// POST /auth/login
// Body: { email, senha }
router.post('/login', async (req, res) => {
    if (!loginSenhaLigado()) return res.status(410).json({ erro: MSG_SO_OPERACOES });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const senha = String(req.body?.senha || '');

    if (!email || !senha) {
        return res.status(400).json({ erro: 'Informe e-mail e senha' });
    }

    try {
        const { rows } = await pool.query(
            `SELECT id, nome, email, senha_hash, cargo, ativo, senha_temporaria FROM colaboradores WHERE email = $1`,
            [email]
        );
        const colaborador = rows[0];

        // Mesma mensagem genérica pra e-mail não encontrado, senha
        // errada e usuário inativo - não dá pra quem tenta logar
        // adivinhar qual dessas é o caso.
        if (!colaborador || !colaborador.ativo) {
            return res.status(401).json({ erro: 'E-mail ou senha inválidos' });
        }

        const senhaConfere = await conferirSenha(senha, colaborador.senha_hash);
        if (!senhaConfere) {
            return res.status(401).json({ erro: 'E-mail ou senha inválidos' });
        }

        const token = gerarToken(colaborador);
        const acesso = await infoAcessoParaFront(pool, colaborador);
        res.json({
            token,
            colaborador: {
                id: colaborador.id,
                nome: colaborador.nome,
                email: colaborador.email,
                cargo: colaborador.cargo,
                ...acesso,
                // true quando a senha foi definida por um admin
                // (cadastro novo ou reset) e ainda não foi trocada -
                // o front-end obriga a troca antes de liberar o resto.
                precisaTrocarSenha: colaborador.senha_temporaria,
            },
        });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao processar login' });
    }
});

// POST /auth/sso
// Login único com o Boxer Operações: o painel/coletor manda o código de uso único que veio no endereço;
// aqui trocamos o código (servidor com servidor) pelo e-mail de quem entrou lá e abrimos a sessão do
// colaborador com o MESMO e-mail (cargo e permissões continuam os daqui). Não cria colaborador.
const OPERACOES_API = String(process.env.OPERACOES_API_URL || 'https://boxer-requisicoes-2kyh.vercel.app').replace(/\/+$/, '');
router.post('/sso', async (req, res) => {
    const codigo = String(req.body?.codigo || '');
    if (!/^[0-9a-f]{64}$/.test(codigo)) return res.status(400).json({ erro: 'Código inválido' });
    try {
        const r = await fetch(`${OPERACOES_API}/api/sso/trocar`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ codigo, destino: 'wms' }),
        });
        if (!r.ok) return res.status(401).json({ erro: 'Login único expirou. Abra o WMS de novo pelo Boxer Operações.' });
        const { email } = await r.json();
        const { rows } = await pool.query(
            `SELECT id, nome, email, cargo, ativo, senha_temporaria FROM colaboradores WHERE email = $1`,
            [String(email || '').trim().toLowerCase()]
        );
        const colaborador = rows[0];
        if (!colaborador || !colaborador.ativo) {
            return res.status(403).json({ erro: `Não há colaborador ativo com o e-mail ${email} no WMS.` });
        }
        const token = gerarToken(colaborador);
        const acesso = await infoAcessoParaFront(pool, colaborador);
        res.json({
            token,
            colaborador: {
                id: colaborador.id, nome: colaborador.nome, email: colaborador.email, cargo: colaborador.cargo,
                ...acesso,
                precisaTrocarSenha: false,
            },
        });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha no login único' });
    }
});

// GET /auth/colaboradores-busca?q=texto
// Pesquisa por nome pra tela de login (autocomplete tipo "digite seu
// nome" - mesma ideia já usada no Boxer-Frotas). Rota PÚBLICA, sem
// exigirLogin, de propósito: precisa funcionar ANTES do usuário estar
// autenticado (é o que preenche o e-mail pra ele). Devolve só
// nome+email de colaboradores ativos batendo com o texto - não expõe
// cargo, id nem nada além disso, e exige pelo menos 2 caracteres pra
// evitar listar todo mundo de uma vez só digitando 1 letra.
router.get('/colaboradores-busca', async (req, res) => {
    if (!loginSenhaLigado()) return res.json([]);
    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
        return res.json([]);
    }
    try {
        const { rows } = await pool.query(
            `SELECT nome, email FROM colaboradores
             WHERE ativo = true AND nome ILIKE $1
             ORDER BY nome ASC
             LIMIT 8`,
            [`%${q}%`]
        );
        res.json(rows);
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao buscar colaboradores' });
    }
});

// GET /auth/me
// Confere o token e devolve os dados atuais do colaborador
// direto do banco (não só o que estava no token quando ele foi
// gerado) - assim, se um admin desativar ou trocar o cargo de
// alguém, isso é refletido na próxima checagem, mesmo com o token
// antigo ainda "válido" no sentido de assinatura/expiração.
router.get('/me', exigirLogin, async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT id, nome, email, cargo, ativo, senha_temporaria FROM colaboradores WHERE id = $1`,
            [req.usuario.id]
        );
        const colaborador = rows[0];
        if (!colaborador || !colaborador.ativo) {
            return res.status(401).json({ erro: 'Sessão inválida ou usuário desativado' });
        }
        const acesso = await infoAcessoParaFront(pool, colaborador);
        res.json({
            id: colaborador.id,
            nome: colaborador.nome,
            email: colaborador.email,
            cargo: colaborador.cargo,
            ...acesso,
            precisaTrocarSenha: colaborador.senha_temporaria,
        });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao consultar sessão' });
    }
});

// PATCH /auth/senha
// Body: { senhaAtual, novaSenha } - troca a propria senha (qualquer
// colaborador logado, de qualquer cargo). Exige a senha atual, seja
// ela definitiva ou temporaria - garante que quem esta trocando e
// mesmo quem sabe a senha em uso agora. Ao trocar, tira a marca de
// "senha temporaria" (se estava marcada), liberando o resto do
// sistema pra quem estava no primeiro acesso obrigatorio.
router.patch('/senha', exigirLogin, async (req, res) => {
    const senhaAtual = String(req.body?.senhaAtual || '');
    const novaSenha = String(req.body?.novaSenha || '');

    if (!senhaAtual || !novaSenha) {
        return res.status(400).json({ erro: 'Informe a senha atual e a nova senha' });
    }
    if (novaSenha.length < 6) {
        return res.status(400).json({ erro: 'A nova senha precisa ter pelo menos 6 caracteres' });
    }

    try {
        const { rows } = await pool.query(
            `SELECT id, senha_hash FROM colaboradores WHERE id = $1`,
            [req.usuario.id]
        );
        const colaborador = rows[0];
        if (!colaborador) {
            return res.status(401).json({ erro: 'Sessão inválida' });
        }

        const senhaConfere = await conferirSenha(senhaAtual, colaborador.senha_hash);
        if (!senhaConfere) {
            return res.status(401).json({ erro: 'Senha atual incorreta' });
        }

        const novoHash = await gerarHashSenha(novaSenha);
        await pool.query(
            `UPDATE colaboradores SET senha_hash = $2, senha_temporaria = false, atualizado_em = now() WHERE id = $1`,
            [colaborador.id, novoHash]
        );

        res.json({ status: 'senha_atualizada' });
    } catch (erro) {
        console.error(erro);
        res.status(500).json({ erro: 'Falha ao trocar a senha' });
    }
});

module.exports = router;
