const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const crypto = require('crypto');
const Quota = require('../models/Quota');
const Raffle = require('../models/Raffle');
const User = require('../models/User');
const Order = require('../models/Order');
const { activeGateway, gatewayOf, serviceFor, processorNotice } = require('../services/paymentGateway');
const { reservationMs, closeOrder, releaseOrderQuotas, RESERVATION_MINUTES } = require('../services/reservationService');
const { assertCanOrder, isOfferedQuantity, QUANTITY_STEP, MAX_QUOTAS_PER_ORDER } = require('../services/orderLimits');
const { audit } = require('../utils/audit');
const { raiseAlert } = require('../utils/securityAlert');
const { normalizeCpf, isValidCpf } = require('../utils/cpf');
const { refundAmount } = require('../utils/money');
const { pickRandomAvailable } = require('../services/randomQuotas');

const httpError = (status, message) => Object.assign(new Error(message), { status });

// Assinatura do webhook da AlphaHub: HMAC-SHA256 (hex) do corpo BRUTO, com o
// segredo do webhook (whsec_...). Vem em X-Webhook-Signature (ou no alias
// X-Signature, ou em X-Hub-Signature-256 no formato "sha256=<hex>").
const readSignature = (headers) => {
    const direct = headers['x-webhook-signature'] || headers['x-signature'];
    if (direct) return String(direct);
    const hub = headers['x-hub-signature-256'];
    return hub ? String(hub).replace(/^sha256=/i, '') : '';
};

const verifyWebhookSignature = (rawBody, signatureHeader, secret) => {
    if (!signatureHeader || !rawBody) return false;

    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const received = Buffer.from(String(signatureHeader).trim().toLowerCase());
    const expectedBuf = Buffer.from(expected);

    // timingSafeEqual lança erro se os tamanhos forem diferentes
    return received.length === expectedBuf.length && crypto.timingSafeEqual(received, expectedBuf);
};

// @desc    Cria um pedido: reserva as cotas, gera o PIX e salva o pedido
// @route   POST /api/payment/create-order
// @access  Private
const createOrder = asyncHandler(async (req, res) => {
    const { raffleId } = req.body;
    const quantity = Number(req.body.quantity);
    const userId = req.user._id;

    if (typeof raffleId !== 'string' || !mongoose.Types.ObjectId.isValid(raffleId)) {
        res.status(400);
        throw new Error('Rifa inválida');
    }
    if (!Number.isInteger(quantity) || quantity <= 0) {
        res.status(400);
        throw new Error('Quantidade de cotas inválida');
    }
    if (quantity > MAX_QUOTAS_PER_ORDER) {
        res.status(400);
        throw new Error(`O máximo por pedido é ${MAX_QUOTAS_PER_ORDER.toLocaleString('pt-BR')} cotas`);
    }

    const raffle = await Raffle.findById(raffleId);
    if (!raffle || !raffle.isActive || raffle.status !== 'active') {
        res.status(404);
        throw new Error('Rifa não encontrada ou não está disponível para compra');
    }

    // Só as quantidades que o site oferece (pacotes ou de 10 em 10). Outra
    // quantidade só chega alterando o pedido por fora do site: vira alarme.
    if (quantity % QUANTITY_STEP !== 0) {
        // Contar as cotas livres é caro numa rifa grande: só quando não é um pacote
        const offered = isOfferedQuantity(raffle, quantity, Infinity)
            || isOfferedQuantity(raffle, quantity, await Quota.countDocuments({ raffleId: raffle._id, status: 'available' }));
        if (!offered) {
            raiseAlert('quantidade_fora_das_opcoes', { req, user: req.user, detail: `${quantity} cota(s) na rifa ${raffle._id}` });
            res.status(400);
            throw new Error(`Escolha um dos pacotes ou uma quantidade de ${QUANTITY_STEP} em ${QUANTITY_STEP} cotas.`);
        }
    }

    // Gateway que vai gerar este PIX (PAYMENT_GATEWAY no Render). Fica gravado no pedido.
    const gateway = activeGateway();
    const gatewayService = serviceFor(gateway);

    // Valor mínimo do PIX no gateway: avisa antes de reservar qualquer cota
    const minPix = gatewayService.MIN_PIX_AMOUNT;
    if (Math.round(raffle.pricePerQuota * quantity * 100) / 100 < minPix) {
        const minQuotas = Math.ceil(minPix / raffle.pricePerQuota - 1e-9);
        res.status(400);
        throw new Error(`O valor mínimo do PIX é ${minPix.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}. Escolha pelo menos ${minQuotas} cotas.`);
    }

    // O gateway exige o CPF do pagador. Ele é pedido na primeira compra e
    // guardado no cadastro (só depois de o PIX ser gerado com ele).
    const buyer = await User.findById(userId).select('+cpf name email phone');
    if (!buyer) {
        res.status(401);
        throw new Error('Conta não encontrada');
    }
    let cpf = buyer.cpf || null;
    const typedCpf = req.body.cpf !== undefined && req.body.cpf !== null && req.body.cpf !== '';
    if (typedCpf) {
        if (typeof req.body.cpf !== 'string' || !isValidCpf(req.body.cpf)) {
            res.status(400);
            throw new Error('CPF inválido. Confira os números digitados.');
        }
        cpf = normalizeCpf(req.body.cpf);
    }
    if (!cpf) {
        return res.status(400).json({
            success: false,
            code: 'CPF_REQUIRED',
            message: 'Informe seu CPF para gerar o PIX (exigência do banco).',
        });
    }

    // Limites por pedido e por conta (contra robôs que reservam e não pagam)
    try {
        await assertCanOrder({ userId, raffle, quantity });
    } catch (error) {
        if (error.status === 429) console.warn(`[pedido] limite atingido: usuário ${userId}, rifa ${raffle._id}, ${quantity} cota(s)`);
        res.status(error.status || 500);
        throw error;
    }

    // Um pedido em aberto por cliente em cada rifa: ao pedir de novo, o PIX
    // anterior (não pago) é cancelado e suas cotas voltam ao estoque.
    const previous = await Order.find({ userId, raffleId: raffle._id, status: 'pending' }).select('_id');
    for (const { _id } of previous) {
        await closeOrder(_id, 'cancelled');
    }

    // O valor é sempre calculado no servidor a partir do preço da rifa.
    const unitPrice = raffle.pricePerQuota;
    const amount = Math.round(unitPrice * quantity * 100) / 100;
    const orderId = new mongoose.Types.ObjectId();
    const expiresAt = new Date(Date.now() + reservationMs());

    // ---------- Etapa 1: reserva (só banco, transação curta) ----------
    // Com muita gente comprando ao mesmo tempo, o MongoDB recusa na hora uma das
    // compras que disputam a mesma cota (WriteConflict). Como esta etapa não
    // fala com o gateway, é seguro repetir: o cliente não vê erro à toa.
    let numbers;
    for (let attempt = 1; ; attempt += 1) {
        const session = await mongoose.startSession();
        try {
            session.startTransaction();

            // A rifa pode ter sido encerrada/sorteada entre a 1ª leitura e agora
            const stillOpen = await Raffle.exists({ _id: raffle._id, isActive: true, status: 'active' }).session(session);
            if (!stillOpen) throw httpError(409, 'As vendas desta rifa foram encerradas');

            // Sorteia os números entre os disponíveis (nunca em sequência)
            const availableQuotas = await pickRandomAvailable(raffle, quantity, session);

            if (availableQuotas.length < quantity) {
                throw httpError(409, `Restam apenas ${availableQuotas.length} cotas disponíveis`);
            }

            const result = await Quota.updateMany(
                { _id: { $in: availableQuotas.map((q) => q._id) }, status: 'available' },
                { $set: { status: 'reserved', reservationTimestamp: new Date(), ownerId: userId, orderId } },
                { session }
            );
            if (result.modifiedCount !== quantity) {
                throw Object.assign(new Error('cotas mudaram durante a reserva'), { retry: true });
            }

            numbers = availableQuotas.map((q) => q.number).sort();
            // transactionId fica vazio até o gateway responder (etapa 2)
            await Order.create([{
                _id: orderId, userId, raffleId: raffle._id, quantity, unitPrice, amount,
                numbers, status: 'pending', gateway, transactionId: null, expiresAt,
            }], { session });

            await session.commitTransaction();
            break;
        } catch (error) {
            if (session.inTransaction()) await session.abortTransaction().catch(() => {});

            const transient = error.retry || error.code === 112
                || (typeof error.hasErrorLabel === 'function' && error.hasErrorLabel('TransientTransactionError'));
            if (transient && attempt < 5) {
                await new Promise((r) => setTimeout(r, 15 * attempt + Math.random() * 40));
                continue;
            }
            if (transient) {
                res.status(409);
                throw new Error('Muitas pessoas comprando ao mesmo tempo. Tente novamente em alguns segundos.');
            }
            if (error.code === 11000) {
                res.status(409);
                throw new Error('Você já tem um pedido sendo gerado para esta rifa. Aguarde alguns segundos.');
            }
            res.status(error.status || 500);
            throw error;
        } finally {
            await session.endSession();
        }
    }

    // ---------- Etapa 2: PIX (gateway chamado UMA única vez) ----------
    let pix;
    try {
        pix = await gatewayService.generatePixPayment({
            amount,
            customer: { name: buyer.name, email: buyer.email, phone: buyer.phone, document: cpf },
            productName: `Rifa: ${raffle.title}`.slice(0, 120),
            productDescription: `${quantity} cota(s) - pedido ${orderId}`,
            orderId,
            quantity,
            // O QR Code vale o mesmo tempo da reserva dos números
            expiresInSeconds: Math.round((expiresAt.getTime() - Date.now()) / 1000),
        });
    } catch (error) {
        // Sem PIX não existe pedido: as cotas voltam ao estoque na hora
        await closeOrder(orderId, 'cancelled').catch(() => {});
        // Gateway recusando ou fora do ar (ex.: "Vendas suspensas", domínio caído):
        // ninguém consegue comprar. Alarme no painel (um só, mesmo com vários clientes).
        if (error.gatewayReason || (error.status || 502) >= 500) {
            raiseAlert('gateway_recusou_pix', {
                ip: 'gateway',
                detail: `${gateway}: ${error.gatewayReason || 'falha ao gerar o PIX (gateway fora do ar ou recusando; veja o log do servidor)'}`
                    + `${error.gatewayStatus ? ` (HTTP ${error.gatewayStatus})` : ''}. Os clientes não conseguem gerar PIX.`,
            });
        }
        res.status(error.status || 502);
        throw error;
    }

    // QR em base64 só é guardado se for razoável (alguns gateways mandam imagens enormes)
    const qr = typeof pix.pixQRCode === 'string' && pix.pixQRCode.length <= 200000 ? pix.pixQRCode : null;
    // A transação é gravada mesmo se o pedido já tiver sido fechado: um pagamento que
    // chegue depois precisa achar o pedido (para entregar ou mandar para reembolso).
    const saved = await Order.findOneAndUpdate(
        { _id: orderId },
        { $set: { transactionId: String(pix.transactionId), pixCopyPaste: String(pix.pixCopyPaste), pixQRCode: qr } },
        { returnDocument: 'after' }
    );
    // Fechado enquanto o PIX era gerado (o cliente pediu outro, ou as vendas encerraram):
    // este código não reserva nenhum número, então não vai para o cliente pagar.
    if (!saved || saved.status !== 'pending') {
        if (gateway === 'efi') gatewayService.cancelCharge(String(pix.transactionId)).catch(() => {});
        res.status(409);
        throw new Error('Este pedido foi cancelado antes de o PIX ficar pronto (você pediu outro ou as vendas encerraram). Confira em "Meus números" ou tente de novo.');
    }
    if (typedCpf && buyer.cpf !== cpf) {
        await User.updateOne({ _id: userId }, { $set: { cpf } });
    }

    res.status(200).json({
        success: true,
        orderId: orderId.toString(),
        pixQRCode: pix.pixQRCode,
        pixCopyPaste: pix.pixCopyPaste,
        transactionId: pix.transactionId,
        reservedQuotaNumbers: numbers,
        totalAmount: amount,
        expiresAt,
        reservationMinutes: RESERVATION_MINUTES,
        // Aviso que o gateway exige mostrar antes do pagamento (PushinPay)
        processorNotice: processorNotice(gateway),
    });
});

// Status de pedido da AlphaHub: pending, approved, failed, expired, med,
// med_cancelled, chargeback, refunded.
const PAID_STATUSES = new Set(['approved']);
const FAILED_STATUSES = new Set(['failed', 'expired', 'cancelled']);
// Dinheiro devolvido (ou bloqueado por MED) depois de aprovado: as cotas são retiradas.
const REFUND_STATUSES = new Set(['refunded', 'chargeback', 'med']);
// MED encerrado a favor do vendedor: o dinheiro fica, mas as cotas já foram
// retiradas no "med". Não há devolução automática: o admin resolve à mão.
const MED_CANCELLED = 'med_cancelled';

// Entrega as cotas de um pedido pago (idempotente e atômico).
//  - Só com as VENDAS ABERTAS (rifa ativa; o admin encerra as vendas desativando a rifa).
//    Pagamento que chega com as vendas encerradas não recebe número nenhum, nem
//    os que estavam reservados: vai inteiro para a lista de reembolso. Antes, a
//    reserva feita antes do fechamento era entregue mesmo paga DEPOIS do resultado
//    da Loteria — dava para reservar, ver o resultado e pagar só se ganhasse.
//  - Números ainda reservados para o pedido: entregues.
//  - Reserva expirada: os mesmos números (se livres) ou substitutos sorteados.
//  - Pedido estornado (refunded): nunca é entregue de novo, nem com webhook repetido.
const deliverOrder = async (orderId, transactionId) => {
    const session = await mongoose.startSession();
    let summary = null;
    try {
        await session.withTransaction(async () => {
            summary = null;
            const order = await Order.findById(orderId).session(session);
            if (!order) throw httpError(404, 'Pedido não encontrado');
            if (order.status === 'paid') {
                summary = { alreadyPaid: true, order };
                return;
            }
            if (order.status === 'refunded') {
                summary = { refunded: true, order };
                return;
            }

            const raffle = await Raffle.findById(order.raffleId).session(session);
            const salesOpen = Boolean(raffle) && raffle.status === 'active' && raffle.isActive;
            const base = { raffleId: order.raffleId };
            const sellTo = { $set: { status: 'sold', ownerId: order.userId, orderId: order._id }, $unset: { reservationTimestamp: 1 } };
            let delivered = 0;

            if (!salesOpen) {
                // Solta qualquer reserva que ainda exista deste pedido
                await releaseOrderQuotas(order, session);
                console.error(`[webhook] pedido ${order._id} pago com as vendas encerradas (ou rifa sorteada/excluída) — reembolsar o cliente`);
            } else {
                // 1) Números ainda reservados para ESTE pedido
                const reserved = await Quota.updateMany(
                    {
                        ...base,
                        number: { $in: order.numbers },
                        status: 'reserved',
                        ownerId: order.userId,
                        $or: [{ orderId: order._id }, { orderId: { $exists: false } }],
                    },
                    sellTo,
                    { session }
                );
                delivered = reserved.modifiedCount;
            }

            // 2) Reserva expirou: os mesmos números, se ainda estiverem livres
            if (salesOpen && delivered < order.quantity) {
                const same = await Quota.updateMany(
                    { ...base, number: { $in: order.numbers }, status: 'available' },
                    sellTo,
                    { session }
                );
                delivered += same.modifiedCount;
            }

            // 3) Alguns foram vendidos para outra pessoa: sorteia substitutos
            const replaced = [];
            const missing = order.quantity - delivered;
            if (missing > 0 && salesOpen) {
                const pool = await Quota.aggregate([
                    { $match: { raffleId: order.raffleId, status: 'available' } },
                    { $sample: { size: missing } },
                    { $project: { _id: 1, number: 1 } },
                ]).session(session);
                if (pool.length) {
                    const extra = await Quota.updateMany(
                        { _id: { $in: pool.map((q) => q._id) }, status: 'available' },
                        sellTo,
                        { session }
                    );
                    if (extra.modifiedCount !== pool.length) {
                        throw httpError(409, 'Conflito ao entregar as cotas; o gateway deve reenviar o webhook');
                    }
                    delivered += extra.modifiedCount;
                    replaced.push(...pool.map((q) => q.number));
                }
            }

            order.status = 'paid';
            order.paidAt = new Date();
            if (!order.transactionId && transactionId) order.transactionId = transactionId;
            order.replacedNumbers = replaced.sort();
            order.shortfall = order.quantity - delivered;
            await order.save({ session });

            if (delivered > 0) {
                const value = Math.round(delivered * order.unitPrice * 100) / 100;
                const user = await User.findById(order.userId).session(session);
                const firstTimeInRaffle = Boolean(user)
                    && !user.participatedRaffles.some((p) => String(p.raffleId) === String(order.raffleId));
                if (user) await user.addRaffleParticipation(order.raffleId, delivered, value);
                await Raffle.updateOne(
                    { _id: order.raffleId },
                    { $inc: { totalRevenue: value, totalParticipants: firstTimeInRaffle ? 1 : 0 } },
                    { session }
                );
            }

            summary = { alreadyPaid: false, order, delivered, replaced };
        });
    } finally {
        await session.endSession();
    }
    return summary;
};

// Estorno (devolução do PIX / MED / chargeback) informado pelo gateway.
// Antes: o status "refunded" era ignorado e o cliente ficava com as cotas
// (podendo até ganhar) sem ter pago. Agora as cotas DESTE pedido voltam ao
// estoque, as estatísticas são corrigidas e o pedido fica "refunded" para sempre.
// Rifa já sorteada: o resultado não é alterado (as cotas ficam congeladas), mas
// o caso é registrado — e, se o estorno for do número vencedor, sai um alerta.
const revokeOrder = async (orderId) => {
    const session = await mongoose.startSession();
    let summary = null;
    try {
        await session.withTransaction(async () => {
            summary = null;
            const order = await Order.findById(orderId).session(session);
            if (!order) throw httpError(404, 'Pedido não encontrado');
            if (order.status === 'refunded') {
                summary = { alreadyRefunded: true, order };
                return;
            }

            const wasPaid = order.status === 'paid';
            const raffle = await Raffle.findById(order.raffleId).session(session);
            const frozen = Boolean(raffle) && raffle.status === 'completed';
            let revoked = 0;
            let winnerHit = false;

            if (!wasPaid) {
                // Ainda não entregue: só solta a reserva
                await releaseOrderQuotas(order, session);
            } else if (!frozen) {
                // Cotas deste pedido (vínculo orderId). Cotas antigas sem vínculo:
                // os números do pedido que ainda estão com o mesmo dono.
                const result = await Quota.updateMany(
                    {
                        raffleId: order.raffleId,
                        status: 'sold',
                        $or: [
                            { orderId: order._id },
                            {
                                orderId: { $exists: false },
                                ownerId: order.userId,
                                number: { $in: [...order.numbers, ...(order.replacedNumbers || [])] },
                            },
                        ],
                    },
                    { $set: { status: 'available' }, $unset: { ownerId: 1, orderId: 1, reservationTimestamp: 1 } },
                    { session }
                );
                revoked = result.modifiedCount;
            } else if (raffle.winningNumber) {
                const winnerQuota = await Quota.findOne({ raffleId: raffle._id, number: raffle.winningNumber }).session(session);
                winnerHit = Boolean(winnerQuota) && (
                    String(winnerQuota.orderId || '') === String(order._id)
                    || (!winnerQuota.orderId && String(winnerQuota.ownerId) === String(order.userId)
                        && [...order.numbers, ...(order.replacedNumbers || [])].includes(raffle.winningNumber))
                );
            }

            if (wasPaid) {
                const delivered = Math.max(0, order.quantity - (order.shortfall || 0));
                const value = Math.round(delivered * order.unitPrice * 100) / 100;
                if (delivered > 0) {
                    await Raffle.updateOne({ _id: order.raffleId }, { $inc: { totalRevenue: -value } }, { session });
                    await User.updateOne(
                        { _id: order.userId, 'participatedRaffles.raffleId': order.raffleId },
                        {
                            $inc: {
                                totalQuotasPurchased: -delivered,
                                totalSpent: -value,
                                'participatedRaffles.$.quotasPurchased': -delivered,
                                'participatedRaffles.$.totalSpent': -value,
                            },
                        },
                        { session }
                    );
                }
            }

            order.status = 'refunded';
            order.refundedAt = new Date();
            order.revokedCount = revoked;
            await order.save({ session });
            summary = { alreadyRefunded: false, order, wasPaid, revoked, frozen, winnerHit };
        });
    } finally {
        await session.endSession();
    }
    return summary;
};

// @desc    Webhook de confirmação de pagamento
// @route   POST /api/payment/webhook
// @access  Public (protegido pela assinatura HMAC do gateway)
const handleWebhook = asyncHandler(async (req, res) => {
    const secret = process.env.ALPHAHUB_WEBHOOK_SECRET;
    if (!secret) {
        console.error('[webhook] ALPHAHUB_WEBHOOK_SECRET não configurado');
        res.status(500);
        throw new Error('Webhook não configurado');
    }

    // Camada extra (opcional): só aceita os IPs informados em ALPHAHUB_WEBHOOK_IPS
    // (a AlphaHub não publica uma lista; só preencha se ela fornecer).
    const allowedIps = (process.env.ALPHAHUB_WEBHOOK_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean);
    const callerIp = String(req.ip || '').replace(/^::ffff:/, '');
    if (allowedIps.length && !allowedIps.includes(callerIp)) {
        console.warn(`[webhook] IP não autorizado: ${callerIp}`);
        raiseAlert('webhook_ip_nao_autorizado', { req, detail: `IP ${callerIp} fora de ALPHAHUB_WEBHOOK_IPS.` });
        res.status(403);
        throw new Error('Origem do webhook não autorizada');
    }

    if (!verifyWebhookSignature(req.rawBody, readSignature(req.headers), secret)) {
        console.warn(`[webhook] assinatura inválida vinda de ${req.ip}`);
        // Alguém tentando "confirmar" um PIX que não pagou. (Se TODO pagamento verdadeiro
        // cair aqui, o ALPHAHUB_WEBHOOK_SECRET do Render está diferente do da AlphaHub.)
        const tx = req.body && req.body.order && typeof req.body.order.transaction_code === 'string' ? req.body.order.transaction_code.slice(0, 80) : '';
        raiseAlert('webhook_forjado', {
            req,
            detail: `Confirmação de pagamento com assinatura ${readSignature(req.headers) ? 'ERRADA' : 'AUSENTE'}${tx ? ` (transação ${tx})` : ''}. Nada foi entregue. Se for o gateway de verdade, confira o ALPHAHUB_WEBHOOK_SECRET.`,
        });
        res.status(401);
        throw new Error('Assinatura do webhook inválida');
    }

    // Formato: { event, order: { transaction_code, status, amount, ... }, timestamp }
    const body = req.body || {};
    const event = String(body.event || '').toLowerCase();
    if (event.startsWith('withdrawal.')) {
        return res.status(200).json({ success: true, message: 'Evento de saque ignorado' });
    }
    const payload = body.order || {};
    const transactionId = payload.transaction_code;
    const status = String(payload.status || event).toLowerCase();

    if (!transactionId || !status) {
        res.status(400);
        throw new Error('Payload do webhook inválido');
    }

    // O pedido é localizado no NOSSO banco. Números e cliente nunca vêm do payload.
    const order = await Order.findOne({ transactionId: String(transactionId) });
    if (!order) {
        console.warn(`[webhook] pedido não encontrado (transaction_code=${transactionId}, status=${status})`);
        res.status(404);
        throw new Error('Pedido não encontrado');
    }

    if (status === MED_CANCELLED) {
        const detail = `pedido ${order._id} (${order.status}): MED encerrado a favor do vendedor — o dinheiro ficou, mas as cotas foram retiradas no MED. Resolver com o cliente.`;
        console.error(`[webhook] ${detail}`);
        audit('med_cancelado', { req, status: 200, detail });
        return res.status(200).json({ success: true, message: 'MED cancelado registrado' });
    }

    if (REFUND_STATUSES.has(status)) {
        const result = await revokeOrder(order._id);
        if (result.alreadyRefunded) {
            return res.status(200).json({ success: true, message: 'Estorno já processado anteriormente' });
        }
        const detail = `pedido ${order._id}: ${result.wasPaid ? `${result.revoked} cota(s) devolvida(s) ao estoque` : 'reserva liberada'}`
            + `${result.frozen ? ' — rifa já sorteada, resultado mantido' : ''}${result.winnerHit ? ' — ATENÇÃO: ESTORNO DO NÚMERO VENCEDOR' : ''}`;
        (result.winnerHit ? console.error : console.warn)(`[webhook] estorno (${status}) ${detail}`);
        audit('pagamento_estornado', { req, status: 200, detail });
        return res.status(200).json({ success: true, message: `Estorno registrado: ${detail}` });
    }
    if (FAILED_STATUSES.has(status)) {
        const closed = await closeOrder(order._id, 'cancelled');
        // Pedido já pago recebendo "cancelado": não retira cotas sem um status de
        // estorno explícito (alguns gateways mandam "expired" para o QR já pago).
        if (!closed && order.status === 'paid') {
            console.warn(`[webhook] status "${status}" recebido para o pedido ${order._id} já pago — nada alterado; confira no gateway se houve estorno`);
        }
        return res.status(200).json({ success: true, message: `Pagamento ${status}: ${closed ? 'pedido cancelado' : 'nada a cancelar'}` });
    }
    if (!PAID_STATUSES.has(status)) {
        return res.status(200).json({ success: true, message: `Status recebido: ${status}` });
    }

    // O valor pago (em reais, ex.: "149.90") precisa vir do gateway e cobrir o
    // pedido. O preço é sempre o do NOSSO banco.
    const rawPaid = payload.amount;
    const paid = rawPaid === undefined || rawPaid === null || rawPaid === '' ? NaN : Number(rawPaid);
    if (!Number.isFinite(paid)) {
        console.error(`[webhook] pagamento do pedido ${order._id} sem valor válido (${rawPaid}) — NÃO entregue`);
        res.status(422);
        throw new Error('Webhook sem o valor pago');
    }
    if (paid + 0.009 < order.amount) {
        console.error(`[webhook] valor pago (${paid}) menor que o do pedido ${order._id} (${order.amount})`);
        audit('pagamento_valor_menor', { req, status: 409, detail: `pedido ${order._id}: pago ${paid}, devido ${order.amount}` });
        raiseAlert('pagamento_valor_menor', { req, detail: `Pedido ${order._id}: pago R$ ${paid}, devido R$ ${order.amount}. Cotas NÃO entregues.` });
        res.status(409);
        throw new Error('Valor pago menor que o valor do pedido');
    }

    const result = await deliverOrder(order._id, String(transactionId));
    if (result.alreadyPaid) {
        return res.status(200).json({ success: true, message: 'Pagamento já processado anteriormente' });
    }
    if (result.refunded) {
        console.warn(`[webhook] aprovação recebida para o pedido ${order._id} já estornado — ignorada`);
        return res.status(200).json({ success: true, message: 'Pedido estornado: aprovação ignorada' });
    }
    if (result.order.shortfall > 0) {
        console.error(`[webhook] ATENÇÃO: pedido ${order._id} pago mas faltaram ${result.order.shortfall} cota(s) — reembolsar o cliente`);
    }

    res.status(200).json({
        success: true,
        message: `Pagamento confirmado: ${result.delivered} cota(s) vendida(s)`,
    });
});

// ===================== PushinPay =====================
// Status da PushinPay: created (aguardando), paid, expired/canceled. Estorno e
// MED não têm formato documentado: os nomes abaixo cobrem as variações comuns;
// qualquer outro aviso ligado a um pedido vira alarme para o admin conferir.
const PP_PAID = new Set(['paid', 'approved', 'completed']);
const PP_PENDING = new Set(['created', 'pending', 'waiting']);
const PP_FAILED = new Set(['expired', 'canceled', 'cancelled', 'failed']);
const PP_REFUND = new Set(['refunded', 'refund', 'chargeback', 'med', 'estornado', 'devolvido', 'reversed', 'infraction', 'infracao']);

// Compara segredos sem vazar o tamanho/tempo (hash dos dois lados)
const sameSecret = (a, b) => {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
};

// Valor do cabeçalho sem o "embrulho": aspas, espaços e "Bearer"/"Token" na
// frente (às vezes repetido: o painel pode acrescentar o próprio "Bearer").
// Continua exigindo o segredo EXATO.
const unwrapSecret = (value) => {
    let s = String(value || '').trim().replace(/^["']+|["']+$/g, '').trim();
    for (let i = 0; i < 3; i += 1) s = s.replace(/^(Bearer|Token)\s*[:=]?\s+/i, '').trim();
    return s.replace(/^["']+|["']+$/g, '').trim();
};

// O segredo pode vir no cabeçalho (opção "Usar Authorization" do painel da
// PushinPay) ou na URL da cobrança (?token=..., montada pelo próprio sistema).
const pushinpayTokenOk = (req, expected) => {
    const fromHeader = unwrapSecret(req.headers.authorization);
    const fromQuery = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const fromCustom = unwrapSecret(req.headers['x-webhook-token']);
    return sameSecret(fromHeader, expected) || sameSecret(fromQuery, expected) || sameSecret(fromCustom, expected);
};

// Diagnóstico do cabeçalho recebido, SEM revelar o valor (para o alarme):
// tamanho, se começa com "Bearer" e se contém o segredo certo em outro formato.
const describeAuthHeader = (req, expected) => {
    const auth = String(req.headers.authorization || '');
    if (!auth) return 'sem cabeçalho Authorization';
    const parts = [`Authorization com ${auth.length} caractere(s)`];
    if (/^\s*bearer\b/i.test(auth)) parts.push(/^\s*bearer\s+bearer\b/i.test(auth) ? 'começa com "Bearer Bearer"' : 'começa com "Bearer"');
    parts.push(auth.includes(expected) ? 'CONTÉM o segredo certo (formato diferente)' : `NÃO contém o segredo certo (o certo tem ${expected.length} caracteres, sem contar o "Bearer ")`);
    return parts.join(', ');
};

// @desc    Webhook da PushinPay (mudança de status de uma cobrança)
// @route   POST /api/payment/webhook/pushinpay
// @access  Public (protegido pelo segredo PUSHINPAY_WEBHOOK_TOKEN)
const handlePushinpayWebhook = asyncHandler(async (req, res) => {
    const expected = process.env.PUSHINPAY_WEBHOOK_TOKEN;
    if (!expected) {
        console.error('[webhook pushinpay] PUSHINPAY_WEBHOOK_TOKEN não configurado');
        res.status(500);
        throw new Error('Webhook não configurado');
    }
    if (!pushinpayTokenOk(req, expected)) {
        const id = req.body && (req.body.id || req.body.transaction_id);
        console.warn(`[webhook pushinpay] segredo ${req.headers.authorization || req.query.token ? 'ERRADO' : 'AUSENTE'} vindo de ${req.ip}`);
        raiseAlert('webhook_forjado', {
            req,
            detail: `Aviso de pagamento PushinPay com segredo ${req.headers.authorization || req.query.token ? 'ERRADO' : 'AUSENTE'}${id ? ` (transação ${String(id).slice(0, 80)})` : ''} [${describeAuthHeader(req, expected)}]. Nada foi entregue. Se for a PushinPay de verdade, confira o PUSHINPAY_WEBHOOK_TOKEN no Render e o "Authorization" do webhook no painel da PushinPay.`,
        });
        res.status(401);
        throw new Error('Webhook não autorizado');
    }

    // JSON ou formulário; alguns envios vêm dentro de "data"
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const p = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : body;
    const transactionId = p.id || p.transaction_id || p.transactionId;
    const status = String(p.status || p.event || body.event || body.type || '').toLowerCase();

    // Teste do painel da PushinPay ("a URL deverá retornar HTTP 200") ou aviso
    // sem transação: confirma o recebimento e não faz nada.
    if (!transactionId) {
        console.log(`[webhook pushinpay] aviso sem transação recebido (status "${status || '-'}") — respondido 200`);
        return res.status(200).json({ success: true, message: 'Recebido' });
    }

    // O pedido é localizado no NOSSO banco. Números e cliente nunca vêm do aviso.
    const order = await Order.findOne({ transactionId: String(transactionId) });
    if (!order) {
        // Transação de outro sistema na mesma conta (ou teste): 200 para a PushinPay não reenviar
        console.warn(`[webhook pushinpay] transação ${String(transactionId).slice(0, 80)} não é de nenhum pedido (status ${status || '-'})`);
        return res.status(200).json({ success: true, message: 'Transação não encontrada neste site' });
    }
    if (gatewayOf(order) !== 'pushinpay') {
        console.warn(`[webhook pushinpay] pedido ${order._id} é do gateway ${gatewayOf(order)} — aviso ignorado`);
        return res.status(200).json({ success: true, message: 'Pedido de outro gateway' });
    }

    if (PP_REFUND.has(status)) {
        const result = await revokeOrder(order._id);
        if (result.alreadyRefunded) {
            return res.status(200).json({ success: true, message: 'Estorno já processado anteriormente' });
        }
        const detail = `pedido ${order._id}: ${result.wasPaid ? `${result.revoked} cota(s) devolvida(s) ao estoque` : 'reserva liberada'}`
            + `${result.frozen ? ' — rifa já sorteada, resultado mantido' : ''}${result.winnerHit ? ' — ATENÇÃO: ESTORNO DO NÚMERO VENCEDOR' : ''}`;
        (result.winnerHit ? console.error : console.warn)(`[webhook pushinpay] estorno (${status}) ${detail}`);
        audit('pagamento_estornado', { req, status: 200, detail: `PushinPay ${status}: ${detail}` });
        return res.status(200).json({ success: true, message: `Estorno registrado: ${detail}` });
    }
    if (PP_FAILED.has(status)) {
        const closed = await closeOrder(order._id, 'cancelled');
        // Pedido já pago recebendo "cancelado": não retira cotas sem estorno explícito
        if (!closed && order.status === 'paid') {
            console.warn(`[webhook pushinpay] status "${status}" recebido para o pedido ${order._id} já pago — nada alterado; confira no painel da PushinPay`);
            raiseAlert('pagamento_evento_desconhecido', {
                ip: 'gateway',
                detail: `PushinPay avisou "${status}" para o pedido ${order._id}, que já estava PAGO. Nada foi alterado: confira no painel da PushinPay se houve estorno ou MED.`,
            });
        }
        return res.status(200).json({ success: true, message: `Pagamento ${status}: ${closed ? 'pedido cancelado' : 'nada a cancelar'}` });
    }
    if (PP_PENDING.has(status)) {
        return res.status(200).json({ success: true, message: `Status recebido: ${status}` });
    }
    if (!PP_PAID.has(status)) {
        // Ex.: aviso de MED num formato que o sistema não conhece: o admin confere à mão
        raiseAlert('pagamento_evento_desconhecido', {
            ip: 'gateway',
            detail: `PushinPay mandou "${status || 'sem status'}" para o pedido ${order._id} (${order.status}). Nada foi alterado: confira no painel da PushinPay.`,
        });
        return res.status(200).json({ success: true, message: `Status recebido: ${status || '-'}` });
    }

    // Pago: o valor (em CENTAVOS) precisa cobrir o pedido. O preço é o do NOSSO banco.
    const cents = Number(p.value ?? p.amount);
    if (!Number.isFinite(cents)) {
        console.error(`[webhook pushinpay] pagamento do pedido ${order._id} sem valor válido (${p.value}) — NÃO entregue`);
        res.status(422);
        throw new Error('Webhook sem o valor pago');
    }
    const paid = cents / 100;
    if (paid + 0.009 < order.amount) {
        console.error(`[webhook pushinpay] valor pago (${paid}) menor que o do pedido ${order._id} (${order.amount})`);
        audit('pagamento_valor_menor', { req, status: 409, detail: `pedido ${order._id}: pago ${paid}, devido ${order.amount}` });
        raiseAlert('pagamento_valor_menor', { req, detail: `Pedido ${order._id} (PushinPay): pago R$ ${paid}, devido R$ ${order.amount}. Cotas NÃO entregues.` });
        res.status(409);
        throw new Error('Valor pago menor que o valor do pedido');
    }

    const result = await deliverOrder(order._id, String(transactionId));
    if (result.alreadyPaid) {
        return res.status(200).json({ success: true, message: 'Pagamento já processado anteriormente' });
    }
    if (result.refunded) {
        console.warn(`[webhook pushinpay] aprovação recebida para o pedido ${order._id} já estornado — ignorada`);
        return res.status(200).json({ success: true, message: 'Pedido estornado: aprovação ignorada' });
    }
    if (result.order.shortfall > 0) {
        console.error(`[webhook pushinpay] ATENÇÃO: pedido ${order._id} pago mas faltaram ${result.order.shortfall} cota(s) — reembolsar o cliente`);
    }
    res.status(200).json({ success: true, message: `Pagamento confirmado: ${result.delivered} cota(s) vendida(s)` });
});

// ===================== Efí =====================
// Status da cobrança (cob) na Efí: ATIVA (aguardando), CONCLUIDA (paga),
// REMOVIDA_PELO_USUARIO_RECEBEDOR / REMOVIDA_PELO_PSP (cancelada).
// A PROVA de pagamento é sempre a consulta à Efí com o certificado da conta;
// o aviso (webhook) só faz o sistema consultar na hora.
const EFI_PAID = new Set(['concluida']);
const EFI_FAILED = new Set(['removida_pelo_usuario_recebedor', 'removida_pelo_psp']);

// Confere UM pedido da Efí (pendente, ou fechado há pouco — pagou no último
// segundo) e aplica o resultado. Devolve o que aconteceu (para log/teste).
const checkEfiOrder = async (order, { force = false } = {}) => {
    const key = `efi:${order.transactionId}`;
    const now = Date.now();
    if (!force && now - (lastGatewayCheck.get(key) || 0) < GATEWAY_CHECK_MS.efi) return 'wait';
    rememberCheck(key, now);
    const tx = await serviceFor('efi').getTransaction(order.transactionId).catch(() => null);
    if (!tx) {
        // Efí fora do ar, certificado vencido ou credencial trocada: quem pagar agora
        // não é confirmado. Três falhas seguidas viram alarme.
        efiFailStreak += 1;
        if (efiFailStreak >= EFI_FAILS_ALERT) {
            raiseAlert('gateway_sem_resposta', {
                ip: 'gateway',
                detail: `Efí: ${efiFailStreak} consultas seguidas sem resposta. PIX já pagos ficam aguardando e são confirmados sozinhos quando a Efí voltar a responder. Se demorar, confira o certificado e as credenciais (log do servidor).`,
            });
        }
        return 'sem resposta';
    }
    efiFailStreak = 0;

    // Pedido fechado, com o prazo do PIX já vencido há um tempo: o que a Efí responde
    // agora é definitivo e ele sai da conferência automática (só um pagamento muda isso).
    if (['expired', 'cancelled'].includes(order.status) && now > order.expiresAt.getTime() + EFI_FINAL_MARGIN_MS
        && !(EFI_PAID.has(tx.status) && tx.amount + 0.009 >= order.amount)) {
        await Order.updateOne({ _id: order._id }, { $set: { gatewayFinalCheckAt: new Date() } });
    }
    if (tx.status === 'not_found') return 'nao encontrada';

    // Reembolso só das cotas que faltaram (lista de reembolsos): o cliente fica com as
    // que recebeu. Antes, devolver 3 cotas retirava também as 7 que ele pagou.
    const missingValue = refundAmount(order);
    const onlyMissing = order.shortfall > 0 && order.shortfall < order.quantity && tx.refundedAmount <= missingValue + 0.009;
    if (order.status === 'paid' && tx.refundedAmount > 0 && onlyMissing) {
        if (tx.refundedAmount + 0.009 >= missingValue && !order.missingRefundedAt) {
            await Order.updateOne({ _id: order._id }, { $set: { missingRefundedAt: new Date() } });
            audit('reembolso_parcial', { status: 200, detail: `Efí: pedido ${order._id}: R$ ${tx.refundedAmount.toFixed(2)} devolvido(s) pelas ${order.shortfall} cota(s) que faltaram` });
        }
        return 'reembolso parcial';
    }

    // Pix devolvido (estorno pelo app da Efí ou MED): as cotas do pedido são retiradas
    if (order.status === 'paid' && tx.refundedAmount > 0) {
        const result = await revokeOrder(order._id);
        if (!result.alreadyRefunded) {
            const detail = `pedido ${order._id}: Pix devolvido (R$ ${tx.refundedAmount.toFixed(2)}) — ${result.revoked} cota(s) devolvida(s) ao estoque`
                + `${result.frozen ? ' — rifa já sorteada, resultado mantido' : ''}${result.winnerHit ? ' — ATENÇÃO: ESTORNO DO NÚMERO VENCEDOR' : ''}`;
            console.warn(`[efi] ${detail}`);
            audit('pagamento_estornado', { status: 200, detail: `Efí: ${detail}` });
            raiseAlert('pagamento_devolvido', { ip: 'gateway', detail: `Efí: ${detail}` });
        }
        return 'estornado';
    }
    if (order.status === 'paid' || order.status === 'refunded') return 'nada';

    if (EFI_PAID.has(tx.status)) {
        if (tx.amount + 0.009 < order.amount) {
            console.error(`[efi] cobrança ${order.transactionId} paga com R$ ${tx.amount}, mas o pedido ${order._id} é R$ ${order.amount} — NÃO entregue`);
            raiseAlert('pagamento_valor_menor', { ip: 'gateway', detail: `Pedido ${order._id} (Efí): pago R$ ${tx.amount}, devido R$ ${order.amount}. Cotas NÃO entregues.` });
            return 'valor menor';
        }
        const result = await deliverOrder(order._id, order.transactionId);
        if (result && !result.alreadyPaid && !result.refunded) {
            console.log(`[efi] pedido ${order._id} pago: ${result.delivered} cota(s)${result.order.shortfall ? ` — faltaram ${result.order.shortfall} (reembolsar)` : ''}`);
        }
        return 'pago';
    }
    if (order.status === 'pending' && EFI_FAILED.has(tx.status)) {
        await closeOrder(order._id, 'cancelled');
        return 'cancelado';
    }
    return 'aguardando';
};

// Conferência automática (a cada 30 s): PIX da Efí pendentes ou fechados que ainda
// não tiveram a resposta definitiva (cobre o webhook que não chega, quem paga no
// último segundo e o servidor que ficou horas fora do ar). A cada 10 min, confere
// também um lote dos pagos dos últimos 30 dias, para pegar devolução/MED.
const EFI_SWEEP_MS = 30 * 1000;
const EFI_REFUND_SWEEP_MS = 10 * 60 * 1000;
const EFI_REFUND_BATCH = 300;
// Pedido fechado só sai da conferência 10 min depois do prazo do PIX
const EFI_FINAL_MARGIN_MS = 10 * 60 * 1000;
const EFI_CLOSED_WINDOW_MS = 30 * 86400000;
// Falhas seguidas da Efí: vira alarme e a rodada para (não espera 20 s por pedido)
const EFI_FAILS_ALERT = 3;
let efiSweepRunning = false;
let lastRefundSweep = 0;
let refundCursor = null;
let efiFailStreak = 0;
const efiConfigured = () => Boolean(process.env.EFI_CLIENT_ID && process.env.EFI_CLIENT_SECRET && process.env.EFI_PIX_KEY);

// Confere os pedidos em sequência; para se a Efí não responder 3 vezes seguidas.
// Devolve true se a lista inteira foi conferida.
const checkEfiList = async (orders, options) => {
    let fails = 0;
    for (const order of orders) {
        const result = await checkEfiOrder(order, options).catch((e) => {
            console.error(`[efi] conferência do pedido ${order._id}: ${e.message}`);
            return 'erro';
        });
        fails = result === 'sem resposta' ? fails + 1 : 0;
        if (fails >= EFI_FAILS_ALERT) return false;
    }
    return true;
};

const sweepEfiOrders = async ({ refundSweep = false, refundBatch = EFI_REFUND_BATCH } = {}) => {
    if (efiSweepRunning || !efiConfigured()) return;
    efiSweepRunning = true;
    try {
        const open = await Order.find({
            gateway: 'efi',
            transactionId: { $type: 'string' },
            $or: [
                { status: 'pending' },
                {
                    status: { $in: ['expired', 'cancelled'] },
                    expiresAt: { $gte: new Date(Date.now() - EFI_CLOSED_WINDOW_MS) },
                    gatewayFinalCheckAt: null,
                },
            ],
        }).sort({ createdAt: -1 }).limit(200);
        const answered = await checkEfiList(open);

        if (answered && (refundSweep || Date.now() - lastRefundSweep > EFI_REFUND_SWEEP_MS)) {
            lastRefundSweep = Date.now();
            // Um lote por vez, dos mais novos para os mais antigos, e recomeça no fim:
            // todos os pagos são conferidos, não só os 300 mais recentes.
            const paid = await Order.find({
                gateway: 'efi', status: 'paid', transactionId: { $type: 'string' },
                paidAt: { $gte: new Date(Date.now() - 30 * 86400000) },
                ...(refundCursor ? { _id: { $lt: refundCursor } } : {}),
            }).sort({ _id: -1 }).limit(refundBatch);
            if (await checkEfiList(paid, { force: true })) {
                refundCursor = paid.length === refundBatch ? paid[paid.length - 1]._id : null;
            }
        }
    } finally {
        efiSweepRunning = false;
    }
};

let efiTimer = null;
const startEfiReconciler = () => {
    if (efiTimer) return;
    efiTimer = setInterval(() => { sweepEfiOrders().catch((e) => console.error('[efi] conferência automática:', e.message)); }, EFI_SWEEP_MS);
    efiTimer.unref();
};

// @desc    Aviso (webhook) da Efí: só antecipa a conferência. Nada é entregue com
//          base no que vem no aviso — só no que a própria Efí responde na consulta.
// @route   POST /api/payment/webhook/efi  (a Efí pode acrescentar "/pix" no fim)
// @access  Public (segredo EFI_WEBHOOK_TOKEN na URL: ?hmac=...; IPs opcionais em EFI_WEBHOOK_IPS)
const handleEfiWebhook = asyncHandler(async (req, res) => {
    const expected = process.env.EFI_WEBHOOK_TOKEN;
    if (!expected) {
        console.error('[webhook efi] EFI_WEBHOOK_TOKEN não configurado');
        res.status(500);
        throw new Error('Webhook não configurado');
    }
    const allowedIps = (process.env.EFI_WEBHOOK_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean);
    const callerIp = String(req.ip || '').replace(/^::ffff:/, '');
    if (allowedIps.length && !allowedIps.includes(callerIp)) {
        raiseAlert('webhook_ip_nao_autorizado', { req, detail: `Aviso da Efí vindo do IP ${callerIp}, fora de EFI_WEBHOOK_IPS.` });
        res.status(403);
        throw new Error('Origem do webhook não autorizada');
    }
    const given = typeof req.query.hmac === 'string' ? req.query.hmac : (typeof req.query.token === 'string' ? req.query.token : '');
    if (!sameSecret(given.trim(), expected)) {
        raiseAlert('webhook_forjado', {
            req,
            detail: `Aviso de pagamento Efí com segredo ${given ? 'ERRADO' : 'AUSENTE'} na URL. Nada foi entregue (o pagamento só vale depois de conferido na Efí).`,
        });
        res.status(401);
        throw new Error('Webhook não autorizado');
    }

    const items = Array.isArray(req.body && req.body.pix) ? req.body.pix.slice(0, 50) : [];
    let checked = 0;
    for (const item of items) {
        const txid = item && typeof item.txid === 'string' ? item.txid : '';
        if (!/^[a-zA-Z0-9]{26,35}$/.test(txid)) continue;
        const order = await Order.findOne({ transactionId: txid, gateway: 'efi' });
        if (!order) continue;
        await checkEfiOrder(order, { force: true }).catch((e) => console.error(`[webhook efi] conferência ${order._id}: ${e.message}`));
        checked += 1;
    }
    // Sempre 200 para avisos válidos (inclusive o teste do cadastro): a Efí não reenvia
    res.status(200).json({ success: true, message: checked ? `${checked} pedido(s) conferido(s)` : 'Recebido' });
});

// Formato do pedido devolvido ao próprio cliente
const formatMyOrder = (order) => {
    const payable = order.status === 'pending' && order.expiresAt > new Date();
    return {
        orderId: String(order._id),
        raffleId: String(order.raffleId),
        status: payable ? 'pending' : (order.status === 'pending' ? 'expired' : order.status),
        quantity: order.quantity,
        totalAmount: order.amount,
        numbers: order.numbers,
        replacedNumbers: order.replacedNumbers || [],
        shortfall: order.shortfall || 0,
        createdAt: order.createdAt,
        paidAt: order.paidAt,
        expiresAt: order.expiresAt,
        // O código PIX só sai enquanto o pedido ainda pode ser pago
        pixCopyPaste: payable ? order.pixCopyPaste || null : null,
        pixQRCode: payable ? order.pixQRCode || null : null,
        reservationMinutes: RESERVATION_MINUTES,
        // Aviso que o gateway exige mostrar antes do pagamento (PushinPay)
        processorNotice: payable ? processorNotice(gatewayOf(order)) : null,
    };
};

// Confirmação sem depender do webhook (webhook perdido, ou rodando no computador,
// onde o webhook não chega): o servidor pergunta ao próprio gateway, com a chave
// secreta, se a cobrança foi paga.
//  - AlphaHub: automática enquanto o cliente está na tela do PIX (que consulta o
//    pedido a cada 5 s), no máximo uma consulta a cada 10 s por pedido.
//  - PushinPay: SÓ quando o cliente toca em "Já paguei" (?check=1) e no máximo
//    uma consulta a cada 65 s por transação. A PushinPay só autoriza uma consulta
//    por minuto e pode BLOQUEAR a conta se passar disso.
const GATEWAY_CHECK_MS = { alphahub: 10000, pushinpay: 65000, efi: 10000 };
const lastGatewayCheck = new Map();
// Guarda a hora da consulta (e limpa as antigas, para o mapa não crescer sem fim)
const rememberCheck = (key, now) => {
    if (lastGatewayCheck.size > 10000) {
        for (const [k, t] of lastGatewayCheck) if (now - t > 120000) lastGatewayCheck.delete(k);
    }
    lastGatewayCheck.set(key, now);
};

// { order, check }: check = 'done' | 'wait' (com retryInSec) | 'skipped'
const reconcileWithGateway = async (order, { force = false } = {}) => {
    if (order.status !== 'pending' || !order.transactionId) return { order, check: 'skipped' };
    const gateway = gatewayOf(order);
    if (gateway === 'pushinpay' && !force) return { order, check: 'skipped' };

    const key = `${gateway}:${order.transactionId}`;
    const now = Date.now();
    const interval = GATEWAY_CHECK_MS[gateway] || 10000;
    const last = lastGatewayCheck.get(key) || 0;
    if (now - last < interval) return { order, check: 'wait', retryInSec: Math.ceil((interval - (now - last)) / 1000) };
    rememberCheck(key, now);

    const tx = await serviceFor(gateway).getTransaction(order.transactionId).catch(() => null);
    if (!tx) return { order, check: 'done' };

    // Valor pago em reais (AlphaHub manda reais; PushinPay, centavos)
    const paid = gateway === 'pushinpay' ? tx.valueCents / 100 : tx.amount;
    const isPaid = gateway === 'pushinpay' ? PP_PAID.has(tx.status)
        : gateway === 'efi' ? EFI_PAID.has(tx.status) : PAID_STATUSES.has(tx.status);
    const isFailed = gateway === 'pushinpay' ? PP_FAILED.has(tx.status)
        : gateway === 'efi' ? EFI_FAILED.has(tx.status) : FAILED_STATUSES.has(tx.status);
    try {
        if (isPaid) {
            if (!Number.isFinite(paid) || paid + 0.009 < order.amount) {
                console.error(`[pagamento] ${gateway} diz pago, mas o valor (${paid}) não cobre o pedido ${order._id} (${order.amount}) — NÃO entregue`);
                raiseAlert('pagamento_valor_menor', { ip: 'gateway', detail: `Pedido ${order._id} (${gateway}): pago R$ ${paid}, devido R$ ${order.amount}. Cotas NÃO entregues.` });
                return { order, check: 'done' };
            }
            const result = await deliverOrder(order._id, order.transactionId);
            if (result && !result.alreadyPaid && !result.refunded) {
                console.log(`[pagamento] pedido ${order._id} confirmado por consulta ao gateway ${gateway}: ${result.delivered} cota(s)`);
            }
        } else if (isFailed) {
            await closeOrder(order._id, 'cancelled');
        } else {
            return { order, check: 'done' };
        }
    } catch (error) {
        console.error(`[pagamento] falha ao aplicar a consulta do pedido ${order._id}: ${error.message}`);
        return { order, check: 'done' };
    }
    return { order: await Order.findById(order._id).select('+pixCopyPaste +pixQRCode'), check: 'done' };
};

// @desc    Situação de UM pedido do cliente logado (a tela de pagamento consulta
//          para mostrar "pagamento confirmado" sozinha). Pedido de outra pessoa = 404.
// @route   GET /api/payment/orders/:id
// @access  Private
const getMyOrder = asyncHandler(async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        res.status(400);
        throw new Error('Pedido inválido');
    }
    let order = await Order.findOne({ _id: req.params.id, userId: req.user._id }).select('+pixCopyPaste +pixQRCode');
    if (!order) {
        res.status(404);
        throw new Error('Pedido não encontrado');
    }
    // ?check=1 = o cliente tocou em "Já paguei": pode consultar o gateway agora
    let gatewayCheck = 'skipped';
    let retryInSec;
    if (order.status === 'pending' && order.expiresAt > new Date()) {
        const r = await reconcileWithGateway(order, { force: req.query.check === '1' });
        order = r.order || order;
        gatewayCheck = r.check;
        retryInSec = r.retryInSec;
    }
    const data = formatMyOrder(order);
    // A tela do PIX pergunta a cada 5 s e já tem o código e os números: enquanto
    // nada mudou, a resposta é só a situação (500 cotas = 5 KB a menos por consulta)
    if (req.query.resumo === '1' && data.status === 'pending') {
        return res.json({ success: true, data: { orderId: data.orderId, status: data.status, expiresAt: data.expiresAt } });
    }
    return res.json({ success: true, data: { ...data, gatewayCheck, ...(retryInSec ? { retryInSec } : {}) } });
});

// @desc    Pedidos do cliente logado ainda aguardando pagamento (com o PIX),
//          para pagar depois de ter saído da tela de pagamento.
// @route   GET /api/payment/orders?raffleId=...
// @access  Private
const getMyPendingOrders = asyncHandler(async (req, res) => {
    const filter = { userId: req.user._id, status: 'pending', expiresAt: { $gt: new Date() } };
    if (typeof req.query.raffleId === 'string' && req.query.raffleId) {
        if (!mongoose.Types.ObjectId.isValid(req.query.raffleId)) {
            res.status(400);
            throw new Error('Rifa inválida');
        }
        filter.raffleId = req.query.raffleId;
    }
    const orders = await Order.find(filter).select('+pixCopyPaste +pixQRCode').sort({ createdAt: -1 }).limit(20);
    res.json({ success: true, data: orders.map(formatMyOrder) });
});

module.exports = {
    createOrder, handleWebhook, handlePushinpayWebhook, handleEfiWebhook, deliverOrder, revokeOrder, getMyOrder, getMyPendingOrders,
    sweepEfiOrders, startEfiReconciler, checkEfiOrder,
};
