// ============================================================
// routes/sankhya.js — integração com o Sankhya (21/12/2026). Só admin e só na HOMOLOGAÇÃO.
// ============================================================
const express = require('express');
const { emHomologacao } = require('../tenant');
const { importarPedidosSankhya } = require('../lib/sankhya-pedidos');

const router = express.Router();

router.use((req, res, next) => {
    if (!emHomologacao()) return res.status(409).json({ erro: 'Disponível só na homologação (Sankhya).' });
    next();
});

// POST /sankhya/importar-pedidos — pedidos de venda confirmados e com Perfil de separação viram ordens no WMS
router.post('/importar-pedidos', async (req, res) => {
    try {
        res.json(await importarPedidosSankhya());
    } catch (e) {
        console.error('[sankhya] importar pedidos:', e.message);
        res.status(e.status || 500).json({ erro: e.message });
    }
});

module.exports = router;
