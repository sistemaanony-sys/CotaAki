// Limites contra reserva em massa ("robô trava a rifa sem pagar").
//
// 1) Por pedido: no máximo MAX_ORDER_PERCENT% da rifa (padrão 20%), nunca
//    menos que 10 cotas e nunca mais que MAX_QUOTAS_PER_ORDER (padrão 5.000).
// 2) Por conta, na última hora, contando pedidos NÃO pagos (PIX gerado e
//    abandonado/cancelado/expirado, ou ainda aguardando):
//    - na mesma rifa: no máximo 2x o limite por pedido em cotas;
//    - em todas as rifas: no máximo MAX_UNPAID_ORDERS_PER_HOUR pedidos (padrão 5).
//    Isso impede uma conta de renovar a reserva sem parar. Pedidos pagos não contam.
const Order = require('../models/Order');

const envNumber = (name, fallback, min, max) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.min(max, Math.max(min, value)) : fallback;
};

const ORDER_PERCENT = envNumber('MAX_ORDER_PERCENT', 20, 1, 100);
const MAX_QUOTAS_PER_ORDER = Math.floor(envNumber('MAX_QUOTAS_PER_ORDER', 5000, 1, 100000));
const MAX_UNPAID_ORDERS_PER_HOUR = Math.floor(envNumber('MAX_UNPAID_ORDERS_PER_HOUR', 5, 1, 1000));
const MIN_PER_ORDER = 10;
const UNPAID_WINDOW_MS = 60 * 60 * 1000;
const UNPAID_QUOTA_FACTOR = 2;

// Máximo de cotas num único pedido desta rifa
const maxPerOrder = (totalQuotas) => {
    const total = Math.max(0, Math.floor(Number(totalQuotas) || 0));
    const byPercent = Math.max(MIN_PER_ORDER, Math.ceil((total * ORDER_PERCENT) / 100));
    return Math.min(total, MAX_QUOTAS_PER_ORDER, byPercent);
};

// Quantidades que o site oferece: os pacotes da rifa ou múltiplos de 10 (botões
// + e -). Também o máximo por pedido e o que sobrou da rifa, que os botões
// alcançam quando não são múltiplos de 10. Nada de 1, 2, 3 cotas avulsas.
const QUANTITY_STEP = 10;
const isOfferedQuantity = (raffle, quantity, available) => {
    if (quantity % QUANTITY_STEP === 0) return true;
    if ((raffle.quickSelectPackages || []).some((p) => Number(p) === quantity)) return true;
    if (quantity === maxPerOrder(raffle.totalQuotas)) return true;
    // Sobra da rifa. Acima do que existe, o pedido já falha depois ("Restam apenas N")
    return quantity >= available;
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

const minutesUntil = (date) => Math.max(1, Math.ceil((date.getTime() - Date.now()) / 60000));

/**
 * Lança erro (400/429) se o pedido ultrapassar algum limite.
 * Deve ser chamado ANTES de cancelar o pedido pendente anterior.
 */
const assertCanOrder = async ({ userId, raffle, quantity }) => {
    const perOrder = maxPerOrder(raffle.totalQuotas);
    if (quantity > perOrder) {
        throw httpError(400, `O máximo por pedido nesta rifa é ${perOrder.toLocaleString('pt-BR')} cotas`);
    }

    const since = new Date(Date.now() - UNPAID_WINDOW_MS);
    // Pedido cancelado porque o gateway falhou (nenhum PIX gerado) não conta contra o cliente
    const unpaid = await Order.find({
        userId,
        createdAt: { $gte: since },
        status: { $ne: 'paid' },
        $or: [{ status: 'pending' }, { transactionId: { $type: 'string' } }],
    }).select('raffleId quantity createdAt').sort({ createdAt: 1 }).lean();

    if (unpaid.length >= MAX_UNPAID_ORDERS_PER_HOUR) {
        const freeAt = new Date(unpaid[unpaid.length - MAX_UNPAID_ORDERS_PER_HOUR].createdAt.getTime() + UNPAID_WINDOW_MS);
        throw httpError(429, `Você gerou muitos PIX sem pagar. Pague um pedido em aberto ou tente novamente em ${minutesUntil(freeAt)} minuto(s).`);
    }

    const sameRaffle = unpaid.filter((o) => String(o.raffleId) === String(raffle._id));
    const reservedHere = sameRaffle.reduce((sum, o) => sum + o.quantity, 0);
    const cap = perOrder * UNPAID_QUOTA_FACTOR;
    if (reservedHere + quantity > cap) {
        // Quando a cota volta a liberar: assim que pedidos antigos saem da janela de 1 hora
        let excess = reservedHere + quantity - cap;
        let freeAt = new Date(Date.now() + UNPAID_WINDOW_MS);
        for (const o of sameRaffle) {
            excess -= o.quantity;
            if (excess <= 0) {
                freeAt = new Date(o.createdAt.getTime() + UNPAID_WINDOW_MS);
                break;
            }
        }
        throw httpError(429, `Você já reservou muitas cotas desta rifa sem pagar. Pague o PIX em aberto ou tente novamente em ${minutesUntil(freeAt)} minuto(s).`);
    }
};

module.exports = { maxPerOrder, assertCanOrder, isOfferedQuantity, QUANTITY_STEP, MAX_QUOTAS_PER_ORDER, MAX_UNPAID_ORDERS_PER_HOUR, ORDER_PERCENT };
