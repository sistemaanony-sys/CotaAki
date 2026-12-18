const asyncHandler = require('express-async-handler');
const Order = require('../models/Order');
const SupportTicket = require('../models/SupportTicket');
const { brl, refundAmount } = require('../utils/money');
const { sendIfChanged } = require('../utils/pollReply');

// Avisos do sino do painel: vendas pagas, estornos, reembolsos pendentes e
// mensagens novas no atendimento (últimos 7 dias). Não grava nada: o "lido"
// fica no navegador de cada admin. A página de destino de cada tipo é do painel.
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 40;

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'Cliente';
const raffleTitle = (o) => (o.raffleId && o.raffleId.title ? o.raffleId.title : 'rifa removida');

// @desc    Avisos recentes para o sino do painel
// @route   GET /api/admin/notifications
// @access  Private/Admin
const getNotifications = asyncHandler(async (req, res) => {
    const since = new Date(Date.now() - WINDOW_MS);

    const [paid, refunded, tickets] = await Promise.all([
        // Vendas pagas (as que ficaram com cotas faltando também viram "reembolso")
        Order.find({ status: 'paid', paidAt: { $gte: since } })
            .sort({ paidAt: -1 }).limit(LIMIT)
            .select('userId raffleId quantity amount unitPrice paidAt shortfall missingRefundedAt')
            .populate('userId', 'name').populate('raffleId', 'title').lean(),
        Order.find({ status: 'refunded', refundedAt: { $gte: since } })
            .sort({ refundedAt: -1 }).limit(LIMIT)
            .select('userId raffleId amount refundedAt')
            .populate('userId', 'name').populate('raffleId', 'title').lean(),
        // Atendimentos aguardando a equipe: só a última mensagem e o total, não a conversa inteira
        SupportTicket.aggregate([
            { $match: { status: 'aberto', lastMessageAt: { $gte: since } } },
            { $sort: { lastMessageAt: -1 } },
            { $limit: LIMIT },
            {
                $project: {
                    protocol: 1, name: 1, socialName: 1, lastMessageAt: 1,
                    last: { $arrayElemAt: ['$messages', -1] },
                    count: { $size: '$messages' },
                },
            },
        ]),
    ]);

    const items = [
        ...paid.map((o) => ({
            id: `venda-${o._id}`,
            type: 'venda',
            page: 'rifas',
            at: o.paidAt,
            title: `Venda: ${brl(o.amount)}`,
            text: `${firstName(o.userId && o.userId.name)} comprou ${o.quantity - (o.shortfall || 0)} cota(s) · ${raffleTitle(o)}`,
        })),
        ...paid.filter((o) => o.shortfall > 0 && !o.missingRefundedAt).map((o) => ({
            id: `reembolso-${o._id}`,
            type: 'reembolso',
            page: 'reembolsos',
            at: o.paidAt,
            title: `Reembolso pendente: ${brl(refundAmount(o))}`,
            text: `${firstName(o.userId && o.userId.name)} pagou, mas faltaram ${o.shortfall} cota(s) · ${raffleTitle(o)}`,
        })),
        ...refunded.map((o) => ({
            id: `estorno-${o._id}`,
            type: 'estorno',
            page: 'rifas',
            at: o.refundedAt,
            title: `Estorno: ${brl(o.amount)}`,
            text: `PIX de ${firstName(o.userId && o.userId.name)} devolvido · ${raffleTitle(o)} (cotas liberadas)`,
        })),
        ...tickets.map((t) => ({
            id: `atendimento-${t._id}-${new Date(t.lastMessageAt).getTime()}`,
            type: 'atendimento',
            page: 'atendimento',
            at: t.lastMessageAt,
            title: t.count === 1 ? `Nova dúvida · ${t.protocol}` : `Cliente respondeu · ${t.protocol}`,
            text: `${firstName(t.socialName || t.name)}: ${t.last ? String(t.last.text).slice(0, 90) : ''}`,
        })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, LIMIT);

    sendIfChanged(req, res, { data: items });
});

module.exports = { getNotifications };
