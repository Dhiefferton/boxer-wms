// ============================================================
// Rotas de recebimento
// Sem vinculo com pedido de compra: o conferente cadastra o que
// esta chegando na hora, o sistema sugere a posicao livre mais
// adequada e o operador confirma o put-away bipando o endereco.
// ============================================================
const express = require('express');
const pool = require('../db');
const { registrarMovimento } = require('../ledger');
const { garantirEtiquetaMestre, movimentarEtiquetaMestre, usaEtiquetaMestre } = require('../lib/etiqueta-mestre');
const { exigirCargo } = require('../auth');
const { lastroEfetivo, calcularTotalPorPallet } = require('../lib/capacidadePallet');

const router = express.Router();

// Rotulo mostrado no lugar do endereco (etiqueta, tela de recebimento,
// mensagens) quando o pallet foi pro Estoque Pulmao em vez do vertical -
// ver ESTOQUE PULMAO logo abaixo. So exibicao: nenhum codigo faz parse
// desse texto de volta (todo consumo de enderecoSugerido, nos dois
// frontends, e so pra mostrar na tela/etiqueta).
const ESTOQUE_PULMAO_LABEL = 'Estoque Pulmão';

// Mesma ideia do rótulo acima, só que pro Pulmão Teste (30/09/2026) -
// mesma área física (area_atual='pulmao'), só muda o teste_status (ver
// comentário de paraPulmaoTeste em criarPalletRecebimento). Rótulo
// separado só pra deixar claro na tela/etiqueta que essa máquina
// específica ainda depende de aprovação de teste antes de poder subir
// pro vertical - nenhum código faz parse desse texto de volta, mesma
// regra do ESTOQUE_PULMAO_LABEL.
const PULMAO_TESTE_LABEL = 'Pulmão Teste';

// ------------------------------------------------------------
// Escolhe automaticamente o melhor endereco livre pra guardar um
// pallet novo (Fase C - endereco parametrizavel). Duas camadas de
// logica:
//
// 1. Seguranca: usa peso/dimensao do produto (quando cadastrados)
//    pra restringir a busca so aos andares onde ESSE pallet cabe
//    de verdade - mesma conta da Fase B (lastro x camadas). Andar
//    1 nunca entra nessa escolha automatica, mesmo sem checagem de
//    capacidade - esta reservado pra picking.
//
// 2. Consolidacao: dentre os andares seguros, prioriza um endereco
//    na MESMA RUA onde esse produto ja tem outro pallet guardado.
// 3. Vertical (03/12/2026, pedido do Dhiefferton): o produto sobe pelo
//    PREDIO, nao se espalha pelo andar. Dentro da rua, primeiro o predio
//    que ja tem o produto; depois rua -> predio -> andar mais baixo. Assim
//    enche os andares 2, 3, 4, 5 da mesma coluna antes de ir ao predio
//    do lado (antes: andar 2 de todos os predios, depois andar 3...).
//
// Se o produto ainda nao tem dimensao/peso completos cadastrados,
// cai no comportamento antigo (primeiro endereco livre, sem
// checagem de capacidade) - so exclui o andar 1 mesmo assim.
// ------------------------------------------------------------
async function escolherEnderecoAutomatico(client, {
    produtoId, comprimentoCm, larguraCm, alturaCm, pesoKg, lastroManualPallet, quantidade,
    permiteCamadaDeitada, alturaDeitadaCm, lastroDeitado, camadasManualPallet,
}) {
    const dimensaoCompleta = [comprimentoCm, larguraCm, alturaCm, pesoKg].every(
        (valor) => valor !== null && valor !== undefined && Number(valor) > 0
    );

    let andaresPermitidos = null;

    if (dimensaoCompleta) {
        const altura = Number(alturaCm);
        const peso = Number(pesoKg);

        const { lastro } = lastroEfetivo({ comprimentoCm, larguraCm, lastroManualPallet });

        if (lastro > 0) {
            const perfisResp = await client.query(`
                SELECT peso_maximo_kg, altura_livre_cm, array_agg(DISTINCT andar) AS andares
                FROM enderecos
                WHERE peso_maximo_kg IS NOT NULL AND altura_livre_cm IS NOT NULL
                GROUP BY peso_maximo_kg, altura_livre_cm
            `);

            const perfis = perfisResp.rows.map((perfil) => {
                // Ja considera a camada deitada extra na sobra de espaco,
                // quando o produto tem esse override preenchido (ver
                // calcularTotalPorPallet, lib/capacidadePallet.js).
                const { total } = calcularTotalPorPallet({
                    lastro,
                    alturaUnidadeCm: altura,
                    pesoUnidadeKg: peso,
                    alturaLivreCm: perfil.altura_livre_cm,
                    pesoMaximoKg: perfil.peso_maximo_kg,
                    permiteCamadaDeitada,
                    alturaDeitadaCm,
                    lastroDeitado,
                    camadasManualPallet,
                });
                return { andares: perfil.andares, totalPorPallet: total };
            });

            const perfisQueCabem = perfis.filter((p) => p.totalPorPallet >= quantidade);
            const listaBase = perfisQueCabem.length > 0 ? perfisQueCabem : perfis;
            andaresPermitidos = [...new Set(listaBase.flatMap((p) => p.andares))].filter((andar) => andar !== 1);
        }
    }

    const params = [produtoId];
    let filtroAndar = 'e.andar <> 1';
    if (andaresPermitidos && andaresPermitidos.length > 0) {
        params.push(andaresPermitidos);
        filtroAndar = `e.andar = ANY($${params.length}::int[])`;
    }

    let endereco = await client.query(
        `SELECT e.id, e.codigo FROM enderecos e
         WHERE e.status = 'livre' AND ${filtroAndar}
         ORDER BY
           (EXISTS (
             SELECT 1 FROM pallets_vertical pv
             JOIN enderecos e2 ON e2.id = pv.endereco_id
             WHERE pv.produto_id = $1 AND pv.quantidade > 0 AND e2.rua = e.rua
           )) DESC,
           (EXISTS (
             SELECT 1 FROM pallets_vertical pv
             JOIN enderecos e3 ON e3.id = pv.endereco_id
             WHERE pv.produto_id = $1 AND pv.quantidade > 0 AND e3.rua = e.rua AND e3.predio = e.predio
           )) DESC,
           e.rua, e.predio, e.andar ASC, e.codigo
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        params
    );

    if (endereco.rowCount === 0 && andaresPermitidos) {
        endereco = await client.query(
            `SELECT e.id, e.codigo FROM enderecos e
             WHERE e.status = 'livre' AND e.andar <> 1
             ORDER BY
               (EXISTS (
                 SELECT 1 FROM pallets_vertical pv
                 JOIN enderecos e2 ON e2.id = pv.endereco_id
                 WHERE pv.produto_id = $1 AND pv.quantidade > 0 AND e2.rua = e.rua
               )) DESC,
               (EXISTS (
                 SELECT 1 FROM pallets_vertical pv
                 JOIN enderecos e3 ON e3.id = pv.endereco_id
                 WHERE pv.produto_id = $1 AND pv.quantidade > 0 AND e3.rua = e.rua AND e3.predio = e.predio
               )) DESC,
               e.rua, e.predio, e.andar ASC, e.codigo
             LIMIT 1
             FOR UPDATE SKIP LOCKED`,
            [produtoId]
        );
    }

    return endereco;
}

// ------------------------------------------------------------
// Cria UM pallet: acha produto, acha endereco livre (ou usa o
// enderecoId informado), grava o pallet, ocupa o endereco,
// registra a movimentacao, e reavalia pedidos pendentes desse
// produto. Usada pelo recebimento avulso, em massa, e agora
// tambem pelo recebimento por NF (nf-importacao.js) - por isso
// e exportada no final do arquivo, nao so usada localmente.
// ------------------------------------------------------------
async function criarPalletRecebimento({
    sku, quantidade, deposito, enderecoId, zenerpHandlingUnitCode, dataRecebimento, operador = null,
    notaImportacaoId = null,
    // Processo de Devolução (25/09/2026): mesma ideia de notaImportacaoId,
    // pra linkar o pallet gerado à nota de devolução que o originou (só a
    // quantidade confirmada como "boa" chega aqui - a "defeituosa" nunca
    // chama essa função, ver nf-devolucao.js). Os dois nunca vêm
    // preenchidos ao mesmo tempo - um pallet só tem UMA origem documental.
    notaDevolucaoId = null,
    // paraPulmao (28/09/2026, a pedido do Dhiefferton): opção manual na
    // tela Entradas manuais pra já deixar o pallet no Estoque Pulmão de
    // propósito, sem nem tentar achar posição no vertical - diferente do
    // fallback automático (indoPraPulmao mais abaixo), que só acontece
    // quando a escolha automática não acha posição livre/elegível.
    // Ignora enderecoId se os dois vierem preenchidos (o front nunca
    // manda os dois juntos - são campos mutuamente exclusivos na tela).
    paraPulmao = false,
    // paraPulmaoTeste (30/09/2026, a pedido do Dhiefferton: "quero a
    // opção de escolher se as máquinas vão direto para o vertical ou
    // pulmão, só que esse pulmão seria diferente do que já temos hoje
    // (...) tem algumas máquinas que precisa testar antes de subir para
    // o vertical"): mesma área física do Estoque Pulmão de sempre
    // (area_atual='pulmao', sem endereço) - a diferença é só a coluna
    // teste_status (já existia na tabela, sem uso nenhum até agora):
    // fica 'nao_testado' em vez de 'testado'. reavaliarFilaPulmao (ver
    // wms-api/lib/pulmao.js) só varre pallet com teste_status='testado',
    // então esse aqui NUNCA sobe sozinho pro vertical - fica esperando
    // alguém "aprovar o teste" na tela de Estoque Pulmão (aba "Pulmão
    // Teste"), e só a PARTIR DAÍ entra na mesma fila automática de
    // sempre. Também força indoPraPulmao=true, igual paraPulmao (nem
    // tenta achar endereço no vertical).
    paraPulmaoTeste = false,
    // almoxarifado (01/12/2026, pedido do Dhiefferton): peça do almoxarifado COM serial (depósito ALM/PEC)
    // lançada na tela Entradas manuais. Não vai para pallet nem vertical: as unidades ficam soltas no
    // almoxarifado (sem pallet/endereço, igual à carga do almoxarifado), com o endereço do cadastro.
    almoxarifado = false,
}) {
    // Etiqueta mestre (26/11/2026): garante as tabelas antes da transação (DDL).
    await garantirEtiquetaMestre().catch((erro) => console.error('[etiqueta-mestre] estrutura:', erro.message));
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        if (zenerpHandlingUnitCode) {
            // LEFT JOIN (nao JOIN): esse pallet pode ter ido pro Estoque
            // Pulmao (area_atual='pulmao', endereco_id NULL - ver
            // ESTOQUE_PULMAO_LABEL abaixo) - com JOIN essa checagem de
            // idempotencia nunca encontraria esse pallet e duplicaria o
            // recebimento se o mesmo zenerpHandlingUnitCode viesse de novo.
            const jaRecebido = await client.query(
                `SELECT COALESCE(e.codigo, $2) AS endereco_codigo, pv.etiqueta_codigo
                 FROM pallets_vertical pv
                 LEFT JOIN enderecos e ON e.id = pv.endereco_id
                 WHERE pv.zenerp_handling_unit_code = $1`,
                [zenerpHandlingUnitCode, ESTOQUE_PULMAO_LABEL]
            );
            if (jaRecebido.rowCount > 0) {
                await client.query('ROLLBACK');
                return {
                    jaRecebido: true,
                    enderecoSugerido: jaRecebido.rows[0].endereco_codigo,
                    etiquetaCodigo: jaRecebido.rows[0].etiqueta_codigo,
                };
            }
        }

        const produto = await client.query(
            `SELECT id, serializado, comprimento_cm, largura_cm, altura_cm, peso_kg, lastro_manual_pallet, camadas_manual_pallet,
                    permite_camada_deitada, altura_deitada_cm, lastro_deitado,
                    to_jsonb(produtos) ->> 'deposito' AS deposito, to_jsonb(produtos) ->> 'endereco_picking' AS endereco_picking
             FROM produtos WHERE sku = $1`,
            [sku]
        );
        if (produto.rowCount === 0) {
            await client.query('ROLLBACK');
            return { erro: `Produto com SKU "${sku}" não está cadastrado`, status: 404 };
        }

        // ETIQUETA MESTRE (26/11/2026, pedido do Dhiefferton): produto sem serial do
        // depósito PEC não gera pallet nem etiqueta nova - a quantidade soma no saldo
        // da etiqueta fixa do produto (M<sku>, ver lib/etiqueta-mestre.js).
        if (usaEtiquetaMestre(produto.rows[0])) {
            if (zenerpHandlingUnitCode) {
                const ja = await client.query(
                    `SELECT em.codigo FROM etiquetas_mestre_movimentos m JOIN etiquetas_mestre em ON em.id = m.etiqueta_mestre_id
                      WHERE m.zenerp_handling_unit_code = $1`, [zenerpHandlingUnitCode]);
                if (ja.rowCount > 0) {
                    await client.query('ROLLBACK');
                    return { jaRecebido: true, etiquetaMestre: true, etiquetaCodigo: ja.rows[0].codigo,
                        enderecoSugerido: produto.rows[0].endereco_picking || 'Almoxarifado (PEC)' };
                }
            }
            const origemTipo = notaImportacaoId ? 'nota_importacao' : notaDevolucaoId ? 'nota_devolucao' : null;
            const mov = await movimentarEtiquetaMestre(client, {
                produtoId: produto.rows[0].id, sku, delta: Number(quantidade), tipo: 'recebimento',
                observacao: origemTipo === 'nota_importacao' ? 'Recebimento por NF' : origemTipo === 'nota_devolucao' ? 'Devolução' : 'Entrada manual',
                operador, zenerpHandlingUnitCode: zenerpHandlingUnitCode || null, origemTipo, origemId: notaImportacaoId || notaDevolucaoId || null,
            });
            await registrarMovimento(client, {
                produtoId: produto.rows[0].id,
                tipo: 'recebimento',
                quantidade,
                origemTipo,
                origemId: notaImportacaoId || notaDevolucaoId || null,
                destinoTipo: 'flutuante',
                destinoId: null,
                operador,
                dataMovimento: dataRecebimento || null,
            });
            await client.query('COMMIT');
            return {
                etiquetaMestre: true,
                palletId: null,
                etiquetaCodigo: mov.codigo,
                saldoEtiqueta: mov.saldo,
                enderecoSugerido: produto.rows[0].endereco_picking || 'Almoxarifado (PEC)',
                enderecoId: null,
                areaAtual: 'etiqueta_mestre',
                testeStatus: 'testado',
                numerosSerieGerados: [],
                produtoId: produto.rows[0].id,
                quantidade,
            };
        }

        const depositoProduto = String(produto.rows[0].deposito || '').toUpperCase();
        if (almoxarifado && produto.rows[0].serializado && ['ALM', 'PEC'].includes(depositoProduto)) {
            const qtd = Math.floor(Number(quantidade));
            if (!(qtd > 0) || qtd > 500) {
                await client.query('ROLLBACK');
                return { erro: 'Quantidade inválida (1 a 500 unidades).', status: 400 };
            }
            const series = (await client.query(
                `SELECT '#' || nextval('numero_serie_recebimento_seq') AS serie FROM generate_series(1, $1)`, [qtd])).rows.map((r) => r.serie);
            const unidades = await client.query(
                `INSERT INTO unidades_serializadas (produto_id, numero_serie, pallet_id, ultimo_pallet_id, endereco_id, status)
                 SELECT $1, s, NULL, NULL, NULL, 'em_estoque' FROM unnest($2::text[]) AS s
                 RETURNING id, numero_serie`, [produto.rows[0].id, series]);
            await client.query(
                `INSERT INTO movimentacoes (produto_id, tipo, quantidade, origem_tipo, destino_tipo, operador, unidade_serializada_id, numero_serie_snapshot)
                 SELECT $1, 'recebimento', 1, NULL, 'flutuante', $2, u, n FROM unnest($3::uuid[], $4::text[]) AS t(u, n)`,
                [produto.rows[0].id, operador, unidades.rows.map((u) => u.id), unidades.rows.map((u) => u.numero_serie)]);
            await client.query('COMMIT');
            return {
                almoxarifado: true,
                palletId: null,
                etiquetaCodigo: null,
                enderecoSugerido: produto.rows[0].endereco_picking || 'Almoxarifado',
                enderecoId: null,
                areaAtual: 'almoxarifado',
                numerosSerieGerados: series,
                produtoId: produto.rows[0].id,
                quantidade: qtd,
            };
        }

        // A serie de cada maquina agora e gerada pelo nosso proprio
        // sistema, nao mais a serie real do fabricante nem a do ERP -
        // o operador nao precisa mais bipar/digitar nada aqui. Cada
        // codigo e unico e serve de identidade estavel da unidade,
        // inclusive pra bipagem na separacao mais tarde.
        //
        // Formato #<numero>, mesmo padrao ja usado pelos numeros de
        // serie escaneados de fabrica (ver separacao-erp.js). O
        // numero vem de uma sequence dedicada do Postgres
        // (numero_serie_recebimento_seq) - unicidade garantida pelo
        // banco de forma atomica, sem risco de colisao mesmo com
        // varios recebimentos rodando ao mesmo tempo (ao contrario do
        // formato antigo, baseado em timestamp + caractere aleatorio).
        let listaSeries = [];
        if (produto.rows[0].serializado) {
            const seriesGeradas = await client.query(
                `SELECT nextval('numero_serie_recebimento_seq') AS numero FROM generate_series(1, $1)`,
                [quantidade]
            );
            listaSeries = seriesGeradas.rows.map((linha) => `#${linha.numero}`);
        }

        // ESTOQUE PULMAO (11/09/2026): quando o vertical esta cheio (ou
        // sem posicao elegivel pro produto), o recebimento nao trava mais
        // com erro - o pallet vai pro Pulmao (area aberta no chao, sem
        // endereco proprio) automaticamente, e fica na fila de
        // reabastecimento (ver wms-api/lib/pulmao.js) pra voltar pro
        // vertical assim que abrir espaco. So acontece nesse fallback
        // automatico - endereco escolhido manualmente (enderecoId, tela
        // Entradas manuais) continua dando erro se nao estiver livre, do
        // jeito que sempre foi (o operador escolheu aquele exatamente).
        let endereco;
        let indoPraPulmao = false;
        if (paraPulmao || paraPulmaoTeste) {
            indoPraPulmao = true;
        } else if (enderecoId) {
            // Mesma regra do andar 1 da escolha automatica (ver
            // escolherEnderecoAutomatico acima) - andar 1 e reservado
            // (picking / estoque flutuante), entao mesmo quando o
            // endereco vem escolhido manualmente (tela Entradas
            // manuais), recebimento nao pode guardar pallet la. Sem
            // esse filtro aqui, dava pra escolher um endereco do
            // andar 1 direto no dropdown - o front ja tira ele da
            // lista agora, mas essa checagem fica de qualquer forma
            // caso o id venha direto na requisicao.
            endereco = await client.query(
                `SELECT id, codigo FROM enderecos WHERE id = $1 AND status = 'livre' AND andar <> 1 FOR UPDATE`,
                [enderecoId]
            );
            if (endereco.rowCount === 0) {
                await client.query('ROLLBACK');
                return { erro: 'Esse endereço não está livre, não existe, ou é do andar 1 (reservado, não recebe pallet)', status: 409 };
            }
        } else {
            endereco = await escolherEnderecoAutomatico(client, {
                produtoId: produto.rows[0].id,
                comprimentoCm: produto.rows[0].comprimento_cm,
                larguraCm: produto.rows[0].largura_cm,
                alturaCm: produto.rows[0].altura_cm,
                pesoKg: produto.rows[0].peso_kg,
                lastroManualPallet: produto.rows[0].lastro_manual_pallet,
                permiteCamadaDeitada: produto.rows[0].permite_camada_deitada,
                alturaDeitadaCm: produto.rows[0].altura_deitada_cm,
                lastroDeitado: produto.rows[0].lastro_deitado,
                camadasManualPallet: produto.rows[0].camadas_manual_pallet,
                quantidade,
            });
            if (endereco.rowCount === 0) {
                indoPraPulmao = true;
            }
        }

        const enderecoIdFinal = indoPraPulmao ? null : endereco.rows[0].id;
        const enderecoCodigoFinal = indoPraPulmao
            ? (paraPulmaoTeste ? PULMAO_TESTE_LABEL : ESTOQUE_PULMAO_LABEL)
            : endereco.rows[0].codigo;

        // A etiqueta do pallet e SEMPRE gerada pelo nosso sistema,
        // mesmo quando o recebimento vem de uma NF do ERP - o codigo
        // do ERP (zenerpHandlingUnitCode) fica guardado numa coluna
        // separada, so pra idempotencia (checagem acima), nao serve
        // mais como identidade visual da etiqueta impressa.
        const etiquetaCodigo = `PLT${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 36).toString(36).toUpperCase()}`;

        // teste_status: coluna que já existia na tabela (default
        // 'nao_testado'), sem nenhum código usando ela até 30/09/2026.
        // Todo recebimento normal (vertical, Estoque Pulmão de sempre,
        // ou fallback automático) grava 'testado' explicitamente - só o
        // Pulmão Teste deixa 'nao_testado' de propósito (ver comentário
        // de paraPulmaoTeste acima).
        const testeStatusFinal = paraPulmaoTeste ? 'nao_testado' : 'testado';

        const pallet = await client.query(
            `INSERT INTO pallets_vertical (produto_id, endereco_id, deposito, quantidade, etiqueta_codigo, zenerp_handling_unit_code, area_atual, teste_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id`,
            [produto.rows[0].id, enderecoIdFinal, deposito, quantidade, etiquetaCodigo, zenerpHandlingUnitCode || null, indoPraPulmao ? 'pulmao' : 'vertical', testeStatusFinal]
        );

        if (!indoPraPulmao) {
            await client.query(`UPDATE enderecos SET status = 'ocupado' WHERE id = $1`, [enderecoIdFinal]);
        }

        if (produto.rows[0].serializado) {
            // Insere todas as unidades serializadas numa unica query
            // (em vez de uma query por maquina) - com recebimentos
            // grandes (centenas/milhares de unidades), isso e a
            // diferenca entre segundos e minutos.
            const valoresUnidades = [];
            const paramsUnidades = [];
            listaSeries.forEach((serie, i) => {
                const b = i * 4;
                valoresUnidades.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 3}, $${b + 4}, 'em_estoque')`);
                paramsUnidades.push(produto.rows[0].id, serie, pallet.rows[0].id, enderecoIdFinal);
            });
            const unidadesInseridas = await client.query(
                // ultimo_pallet_id grava o MESMO valor de pallet_id (nunca
                // é apagado depois, nem quando pallet_id for zerado numa
                // saida pro picking) - ver comentário completo na migração
                // que criou a coluna (histórico de "em qual pallet isso
                // entrou por último", pro relatório de seriais por pallet).
                `INSERT INTO unidades_serializadas (produto_id, numero_serie, pallet_id, ultimo_pallet_id, endereco_id, status)
                 VALUES ${valoresUnidades.join(', ')}
                 RETURNING id, numero_serie`,
                paramsUnidades
            );

            // Mesma logica: um INSERT so pro ledger, com uma linha por
            // maquina, em vez de chamar registrarMovimento (que insere
            // uma linha por vez) dentro de um loop.
            //
            // dataRecebimento (opcional, ver comentario em
            // registrarMovimento no ledger.js): quando vem preenchida
            // (recebimento por NF), cada linha grava com essa data em
            // vez do momento em que o INSERT rodou de fato.
            // Quando esse recebimento veio de uma NF de importacao OU de
            // uma nota de devolucao (25/09/2026), guarda o documento como
            // "origem" da movimentacao - mesmo padrao ja usado pra
            // linkar pedido em separacao/conferencia/embarque (ver
            // historico.js). Recebimento manual (sem NF/nota) mantem
            // origem_tipo/origem_id nulos, como sempre foi.
            const origemDocumentoId = notaImportacaoId || notaDevolucaoId || null;
            const origemTipoLiteral = notaImportacaoId ? `'nota_importacao'` : notaDevolucaoId ? `'nota_devolucao'` : 'NULL';
            // Destino da movimentacao segue pra onde o pallet foi de
            // verdade - 'vertical' (endereco real) ou 'pulmao' (sem
            // endereco, destinoId sempre NULL nesse caso).
            const destinoTipoLiteral = indoPraPulmao ? `'pulmao'` : `'vertical'`;
            const valoresMov = [];
            const paramsMov = [];
            unidadesInseridas.rows.forEach((unidade, i) => {
                const b = i * (dataRecebimento ? 7 : 6);
                if (dataRecebimento) {
                    valoresMov.push(
                        `($${b + 1}, 'recebimento', 1, ${origemTipoLiteral}, $${b + 2}, ${destinoTipoLiteral}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7})`
                    );
                    paramsMov.push(produto.rows[0].id, origemDocumentoId, enderecoIdFinal, unidade.id, unidade.numero_serie, operador, dataRecebimento);
                } else {
                    valoresMov.push(
                        `($${b + 1}, 'recebimento', 1, ${origemTipoLiteral}, $${b + 2}, ${destinoTipoLiteral}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`
                    );
                    paramsMov.push(produto.rows[0].id, origemDocumentoId, enderecoIdFinal, unidade.id, unidade.numero_serie, operador);
                }
            });
            const colunasMov = dataRecebimento
                ? 'produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, destino_id, unidade_serializada_id, numero_serie_snapshot, operador, criado_em'
                : 'produto_id, tipo, quantidade, origem_tipo, origem_id, destino_tipo, destino_id, unidade_serializada_id, numero_serie_snapshot, operador';
            await client.query(
                `INSERT INTO movimentacoes (${colunasMov})
                 VALUES ${valoresMov.join(', ')}`,
                paramsMov
            );
        } else {
            await registrarMovimento(client, {
                produtoId: produto.rows[0].id,
                tipo: 'recebimento',
                quantidade,
                origemTipo: notaImportacaoId ? 'nota_importacao' : notaDevolucaoId ? 'nota_devolucao' : null,
                origemId: notaImportacaoId || notaDevolucaoId || null,
                destinoTipo: indoPraPulmao ? 'pulmao' : 'vertical',
                destinoId: enderecoIdFinal,
                operador,
                dataMovimento: dataRecebimento || null,
            });
        }

        await client.query('COMMIT');

        // Nao chama mais processar_alocacao_produto aqui - essa
        // funcao e pesada (percorre pedidos pendentes, gera tarefas
        // etc.) e essa funcao pode ser chamada varias vezes em
        // sequencia (um recebimento grande gera varios pallets).
        // Quem chama essa funcao decide quando rodar - normalmente
        // uma vez so, depois de criar TODOS os pallets desse
        // recebimento, nao um por um.

        return {
            palletId: pallet.rows[0].id,
            etiquetaCodigo,
            enderecoSugerido: enderecoCodigoFinal,
            enderecoId: enderecoIdFinal,
            areaAtual: indoPraPulmao ? 'pulmao' : 'vertical',
            testeStatus: testeStatusFinal,
            numerosSerieGerados: listaSeries,
            produtoId: produto.rows[0].id,
            // Quantidade DESSE pallet especifico (11/09/2026) - antes
            // nao vinha na resposta, entao a etiqueta impressa no
            // recebimento por NF (NfImportacao.jsx, unico lugar que
            // depende disso pra saber a quantidade por pallet, ja que
            // um recebimento pode ser dividido em varios pallotes)
            // nunca mostrava "Qtd:". Os outros fluxos (Entradas
            // manuais, Pulmao->Vertical) ja tinham a quantidade certa
            // disponivel no proprio front, sem precisar disso.
            quantidade,
        };
    } catch (erro) {
        await client.query('ROLLBACK');
        if (erro.code === '23505' && erro.constraint === 'unidades_serializadas_numero_serie_key') {
            return { erro: 'Um dos números de série já está cadastrado em outra unidade', status: 409 };
        }
        if (erro.code === '23505' && erro.constraint === 'pallets_vertical_zenerp_handling_unit_code_key') {
            return { erro: 'Esse pallet do ERP já está sendo recebido (ou acabou de ser recebido) em outra requisição', status: 409 };
        }
        console.error(erro);
        return { erro: 'Falha ao iniciar o recebimento', status: 500 };
    } finally {
        client.release();
    }
}

// POST /recebimento/iniciar
router.post('/iniciar', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const { sku, quantidade, deposito, enderecoId, zenerpHandlingUnitCode, dataRecebimento, paraPulmao, paraPulmaoTeste, almoxarifado } = req.body;
    if (!sku || !quantidade || quantidade <= 0) {
        return res.status(400).json({ erro: 'Informe sku e quantidade válidos' });
    }
    if (!deposito) {
        return res.status(400).json({ erro: 'Informe o depósito de destino' });
    }

    const resultado = await criarPalletRecebimento({
        sku,
        quantidade,
        deposito,
        enderecoId,
        zenerpHandlingUnitCode,
        dataRecebimento,
        paraPulmao: !!paraPulmao,
        paraPulmaoTeste: !!paraPulmaoTeste,
        almoxarifado: almoxarifado === true,
        operador: req.usuario.nome,
    });
    if (resultado.erro) {
        return res.status(resultado.status).json({ erro: resultado.erro });
    }
    if (resultado.produtoId) {
        await pool.query(`SELECT processar_alocacao_produto($1)`, [resultado.produtoId]);
    }
    res.json(resultado);
});

// POST /recebimento/iniciar-lote
router.post('/iniciar-lote', exigirCargo('recebimento_reposicao'), async (req, res) => {
    const { sku, quantidade, deposito, numeroPalletes, dataRecebimento, paraPulmao, paraPulmaoTeste } = req.body;
    const numero = Number(numeroPalletes);

    if (!sku || !quantidade || quantidade <= 0) {
        return res.status(400).json({ erro: 'Informe sku e quantidade válidos' });
    }
    if (!deposito) {
        return res.status(400).json({ erro: 'Informe o depósito de destino' });
    }
    if (!numero || numero <= 0) {
        return res.status(400).json({ erro: 'Informe o número de pallets (maior que zero)' });
    }

    const gerados = [];
    let erroParcial = null;

    for (let i = 0; i < numero; i++) {
        const resultado = await criarPalletRecebimento({
            sku, quantidade, deposito, dataRecebimento,
            paraPulmao: !!paraPulmao,
            paraPulmaoTeste: !!paraPulmaoTeste,
            operador: req.usuario.nome,
        });
        if (resultado.erro) {
            erroParcial = resultado.erro;
            break;
        }
        gerados.push(resultado);
    }

    // So roda a funcao pesada de realocacao UMA VEZ no final, nao
    // um pallet por vez - com lotes grandes, essa e a diferenca
    // entre segundos e minutos.
    if (gerados.length > 0) {
        await pool.query(`SELECT processar_alocacao_produto($1)`, [gerados[0].produtoId]);
    }

    res.json({ gerados, total: gerados.length, solicitado: numero, erroParcial });
});

// GET /recebimento/zenerp/:codigo
router.get('/zenerp/:codigo', async (req, res) => {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        return res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
    }

    try {
        const { zenErpGet } = require('../poller');
        const resposta = await zenErpGet('/material/stock', { q: `handlingUnit.code==${req.params.codigo}` });
        const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];

        if (lista.length === 0) {
            return res.status(404).json({ erro: `Nenhum item encontrado no ZenERP para o pallet "${req.params.codigo}"` });
        }

        const porSku = new Map();
        for (const item of lista) {
            const sku = item.productPacking?.product?.code;
            if (!sku) continue;
            if (!porSku.has(sku)) {
                porSku.set(sku, {
                    sku,
                    descricao: item.productPacking?.product?.description || '',
                    codigoBarrasErp: item.productPacking?.product?.barcode || item.productPacking?.barcode || null,
                    quantidade: 0,
                    numerosSerie: [],
                    stockIds: [],
                });
            }
            const grupo = porSku.get(sku);
            grupo.quantidade += Number(item.quantity || 0);
            grupo.stockIds.push(item.id);
            if (item.serial?.id && Number(item.serial.id) !== 0 && item.serial.code && item.serial.code !== '-') {
                grupo.numerosSerie.push(item.serial.code);
            }
        }

        res.json({ handlingUnitCode: req.params.codigo, itens: [...porSku.values()] });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao consultar o pallet no ZenERP' });
    }
});

// POST /recebimento/zenerp/etiqueta
router.post('/zenerp/etiqueta', async (req, res) => {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);
    if (faltando.length > 0) {
        return res.status(503).json({ erro: `ZenERP não configurado (faltam: ${faltando.join(', ')})` });
    }

    const stockIds = Array.isArray(req.body?.stockIds) ? req.body.stockIds : [];
    if (stockIds.length === 0) {
        return res.status(400).json({ erro: 'Informe ao menos um stockId' });
    }

    try {
        const { zenErpPost } = require('../poller');
        const resposta = await zenErpPost('/system/report/reportOpPrint', {
            code: '/material/report/stockLabel',
            format: 'PDF',
            parameters: { stockIds },
        });

        if (!resposta.data?.content) {
            return res.status(502).json({ erro: 'ZenERP não devolveu o conteúdo da etiqueta' });
        }

        res.json({
            conteudoBase64: resposta.data.content,
            contentType: resposta.data.contentType || 'application/pdf',
        });
    } catch (erro) {
        console.error(erro);
        res.status(502).json({ erro: 'Falha ao gerar a etiqueta no ZenERP' });
    }
});

module.exports = router;
module.exports.criarPalletRecebimento = criarPalletRecebimento;
// Exportada pra reaproveitar a mesma escolha de posicao no
// reabastecimento do Estoque Pulmao pro vertical (ver
// wms-api/lib/pulmao.js) - o momento de mover um pallet do Pulmao pro
// vertical de verdade e essencialmente um "recebimento" desse estoque
// que ja estava no chao, so que sem gerar serial novo.
module.exports.escolherEnderecoAutomatico = escolherEnderecoAutomatico;
module.exports.ESTOQUE_PULMAO_LABEL = ESTOQUE_PULMAO_LABEL;