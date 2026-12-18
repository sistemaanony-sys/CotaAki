// Ranking dos maiores compradores de uma rifa ("Maiores compradores").
//
// Só conta cota PAGA (status 'sold' nas cotas, a mesma fonte do sorteio):
//  - reserva aguardando pagamento não entra;
//  - pagamento estornado sai sozinho (as cotas voltam ao estoque);
//  - PIX pago depois do encerramento das vendas não entrega cotas, então não conta;
//  - a troca 1 por 1 do painel não muda a quantidade de ninguém.
// Empate: fica na frente quem chegou primeiro à quantidade (o pagamento do último
// pedido que lhe entregou cotas é o mais antigo).
// É recalculado a cada consulta (com um cache curto), então quem é ultrapassado
// perde a posição sozinho, sem ninguém precisar mexer no painel.
const Quota = require('../models/Quota');
const Order = require('../models/Order');
const User = require('../models/User');
const { maskName } = require('../utils/mask');

const MAX_POSITIONS = 3;
// O site consulta a cada 30 s: o cache evita refazer a contagem a cada visitante
const CACHE_MS = 15 * 1000;
const MAX_CACHED = 200;
const cache = new Map();

// Prêmios configurados (valores > 0, na ordem 1º, 2º, 3º). Vazio = rifa sem ranking.
const prizesOf = (raffle) => (Array.isArray(raffle && raffle.topBuyerPrizes) ? raffle.topBuyerPrizes : [])
    .slice(0, MAX_POSITIONS)
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);

/**
 * Os `limit` maiores compradores da rifa, já com o desempate aplicado.
 * @returns {Promise<Array<{ position, userId, user, quotas, reachedAt }>>}
 */
const computeTopBuyers = async (raffle, limit = MAX_POSITIONS) => {
    const counts = await Quota.aggregate([
        { $match: { raffleId: raffle._id, status: 'sold', ownerId: { $ne: null } } },
        { $group: { _id: '$ownerId', quotas: { $sum: 1 } } },
        { $sort: { quotas: -1 } },
    ]);
    if (!counts.length || limit < 1) return [];

    // Candidatos: os primeiros e todos os empatados com o último lugar do pódio
    const cutoff = counts[Math.min(limit, counts.length) - 1].quotas;
    const candidates = counts.filter((row) => row.quotas >= cutoff);

    // Quando cada candidato chegou à quantidade atual: o último pagamento que entregou cotas
    const reached = await Order.aggregate([
        {
            $match: {
                raffleId: raffle._id,
                userId: { $in: candidates.map((row) => row._id) },
                status: 'paid',
                paidAt: { $ne: null },
            },
        },
        { $match: { $expr: { $gt: ['$quantity', { $ifNull: ['$shortfall', 0] }] } } },
        { $group: { _id: '$userId', reachedAt: { $max: '$paidAt' } } },
    ]);
    const reachedAt = new Map(reached.map((row) => [String(row._id), row.reachedAt]));
    // Cotas antigas, sem pedido: contam como compradas antes de todos
    const timeOf = (row) => (reachedAt.has(String(row._id)) ? reachedAt.get(String(row._id)).getTime() : 0);

    candidates.sort((a, b) => (b.quotas - a.quotas)
        || (timeOf(a) - timeOf(b))
        || String(a._id).localeCompare(String(b._id)));
    const top = candidates.slice(0, limit);

    const users = await User.find({ _id: { $in: top.map((row) => row._id) } }).select('name email phone sequentialId');
    const usersById = new Map(users.map((user) => [String(user._id), user]));

    return top.map((row, index) => ({
        position: index + 1,
        userId: row._id,
        user: usersById.get(String(row._id)) || null,
        quotas: row.quotas,
        reachedAt: reachedAt.get(String(row._id)) || null,
    }));
};

/**
 * Ranking para o SITE: nome abreviado e quantidade de cotas. Nunca leva e-mail,
 * telefone ou ID do cliente. Posições ainda sem comprador vêm com name null.
 */
const publicTopBuyers = async (raffle) => {
    const prizes = prizesOf(raffle);
    if (!prizes.length) return { prizes: [], positions: [] };

    const key = String(raffle._id);
    const version = `${prizes.join(',')}|${raffle.salesClosedAt ? new Date(raffle.salesClosedAt).getTime() : ''}`;
    const hit = cache.get(key);
    if (hit && hit.version === version && Date.now() - hit.at < CACHE_MS) return hit.data;

    const ranking = await computeTopBuyers(raffle, prizes.length);
    const data = {
        prizes,
        positions: prizes.map((prize, index) => {
            const row = ranking[index];
            return {
                position: index + 1,
                prize,
                name: row ? maskName(row.user && row.user.name, 'Cliente') : null,
                quotas: row ? row.quotas : 0,
            };
        }),
    };

    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), version, data });
    return data;
};

// Só para os testes: força a próxima consulta a recalcular
const clearTopBuyersCache = () => cache.clear();

module.exports = { MAX_POSITIONS, prizesOf, computeTopBuyers, publicTopBuyers, clearTopBuyersCache };
