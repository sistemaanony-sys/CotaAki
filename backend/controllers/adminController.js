const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Raffle = require('../models/Raffle');
const Quota = require('../models/Quota');
const User = require('../models/User');
const QuotaSwap = require('../models/QuotaSwap');
const SupportTicket = require('../models/SupportTicket');
const Order = require('../models/Order');
const { deleteImage } = require('../middleware/uploadMiddleware');
const { checkEfiOrder } = require('./paymentController');
const { formatRaffle } = require('./raffleController');
const { closeOrder } = require('../services/reservationService');
const { MAX_POSITIONS, prizesOf, computeTopBuyers } = require('../services/topBuyers');
const { audit } = require('../utils/audit');
const { raiseAlert } = require('../utils/securityAlert');
const { httpError, isObjectIdString } = require('../utils/http');
const { roundCents, refundAmount, PENDING_REFUND_FILTER } = require('../utils/money');

const DEFAULT_PACKAGES = [10, 50, 100, 500];

// Dia no fuso do Brasil ("2026-12-01"), usado para agrupar as vendas por dia
const TZ = 'America/Sao_Paulo';
const DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const dayKey = (date) => DAY_FMT.format(date);
const withAvgTicket = (d) => ({ ...d, avgTicket: d.orders ? roundCents(d.revenue / d.orders) : 0 });
const WEEKDAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

// @desc    Estatísticas do painel (Visão geral)
// @route   GET /api/admin/stats
// @access  Private/Admin
const getStats = asyncHandler(async (req, res) => {
    const now = new Date();
    const since = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);

    const [totalRaffles, activeRaffles, customers, quotasAgg, soldQuotas, openTickets,
        [paidAgg], pendingOrders, refunds, usersRecent] = await Promise.all([
        Raffle.countDocuments(),
        Raffle.countDocuments({ isActive: true }),
        User.countDocuments({ isAdmin: false }),
        Raffle.aggregate([{ $group: { _id: null, total: { $sum: '$totalQuotas' } } }]),
        Quota.countDocuments({ status: 'sold' }),
        SupportTicket.countDocuments({ status: 'aberto' }),
        // Pedidos pagos (estornados não contam: deixam de ser "paid"): total geral e por dia, numa só leitura
        Order.aggregate([
            { $match: { status: 'paid' } },
            {
                $facet: {
                    total: [{ $group: { _id: null, revenue: { $sum: '$amount' } } }],
                    daily: [
                        { $match: { paidAt: { $gte: since } } },
                        {
                            $group: {
                                _id: { $dateToString: { format: '%Y-%m-%d', date: '$paidAt', timezone: TZ } },
                                revenue: { $sum: '$amount' },
                                orders: { $sum: 1 },
                                quotas: { $sum: { $subtract: ['$quantity', { $ifNull: ['$shortfall', 0] }] } },
                            },
                        },
                    ],
                },
            },
        ]),
        Order.countDocuments({ status: 'pending', expiresAt: { $gt: now } }),
        Order.countDocuments(PENDING_REFUND_FILTER),
        User.find({ isAdmin: false, createdAt: { $gte: since } }).select('createdAt').lean(),
    ]);

    const byDay = new Map(paidAgg.daily.map((d) => [d._id, d]));
    const newUsersByDay = new Map();
    usersRecent.forEach((u) => { const k = dayKey(u.createdAt); newUsersByDay.set(k, (newUsersByDay.get(k) || 0) + 1); });

    // Últimos 7 dias (do mais antigo para hoje)
    const week = [];
    for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
        const key = dayKey(d);
        const row = byDay.get(key) || {};
        const weekday = new Date(`${key}T12:00:00Z`).getUTCDay();
        week.push({
            date: key,
            label: WEEKDAYS[weekday],
            revenue: roundCents(row.revenue),
            orders: row.orders || 0,
            quotas: row.quotas || 0,
            newCustomers: newUsersByDay.get(key) || 0,
        });
    }

    res.json({
        success: true,
        data: {
            totalRaffles,
            activeRaffles,
            customers,
            totalQuotas: quotasAgg[0] ? quotasAgg[0].total : 0,
            soldQuotas,
            openTickets,
            pendingOrders,
            refunds,
            today: withAvgTicket(week[6]),
            yesterday: withAvgTicket(week[5]),
            week,
            weekRevenue: roundCents(week.reduce((s, d) => s + d.revenue, 0)),
            totalRevenue: roundCents(paidAgg.total[0] ? paidAgg.total[0].revenue : 0),
        },
    });
});


const isNumberString = (v) => (typeof v === 'string' || typeof v === 'number') && /^\d{1,7}$/.test(String(v).trim());

// @desc    Troca (permuta 1 por 1) de números entre dois clientes da mesma rifa.
//          O número A vai para o cliente B e o número B vai para o cliente A:
//          cada cliente continua com exatamente a mesma quantidade de cotas.
//          Regras: só números pagos; só com as VENDAS ABERTAS (depois de encerrar as
//          vendas o resultado pode já ser conhecido, e trocar seria escolher o
//          ganhador); motivo obrigatório; tudo fica no histórico.
// @route   POST /api/admin/swap-quota
// @access  Private/Admin
const swapQuota = asyncHandler(async (req, res) => {
    const { raffleId, userAId, numberA, userBId, numberB } = req.body;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().replace(/\s+/g, ' ') : '';

    if (!raffleId || !userAId || !numberA || !userBId || !numberB) {
        res.status(400);
        throw new Error('A troca é sempre 1 por 1: informe a rifa, os dois clientes e um número de cada um');
    }

    // Só strings no formato exato (nada de objetos/operadores vindos do JSON)
    for (const id of [raffleId, userAId, userBId]) {
        if (!isObjectIdString(id)) {
            res.status(400);
            throw new Error('ID inválido: use o ID copiado da lista de rifas/clientes');
        }
    }
    if (!isNumberString(numberA) || !isNumberString(numberB)) {
        res.status(400);
        throw new Error('Os números da troca devem ter só dígitos');
    }
    if (reason.length < 5 || reason.length > 300) {
        res.status(400);
        throw new Error('Informe o motivo da troca (5 a 300 caracteres): ele fica registrado no histórico');
    }

    if (String(userAId) === String(userBId)) {
        res.status(400);
        throw new Error('Escolha dois clientes diferentes');
    }

    const raffle = await Raffle.findById(raffleId);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }
    if (raffle.status !== 'active') {
        res.status(409);
        throw new Error(raffle.status === 'completed'
            ? 'Esta rifa já foi sorteada: não é mais possível trocar números'
            : 'As vendas desta rifa estão encerradas: trocas só são permitidas com a rifa ativa (antes do resultado)');
    }

    // As cotas são gravadas com zeros à esquerda (ex.: "0005"); aceita "5".
    const width = String(raffle.totalQuotas).length;
    const na = String(numberA).trim().padStart(width, '0');
    const nb = String(numberB).trim().padStart(width, '0');
    if (na === nb) {
        res.status(400);
        throw new Error('Os dois números precisam ser diferentes');
    }

    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            // Status relido dentro da transação: a rifa pode ter sido encerrada agora
            const open = await Raffle.exists({ _id: raffle._id, status: 'active' }).session(session);
            if (!open) throw httpError(409, 'As vendas desta rifa acabaram de ser encerradas: troca cancelada');

            const [qa, qb] = await Promise.all([
                Quota.findOne({ raffleId: raffle._id, number: na }).session(session),
                Quota.findOne({ raffleId: raffle._id, number: nb }).session(session),
            ]);

            if (!qa || String(qa.ownerId) !== String(userAId)) throw httpError(404, `O número ${na} não pertence ao cliente A`);
            if (!qb || String(qb.ownerId) !== String(userBId)) throw httpError(404, `O número ${nb} não pertence ao cliente B`);
            if (qa.status !== 'sold' || qb.status !== 'sold') {
                throw httpError(409, 'Só números já pagos podem ser trocados');
            }

            // O vínculo com o pedido acompanha o novo dono: um estorno futuro do
            // pedido de A retira de A o número que ele recebeu — nunca o que foi para B.
            const moveTo = (newOwner, orderId) => (orderId
                ? { $set: { ownerId: newOwner, orderId } }
                : { $set: { ownerId: newOwner }, $unset: { orderId: 1 } });
            const moveA = moveTo(qb.ownerId, qb.orderId); // número de A vai para B
            const moveB = moveTo(qa.ownerId, qa.orderId); // número de B vai para A

            // Atualizações condicionais: se algo mudou no meio do caminho, nada é alterado
            const [ra, rb] = await Promise.all([
                Quota.updateOne({ _id: qa._id, ownerId: qa.ownerId, status: 'sold' }, moveA, { session }),
                Quota.updateOne({ _id: qb._id, ownerId: qb.ownerId, status: 'sold' }, moveB, { session }),
            ]);
            if (ra.modifiedCount !== 1 || rb.modifiedCount !== 1) {
                throw httpError(409, 'Os números mudaram durante a troca. Atualize e tente novamente.');
            }

            await QuotaSwap.create([{
                kind: 'admin', raffleId: raffle._id, adminId: req.user._id,
                userA: qa.ownerId, numberA: na, userB: qb.ownerId, numberB: nb, reason,
            }], { session });
        });
    } catch (error) {
        res.status(error.status || 400);
        throw error;
    } finally {
        await session.endSession();
    }

    res.json({
        success: true,
        message: `Troca feita: ${na} ↔ ${nb}. Cada cliente continua com a mesma quantidade de cotas.`,
    });
});

// Carrega a rifa e normaliza o número sorteado (aceita "42" para "0042")
const loadDrawTarget = async (req, res, rawNumber) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        res.status(400);
        throw new Error('ID de rifa inválido');
    }
    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }
    // Aceita o número colado com espaços, pontos ou "Nº": só os dígitos contam
    const digits = String(rawNumber || '').replace(/\D/g, '');
    if (!digits) {
        res.status(400);
        throw new Error('Informe o número sorteado (somente dígitos)');
    }
    const width = String(raffle.totalQuotas).length;
    // Rifa de 10/100/1.000/.../100.000 cotas (10^k): valem os ÚLTIMOS k dígitos do
    // resultado da Loteria, e "0...0" corresponde ao último número (00000 → 100000).
    // Ex.: rifa de 100 cotas, bilhete 54321 → número 021. Regra no regulamento.
    if (/^10+$/.test(String(raffle.totalQuotas))) {
        const k = width - 1;
        const last = digits.slice(-k);
        return { raffle, number: /^0+$/.test(last) ? String(raffle.totalQuotas) : last.padStart(width, '0') };
    }
    if (digits.replace(/^0+/, '').length > width) {
        res.status(404);
        throw new Error(`O número ${digits} não existe nesta rifa (vai até ${String(raffle.totalQuotas).padStart(width, '0')})`);
    }
    return { raffle, number: digits.padStart(width, '0') };
};

// @desc    Etapa 1 do sorteio: verifica de quem é o número (não altera nada)
// @route   GET /api/admin/raffle/:id/draw?number=42
// @access  Private/Admin
// Dono de um número como o painel mostra (sorteio e busca de número)
const ownerDto = (u) => (u ? { id: u._id, name: u.name, email: u.email, phone: u.phone, formattedLeadId: u.getFormattedLeadId() } : null);

// Motivo pelo qual a rifa ainda não pode ser sorteada (null = pode).
// A data/hora do sorteio é só informativa: o admin encerra as vendas e lança o vencedor.
const drawBlocker = (raffle) => {
    if (raffle.status === 'completed') return 'Esta rifa já foi sorteada.';
    if (raffle.status === 'active' || raffle.isActive) {
        return 'As vendas ainda estão abertas. Desative a rifa (encerrar vendas) ANTES de o resultado ser divulgado e só depois sorteie.';
    }
    return null;
};

// O número vencedor precisa ter sido PAGO com as vendas abertas: pedido feito e
// pago antes de o admin encerrar as vendas. Antes, valia a hora do PEDIDO: dava
// para reservar antes do encerramento e pagar só depois de ver o resultado.
const boughtBeforeClose = async (quota, raffle, session) => {
    if (!quota.orderId) return true; // cotas antigas, sem vínculo com pedido
    const order = await Order.findById(quota.orderId).select('createdAt paidAt status').session(session || null);
    if (!order || order.status !== 'paid') return false;
    if (!raffle.salesClosedAt) return true;
    const deadline = new Date(raffle.salesClosedAt).getTime();
    return order.createdAt.getTime() <= deadline && Boolean(order.paidAt) && order.paidAt.getTime() <= deadline;
};

const previewDraw = asyncHandler(async (req, res) => {
    const { raffle, number } = await loadDrawTarget(req, res, req.query.number);

    const quota = await Quota.findOne({ raffleId: raffle._id, number });
    if (!quota) {
        res.status(404);
        throw new Error(`O número ${number} não existe nesta rifa`);
    }

    // Toda consulta fica registrada: consultar o dono de vários números antes de
    // "escolher" o vencedor aparece na auditoria.
    audit('sorteio_consulta', { user: req.user, req, status: 200, detail: `rifa ${raffle._id} número ${number}` });

    const owner = quota.ownerId ? await User.findById(quota.ownerId).select('name email phone sequentialId') : null;
    const reasons = {
        available: 'Este número não foi vendido: ninguém é dono dele.',
        reserved: 'Este número está reservado, mas ainda não foi pago.',
    };
    const blocker = drawBlocker(raffle);
    const validPurchase = quota.status === 'sold' && await boughtBeforeClose(quota, raffle);

    res.json({
        success: true,
        data: {
            raffle: { id: raffle._id, title: raffle.title, formattedId: raffle.getFormattedId(), status: raffle.status },
            number,
            quotaStatus: quota.status,
            owner: ownerDto(owner),
            canConfirm: !blocker && quota.status === 'sold' && validPurchase && Boolean(owner),
            reason: blocker || reasons[quota.status]
                || (!validPurchase ? 'Este número foi pago depois do encerramento das vendas e não pode ser o vencedor.' : null),
        },
    });
});

// @desc    Busca um número: em qual(is) rifa(s) ele está, situação
//          (disponível/reservado/pago), dono, pedido, trocas e se é o número
//          SORTEADO. Sem rifa escolhida, procura em todas. Só leitura.
//          Toda busca fica na auditoria (mostra dados pessoais do cliente).
// @route   GET /api/admin/number?number=42[&raffleId=...]
// @access  Private/Admin
const lookupNumber = asyncHandler(async (req, res) => {
    // Aceita o que for colado ("Nº 0042", "42 ", "000.042"): só os dígitos contam
    const digits = String(req.query.number || '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
    if (!digits || digits.length > 7 || Number(digits) < 1) {
        res.status(400);
        throw new Error('Digite o número que quer buscar (ex.: 42)');
    }
    const raffleId = typeof req.query.raffleId === 'string' && req.query.raffleId ? req.query.raffleId : null;
    if (raffleId && !isObjectIdString(raffleId)) {
        res.status(400);
        throw new Error('Rifa inválida');
    }

    // Só rifas em que esse número existe (número ≤ total de cotas)
    const raffles = await Raffle.find({ ...(raffleId ? { _id: raffleId } : {}), totalQuotas: { $gte: Number(digits) } })
        .sort({ sequentialId: -1 }).limit(50);
    if (!raffles.length) {
        res.status(404);
        throw new Error(raffleId
            ? `O número ${digits} não existe nesta rifa`
            : `Nenhuma rifa tem o número ${digits}`);
    }

    audit('consulta_numero', { user: req.user, req, status: 200, detail: `número ${digits}${raffleId ? ` rifa ${raffleId}` : ' (todas as rifas)'}` });

    const padded = (r) => digits.padStart(String(r.totalQuotas).length, '0');
    const quotas = await Quota.find({ $or: raffles.map((r) => ({ raffleId: r._id, number: padded(r) })) });
    const quotaByRaffle = new Map(quotas.map((q) => [String(q.raffleId), q]));

    const ownerIds = quotas.map((q) => q.ownerId).filter(Boolean);
    const orderIds = quotas.map((q) => q.orderId).filter(Boolean);
    const [owners, orders, swaps] = await Promise.all([
        User.find({ _id: { $in: ownerIds } }).select('name email phone sequentialId'),
        Order.find({ _id: { $in: orderIds } }).select('status createdAt paidAt expiresAt transactionId amount quantity'),
        QuotaSwap.find({ $or: raffles.map((r) => ({ raffleId: r._id, $or: [{ numberA: padded(r) }, { numberB: padded(r) }] })) })
            .sort({ createdAt: -1 }).limit(50)
            .populate('userA', 'name').populate('userB', 'name'),
    ]);
    const ownerById = new Map(owners.map((u) => [String(u._id), u]));
    const orderById = new Map(orders.map((o) => [String(o._id), o]));

    const results = raffles.map((raffle) => {
        const number = padded(raffle);
        const quota = quotaByRaffle.get(String(raffle._id));
        const owner = quota && quota.ownerId ? ownerById.get(String(quota.ownerId)) : null;
        const order = quota && quota.orderId ? orderById.get(String(quota.orderId)) : null;
        return {
            raffle: {
                id: raffle._id, title: raffle.title, formattedId: raffle.getFormattedId(),
                status: raffle.status, isActive: raffle.isActive, winningNumber: raffle.winningNumber, drawnAt: raffle.drawnAt,
            },
            number,
            status: quota ? quota.status : 'missing',
            isWinner: Boolean(raffle.winningNumber) && raffle.winningNumber === number,
            owner: ownerDto(owner),
            order: order
                ? {
                    id: order._id, status: order.status, createdAt: order.createdAt, paidAt: order.paidAt,
                    expiresAt: order.expiresAt, transactionId: order.transactionId, amount: order.amount, quantity: order.quantity,
                }
                : null,
            swaps: swaps
                .filter((s) => String(s.raffleId) === String(raffle._id))
                .map((s) => ({
                    createdAt: s.createdAt,
                    kind: s.kind || 'admin',
                    userA: { name: s.userA ? s.userA.name : 'Cliente' },
                    numberA: s.numberA,
                    userB: s.kind === 'reserved' ? null : { name: s.userB ? s.userB.name : 'Cliente' },
                    numberB: s.numberB,
                    reason: s.reason || '',
                })),
        };
    });

    // Número sorteado primeiro, depois os que têm dono
    const rank = (r) => (r.isWinner ? 0 : r.owner ? 1 : 2);
    results.sort((a, b) => rank(a) - rank(b));

    res.json({ success: true, data: { number: digits, results } });
});

// @desc    Etapa 2 do sorteio: confirma o vencedor e encerra a rifa (irreversível)
// @route   POST /api/admin/raffle/:id/draw   { winningNumber }
// @access  Private/Admin
const confirmDraw = asyncHandler(async (req, res) => {
    const { raffle, number } = await loadDrawTarget(req, res, req.body.winningNumber);
    const reference = typeof req.body.drawReference === 'string' ? req.body.drawReference.trim().replace(/\s+/g, ' ') : '';

    const blocker = drawBlocker(raffle);
    if (blocker) {
        res.status(409);
        throw new Error(blocker);
    }
    if (reference.length < 5 || reference.length > 200 || /[<>]/.test(reference)) {
        res.status(400);
        throw new Error('Informe a origem do resultado (5 a 200 caracteres), ex.: "Loteria Federal, concurso 5912, 29/11/2026". Ela fica pública para conferência.');
    }

    // O resultado não volta atrás: antes de gravar, pergunta à Efí se o Pix deste número
    // foi devolvido (estorno/MED). Se foi, as cotas são retiradas e ele não pode ganhar.
    const drawn = await Quota.findOne({ raffleId: raffle._id, number, status: 'sold' }).select('orderId');
    const drawnOrder = drawn && drawn.orderId ? await Order.findOne({ _id: drawn.orderId, gateway: 'efi', status: 'paid', transactionId: { $type: 'string' } }) : null;
    if (drawnOrder) {
        const check = await checkEfiOrder(drawnOrder, { force: true }).catch(() => 'erro');
        if (check === 'estornado') {
            res.status(409);
            throw new Error(`O Pix que pagou o número ${number} foi DEVOLVIDO ao cliente: ele não está mais pago e não pode ser o vencedor. Veja o alarme em Segurança.`);
        }
    }

    let winner;
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            const quota = await Quota.findOne({ raffleId: raffle._id, number }).session(session);
            if (!quota) throw httpError(404, `O número ${number} não existe nesta rifa`);
            if (quota.status !== 'sold' || !quota.ownerId) {
                throw httpError(409, 'Só um número já pago pode ser o vencedor');
            }
            if (!(await boughtBeforeClose(quota, raffle, session))) {
                throw httpError(409, 'Este número foi pago depois do encerramento das vendas e não pode ser o vencedor');
            }

            winner = await User.findById(quota.ownerId).select('name email phone').session(session);
            if (!winner) throw httpError(409, 'O dono deste número não existe mais');

            // Condição inclui "vendas encerradas": se alguém reativou a rifa agora, nada muda
            const result = await Raffle.updateOne(
                { _id: raffle._id, status: { $nin: ['completed', 'active'] }, isActive: false },
                { $set: { status: 'completed', isActive: false, featured: false, winningNumber: number, winnerId: winner._id, drawnAt: new Date(), drawReference: reference } },
                { session }
            );
            if (result.modifiedCount !== 1) throw httpError(409, 'A rifa mudou de situação (sorteada ou reativada). Atualize e tente de novo.');
        });
    } catch (error) {
        res.status(error.status || 400);
        throw error;
    } finally {
        await session.endSession();
    }

    // Rifa encerrada: PIX ainda não pagos são cancelados e as reservas liberadas.
    // (Se alguém pagar um desses PIX depois, vai para a lista de reembolso.)
    const pending = await Order.find({ raffleId: raffle._id, status: 'pending' }).select('_id');
    for (const { _id } of pending) {
        await closeOrder(_id, 'cancelled').catch((error) => console.error(`[sorteio] falha ao cancelar pedido ${_id}:`, error.message));
    }

    res.json({
        success: true,
        message: `Vencedor: ${winner.name} com o número ${number}. A rifa foi encerrada.`,
        data: { number, winner: { id: winner._id, name: winner.name, email: winner.email, phone: winner.phone } },
    });
});

// @desc    Histórico das trocas (mais recentes primeiro)
// @route   GET /api/admin/swaps
// @access  Private/Admin
const getSwaps = asyncHandler(async (req, res) => {
    const swaps = await QuotaSwap.find({})
        .sort({ createdAt: -1 })
        .limit(50)
        .populate('raffleId', 'title sequentialId')
        .populate('adminId', 'name email')
        .populate('userA', 'name email')
        .populate('userB', 'name email');

    const who = (u) => (u ? { name: u.name, email: u.email } : { name: 'Usuário removido', email: '' });

    res.json({
        success: true,
        data: swaps.map((s) => ({
            id: s._id,
            createdAt: s.createdAt,
            raffle: s.raffleId ? `${s.raffleId.title} (RFL-${String(s.raffleId.sequentialId || 0).padStart(6, '0')})` : 'Rifa excluída',
            kind: s.kind || 'admin',
            admin: s.kind === 'reserved' ? null : who(s.adminId),
            userA: who(s.userA),
            numberA: s.numberA,
            userB: s.kind === 'reserved' ? null : who(s.userB),
            numberB: s.numberB,
            reason: s.reason || '',
        })),
    });
});

const parsePackages = (raw, totalQuotas) => {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_PACKAGES.filter((p) => p <= totalQuotas);

    let list = raw;
    if (typeof raw === 'string') {
        try {
            list = JSON.parse(raw);
        } catch {
            list = raw.split(',');
        }
    }
    if (!Array.isArray(list)) list = [list];

    const packages = [...new Set(
        list.map((p) => parseInt(p, 10)).filter((p) => Number.isInteger(p) && p > 0 && p <= totalQuotas)
    )].sort((a, b) => a - b);

    return packages.length ? packages : DEFAULT_PACKAGES.filter((p) => p <= totalQuotas);
};

// Prêmios em R$ para os maiores compradores: até 3 valores, na ordem [1º, 2º, 3º].
// Vazio (ou tudo zerado) = rifa sem ranking. Aceita array ou JSON ("[500,200]"); texto
// solto não, porque "500,00" seria lido como dois prêmios. Posição vazia no meio não
// vale (3º lugar sem 2º). Retorna { prizes } ou { error }.
const MAX_TOP_PRIZE = 1000000;
const parseTopBuyerPrizes = (raw) => {
    if (raw === undefined || raw === null || raw === '') return { prizes: [] };
    let list = raw;
    if (typeof raw === 'string') {
        try {
            list = JSON.parse(raw);
        } catch {
            list = null;
        }
    }
    if (!Array.isArray(list) || list.length > MAX_POSITIONS) {
        return { error: `Prêmios do ranking inválidos: informe até ${MAX_POSITIONS} valores (1º, 2º e 3º lugar).` };
    }
    const values = [];
    for (const item of list) {
        const value = item === null || item === ''
            ? 0
            : (typeof item === 'number' || typeof item === 'string' ? Math.round(Number(item) * 100) / 100 : NaN);
        if (value === 0) { // posição sem prêmio
            values.push(0);
            continue;
        }
        if (!Number.isFinite(value) || value < 0.01 || value > MAX_TOP_PRIZE) {
            return { error: 'Prêmio do ranking inválido: use valores entre R$ 0,01 e R$ 1.000.000,00.' };
        }
        values.push(value);
    }
    while (values.length && values[values.length - 1] === 0) values.pop();
    if (values.includes(0)) {
        return { error: 'Preencha os prêmios do ranking em ordem: o 2º lugar precisa do 1º, e o 3º precisa do 2º.' };
    }
    return { prizes: values };
};

const formatPrizes = (prizes) => (prizes.length
    ? prizes.map((v, i) => `${i + 1}º R$ ${v.toFixed(2)}`).join(', ')
    : 'sem prêmios');

// Quantas cotas vão para o banco por vez ao criar uma rifa (memória baixa e constante)
const QUOTA_BATCH = 5000;

// Concurso da Loteria Federal: só dígitos, sem zeros à esquerda ("06122" → "6122"). Inválido → null
const parseContest = (value) => {
    const contest = typeof value === 'string' || typeof value === 'number'
        ? String(value).trim().replace(/^0+(?=\d)/, '')
        : '';
    return /^\d{1,6}$/.test(contest) ? contest : null;
};

// Data/hora do sorteio (ISO). Inválida → null
const parseDrawDate = (value) => {
    const date = typeof value === 'string' && value ? new Date(value) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
};

// @desc    Cria uma rifa (com imagem opcional) e gera todas as suas cotas
// @route   POST /api/admin/create-raffle
// @access  Private/Admin
const createRaffle = asyncHandler(async (req, res) => {
    const { title, description, pricePerQuota, totalQuotas, quickSelectPackages, federalContest, drawDate, topBuyerPrizes } = req.body;

    // Dado inválido: a imagem já gravada no banco é apagada ANTES de responder
    const fail = async (message) => {
        if (req.file) await deleteImage(req.file.filename);
        res.status(400);
        throw new Error(message);
    };

    if (!title || typeof title !== 'string' || !title.trim()) {
        await fail('Título da rifa é obrigatório');
    }
    if (title.trim().length > 150) {
        await fail('O título pode ter no máximo 150 caracteres');
    }
    if (description !== undefined && (typeof description !== 'string' || description.length > 2000)) {
        await fail('A descrição pode ter no máximo 2.000 caracteres');
    }

    const priceNum = Number(pricePerQuota);
    if (!Number.isFinite(priceNum) || priceNum < 0.01) {
        await fail('Preço por cota deve ser no mínimo R$ 0,01');
    }

    const quotasNum = Number(totalQuotas);
    if (!Number.isInteger(quotasNum) || quotasNum < 1 || quotasNum > 100000) {
        await fail('Total de cotas deve ser um número inteiro entre 1 e 100.000');
    }

    // Concurso da Loteria Federal (só dígitos, ex.: "6122") e data/hora do sorteio
    const contest = parseContest(federalContest);
    if (!contest) {
        await fail('Informe o número do concurso da Loteria Federal (só números, ex.: 6122)');
    }
    const drawAt = parseDrawDate(drawDate);
    if (!drawAt) {
        await fail('Informe a data e a hora do sorteio');
    }
    if (drawAt.getTime() <= Date.now()) {
        await fail('A data do sorteio precisa ser no futuro');
    }
    const topPrizes = parseTopBuyerPrizes(topBuyerPrizes);
    if (topPrizes.error) {
        await fail(topPrizes.error);
    }

    const raffleData = {
        title: title.trim(),
        pricePerQuota: Math.round(priceNum * 100) / 100,
        totalQuotas: quotasNum,
        availableQuotas: quotasNum,
        federalContest: contest,
        drawDate: drawAt,
        isActive: false, // nasce como rascunho; o admin ativa pelo painel
        status: 'draft',
        quickSelectPackages: parsePackages(quickSelectPackages, quotasNum),
    };
    if (topPrizes.prizes.length) raffleData.topBuyerPrizes = topPrizes.prizes;

    if (typeof description === 'string' && description.trim()) {
        raffleData.description = description.trim();
    }

    if (req.file) {
        raffleData.imageUrl = `/uploads/${req.file.filename}`;
        raffleData.imageFileName = req.file.filename;
    }

    const width = String(quotasNum).length;
    const session = await mongoose.startSession();
    let createdRaffle;

    try {
        await session.withTransaction(async () => {
            const [raffle] = await Raffle.create([raffleData], { session });

            // Cotas gravadas direto pelo driver e em lotes. Pelo Mongoose, 100 mil
            // cotas viravam 100 mil documentos completos na memória de uma vez e o
            // Render derrubava o servidor por falta de memória (erro 502 no painel).
            const now = new Date();
            for (let first = 1; first <= quotasNum; first += QUOTA_BATCH) {
                const last = Math.min(first + QUOTA_BATCH - 1, quotasNum);
                const batch = [];
                for (let n = first; n <= last; n += 1) {
                    batch.push({
                        raffleId: raffle._id,
                        number: String(n).padStart(width, '0'),
                        status: 'available',
                        createdAt: now,
                        updatedAt: now,
                        __v: 0,
                    });
                }
                await Quota.collection.insertMany(batch, { session, ordered: true });
            }

            createdRaffle = raffle;
        });
    } catch (error) {
        if (req.file) await deleteImage(req.file.filename);
        throw error;
    } finally {
        await session.endSession();
    }

    res.status(201).json({
        success: true,
        message: 'Rifa criada com sucesso! Ela está desativada; ative-a no painel para aparecer no site.',
        data: formatRaffle(createdRaffle, req, { includePrivate: true }),
    });
});

// @desc    Edita uma rifa (corrigir nome, descrição, imagem, pacotes, concurso...).
//          Regras para não prejudicar quem já comprou:
//          - total de cotas não muda (as cotas já existem; para mudar, exclua e crie de novo);
//          - preço só muda enquanto ninguém comprou nem reservou (bloqueado + alarme);
//          - concurso/data do sorteio: com cotas vendidas muda, mas gera alarme; depois
//            que as vendas fecharam com cotas vendidas, trava (o resultado pode já ser conhecido);
//          - prêmios do ranking dos maiores compradores: mesma regra do concurso;
//          - rifa já sorteada não muda.
// @route   PATCH /api/admin/raffle/:id   (multipart: campos que mudaram + imagem opcional)
// @access  Private/Admin
const updateRaffle = asyncHandler(async (req, res) => {
    const { title, description, pricePerQuota, quickSelectPackages, federalContest, drawDate, topBuyerPrizes } = req.body;

    // Qualquer recusa apaga a imagem nova (já gravada pelo upload) antes de responder
    const fail = async (status, message) => {
        if (req.file) await deleteImage(req.file.filename);
        res.status(status);
        throw new Error(message);
    };

    if (!isObjectIdString(req.params.id)) await fail(400, 'ID de rifa inválido');
    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) await fail(404, 'Rifa não encontrada');
    if (raffle.status === 'completed') await fail(409, 'Esta rifa já foi sorteada: não dá mais para editar');

    const [sold, reserved] = await Promise.all([
        Quota.countDocuments({ raffleId: raffle._id, status: 'sold' }),
        Quota.countDocuments({ raffleId: raffle._id, status: 'reserved' }),
    ]);
    const where = `rifa ${raffle.getFormattedId()} "${raffle.title}"`;

    if (title !== undefined) {
        if (typeof title !== 'string' || !title.trim()) await fail(400, 'Título da rifa é obrigatório');
        if (title.trim().length > 150) await fail(400, 'O título pode ter no máximo 150 caracteres');
        raffle.title = title.trim();
    }

    if (description !== undefined) {
        if (typeof description !== 'string' || description.length > 2000) await fail(400, 'A descrição pode ter no máximo 2.000 caracteres');
        raffle.description = description.trim();
    }

    if (pricePerQuota !== undefined) {
        const priceNum = Number(pricePerQuota);
        if (!Number.isFinite(priceNum) || priceNum < 0.01) await fail(400, 'Preço por cota deve ser no mínimo R$ 0,01');
        const price = Math.round(priceNum * 100) / 100;
        if (price !== raffle.pricePerQuota) {
            if (sold + reserved > 0) {
                raiseAlert('rifa_preco_bloqueado', { req, user: req.user, detail: `${where}: tentou mudar de R$ ${raffle.pricePerQuota} para R$ ${price} com ${sold} vendida(s) e ${reserved} reservada(s). Bloqueado.` });
                await fail(409, `Esta rifa já tem ${sold + reserved} cota(s) vendida(s) ou reservada(s): o preço não pode mais mudar (quem comprou pagou o preço anterior).`);
            }
            raffle.pricePerQuota = price;
        }
    }

    if (quickSelectPackages !== undefined) {
        raffle.quickSelectPackages = parsePackages(quickSelectPackages, raffle.totalQuotas);
    }

    if (federalContest !== undefined || drawDate !== undefined) {
        const contest = federalContest !== undefined ? parseContest(federalContest) : raffle.federalContest;
        if (!contest) await fail(400, 'Informe o número do concurso da Loteria Federal (só números, ex.: 6122)');
        const drawAt = drawDate !== undefined ? parseDrawDate(drawDate) : raffle.drawDate;
        if (!drawAt) await fail(400, 'Informe a data e a hora do sorteio');

        const contestChanged = contest !== raffle.federalContest;
        const dateChanged = !raffle.drawDate || drawAt.getTime() !== raffle.drawDate.getTime();
        if (dateChanged && drawAt.getTime() <= Date.now()) await fail(400, 'A data do sorteio precisa ser no futuro');

        if ((contestChanged || dateChanged) && sold > 0) {
            const what = `concurso ${raffle.federalContest || '—'} → ${contest}, sorteio ${raffle.drawDate ? raffle.drawDate.toISOString() : '—'} → ${drawAt.toISOString()}`;
            if (raffle.salesClosedAt) {
                raiseAlert('rifa_sorteio_alterado', { req, user: req.user, detail: `${where}: tentativa BLOQUEADA com as vendas já encerradas e ${sold} cota(s) vendida(s) (${what}).` });
                await fail(409, 'As vendas desta rifa já foram encerradas com cotas vendidas: o concurso e a data do sorteio não podem mais mudar.');
            }
            raiseAlert('rifa_sorteio_alterado', { req, user: req.user, detail: `${where}: alterado com ${sold} cota(s) já vendida(s) (${what}). Quem comprou viu o concurso anterior.` });
        }
        raffle.federalContest = contest;
        raffle.drawDate = drawAt;
    }

    // Prêmios do ranking dos maiores compradores. Quem já comprou pode estar
    // disputando o prêmio anunciado: com cotas vendidas, mudar gera alarme (alto se
    // algum prêmio diminuiu ou sumiu); com as vendas encerradas, trava (o ranking é final).
    if (topBuyerPrizes !== undefined) {
        const parsed = parseTopBuyerPrizes(topBuyerPrizes);
        if (parsed.error) await fail(400, parsed.error);
        const before = prizesOf(raffle);
        const after = parsed.prizes;
        if (before.join(',') !== after.join(',')) {
            if (sold > 0) {
                const what = `${formatPrizes(before)} → ${formatPrizes(after)}`;
                if (raffle.salesClosedAt) {
                    raiseAlert('rifa_premio_ranking_alterado', { req, user: req.user, severity: 'alto', detail: `${where}: tentativa BLOQUEADA com as vendas já encerradas e ${sold} cota(s) vendida(s) (${what}).` });
                    await fail(409, 'As vendas desta rifa já foram encerradas: os prêmios do ranking não podem mais mudar.');
                }
                const reduced = before.some((value, i) => !(after[i] >= value));
                raiseAlert('rifa_premio_ranking_alterado', {
                    req,
                    user: req.user,
                    severity: reduced ? 'alto' : 'medio',
                    detail: `${where}: alterado com ${sold} cota(s) já vendida(s) (${what}).${reduced ? ' Algum prêmio DIMINUIU ou foi retirado: quem comprou viu o valor anterior.' : ''}`,
                });
            }
            raffle.topBuyerPrizes = after.length ? after : undefined;
        }
    }

    const oldImage = req.file ? raffle.imageFileName : null;
    if (req.file) {
        raffle.imageUrl = `/uploads/${req.file.filename}`;
        raffle.imageFileName = req.file.filename;
    }

    try {
        await raffle.save();
    } catch (error) {
        if (req.file) await deleteImage(req.file.filename);
        throw error;
    }
    // A imagem antiga só sai depois que a nova ficou gravada na rifa
    if (oldImage) await deleteImage(oldImage);

    res.json({
        success: true,
        message: 'Rifa atualizada com sucesso',
        data: formatRaffle(raffle, req, { includePrivate: true, counts: { sold, reserved } }),
    });
});

// @desc    Compradores de uma rifa e os números de cada um
//          (`numbers` = pagos; `pendingNumbers` = reservados aguardando pagamento)
// @route   GET /api/admin/raffle/:id/buyers
// @access  Private/Admin
const getRaffleBuyers = asyncHandler(async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        res.status(400);
        throw new Error('ID de rifa inválido');
    }

    const raffle = await Raffle.findById(req.params.id);
    if (!raffle) {
        res.status(404);
        throw new Error('Rifa não encontrada');
    }

    const rows = await Quota.aggregate([
        { $match: { raffleId: raffle._id, status: { $in: ['sold', 'reserved'] } } },
        { $sort: { number: 1 } },
        {
            $group: {
                _id: { ownerId: '$ownerId', status: '$status' },
                numbers: { $push: '$number' },
                lastUpdate: { $max: '$updatedAt' },
            },
        },
    ]);

    const ownerIds = [...new Set(rows.map((r) => String(r._id.ownerId)))];
    const users = await User.find({ _id: { $in: ownerIds } }).select('name email phone sequentialId');
    const usersById = new Map(users.map((u) => [String(u._id), u]));

    const buyers = new Map();
    let sold = 0;
    let reserved = 0;
    for (const row of rows) {
        const userId = String(row._id.ownerId);
        if (!buyers.has(userId)) {
            const user = usersById.get(userId);
            buyers.set(userId, {
                userId,
                name: user ? user.name : 'Usuário removido',
                email: user ? user.email : '',
                phone: user ? user.phone : '',
                formattedLeadId: user ? user.getFormattedLeadId() : '',
                numbers: [],
                pendingNumbers: [],
                lastUpdate: row.lastUpdate,
            });
        }
        const buyer = buyers.get(userId);
        if (row._id.status === 'sold') {
            buyer.numbers.push(...row.numbers);
            sold += row.numbers.length;
        } else {
            buyer.pendingNumbers.push(...row.numbers);
            reserved += row.numbers.length;
        }
        if (row.lastUpdate > buyer.lastUpdate) buyer.lastUpdate = row.lastUpdate;
    }

    // Ranking dos maiores compradores, com os dados completos (para o admin pagar os prêmios)
    const prizes = prizesOf(raffle);
    const ranking = prizes.length ? await computeTopBuyers(raffle, prizes.length) : [];
    const topBuyers = prizes.map((prize, index) => {
        const row = ranking[index];
        const user = row && row.user;
        return {
            position: index + 1,
            prize,
            quotas: row ? row.quotas : 0,
            userId: row ? String(row.userId) : null,
            name: row ? (user ? user.name : 'Usuário removido') : null,
            email: user ? user.email : '',
            phone: user ? user.phone : '',
            formattedLeadId: user ? user.getFormattedLeadId() : '',
        };
    });

    res.json({
        success: true,
        data: {
            raffle: {
                id: raffle._id, title: raffle.title, formattedId: raffle.getFormattedId(), totalQuotas: raffle.totalQuotas,
                winningNumber: raffle.winningNumber || null, raffleStatus: Raffle.phaseOf(raffle), drawnAt: raffle.drawnAt || null,
            },
            topBuyers,
            totals: { sold, reserved, buyers: buyers.size },
            buyers: [...buyers.values()].sort((a, b) => new Date(b.lastUpdate) - new Date(a.lastUpdate)),
        },
    });
});

// @desc    Números de um cliente em todas as rifas
//          (`numbers` = pagos; `pendingNumbers` = reservados aguardando pagamento)
// @route   GET /api/admin/customer/:id/numbers
// @access  Private/Admin
const getCustomerNumbers = asyncHandler(async (req, res) => {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        res.status(400);
        throw new Error('ID de cliente inválido');
    }

    const user = await User.findById(req.params.id).select('name email');
    if (!user) {
        res.status(404);
        throw new Error('Cliente não encontrado');
    }

    const quotas = await Quota.find({ ownerId: user._id, status: { $in: ['sold', 'reserved'] } })
        .sort({ number: 1 })
        .populate('raffleId', 'title sequentialId winningNumber status isActive drawnAt');

    const raffles = new Map();
    for (const quota of quotas) {
        if (!quota.raffleId) continue; // rifa excluída
        const key = String(quota.raffleId._id);
        if (!raffles.has(key)) {
            raffles.set(key, {
                raffleId: key,
                title: quota.raffleId.title,
                formattedId: `RFL-${String(quota.raffleId.sequentialId || 0).padStart(6, '0')}`,
                numbers: [],
                pendingNumbers: [],
                winningNumber: quota.raffleId.winningNumber || null,
                raffleStatus: Raffle.phaseOf(quota.raffleId),
                drawnAt: quota.raffleId.drawnAt || null,
            });
        }
        const group = raffles.get(key);
        (quota.status === 'sold' ? group.numbers : group.pendingNumbers).push(quota.number);
    }

    res.json({
        success: true,
        data: { userId: user._id, name: user.name, email: user.email, raffles: [...raffles.values()] },
    });
});

// @desc    Pedidos pagos que não receberam todas as cotas (pagamento chegou
//          depois da reserva expirar e a rifa já não tinha cotas): reembolsar.
// @route   GET /api/admin/refunds
// @access  Private/Admin
const getRefunds = asyncHandler(async (req, res) => {
    // Pedidos já estornados pelo gateway saem da lista (o dinheiro já voltou)
    const orders = await Order.find(PENDING_REFUND_FILTER)
        .sort({ paidAt: -1 })
        .limit(100)
        .populate('userId', 'name email phone')
        .populate('raffleId', 'title sequentialId');

    res.json({
        success: true,
        data: orders.map((o) => ({
            id: o._id,
            paidAt: o.paidAt,
            transactionId: o.transactionId,
            customer: o.userId ? { name: o.userId.name, email: o.userId.email, phone: o.userId.phone } : null,
            raffle: o.raffleId ? `${o.raffleId.title} (RFL-${String(o.raffleId.sequentialId || 0).padStart(6, '0')})` : 'Rifa excluída',
            quantity: o.quantity,
            missing: o.shortfall,
            refundAmount: refundAmount(o),
        })),
    });
});

module.exports = { getRefunds, getStats, swapQuota, getSwaps, previewDraw, confirmDraw, lookupNumber, createRaffle, updateRaffle, getRaffleBuyers, getCustomerNumbers };
