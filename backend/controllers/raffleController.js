const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Raffle = require('../models/Raffle');
const Quota = require('../models/Quota');
const User = require('../models/User');
const Order = require('../models/Order');
const { deleteImage } = require('../middleware/uploadMiddleware');
const { toPublicUrl } = require('../utils/publicUrl');
const { maxPerOrder } = require('../services/orderLimits');
const { cancelPendingOrders } = require('../services/reservationService');
const { audit } = require('../utils/audit');
// Nome público do ganhador: primeiro nome + inicial do sobrenome ("Joao J.")
const { maskName } = require('../utils/mask');
const { prizesOf, publicTopBuyers } = require('../services/topBuyers');

// Ordem das rifas no site e no painel: a principal primeiro, depois a ordem
// definida no painel, e por último as mais novas.
const DISPLAY_SORT = { featured: -1, displayOrder: 1, sequentialId: -1 };

// Texto que o sistema gravava quando a rifa era criada sem descrição
const OLD_DEFAULT_DESCRIPTION = 'Rifa emocionante com ótimos prêmios!';

const DEFAULT_PACKAGES = [10, 50, 100, 500];

// Conta, direto nas cotas (fonte da verdade), quantas estão vendidas e
// reservadas em cada rifa. Retorna Map(raffleId -> { sold, reserved }).
const getQuotaCounts = async (raffleIds) => {
    const rows = await Quota.aggregate([
        { $match: { raffleId: { $in: raffleIds }, status: { $in: ['sold', 'reserved'] } } },
        { $group: { _id: { raffleId: '$raffleId', status: '$status' }, count: { $sum: 1 } } },
    ]);
    const counts = new Map();
    for (const { _id, count } of rows) {
        const key = String(_id.raffleId);
        const entry = counts.get(key) || { sold: 0, reserved: 0 };
        entry[_id.status] = count;
        counts.set(key, entry);
    }
    return counts;
};

// Lista pública: todos os visitantes pedem a mesma contagem a cada 30 s. Ela vale por
// 3 s e só uma consulta por vez vai ao banco (mil visitantes = a mesma carga de um).
// O painel e a compra não passam por aqui: contam sempre na hora.
const COUNTS_CACHE_MS = 3000;
const countsCache = new Map();
const getPublicQuotaCounts = (raffleIds) => {
    const key = raffleIds.map(String).join(',');
    const hit = countsCache.get(key);
    if (hit && Date.now() - hit.at < COUNTS_CACHE_MS) return hit.promise;
    if (countsCache.size >= 200) countsCache.clear();
    const promise = getQuotaCounts(raffleIds);
    countsCache.set(key, { at: Date.now(), promise });
    // Falhou: a próxima visita tenta de novo
    promise.catch(() => countsCache.delete(key));
    return promise;
};

// Formata uma lista de rifas já com as contagens reais de cotas
// (e, para o admin, os dados completos do vencedor).
const formatRaffles = async (raffles, req, options = {}) => {
    const ids = raffles.map((r) => r._id);
    const counts = await (options.includePrivate ? getQuotaCounts(ids) : getPublicQuotaCounts(ids));

    let winners = new Map();
    if (options.includePrivate) {
        const ids = raffles.map((r) => r.winnerId).filter(Boolean);
        if (ids.length) {
            const users = await User.find({ _id: { $in: ids } }).select('name email phone sequentialId');
            winners = new Map(users.map((u) => [String(u._id), u]));
        }
    }

    return raffles.map((raffle) => formatRaffle(raffle, req, {
        ...options,
        counts: counts.get(String(raffle._id)),
        winner: raffle.winnerId ? winners.get(String(raffle.winnerId)) : undefined,
    }));
};

// Formato único de rifa usado por todas as respostas da API.
// `includePrivate` adiciona campos que só o admin deve ver.
const formatRaffle = (raffle, req, { includePrivate = false, counts, winner } = {}) => {
    const totalQuotas = raffle.totalQuotas || 0;
    const { sold = 0, reserved = 0 } = counts || {};
    const soldQuotas = sold;
    // Reservadas (aguardando pagamento) não podem ser compradas por outra pessoa
    const availableQuotas = Math.max(0, totalQuotas - sold - reserved);
    const packages = raffle.quickSelectPackages && raffle.quickSelectPackages.length
        ? raffle.quickSelectPackages
        : DEFAULT_PACKAGES.filter((p) => p <= totalQuotas);

    const data = {
        id: raffle._id,
        creationId: raffle.creationId,
        sequentialId: raffle.sequentialId,
        formattedId: raffle.getFormattedId(),
        completeId: raffle.getCompleteId(),
        title: raffle.title,
        // Frase padrão antiga (rifas criadas sem descrição) não aparece mais no site
        description: raffle.description && raffle.description !== OLD_DEFAULT_DESCRIPTION ? raffle.description : '',
        pricePerQuota: raffle.pricePerQuota,
        totalQuotas,
        availableQuotas,
        soldQuotas,
        progressPercentage: totalQuotas > 0 ? Math.round((soldQuotas / totalQuotas) * 100) : 0,
        imageUrl: toPublicUrl(req, raffle.imageUrl),
        quickSelectPackages: packages,
        maxPerOrder: maxPerOrder(totalQuotas),
        status: raffle.status,
        isActive: raffle.isActive,
        totalParticipants: raffle.totalParticipants || 0,
        createdAt: raffle.createdAt,
        winningNumber: raffle.winningNumber || null,
        drawnAt: raffle.drawnAt || null,
        drawReference: raffle.drawReference || null,
        salesClosedAt: raffle.salesClosedAt || null,
        featured: Boolean(raffle.featured),
        displayOrder: raffle.displayOrder || 0,
        // Concurso da Loteria Federal e data/hora do sorteio: só informativo
        // (as vendas fecham quando o admin desativa a rifa; o vencedor é lançado por ele)
        federalContest: raffle.federalContest || null,
        drawDate: raffle.drawDate || null,
        // Prêmios do ranking dos maiores compradores [1º, 2º, 3º] (vazio = sem ranking)
        topBuyerPrizes: prizesOf(raffle),
    };

    if (includePrivate) {
        data.reservedQuotas = reserved;
        data.totalRevenue = raffle.totalRevenue || 0;
        data.winner = winner
            ? { id: winner._id, name: winner.name, email: winner.email, phone: winner.phone, formattedLeadId: winner.getFormattedLeadId() }
            : null;
    }

    return data;
};

const ensureValidId = (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        res.status(400);
        throw new Error('ID de rifa inválido');
    }
};

// @desc    Lista as rifas ativas
// @route   GET /api/raffles
// @access  Public
const getRaffles = asyncHandler(async (req, res) => {
    const raffles = await Raffle.find({ isActive: true, status: 'active' })
        .sort(DISPLAY_SORT)
        .limit(50);

    const data = await formatRaffles(raffles, req);
    res.json({ success: true, count: data.length, data });
});

// @desc    Detalhe de uma rifa
// @route   GET /api/raffles/:id
// @access  Public
const getRaffleById = asyncHandler(async (req, res) => {
    ensureValidId(req, res);

    const raffle = await Raffle.findById(req.params.id);
    if (!raffle || raffle.status === 'draft') {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }

    const [data] = await formatRaffles([raffle], req);
    res.json({ success: true, data });
});

// @desc    Ranking dos maiores compradores da rifa (nome abreviado + quantidade de cotas pagas)
// @route   GET /api/raffles/:id/top-buyers
// @access  Public
const getTopBuyers = asyncHandler(async (req, res) => {
    ensureValidId(req, res);

    const raffle = await Raffle.findById(req.params.id).select('topBuyerPrizes salesClosedAt status');
    if (!raffle || raffle.status === 'draft') {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }

    const data = await publicTopBuyers(raffle);
    res.json({
        success: true,
        // Vendas encerradas = ranking final (ninguém mais passa na frente)
        data: { ...data, final: Boolean(raffle.salesClosedAt) || raffle.status === 'completed' },
    });
});

// @desc    Ativa/desativa uma rifa
// @route   PATCH /api/raffles/:id/toggle
// @access  Private/Admin
const toggleRaffleStatus = asyncHandler(async (req, res) => {
    ensureValidId(req, res);

    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }

    if (raffle.status === 'completed') {
        res.status(409);
        throw new Error('Esta rifa já foi sorteada e está encerrada');
    }

    let cancelled = 0;
    if (!raffle.isActive) {
        raffle.isActive = true;
        raffle.status = 'active';
        raffle.salesClosedAt = null;
        await raffle.save();
    } else {
        // Desativar = encerrar as vendas. O horário fica registrado (e público): o
        // sorteio só aceita números PAGOS antes dele. Os PIX ainda não pagos são
        // cancelados na hora: quem pagar depois recebe reembolso (ninguém segura
        // números para pagar só se ganhar).
        raffle.isActive = false;
        raffle.status = 'inactive';
        raffle.salesClosedAt = new Date();
        await raffle.save();
        cancelled = await cancelPendingOrders(raffle._id);
    }

    const [data] = await formatRaffles([raffle], req, { includePrivate: true });
    res.json({
        success: true,
        message: raffle.isActive
            ? 'Rifa ativada com sucesso'
            : `Rifa desativada: vendas encerradas${cancelled ? ` e ${cancelled} PIX não pago(s) cancelado(s)` : ''}`,
        data,
    });
});

// @desc    Exclui a rifa, suas cotas e a imagem
// @route   DELETE /api/raffles/:id
// @access  Private/Admin
const deleteRaffle = asyncHandler(async (req, res) => {
    ensureValidId(req, res);

    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }

    // Tudo numa transação: antes, um pagamento confirmado entre a contagem e a
    // exclusão apagava cotas PAGAS sem deixar registro.
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            // Cotas pagas (ou pedidos pagos) são o registro de quem pagou: a rifa não pode sumir com elas.
            const [sold, paidOrders] = await Promise.all([
                Quota.countDocuments({ raffleId: raffle._id, status: 'sold' }).session(session),
                Order.countDocuments({ raffleId: raffle._id, status: 'paid' }).session(session),
            ]);
            if (sold > 0 || paidOrders > 0) {
                throw Object.assign(new Error(`Esta rifa tem ${Math.max(sold, paidOrders)} pagamento(s)/cota(s) paga(s) e não pode ser excluída. Desative-a para tirá-la do site.`), { status: 409 });
            }

            // Pedidos em aberto são cancelados (um PIX pago depois disso fica
            // registrado no pedido para reembolso).
            await Order.updateMany({ raffleId: raffle._id, status: 'pending' }, { $set: { status: 'cancelled' } }, { session });
            // Só apaga cotas não vendidas: se algo foi vendido agora, a transação conflita e repete
            await Quota.deleteMany({ raffleId: raffle._id, status: { $ne: 'sold' } }, { session });
            await Raffle.deleteOne({ _id: raffle._id }, { session });
        });
    } catch (error) {
        res.status(error.status || 500);
        throw error;
    } finally {
        await session.endSession();
    }

    if (raffle.imageFileName) {
        await deleteImage(raffle.imageFileName);
    }

    res.json({
        success: true,
        message: 'Rifa e cotas associadas excluídas com sucesso',
        data: { id: raffle._id, title: raffle.title, formattedId: raffle.getFormattedId() },
    });
});

// @desc    Lista todas as rifas (inclusive inativas)
// @route   GET /api/raffles/admin/all
// @access  Private/Admin
const getAllRafflesAdmin = asyncHandler(async (req, res) => {
    const raffles = await Raffle.find({}).sort(DISPLAY_SORT);
    const data = await formatRaffles(raffles, req, { includePrivate: true });
    res.json({ success: true, count: data.length, data });
});

// @desc    Define (ou tira) a rifa principal: a que aparece em destaque no topo do site
// @route   PATCH /api/raffles/:id/featured
// @access  Admin
const setFeaturedRaffle = asyncHandler(async (req, res) => {
    ensureValidId(req, res);
    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }
    if (raffle.featured) {
        raffle.featured = false;
        await raffle.save();
        audit('rifa_principal_removida', { user: req.user, req, status: 200, detail: `${raffle.getFormattedId()} ${raffle.title}` });
        return res.json({ success: true, message: 'A rifa deixou de ser a principal' });
    }
    if (raffle.status === 'completed') {
        res.status(409);
        throw new Error('Uma rifa já sorteada não pode ser a principal');
    }
    // Só uma principal por vez
    await Raffle.updateMany({ featured: true, _id: { $ne: raffle._id } }, { $set: { featured: false } });
    raffle.featured = true;
    await raffle.save();
    audit('rifa_principal_definida', { user: req.user, req, status: 200, detail: `${raffle.getFormattedId()} ${raffle.title}` });
    res.json({
        success: true,
        message: raffle.isActive
            ? 'Esta agora é a rifa principal do site'
            : 'Esta é a rifa principal, mas só aparece no site quando for ativada',
    });
});

// @desc    Sobe ou desce uma rifa na ordem do site (troca de lugar com a vizinha)
// @route   PATCH /api/raffles/:id/move   body: { direction: 'up' | 'down' }
// @access  Admin
const moveRaffle = asyncHandler(async (req, res) => {
    ensureValidId(req, res);
    const direction = req.body && req.body.direction;
    if (direction !== 'up' && direction !== 'down') {
        res.status(400);
        throw new Error('Direção inválida');
    }

    // A principal fica sempre no topo; as sorteadas não entram na ordem do site
    const list = await Raffle.find({ featured: { $ne: true }, status: { $ne: 'completed' } }).sort(DISPLAY_SORT).select('_id');
    const index = list.findIndex((r) => String(r._id) === String(req.params.id));
    if (index === -1) {
        res.status(409);
        throw new Error('Esta rifa não entra na ordem (é a principal ou já foi sorteada)');
    }
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= list.length) {
        return res.json({ success: true, message: direction === 'up' ? 'Já é a primeira' : 'Já é a última' });
    }
    [list[index], list[target]] = [list[target], list[index]];
    // Regrava a ordem inteira (1, 2, 3...): sem empates entre rifas antigas
    await Raffle.bulkWrite(list.map((r, i) => ({ updateOne: { filter: { _id: r._id }, update: { $set: { displayOrder: i + 1 } } } })));
    res.json({ success: true, message: 'Ordem atualizada' });
});

// @desc    Resultados públicos: rifas sorteadas e seus ganhadores (nome abreviado)
// @route   GET /api/raffles/results
// @access  Public
const getResults = asyncHandler(async (req, res) => {
    const raffles = await Raffle.find({ status: 'completed', winnerId: { $ne: null } })
        .sort({ drawnAt: -1 })
        .limit(50);
    const users = await User.find({ _id: { $in: raffles.map((r) => r.winnerId) } }).select('name');
    const names = new Map(users.map((u) => [String(u._id), u.name]));

    const data = raffles.map((r) => ({
        id: r._id,
        title: r.title,
        formattedId: r.getFormattedId(),
        imageUrl: toPublicUrl(req, r.imageUrl),
        winningNumber: r.winningNumber,
        winnerName: maskName(names.get(String(r.winnerId))),
        drawnAt: r.drawnAt,
        // Para conferência pública: de onde veio o número e quando as vendas fecharam
        drawReference: r.drawReference || null,
        salesClosedAt: r.salesClosedAt || null,
    }));
    res.json({ success: true, count: data.length, data });
});

module.exports = {
    getResults,
    formatRaffle,
    formatRaffles,
    getRaffles,
    getRaffleById,
    getTopBuyers,
    toggleRaffleStatus,
    deleteRaffle,
    getAllRafflesAdmin,
    setFeaturedRaffle,
    moveRaffle,
};
