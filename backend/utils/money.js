// Valores em reais: arredondamento para centavos e formatação "R$ 1.234,56".
const roundCents = (n) => Math.round(Number(n || 0) * 100) / 100;

const brl = (n) => Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

// Quanto devolver num pedido pago que não recebeu todas as cotas
const refundAmount = (order) => roundCents((order.shortfall || 0) * order.unitPrice);

// Pedidos pagos que precisam de reembolso (lista, contador e notificações)
const PENDING_REFUND_FILTER = Object.freeze({ status: 'paid', shortfall: { $gt: 0 }, missingRefundedAt: null });

module.exports = { roundCents, brl, refundAmount, PENDING_REFUND_FILTER };
