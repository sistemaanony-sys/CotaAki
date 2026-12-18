const mongoose = require('mongoose');

// Pedido de compra de cotas. É a "fonte da verdade" do pagamento:
// o webhook do gateway identifica o pedido pelo transactionId (ou orderId)
// e só então entrega as cotas — nunca confia em números/usuário vindos do payload.
const orderSchema = mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    raffleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Raffle', required: true, index: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true },
    amount: { type: Number, required: true },
    // Números reservados na criação do pedido
    numbers: [{ type: String }],
    status: {
        type: String,
        // refunded = pagamento devolvido pelo gateway (estorno/MED/chargeback):
        // as cotas do pedido voltam ao estoque e o pedido nunca mais é entregue.
        enum: ['pending', 'paid', 'expired', 'cancelled', 'refunded'],
        default: 'pending',
        index: true,
    },
    refundedAt: { type: Date, default: null },
    // Cotas efetivamente retiradas do cliente no estorno
    revokedCount: { type: Number, default: 0 },
    // Trocas de número reservado feitas pelo próprio cliente (limitadas por pedido)
    swapCount: { type: Number, default: 0 },
    // Gateway em que o PIX foi gerado. Pedidos antigos (sem o campo) são da AlphaHub:
    // a confirmação, a consulta e o estorno de cada pedido usam sempre o gateway dele.
    gateway: { type: String, enum: ['alphahub', 'pushinpay', 'efi', null], default: null },
    transactionId: { type: String, default: null },
    // Código PIX do pedido: permite ao cliente voltar e pagar depois de sair da
    // tela de pagamento. Só é devolvido ao DONO do pedido, e só enquanto pendente.
    pixCopyPaste: { type: String, default: null, select: false },
    pixQRCode: { type: String, default: null, select: false },
    expiresAt: { type: Date, required: true },
    paidAt: { type: Date, default: null },
    // Pagamento chegou depois da reserva expirar: números entregues no lugar
    // dos originais e quantos ficaram faltando (precisa de reembolso manual).
    replacedNumbers: [{ type: String }],
    shortfall: { type: Number, default: 0 },
    // As cotas que faltaram já foram devolvidas em dinheiro (sai da lista de reembolsos)
    missingRefundedAt: { type: Date, default: null },
    // Pedido fechado sem pagamento, confirmado no gateway depois do prazo do PIX:
    // não precisa mais ser conferido. Vazio = ainda falta a resposta definitiva.
    gatewayFinalCheckAt: { type: Date, default: null },
}, {
    timestamps: true,
});

orderSchema.index({ transactionId: 1 }, { unique: true, partialFilterExpression: { transactionId: { $type: 'string' } } });
orderSchema.index({ status: 1, expiresAt: 1 });
// Vendas pagas por data (Visão geral e notificações) e estornos recentes
orderSchema.index({ status: 1, paidAt: -1 });
orderSchema.index({ status: 1, refundedAt: -1 }, { partialFilterExpression: { status: 'refunded' } });
// Reembolsos pendentes (pagos com cotas faltando)
orderSchema.index({ paidAt: -1 }, { name: 'pending_refunds', partialFilterExpression: { status: 'paid', shortfall: { $gt: 0 } } });
orderSchema.index({ userId: 1, raffleId: 1, status: 1 });
// Limite de pedidos não pagos por conta na última hora (services/orderLimits.js)
orderSchema.index({ userId: 1, createdAt: -1 });
// No máximo UM pedido pendente por cliente em cada rifa — garantido pelo banco,
// mesmo com dois pedidos disparados ao mesmo tempo.
orderSchema.index(
    { userId: 1, raffleId: 1 },
    { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_order_per_raffle' }
);

module.exports = mongoose.model('Order', orderSchema);
