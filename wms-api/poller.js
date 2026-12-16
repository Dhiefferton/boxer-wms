// ============================================================
// Polling do ZenERP - roda dentro do mesmo processo da API,
// pra não precisar de um segundo serviço no Railway.
//
// O que faz, em português simples:
// 1. Faz login no ZenERP e guarda o token por ~23h.
// 2. De tempos em tempos, busca pedidos abertos e os itens
// de cada um.
// 3. Grava pedido novo no banco - isso dispara sozinho o
// motor de alocação (gatilho já existente no banco).
//
// Só inicia se as variáveis ZENERP_* estiverem configuradas -
// se não estiverem, a API funciona normalmente sem o polling.
// ============================================================
const axios = require('axios');
const pool = require('./db');

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MINUTES || 3) * 60 * 1000;

let tokenCache = { valor: null, expiraEm: 0 };

async function obterToken() {
    if (tokenCache.valor && Date.now() < tokenCache.expiraEm) {
        return tokenCache.valor;
    }

    const resposta = await axios.post(
        `${process.env.ZENERP_AUTH_BASE_URL}/auth/login`,
        {
            username: process.env.ZENERP_USERNAME,
            password: process.env.ZENERP_PASSWORD,
            properties: {},
        },
        { headers: { tenant: process.env.ZENERP_TENANT, Accept: 'application/json' } }
    );

    tokenCache = {
        valor: resposta.data.accessToken,
        expiraEm: Date.now() + 23 * 60 * 60 * 1000,
    };

    console.log('[zenerp] Login renovado.');
    return tokenCache.valor;
}

// GET no ZenERP com 1 retentativa automática. Motivo: o ZenERP às
// vezes fica lento/instável por alguns segundos (visto em produção
// em 22/09/2026 - dezenas de chamadas estourando os 15s de timeout
// seguidas de uma chamada idêntica funcionando normalmente logo
// depois). Sem isso, qualquer soluço passageiro do Zen vira erro
// 502 na tela do coletor ("Falha ao consultar volumes no ZenERP"
// etc.), obrigando o usuário a sair e voltar na tela pra tentar de
// novo - o que na prática já É a retentativa, só que manual.
// Só retenta erro de rede/timeout ou 5xx do próprio Zen (falha dele,
// não do nosso pedido) - erro 4xx (ex.: query malformada) não se
// resolve tentando de novo, então propaga na hora.
// GET é sempre seguro de repetir (não tem efeito colateral no Zen),
// diferente de zenErpPost - por isso o retry fica só aqui.
async function zenErpGet(path, params, tentativas = 2) {
    const token = await obterToken();
    for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
        try {
            return await axios.get(`${process.env.ZENERP_BASE_URL}${path}`, {
                params,
                timeout: 15000,
                headers: {
                    Authorization: `Bearer ${token}`,
                    tenant: process.env.ZENERP_TENANT,
                    Accept: 'application/json',
                },
            });
        } catch (erro) {
            const podeTentarDeNovo =
                tentativa < tentativas &&
                (erro.code === 'ECONNABORTED' ||
                    erro.code === 'ETIMEDOUT' ||
                    erro.code === 'ECONNRESET' ||
                    !erro.response ||
                    erro.response.status >= 500);

            if (!podeTentarDeNovo) {
                throw erro;
            }

            console.warn(`[zenerp] GET ${path} falhou (tentativa ${tentativa}/${tentativas}): ${erro.message}. Tentando de novo...`);
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
}

async function zenErpPost(path, body, metodo) {
    const token = await obterToken();
    return axios({ method: metodo || 'POST', url: `${process.env.ZENERP_BASE_URL}${path}`, data: body,
        timeout: 20000,
        headers: {
            Authorization: `Bearer ${token}`,
            tenant: process.env.ZENERP_TENANT,
            Accept: 'application/json',
            'Content-Type': 'application/json',
        },
    });
}

// AJUSTE 02/10/2026: o codigo do perfil de picking (pickingProfile,
// no Zen) era um literal fixo 'EXPEDICAO' direto no filtro abaixo -
// toda vez que o financeiro criava uma ordem com outro perfil de
// separacao, ela simplesmente nunca aparecia aqui (nem erro, nem
// aviso). Virou cadastro (tabela perfis_separacao) pra poder
// adicionar/remover perfil sem deploy - ver tela Sistema > Perfis de
// separacao e as rotas GET/POST/DELETE /separacao-erp/perfis-
// separacao. Se o cadastro estiver vazio, joga erro de proposito (em
// vez de buscar sem filtro ou devolver lista vazia) - um erro aqui
// cai no catch de executarCiclo() e pula o ciclo inteiro, o que e
// bem mais seguro do que silenciosamente tratar "zero perfis
// cadastrados" como "zero pedidos abertos" (isso dispararia a
// limpeza de pedidos encerrados pra TODOS os pedidos em andamento).
async function buscarFiltroPickingProfile() {
    const { rows } = await pool.query(`SELECT codigo FROM perfis_separacao ORDER BY codigo`);
    if (rows.length === 0) {
        throw new Error('Nenhum perfil de separacao cadastrado (tabela perfis_separacao vazia) - cadastre ao menos um em Sistema > Perfis de separacao.');
    }
    const grupoPerfis = rows.map((r) => `pickingProfile.code==${r.codigo}`).join(',');
    return `reservation.status==APPROVED;(${grupoPerfis})`;
}

// Busca TODOS os pickingOrders que casam com o filtro, paginando
// ate a API nao devolver mais nenhum resultado. Antes essa funcao
// so fazia uma chamada sem "max"/"offset" - se a API do ZenERP
// aplicasse um limite padrao de resultados por pagina (comum em
// APIs REST), pedidos mais recentes podiam ficar de fora sem
// nenhum erro aparente. Agora sempre varre tudo.
async function buscarPickingOrders() {
    const TAMANHO_PAGINA = 100;
    let todos = [];
    let offset = 0;
    const filtroPerfis = await buscarFiltroPickingProfile();

    while (true) {
        const resposta = await require('./erp').ordensSeparacao.listar({
            q: filtroPerfis,
            max: TAMANHO_PAGINA,
            offset,
        });
        const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
        todos = todos.concat(lista);

        if (lista.length < TAMANHO_PAGINA) {
            break;
        }
        offset += TAMANHO_PAGINA;
    }

    return todos;
}

async function buscarItensDoPedido(pickingOrderId) {
    const resposta = await require('./erp').ordensSeparacao.itens({
        pickingOrder: pickingOrderId,
        q: `pickingOrder.id==${pickingOrderId}`,
    });
    const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
    return lista
        .map((item) => ({
            sku: item.productPacking?.product?.code,
            descricao: item.productPacking?.product?.description ?? null,
            quantidade: Number(item.quantity),
        }))
        .filter((item) => item.sku && item.quantidade > 0);
}

async function montarPedidoCompleto(pickingOrder) {
    const itens = await buscarItensDoPedido(pickingOrder.id);
    return {
        numeroErp: String(pickingOrder.id), reservationId: pickingOrder.reservation?.id ?? null, outgoingListId: pickingOrder.outgoingList?.id ?? null, perfilSeparacaoCodigo: pickingOrder.pickingProfile?.code ?? null,
        criadoEm: pickingOrder.date ?? new Date().toISOString(),
        itens,
    };
}

// ------------------------------------------------------------
// 03/12/2026 (ordem 53095, pedido do Dhiefferton): item que chega do Zen com SKU ainda
// sem cadastro no WMS nasce "completo" (peça separada por fora). Quando o produto é
// cadastrado depois, o item continuava completo e ninguém conseguia bipar. A cada ciclo:
// religa o item ao produto (ordens ainda na separação, sem nada bipado desse item) e, se
// o produto precisa de bipe no WMS (não é do almoxarifado, ou é PEC/ALM com a função
// 'separacao_almoxarifado_wms' ligada), zera o item e volta a ordem de 'estoque_alocado'
// para 'reserva_iniciada'.
// ------------------------------------------------------------
async function religarItensSemCadastro() {
    try {
        const almoxNoWms = await require('./lib/feature-flags').flagAtiva(pool, 'separacao_almoxarifado_wms', {}).catch(() => false);
        const { rows } = await pool.query(
            `SELECT ip.id AS item_id, ip.pedido_id, p.numero_erp, p.etapa_separacao, pr.id AS produto_id, pr.sku,
                    COALESCE(pr.separado_pelo_almoxarifado, false) AS almox, COALESCE(to_jsonb(pr) ->> 'deposito', '') AS deposito
               FROM itens_pedido ip
               JOIN pedidos p ON p.id = ip.pedido_id
               JOIN produtos pr ON pr.sku = ip.sku_zenerp AND pr.ativo
              WHERE ip.produto_id IS NULL AND ip.sku_zenerp IS NOT NULL
                AND p.etapa_separacao IN ('pendente', 'reserva_iniciada', 'estoque_alocado')
                AND p.criado_em >= now() - interval '30 days'
              LIMIT 50`);
        for (const r of rows) {
            const precisaBipar = !r.almox || (almoxNoWms && ['PEC', 'ALM'].includes(r.deposito));
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                const up = await client.query(
                    `UPDATE itens_pedido SET produto_id = $2,
                            quantidade_separada = CASE WHEN $3 THEN 0 ELSE quantidade_separada END,
                            status = CASE WHEN $3 THEN 'pendente' ELSE status END
                      WHERE id = $1 AND produto_id IS NULL`, [r.item_id, r.produto_id, precisaBipar]);
                if (up.rowCount && precisaBipar) {
                    await client.query(
                        `UPDATE pedidos SET etapa_separacao = 'reserva_iniciada' WHERE id = $1 AND etapa_separacao = 'estoque_alocado'`, [r.pedido_id]);
                }
                await client.query('COMMIT');
                if (up.rowCount) console.log(`[poller] ordem ${r.numero_erp}: item ${r.sku} religado ao cadastro${precisaBipar ? ' e voltou a pedir bipe' : ''}`);
            } catch (e) {
                await client.query('ROLLBACK').catch(() => {});
                console.warn(`[poller] religar item ${r.sku} da ordem ${r.numero_erp}:`, e.message);
            } finally {
                client.release();
            }
        }
    } catch (e) {
        console.warn('[poller] religarItensSemCadastro:', e.message);
    }
}

async function gravarPedido(pedido) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const existente = await client.query(
            `SELECT id FROM pedidos WHERE numero_erp = $1`,
            [pedido.numeroErp]
        );

        if (existente.rowCount > 0) {
            await client.query('ROLLBACK');
            return { status: 'ja_existia', numeroErp: pedido.numeroErp };
        }

        if (pedido.itens.length === 0) {
            await client.query('ROLLBACK');
            return { status: 'sem_itens', numeroErp: pedido.numeroErp };
        }

        const { rows } = await client.query(
            `INSERT INTO pedidos (numero_erp, criado_em, reservation_id, outgoing_list_id, perfil_separacao_codigo) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [pedido.numeroErp, pedido.criadoEm, pedido.reservationId, pedido.outgoingListId, pedido.perfilSeparacaoCodigo]
        );
        const pedidoId = rows[0].id;

        let itensGravados = 0;
        let itensExternos = 0;
        // 25/11/2026: com a função 'separacao_almoxarifado_wms' ligada, produto do almoxarifado (PEC/ALM)
        // entra pendente pra ser bipado na Separação (caixa bin), em vez de "completo direto".
        const almoxNoWms = await require('./lib/feature-flags').flagAtiva(pool, 'separacao_almoxarifado_wms', {}).catch(() => false);
        for (const item of pedido.itens) {
            const produto = await client.query(`SELECT id, separado_pelo_almoxarifado, to_jsonb(produtos) ->> 'deposito' AS deposito FROM produtos WHERE sku = $1`, [item.sku]);

            if (produto.rowCount === 0) {
                // SKU nao cadastrado no WMS - decisao do usuario
                // (09/09/2026): trata como peca do almoxarifado,
                // separada por fora do nosso fluxo. Grava mesmo
                // assim, como item "externo" (sem produto_id, ja
                // 'completo'), so pra nao sumir da tela de Separacao -
                // ver comentario da migracao
                // itens_pedido_permite_item_externo_almoxarifado.
                console.warn(
                    `[zenerp] Produto com SKU "${item.sku}" não está cadastrado - ` +
                    `item do pedido ${pedido.numeroErp} gravado como separado por fora (almoxarifado).`
                );
                await client.query(
                    `INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x, quantidade_separada, status, sku_zenerp, descricao_zenerp)
                     VALUES ($1, NULL, $2, $2, 'completo', $3, $4)`,
                    [pedidoId, item.quantidade, item.sku, item.descricao]
                );
                itensExternos += 1;
                continue;
            }

            if (produto.rows[0].separado_pelo_almoxarifado && !(almoxNoWms && ['PEC', 'ALM'].includes(produto.rows[0].deposito))) {
                // CORRECAO 22/09/2026 (pedido 43935, SKU 99079): produto
                // CADASTRADO (as vezes ate serializado), mas marcado no
                // cadastro como "separado pelo Almoxarifado" - o
                // Almoxarifado tem o estoque fisico por fora do vertical/
                // picking do WMS e aloca direto na reserva do ZenERP, sem
                // nunca passar pelo coletor. Antes desse SKU virar "todo
                // Almoxarifado" (ex.: depois de uma Transferencia de
                // Deposito em lote que zerou o estoque serializado daqui),
                // o item ficava preso pra sempre em "0/X": nao tinha
                // unidade fisica pra bipar, e sincronizarAlocacaoJaFeita
                // (mais abaixo) de proposito NAO cobre produto serializado
                // (ver comentario dela). Mesmo tratamento do item
                // "externo" acima (completo direto ao gravar), so que
                // mantendo o produto_id (continua rastreavel/visivel como
                // o produto certo, nao "sem cadastro").
                console.warn(
                    `[zenerp] Produto SKU "${item.sku}" marcado como separado pelo Almoxarifado - ` +
                    `item do pedido ${pedido.numeroErp} gravado direto como completo.`
                );
                await client.query(
                    `INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x, quantidade_separada, status)
                     VALUES ($1, $2, $3, $3, 'completo')`,
                    [pedidoId, produto.rows[0].id, item.quantidade]
                );
                itensExternos += 1;
                continue;
            }

            await client.query(
                `INSERT INTO itens_pedido (pedido_id, produto_id, quantidade_x) VALUES ($1, $2, $3)`,
                [pedidoId, produto.rows[0].id, item.quantidade]
            );
            itensGravados += 1;
        }

        await client.query('COMMIT');
        return { status: 'gravado', numeroErp: pedido.numeroErp, itensGravados, itensExternos, pedidoId };
    } catch (erro) {
        await client.query('ROLLBACK');
        throw erro;
    } finally {
        client.release();
    }
}

// Verifica quanto de cada item do pedido já está alocado na reserva
// no ZenERP (GET /material/stock?q=reservation.id==X) e atualiza
// itens_pedido.quantidade_separada pra refletir isso. Existe porque
// pedido com peça do almoxarifado chega do ZenERP com esses itens
// já alocados direto na reserva (o time de lá separa antes de
// mandar pra expedição, sem passar pela bipagem do coletor) - sem
// essa checagem, esses itens ficavam presos em "0/X" pra sempre,
// já que ninguém tem serial físico pra bipar de uma peça que nunca
// passa pelo coletor.
//
// CORREÇÃO 10/09/2026: essa consulta ao ZenERP só prova que existe
// estoque "linkado" à reserva no sistema deles - não prova que
// alguém realmente separou/pegou a peça na mão. O próprio ZenERP
// religa estoque disponível numa reserva sozinho (assim que a peça
// existe em alguma posição, vertical ou picking), independente de
// qualquer ação da nossa equipe. Isso gerava alocação falsa pra
// SKU serializado (ex.: 2005026) - o pedido aparecia "completo"
// sem nenhuma bipagem real (confirmado no banco: 11 de 14 pedidos
// desse SKU tinham status completo com ZERO movimentação de
// separação, alguns ainda com etapa_separacao='pendente', o que é
// fisicamente impossível). Fez efeito só depois da movimentação do
// estoque flutuante (09/09) porque foi quando esse SKU passou a ter
// estoque numa posição que o ZenERP linka automaticamente - mas o
// mesmo problema já existia antes pra outros pedidos (a causa é a
// consulta em si, não aquela movimentação específica).
//
// Por isso agora só aplica pra produto SEM serial (pr.serializado =
// false) - exatamente o caso original que essa função foi feita pra
// resolver (almoxarifado sem serial físico pra bipar). Produto
// serializado sempre precisa da bipagem de verdade no coletor -
// "estar linkado na reserva" não prova qual unidade física foi
// separada.
//
// Chamada em 2 momentos: quando o pedido é sincronizado a primeira
// vez (pedido.itens ainda tudo 0/X) e de novo logo depois de
// "iniciar reserva" (cobre o pedido 100% almoxarifado, sem nenhuma
// máquina pra bipar - senão ficaria parado em "reserva_iniciada"
// sem nenhuma ação possível pro operador fazer avançar). Também
// reaproveitada numa correção manual (ver
// POST /separacao-erp/corrigir-alocacao-almoxarifado) pra pedido
// que já estava parado na fila antes dessa checagem existir.
//
// SÓ AUMENTA quantidade_separada, nunca diminui - usa o maior valor
// entre o que já estava gravado (pode já ter máquina bipada pelo
// coletor, que também fica alocada nessa mesma reserva) e o que a
// reserva mostra alocado pra aquele SKU. "Best effort": se a
// consulta falhar ou vier vazia/formato inesperado, não muda nada -
// os itens continuam precisando ser bipados normalmente, como
// sempre foi.
async function sincronizarAlocacaoJaFeita(pedidoId, reservationId) {
    if (!reservationId) return { atualizados: 0 };
    try {
        const resposta = await require('./erp').estoque.linhas({ q: `reservation.id==${reservationId}` }); // camada única do ERP (require aqui: erp/zen.js importa este arquivo)
        const linhas = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];

        const quantidadePorSku = new Map();
        for (const linha of linhas) {
            const sku = linha.productPacking?.product?.code;
            const quantidade = Number(linha.quantity) || 0;
            if (!sku || quantidade <= 0) continue;
            quantidadePorSku.set(sku, (quantidadePorSku.get(sku) || 0) + quantidade);
        }
        if (quantidadePorSku.size === 0) return { atualizados: 0 };

        // 25/11/2026: com 'separacao_almoxarifado_wms' ligada, item do almoxarifado (PEC/ALM) só conta
        // o que foi bipado no WMS - não puxa "já alocado na reserva" do Zen (o próprio WMS aloca depois).
        const almoxNoWms = await require('./lib/feature-flags').flagAtiva(pool, 'separacao_almoxarifado_wms', {}).catch(() => false);
        const { rows: itens } = await pool.query(
            `SELECT ip.id, ip.quantidade_x, ip.quantidade_separada, pr.sku
             FROM itens_pedido ip
             JOIN produtos pr ON pr.id = ip.produto_id
             WHERE ip.pedido_id = $1 AND pr.serializado = false
               AND NOT ($2::boolean AND COALESCE(pr.separado_pelo_almoxarifado, false)
                        AND COALESCE(to_jsonb(pr) ->> 'deposito', '') IN ('PEC', 'ALM'))`,
            [pedidoId, almoxNoWms]
        );

        let atualizados = 0;
        for (const item of itens) {
            const alocadoNaReserva = quantidadePorSku.get(item.sku);
            if (!alocadoNaReserva) continue;
            const novaQuantidade = Math.min(Math.max(item.quantidade_separada, alocadoNaReserva), item.quantidade_x);
            if (novaQuantidade <= item.quantidade_separada) continue;

            await pool.query(
                `UPDATE itens_pedido
                 SET quantidade_separada = $2, status = CASE WHEN $2 >= quantidade_x THEN 'completo' ELSE 'parcial' END
                 WHERE id = $1`,
                [item.id, novaQuantidade]
            );
            console.log(
                `[zenerp] Pedido ${pedidoId}: item ${item.sku} já tinha ${novaQuantidade}/${item.quantidade_x} ` +
                `alocado na reserva ${reservationId} (provavelmente almoxarifado) - atualizado sem precisar bipar.`
            );
            atualizados += 1;
        }

        if (atualizados > 0) {
            // CORRECAO 17/09/2026 (pedido 43488, ver comentario do passo 6
            // em separacao-erp.js pro caso completo): trocado o
            // SELECT+UPDATE separados por 1 UPDATE atomico so, com o
            // "todos completos" resolvido dentro do proprio WHERE (NOT
            // EXISTS) - fecha a janela em que esse ciclo do poller podia
            // ler um item de OUTRO pedido/bipagem transitoriamente
            // 'completo' (ainda nao confirmado no Zen) e avancar a etapa
            // por engano.
            await pool.query(
                `UPDATE pedidos SET etapa_separacao = 'estoque_alocado'
                 WHERE id = $1 AND etapa_separacao = 'reserva_iniciada'
                 AND NOT EXISTS (SELECT 1 FROM itens_pedido WHERE pedido_id = $1 AND status <> 'completo')`,
                [pedidoId]
            );
        }

        return { atualizados };
    } catch (erro) {
        console.warn(
            `[zenerp] Falha ao sincronizar alocação já feita pro pedido ${pedidoId} (reserva ${reservationId}) - segue sem mudar nada:`,
            erro?.response?.data || erro.message
        );
        return { atualizados: 0, erro: true };
    }
}

// Confere de verdade, direto no pickingOrder (nao na reserva), se um
// pedido que sumiu da lista de "abertos" ainda existe no Zen e, se
// existir, com qual status. Existe (09/09/2026) porque a reserva
// pode sair do status APPROVED por um motivo que nao tem nada a ver
// com o pedido estar concluido - confirmado pelo usuario: pedido com
// peca do almoxarifado, onde o time de la mexe na propria reserva no
// Zen antes da gente sequer abrir o pedido aqui, tambem tira a
// reserva de APPROVED, mesmo o pedido continuando 'pendente' (nunca
// tocado) aqui e ainda precisando ser separado/finalizado. O
// pickingOrder tem um status proprio, independente da reserva -
// confirmado na propria tela do Zen (`material/pickingOrder?iq=status!=FINISHED`,
// o filtro que a grade de "pedidos em aberto" usa).
//
// Estendida em 22/09/2026: antes só devolvia um booleano (encerrado
// ou não, considerando só status==='FINISHED'). Passou a devolver
// também SE O PEDIDO EXISTE, porque "não existe mais" (revertido no
// Zen, confirmado pelo usuário: "não aparece mais... como se nunca
// tivesse existido") é uma situação diferente de "existe e está
// FINISHED" (concluído por lá) - ver limparPedidosEncerradosNoErp
// logo abaixo, que agora trata as duas separadamente.
async function consultarStatusPickingOrderNoZen(numeroErp) {
    const resposta = await require('./erp').ordensSeparacao.listar({ q: `id==${numeroErp}` });
    const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
    return { existe: lista.length > 0, status: lista[0]?.status ?? null };
}

// Reconcilia a fila local com o que o ZenERP diz que está aberto
// agora. O polling sempre foi só de inserção (nunca removia nada),
// então um pedido que é finalizado ou revertido/cancelado direto no
// ZenERP - fora do fluxo do coletor - ficava pra sempre na fila de
// "Aguardando iniciar reserva", mesmo não existindo mais (ou já
// tendo sido concluído) como pedido aberto no ERP. Aqui
// reaproveitamos a lista de pickingOrders já buscada nesse mesmo
// ciclo (sem chamada extra nenhuma ao ZenERP) pra achar os
// CANDIDATOS a sair da fila - pedido local, ainda não finalizado por
// aqui, cujo número não aparece mais entre os pedidos abertos do ERP
// - e so confirma de verdade (ver consultarStatusPickingOrderNoZen
// acima) antes de marcar, distinguindo dois desfechos:
// - pickingOrder não existe mais no Zen -> 'revertido_no_zen'
//   (alguém desfez a ordem lá - a mesma situação que
//   verificarPedidosRevertidosNoZen, mais abaixo, detecta pra
//   pedido já em andamento; aqui é o caso do pedido nunca tocado).
// - pickingOrder existe e está 'FINISHED' -> 'processado_externamente'
//   (time processou fora do nosso sistema, sem reverter nada).
// Qualquer outro status (existe mas não é FINISHED, ou a consulta
// falhou) - mantém 'pendente', mais seguro sumir tarde da fila do
// que sumir cedo demais (o operador nunca mais acha o pedido pra
// finalizar).
//
// IMPORTANTE: só faz esse cruzamento pra pedidos em 'pendente' (ou
// seja, que a GENTE ainda nao tocou). A consulta ao ZenERP que gera
// "pickingOrders" so traz reservas com status APPROVED - assim que
// o proprio coletor inicia a reserva (iniciar-reserva), o status no
// ZenERP vira STARTED e o pedido some dessa lista naturalmente, sem
// ter sido cancelado nem finalizado por ninguem. Antes essa funcao
// comparava TODOS os pedidos ainda nao concluidos (incluindo
// reserva_iniciada, estoque_alocado etc.) contra essa lista, e
// acabava marcando como "processado_externamente" - sumindo da fila -
// pedidos que estavam ativamente sendo separados aqui mesmo. (Pedido
// já em andamento tem sua própria verificação de reversão, separada -
// ver verificarPedidosRevertidosNoZen, mais abaixo.)
async function limparPedidosEncerradosNoErp(pickingOrders) {
    const numerosAbertosNoErp = new Set(pickingOrders.map((p) => String(p.id)));

    const { rows: pendentesLocais } = await pool.query(
        `SELECT id, numero_erp FROM pedidos
         WHERE etapa_separacao = 'pendente'
         AND reservation_id IS NOT NULL
         AND outgoing_list_id IS NOT NULL
         AND perfil_separacao_codigo IN (SELECT codigo FROM perfis_separacao)`
    );

    const candidatos = pendentesLocais.filter((p) => !numerosAbertosNoErp.has(String(p.numero_erp)));
    if (candidatos.length === 0) {
        return { encerrados: 0, revertidos: 0 };
    }

    const encerrados = [];
    const revertidos = [];
    for (const candidato of candidatos) {
        let situacao;
        try {
            situacao = await consultarStatusPickingOrderNoZen(candidato.numero_erp);
        } catch (erro) {
            console.warn(
                `[zenerp] Falha ao confirmar situação real do pedido ${candidato.numero_erp} - mantendo na fila por precaucao:`,
                erro?.response?.data || erro.message
            );
            continue;
        }

        if (!situacao.existe) {
            revertidos.push(candidato);
        } else if (situacao.status === 'FINISHED') {
            encerrados.push(candidato);
        }
    }

    if (encerrados.length > 0) {
        await pool.query(
            `UPDATE pedidos SET etapa_separacao = 'processado_externamente' WHERE id = ANY($1)`,
            [encerrados.map((p) => p.id)]
        );
        console.log(
            `[zenerp] ${encerrados.length} pedido(s) não aparecem mais como abertos no ZenERP (concluídos por lá) - ` +
            `removido(s) da fila de separação (${encerrados.map((p) => p.numero_erp).join(', ')}).`
        );
    }

    if (revertidos.length > 0) {
        await pool.query(
            `UPDATE pedidos SET etapa_separacao = 'revertido_no_zen', etapa_antes_reversao = 'pendente' WHERE id = ANY($1)`,
            [revertidos.map((p) => p.id)]
        );
        console.log(
            `[zenerp] ${revertidos.length} pedido(s) não existem mais no ZenERP (revertidos por lá) - ` +
            `removido(s) da fila de separação (${revertidos.map((p) => p.numero_erp).join(', ')}).`
        );
    }

    return { encerrados: encerrados.length, revertidos: revertidos.length };
}

// ------------------------------------------------------------
// Detecta pedido REVERTIDO no ZenERP (alguém mexeu direto lá e
// desfez a ordem) que continua em andamento aqui - fechando o
// buraco pedido pelo usuário em 22/09/2026: "O sistema está
// trazendo na lista de ordem de separação, pedidos que foram
// revertidos no zen e não existe mais."
//
// Por que isso não era coberto por nada que já existia:
// - limparPedidosEncerradosNoErp (acima) só cobre etapa='pendente'
//   (pedido nunca tocado aqui) DE PROPÓSITO - ver o comentário
//   dela: pedido já em andamento sai naturalmente da lista de
//   pickingOrders (que só traz reserva APPROVED) assim que o
//   próprio coletor avança a reserva pra STARTED, e isso não é
//   reversão nenhuma.
// - Só que isso também significa que pedido em reserva_iniciada em
//   diante nunca tinha NENHUMA verificação de reversão - se
//   alguém revertesse o pedido no Zen no meio do processo, ele
//   ficava preso pra sempre na fila daqui.
//
// Decisão confirmada com o usuário: roda dentro do ciclo automático
// de 5 em 5 min (executarCiclo, chamado pelo cron do Supabase em
// /erp/cron), em vez de a cada "atualizar" do colaborador no
// coletor - pra não multiplicar chamada ao ZenERP por refresh
// (mesmo motivo do incidente de esgotamento do pool de conexão
// desta semana).
//
// Como decide se foi revertido - confirmado com o usuário como o
// pedido reverte de verdade lá: "quando é revertido, simplesmente
// não aparece mais aquele pedido na tela do zen, como se nunca
// tivesse existido". Ou seja, não é questão de adivinhar algum
// status de "cancelado"/"revertido" na reserva - é o PRÓPRIO
// pickingOrder que some do Zen. Por isso a verificação é direta:
// mesma consulta que pickingOrderRealmenteEncerrado (acima) já usa
// pra confirmar pedido 'pendente' encerrado externamente
// (`/material/pickingOrder?q=id==X`) - se a lista vier vazia, o
// pedido não existe mais no Zen, então foi revertido. Se a consulta
// falhar (rede/timeout), mantém o pedido na fila por precaução -
// mais seguro sumir tarde da fila do que sumir cedo demais (mesmo
// princípio de pickingOrderRealmenteEncerrado). Existe a rota de
// admin "POST /separacao-erp/reabrir-revertidos" pra desfazer um
// falso positivo (ver separacao-erp.js), restaurando a etapa que o
// pedido tinha antes (guardada em etapa_antes_reversao).

// Etapas em andamento que a verificação abaixo cobre com uma query
// própria (sem reaproveitar a lista de pickingOrders do ciclo, ao
// contrário de limparPedidosEncerradosNoErp) - 'pendente' fica de
// fora de propósito, tratado separadamente por
// limparPedidosEncerradosNoErp acima (assim evita uma chamada ao Zen
// por pedido pendente a cada ciclo, já que pra esses dá pra saber
// sem chamada extra se ainda estão na lista de abertos).
const ETAPAS_VERIFICAR_REVERSAO = [
    'reserva_iniciada',
    'estoque_alocado',
    'reserva_finalizada',
    'romaneio_finalizado',
    'volume_definido',
];

// Etapas em que o WMS já finalizou a reserva no Zen (ver verificarPedidosRevertidosNoZen).
const ETAPAS_WMS_JA_FINALIZOU_RESERVA = ['reserva_finalizada', 'romaneio_finalizado', 'volume_definido'];

// Todas as etapas que podem estar guardadas em etapa_antes_reversao
// (usada por POST /reabrir-revertidos em separacao-erp.js pra saber
// se um valor ali é restaurável) - inclui 'pendente' porque
// limparPedidosEncerradosNoErp (acima) também marca revertido_no_zen,
// partindo de pedido 'pendente'.
const ETAPAS_RESTAURAVEIS = [...ETAPAS_VERIFICAR_REVERSAO, 'pendente'];

// Consulta "crua" (deixa o erro estourar) - existe separada da
// versão com fallback abaixo porque quem chama de cada lugar precisa
// de um comportamento diferente quando a consulta falha: pra MARCAR
// como revertido (verificarPedidosRevertidosNoZen, abaixo) o seguro
// é assumir que ainda existe (não marca à toa); já pra REABRIR um
// pedido já marcado (POST /reabrir-revertidos em separacao-erp.js)
// o seguro é o oposto - não desfazer a marca sem ter certeza de que
// o pedido voltou a existir de verdade. Reaproveita
// consultarStatusPickingOrderNoZen (acima) - mesma consulta.
async function consultarPickingOrderNoZen(numeroErp) {
    const { existe } = await consultarStatusPickingOrderNoZen(numeroErp);
    return existe;
}

async function pedidoAindaExisteNoZen(numeroErp) {
    try {
        return await consultarPickingOrderNoZen(numeroErp);
    } catch (erro) {
        console.warn(
            `[zenerp] Falha ao confirmar se o pedido ${numeroErp} ainda existe no ZenERP - mantendo na fila por precaução:`,
            erro?.response?.data || erro.message
        );
        return true; // não deu pra confirmar - assume que ainda existe, por precaução (não marca como revertido à toa)
    }
}

// CORREÇÃO 28/09/2026: até aqui, esta função só detectava REVERSÃO
// (pickingOrder deixou de existir no Zen) - pedido em andamento aqui
// que na verdade já tinha sido CONCLUÍDO direto no Zen (pickingOrder
// existe, status 'FINISHED') não caía em nenhum caso e ficava preso
// pra sempre na fila (pedido 44626, "Reserva iniciada" há dias,
// enquanto no Zen já estava tudo feito - "Esse OS já foi feita pelo
// zen, ela deve sumir da listagem"). Era exatamente o mesmo gap que
// limparPedidosEncerradosNoErp (acima) já resolve pra pedido
// 'pendente' (existe+FINISHED -> processado_externamente,
// não existe -> revertido_no_zen) - só que aqui, pra pedido já em
// andamento, só o segundo caso era tratado. Passa a usar
// consultarStatusPickingOrderNoZen (mesma consulta, já traz os dois
// dados de uma vez) e distinguir os dois desfechos, igual à outra
// função.
async function verificarPedidosRevertidosNoZen() {
    const { rows } = await pool.query(
        `SELECT id, numero_erp, etapa_separacao FROM pedidos
         WHERE etapa_separacao = ANY($1)
         AND reservation_id IS NOT NULL
         AND perfil_separacao_codigo IN (SELECT codigo FROM perfis_separacao)`,
        [ETAPAS_VERIFICAR_REVERSAO]
    );

    let revertidos = 0;
    let processadosExternamente = 0;
    for (const pedido of rows) {
        let situacao;
        try {
            situacao = await consultarStatusPickingOrderNoZen(pedido.numero_erp);
        } catch (erro) {
            console.warn(
                `[zenerp] Falha ao confirmar situação real do pedido ${pedido.numero_erp} - mantendo na fila por precaucao:`,
                erro?.response?.data || erro.message
            );
            continue; // não deu pra confirmar - mantém como está, por precaução
        }

        if (situacao.existe && situacao.status !== 'FINISHED') continue; // ainda aberto/em andamento no Zen, nada a fazer

        // CORREÇÃO 09/10/2026 (pedido 44857: separado inteiro no WMS e rotulado
        // "Liberado direto no Zen"): a partir de 'reserva_finalizada' foi o
        // PRÓPRIO WMS que finalizou a reserva no Zen (reservationOpFinish), então
        // a ordem aparecer como FINISHED lá é o esperado - não significa que
        // alguém concluiu por fora. Nessas etapas o pedido segue o fluxo daqui
        // (romaneio, volume, nota, embarque). Só 'reserva_iniciada' e
        // 'estoque_alocado' continuam sendo tratadas como concluídas por fora.
        // Reverter este comportamento: PROCESSADO_EXTERNAMENTE_SEM_TRAVA=1 na Vercel.
        if (
            situacao.existe &&
            ETAPAS_WMS_JA_FINALIZOU_RESERVA.includes(pedido.etapa_separacao) &&
            process.env.PROCESSADO_EXTERNAMENTE_SEM_TRAVA !== '1'
        ) {
            continue;
        }

        if (!situacao.existe) {
            const resultado = await pool.query(
                `UPDATE pedidos SET etapa_separacao = 'revertido_no_zen', etapa_antes_reversao = etapa_separacao
                 WHERE id = $1 AND etapa_separacao = $2`,
                [pedido.id, pedido.etapa_separacao]
            );
            if (resultado.rowCount > 0) {
                revertidos++;
                console.log(
                    `[zenerp] Pedido ${pedido.numero_erp} não existe mais no ZenERP (estava em '${pedido.etapa_separacao}' aqui) - revertido, removido da fila de separação.`
                );
            }
        } else {
            // Existe e está FINISHED: foi concluído direto no Zen, sem
            // reverter nada - não guarda etapa_antes_reversao (não é um
            // caso pra "reabrir", igual ao mesmo desfecho já tratado em
            // limparPedidosEncerradosNoErp pra pedido pendente).
            const resultado = await pool.query(
                `UPDATE pedidos SET etapa_separacao = 'processado_externamente'
                 WHERE id = $1 AND etapa_separacao = $2`,
                [pedido.id, pedido.etapa_separacao]
            );
            if (resultado.rowCount > 0) {
                processadosExternamente++;
                console.log(
                    `[zenerp] Pedido ${pedido.numero_erp} já está FINISHED no ZenERP (estava em '${pedido.etapa_separacao}' aqui) - concluído por fora, removido da fila de separação.`
                );
            }
        }
    }
    return { revertidos, processadosExternamente };
}

// 19/10/2026 (serial #120575, pedido 45846): pedido em 'nota_liberada' (nota emitida, aguardando
// conferencia/embarque) cuja ordem foi cancelada no Zen nunca era marcado como revertido, porque
// verificarPedidosRevertidosNoZen so olha ate 'volume_definido' - os seriais ficavam presos 'separado'.
// Aqui, pra 'nota_liberada', so o desfecho "pickingOrder NAO existe mais no Zen" importa: marca
// 'revertido_no_zen' (a devolucao dos seriais roda logo depois, lib/devolucao-pedido-cancelado.js).
// Existe (qualquer status, inclusive FINISHED que e o esperado depois da nota) ou consulta falhou ->
// nao mexe em nada. Nao entra em ETAPAS_RESTAURAVEIS de proposito (reabrir um pedido com itens
// ja devolvidos deixaria o pedido incoerente). Examina uma janela rotativa por ciclo pra nao
// sobrecarregar o Zen. Nunca lanca erro. Desligar: VERIFICAR_REVERSAO_NOTA_LIBERADA_DESLIGADO=1.
const JANELA_NOTA_LIBERADA = 40;
let cursorNotaLiberada = 0;
async function verificarNotasLiberadasCanceladasNoZen() {
    try {
        if (process.env.VERIFICAR_REVERSAO_NOTA_LIBERADA_DESLIGADO === '1') return { desligado: true };
        const { rows } = await pool.query(
            `SELECT id, numero_erp FROM pedidos
             WHERE etapa_separacao = 'nota_liberada' AND numero_erp IS NOT NULL
             ORDER BY id`
        );
        if (rows.length === 0) return { revertidos: 0 };
        if (cursorNotaLiberada >= rows.length) cursorNotaLiberada = 0;
        const janela = rows.slice(cursorNotaLiberada, cursorNotaLiberada + JANELA_NOTA_LIBERADA);
        cursorNotaLiberada += JANELA_NOTA_LIBERADA;

        let revertidos = 0;
        for (const pedido of janela) {
            let situacao;
            try {
                situacao = await consultarStatusPickingOrderNoZen(pedido.numero_erp);
            } catch (erro) {
                continue; // nao deu pra confirmar - mantem como esta
            }
            if (situacao.existe) continue;
            const resultado = await pool.query(
                `UPDATE pedidos SET etapa_separacao = 'revertido_no_zen', etapa_antes_reversao = 'nota_liberada'
                 WHERE id = $1 AND etapa_separacao = 'nota_liberada'`,
                [pedido.id]
            );
            if (resultado.rowCount > 0) {
                revertidos++;
                console.log(`[zenerp] Pedido ${pedido.numero_erp} (nota liberada aqui) nao existe mais no ZenERP - revertido, seriais voltam pro picking.`);
            }
        }
        return { revertidos };
    } catch (erro) {
        console.error('[zenerp] Falha ao verificar notas liberadas canceladas no Zen (nao critico):', erro.message);
        return { erro: true };
    }
}

// Preenche as tags de transportadora e cliente (pedidos.transportadora_nome
// e pedidos.cliente_nome) pras telas de Separação e Conferência de
// embarque (transportadora pedida em 27/09/2026; cliente estendido
// em 28/09/2026 - "trazer o nome do cliente na tela de separação e
// conferência, igual tem nas telas de recebimento e devolução"). So
// CONSULTA (obterTransportadoraEClienteAtual, em lib/transportadora.js
// - nunca decide/grava nada sozinho), e roda aqui dentro do ciclo de
// polling em vez de a cada abertura de tela, pelo mesmo motivo ja
// aplicado no "pedido revertido" (verificarPedidosRevertidosNoZen,
// acima): evita multiplicar chamada no ZenERP toda vez que alguem so
// abre uma lista.
//
// Os dois campos vem do MESMO pedido de venda (1 unica consulta ao
// ZenERP por pedido, ver obterTransportadoraEClienteAtual) - por isso
// um pedido entra nesse backfill se QUALQUER um dos dois ainda
// estiver faltando, e so grava (COALESCE) o que realmente veio dessa
// vez, sem sobrescrever um campo que outra fonte ja tinha preenchido
// (ex.: transportadora ja cacheada pelo byproduct das rotas de
// impressao, so falta o cliente).
//
// require() aqui dentro (nao no topo do arquivo) de proposito -
// lib/transportadora.js ja importa zenErpGet/zenErpPost DESTE
// arquivo, entao importar lib/transportadora.js la em cima criaria
// dependencia circular (module.exports daqui ainda nao existiria na
// hora que transportadora.js fosse carregado).
//
// LIMIT 30 por ciclo: o teto e so pra nao estourar de chamada no
// ZenERP se um dia acumular muito pedido sem esses dados ainda
// (normalmente e so pedido novo, 1 por vez) - o resto fica pro
// proximo ciclo (3-5 min depois).
async function preencherTransportadoraEClientePendentes() {
    const { obterTransportadoraEClienteAtual } = require('./lib/transportadora');

    const { rows } = await pool.query(
        `SELECT id, numero_erp FROM pedidos
         WHERE (transportadora_nome IS NULL OR cliente_nome IS NULL)
         AND reservation_id IS NOT NULL
         AND etapa_separacao NOT IN ('embarque_liberado', 'processado_externamente', 'concluido_no_erp', 'revertido_no_zen')
         ORDER BY criado_em DESC
         LIMIT 30`
    );

    let atualizados = 0;
    for (const pedido of rows) {
        const { transportadoraNome, clienteNome } = await obterTransportadoraEClienteAtual(pedido.numero_erp);
        if (!transportadoraNome && !clienteNome) continue;
        await pool.query(
            `UPDATE pedidos SET
                transportadora_nome = COALESCE($1, transportadora_nome),
                cliente_nome = COALESCE($2, cliente_nome)
             WHERE id = $3`,
            [transportadoraNome, clienteNome, pedido.id]
        );
        atualizados++;
    }
    if (atualizados > 0) {
        console.log(`[transportadora] ${atualizados} pedido(s) com transportadora e/ou cliente preenchido(s) no ciclo de polling.`);
    }
    return atualizados;
}

// ------------------------------------------------------------
// TRANSPORTADORA FIXA POR PERFIL (30/11/2026, pedido do Dhiefferton: Suporte e Lojinha "tudo correio"):
// pedido desses perfis que ainda está na fila com outra transportadora (ex.: impresso antes da regra)
// é corrigido sozinho no Zen, sem precisar reimprimir. Usa a mesma regra da impressão
// (prepararTransportadora): "cliente retira"/"time boxer entrega" continua indo como Próprio.
// Cada pedido é tentado no máximo 1 vez por hora; até 10 por ciclo.
// ------------------------------------------------------------
const tentativasTranspPerfil = new Map();
async function corrigirTransportadoraPorPerfil() {
    const { prepararTransportadora, TRANSPORTADORA_POR_PERFIL } = require('./lib/transportadora');
    const perfis = Object.keys(TRANSPORTADORA_POR_PERFIL || {});
    if (!perfis.length) return 0;
    const { rows } = await pool.query(
        `SELECT id, numero_erp, perfil_separacao_codigo, transportadora_nome FROM pedidos
          WHERE perfil_separacao_codigo = ANY($1::text[])
            AND reservation_id IS NOT NULL
            AND etapa_separacao NOT IN ('nota_liberada', 'embarque_liberado', 'processado_externamente', 'concluido_no_erp', 'revertido_no_zen')
            AND transportadora_nome IS NOT NULL AND transportadora_nome <> 'Proprio'
          ORDER BY criado_em DESC LIMIT 40`, [perfis]);
    let corrigidos = 0, tentados = 0;
    for (const pedido of rows) {
        const alvo = String(TRANSPORTADORA_POR_PERFIL[pedido.perfil_separacao_codigo] || '').toLowerCase();
        if (!alvo || String(pedido.transportadora_nome).toLowerCase().includes(alvo)) continue;
        const ultima = tentativasTranspPerfil.get(pedido.id) || 0;
        if (Date.now() - ultima < 60 * 60 * 1000) continue;
        if (tentados >= 10) break;
        tentados++;
        tentativasTranspPerfil.set(pedido.id, Date.now());
        const r = await prepararTransportadora(pedido.numero_erp);
        if (r?.aplicado && r.transportadoraNome) {
            await pool.query(`UPDATE pedidos SET transportadora_nome = $1 WHERE id = $2`, [r.transportadoraNome, pedido.id]);
            corrigidos++;
        }
    }
    if (corrigidos > 0) console.log(`[transportadora] ${corrigidos} pedido(s) de perfil com transportadora fixa corrigido(s) no Zen.`);
    return corrigidos;
}

// ------------------------------------------------------------
// ORDENS INICIADAS POR FORA (28/10/2026, ordem 48358): o almoxarifado inicia a reserva direto no
// Zen (reservation.status vira STARTED) antes do WMS importar a ordem. Como o polling so busca
// reservas APPROVED, essas ordens nunca chegavam na tela de Separacao. Agora tambem importa as
// STARTED recentes que o WMS ainda nao tem (nunca mexe em ordem que ja existe aqui, em nenhuma etapa).
//   - janela: IMPORTAR_INICIADAS_JANELA_DIAS (1 a 30, padrao 3) - evita puxar ordem antiga esquecida aberta no Zen
//   - desligar: IMPORTAR_INICIADAS_DESLIGADO=1 na Vercel
// Entra como 'pendente'; ao tocar em "iniciar reserva" o fluxo existente reconhece que ja esta STARTED
// (chamarComVerificacao) e a alocacao ja feita no Zen e sincronizada (sincronizarAlocacaoJaFeita).
// ------------------------------------------------------------
async function importarPickingOrderSeNovo(pickingOrder) {
    const pedido = await montarPedidoCompleto(pickingOrder);
    const resultado = await gravarPedido(pedido);
    if (resultado.status === 'gravado') {
        console.log(`[zenerp] pedido ${resultado.numeroErp} (reserva ja iniciada no Zen) importado com ${resultado.itensGravados + resultado.itensExternos} item(ns).`);
        await sincronizarAlocacaoJaFeita(resultado.pedidoId, pedido.reservationId);
    }
    return resultado;
}

async function importarIniciadasNoZen() {
    if (process.env.IMPORTAR_INICIADAS_DESLIGADO === '1') return { desligado: true };
    try {
        const { rows: perfis } = await pool.query(`SELECT codigo FROM perfis_separacao ORDER BY codigo`);
        if (perfis.length === 0) return { importadas: 0 };
        const filtro = `reservation.status==STARTED;(${perfis.map((r) => `pickingProfile.code==${r.codigo}`).join(',')})`;
        const dias = Math.min(30, Math.max(1, Number(process.env.IMPORTAR_INICIADAS_JANELA_DIAS) || 3));
        const limite = Date.now() - dias * 24 * 60 * 60 * 1000;

        let todos = [];
        for (let pagina = 0; pagina < 5; pagina++) {
            const resposta = await require('./erp').ordensSeparacao.listar({ q: filtro, max: 100, offset: pagina * 100 });
            const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
            todos = todos.concat(lista);
            if (lista.length < 100) break;
        }
        const recentes = todos.filter((po) => {
            const quando = Date.parse(po.date);
            return po.status !== 'FINISHED' && !Number.isNaN(quando) && quando >= limite;
        });
        if (recentes.length === 0) return { importadas: 0 };

        const existentes = new Set(
            (await pool.query(`SELECT numero_erp FROM pedidos WHERE numero_erp = ANY($1)`, [recentes.map((p) => String(p.id))])).rows.map((r) => r.numero_erp)
        );
        const novos = recentes.filter((p) => !existentes.has(String(p.id))).slice(0, 20);
        let importadas = 0;
        for (const po of novos) {
            try {
                const r = await importarPickingOrderSeNovo(po);
                if (r.status === 'gravado') importadas += 1;
            } catch (erro) {
                console.warn(`[zenerp] nao consegui importar a ordem iniciada ${po.id}:`, erro?.response?.data || erro.message);
            }
        }
        return { importadas };
    } catch (erro) {
        console.warn('[zenerp] falha ao buscar ordens iniciadas por fora (nao critico):', erro?.response?.data || erro.message);
        return { erro: erro.message };
    }
}

// Importa UMA ordem pelo numero (bipar o QR / digitar na Separacao quando ela ainda nao esta no WMS).
// So aceita perfil cadastrado, reserva APPROVED ou STARTED e ordem nao finalizada; nunca mexe em ordem ja existente.
async function importarOrdemPorNumero(numeroErp) {
    if (!/^\d{1,10}$/.test(String(numeroErp))) return { status: 'invalido' };
    const { rowCount } = await pool.query(`SELECT 1 FROM pedidos WHERE numero_erp = $1`, [String(numeroErp)]);
    if (rowCount > 0) return { status: 'ja_existia' };
    const resposta = await require('./erp').ordensSeparacao.listar({ q: `id==${numeroErp}` });
    const lista = Array.isArray(resposta.data) ? resposta.data : resposta.data?.data || [];
    const po = lista[0];
    if (!po) return { status: 'nao_existe_no_zen' };
    const { rows: perfis } = await pool.query(`SELECT 1 FROM perfis_separacao WHERE codigo = $1`, [po.pickingProfile?.code ?? null]);
    if (perfis.length === 0) return { status: 'perfil_nao_cadastrado', perfil: po.pickingProfile?.code ?? null };
    let statusReserva = po.reservation?.status;
    if (!statusReserva && po.reservation?.id) {
        statusReserva = (await require('./erp').reservas.porId(po.reservation.id)).data?.status;
    }
    if (po.status === 'FINISHED' || !['APPROVED', 'STARTED'].includes(statusReserva)) return { status: 'nao_aberta', statusReserva: statusReserva ?? null };
    const r = await importarPickingOrderSeNovo(po);
    return { status: r.status };
}

async function executarCiclo() {
    console.log(`[zenerp] Consultando pedidos abertos...`);
    try {
        const pickingOrders = await buscarPickingOrders();

        if (pickingOrders.length === 0) {
            console.log('[zenerp] Nenhum pedido aberto encontrado.');
        } else {
            console.log(`[zenerp] ${pickingOrders.length} pedido(s) aberto(s) encontrado(s).`); const numerosExistentes = new Set((await pool.query(`SELECT numero_erp FROM pedidos WHERE numero_erp = ANY($1)`, [pickingOrders.map((p) => String(p.id))])).rows.map((r) => r.numero_erp)); const pickingOrdersNovos = pickingOrders.filter((p) => !numerosExistentes.has(String(p.id))); console.log(`[zenerp] ${pickingOrdersNovos.length} pedido(s) novo(s) pra processar (${pickingOrders.length - pickingOrdersNovos.length} ja existiam).`);

            for (const pickingOrder of pickingOrdersNovos) {
                const pedido = await montarPedidoCompleto(pickingOrder);
                const resultado = await gravarPedido(pedido);

                if (resultado.status === 'gravado') {
                    const sufixoExternos = resultado.itensExternos > 0
                        ? ` (${resultado.itensExternos} deles separado(s) por fora - almoxarifado)`
                        : '';
                    console.log(
                        `[zenerp] pedido ${resultado.numeroErp} gravado com ${resultado.itensGravados + resultado.itensExternos} item(ns)${sufixoExternos}.`
                    );
                    await sincronizarAlocacaoJaFeita(resultado.pedidoId, pedido.reservationId);
                } else if (resultado.status === 'sem_itens') {
                    console.log(`[zenerp] pedido ${resultado.numeroErp} sem itens válidos, ignorado.`);
                } else {
                    console.log(`[zenerp] pedido ${resultado.numeroErp} já existia, ignorado.`);
                }
            }
        }

        // Ordens iniciadas direto no Zen (reserva STARTED) que o WMS ainda nao tem (nunca lanca erro).
        await importarIniciadasNoZen();

        // Item que chegou sem cadastro no WMS e o produto foi cadastrado depois: religa e volta a pedir bipe (nunca lança).
        await religarItensSemCadastro();

        // Lojinha/Suporte: reenvia ao Boxer Operações o aviso de separação concluída que falhou (nunca lança).
        await require('./lib/operacoes-lojinha').reenviarPendentes();
        await require('./lib/operacoes-entrega').reenviarPendentes();

        // Almoxarifado: endereço no Zen do que foi guardado e ficou pendente (RECEBIMENTO -> PE.../PEC). Nunca lança.
        await require('./lib/almox-zen').processarMovimentosZen({ orcamentoMs: 10000 });

        // Roda sempre - mesmo quando pickingOrders veio vazio, já que
        // uma resposta vazia do ZenERP é tão confiável quanto uma
        // resposta com itens (significa "nenhum pedido aberto mesmo").
        await limparPedidosEncerradosNoErp(pickingOrders);

        // Idem: verifica reversão de pedido já em andamento,
        // independente do que veio (ou não) em pickingOrders - essa
        // verificação consulta a reserva de cada pedido diretamente,
        // não depende da lista de pickingOrders buscada acima.
        await verificarPedidosRevertidosNoZen();

        // Idem pra pedido em 'nota_liberada' (ver comentario da funcao).
        await verificarNotasLiberadasCanceladasNoZen();

        // Pedido cancelado/revertido no Zen: devolve os seriais já bipados nele pro picking
        // (19/10/2026, ver lib/devolucao-pedido-cancelado.js). Nunca lança erro.
        await require('./lib/devolucao-pedido-cancelado').varrerPedidosCancelados(pool);

        // Retoma as baixas de estoque (perfil que termina na reserva) que pararam no meio - romaneio, volumes
        // e nota com perfil "Baixa estoque" (21/10/2026, ver lib/baixa-estoque.js). Nunca lança erro.
        await require('./lib/baixa-estoque').concluirBaixasPendentes(pool, { zenErpGet, zenErpPost });

        // Idem: preenche as tags de transportadora e cliente dos
        // pedidos que ainda nao tem (best effort, nunca lanca erro -
        // ver comentario da funcao acima).
        await preencherTransportadoraEClientePendentes();
        await corrigirTransportadoraPorPerfil().catch((e) => console.error('[transportadora] correção por perfil:', e.message));
        // Tempos de separação/conferência para as planilhas Pedidos e Conferência (via Boxer Operações). Nunca lança.
        await require('./lib/operacoes-tempos').enviarTemposPendentes();
    } catch (erro) {
        console.error('[zenerp] Erro no ciclo de polling:', erro.response?.data || erro.message);
    }
}

// ------------------------------------------------------------
// Ponto de entrada chamado pelo index.js no boot da API.
// Só liga o polling se as variáveis do ZenERP estiverem
// configuradas - senão a API sobe normal, sem essa parte.
// ------------------------------------------------------------
function iniciarPollingZenErp() {
    const obrigatorias = ['ZENERP_AUTH_BASE_URL', 'ZENERP_BASE_URL', 'ZENERP_TENANT', 'ZENERP_USERNAME', 'ZENERP_PASSWORD'];
    const faltando = obrigatorias.filter((chave) => !process.env[chave]);

    if (faltando.length > 0) {
        console.log(`[zenerp] Polling desligado - faltam variáveis: ${faltando.join(', ')}`);
        return;
    }

    console.log(`[zenerp] Polling ligado, a cada ${process.env.POLL_INTERVAL_MINUTES || 3} minuto(s).`);
    executarCiclo();
    setInterval(executarCiclo, POLL_INTERVAL_MS);
}

module.exports = {
    iniciarPollingZenErp, zenErpGet, zenErpPost, executarCiclo, buscarItensDoPedido, importarOrdemPorNumero, importarIniciadasNoZen,
    limparPedidosEncerradosNoErp, sincronizarAlocacaoJaFeita, verificarPedidosRevertidosNoZen, verificarNotasLiberadasCanceladasNoZen,
    pedidoAindaExisteNoZen, consultarPickingOrderNoZen, ETAPAS_VERIFICAR_REVERSAO, ETAPAS_RESTAURAVEIS,
    preencherTransportadoraEClientePendentes,
    corrigirTransportadoraPorPerfil,
};
