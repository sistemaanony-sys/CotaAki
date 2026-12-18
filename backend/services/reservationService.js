const mongoose = require('mongoose');
const Order = require('../models/Order');
const Quota = require('../models/Quota');

// Tempo que o cliente tem para pagar o PIX. Depois disso as cotas voltam a
// ficar disponíveis. Sem isso, qualquer pessoa (ou robô) podia reservar todas
// as cotas de uma rifa sem pagar e travá-la para sempre.
const RESERVATION_MINUTES = Math.max(5, parseInt(process.env.RESERVATION_MINUTES, 10) || 15);
const reservationMs = () => RESERVATION_MINUTES * 60 * 1000;

// Devolve ao estoque as cotas reservadas de um pedido (somente as que ainda
// estão reservadas para ESTE pedido — nada que já foi pago é tocado, nem a
// reserva de um pedido mais novo do mesmo cliente com números repetidos).
const releaseOrderQuotas = (order, session) => Quota.updateMany(
    {
        raffleId: order.raffleId,
        number: { $in: order.numbers },
        status: 'reserved',
        ownerId: order.userId,
        $or: [{ orderId: order._id }, { orderId: { $exists: false } }],
    },
    { $set: { status: 'available' }, $unset: { ownerId: 1, reservationTimestamp: 1, orderId: 1 } },
    { session }
);

// Cancela um pedido pendente e libera as cotas (atômico).
const closeOrder = async (orderId, newStatus) => {
    const session = await mongoose.startSession();
    let closedOrder = null;
    try {
        let closed = false;
        await session.withTransaction(async () => {
            closedOrder = null;
            const order = await Order.findOneAndUpdate(
                { _id: orderId, status: 'pending' },
                { $set: { status: newStatus } },
                { session, returnDocument: 'after' }
            );
            if (!order) return; // já pago/fechado por outro processo
            await releaseOrderQuotas(order, session);
            closed = true;
            closedOrder = order;
        });
        return closed;
    } finally {
        await session.endSession();
        // Efí: o QR Code do pedido fechado deixa de valer (ninguém paga um PIX
        // que já não reserva números). Se já tiver sido pago, a Efí recusa a
        // remoção e a conferência automática entrega o pedido ou manda para reembolso.
        if (closedOrder && closedOrder.gateway === 'efi' && closedOrder.transactionId) {
            require('./efiService').cancelCharge(closedOrder.transactionId).catch(() => {});
        }
    }
};

// Cancela todos os PIX ainda não pagos de uma rifa e solta as reservas.
// Usado quando as vendas fecham: quem pagar depois disso vai para o reembolso
// (ninguém "segura" números para pagar só se ganhar).
const cancelPendingOrders = async (raffleId) => {
    const pending = await Order.find({ raffleId, status: 'pending' }).select('_id');
    let cancelled = 0;
    for (const { _id } of pending) {
        try {
            if (await closeOrder(_id, 'cancelled')) cancelled += 1;
        } catch (error) {
            console.error(`[vendas] falha ao cancelar o pedido ${_id}:`, error.message);
        }
    }
    return cancelled;
};

// Expira os pedidos vencidos e solta reservas antigas sem pedido
// (reservas feitas antes da existência do modelo Order).
const expireReservations = async () => {
    const now = new Date();
    const due = await Order.find({ status: 'pending', expiresAt: { $lte: now } }).select('_id').limit(500);

    let expired = 0;
    for (const { _id } of due) {
        if (await closeOrder(_id, 'expired')) expired += 1;
    }

    // Folga de 10 min além do prazo: qualquer reserva mais velha que isso não
    // pertence a nenhum pedido válido.
    const orphanCutoff = new Date(now.getTime() - reservationMs() - 10 * 60 * 1000);
    const orphans = await Quota.updateMany(
        { status: 'reserved', $or: [{ reservationTimestamp: { $lte: orphanCutoff } }, { reservationTimestamp: { $exists: false } }] },
        { $set: { status: 'available' }, $unset: { ownerId: 1, reservationTimestamp: 1, orderId: 1 } }
    );

    if (expired || orphans.modifiedCount) {
        console.log(`[reservas] ${expired} pedido(s) expirado(s), ${orphans.modifiedCount} cota(s) órfã(s) liberada(s)`);
    }
};

let timer = null;
const startReservationJanitor = () => {
    if (timer) return;
    const run = () => expireReservations().catch((error) => console.error('[reservas] erro ao expirar:', error.message));
    run();
    timer = setInterval(run, 60 * 1000);
    timer.unref();
};

module.exports = {
    RESERVATION_MINUTES, reservationMs, closeOrder, releaseOrderQuotas, expireReservations, startReservationJanitor,
    cancelPendingOrders,
};
