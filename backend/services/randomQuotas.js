// Sorteio dos números de um pedido entre as cotas disponíveis (nunca em sequência).
//
// Antes: o banco lia TODAS as cotas livres da rifa (100 mil) a cada compra, só para
// escolher 10. Agora o servidor sorteia números ao acaso e pergunta ao banco só por eles.
// O sorteio continua justo: todo número livre tem a mesma chance (os candidatos são
// sorteados entre todos os números da rifa, e os livres entre eles são embaralhados).
const crypto = require('crypto');
const Quota = require('../models/Quota');

const ROUNDS = 3;
const MIN_CANDIDATES = 60;

const shuffle = (list) => {
    for (let i = list.length - 1; i > 0; i -= 1) {
        const j = crypto.randomInt(i + 1);
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
};

/**
 * @returns {Promise<Array<{ _id, number }>>} até `quantity` cotas disponíveis
 *          (menos que isso só se a rifa não tiver mais)
 */
const pickRandomAvailable = async (raffle, quantity, session) => {
    const total = Math.floor(Number(raffle.totalQuotas) || 0);
    const width = String(total).length; // mesmo formato da criação da rifa ("000042")
    const tried = new Set();
    const picked = [];

    for (let round = 0; round < ROUNDS && picked.length < quantity; round += 1) {
        const missing = quantity - picked.length;
        // Rifa quase vendida: cada rodada procura entre mais números
        const size = Math.max(MIN_CANDIDATES, missing * 3) * (round + 1) ** 2;
        // Pedido grande perto do tamanho da rifa: ler tudo de uma vez sai mais barato
        if (tried.size + size > total / 4) break;

        const candidates = [];
        while (candidates.length < size) {
            const number = String(crypto.randomInt(total) + 1).padStart(width, '0');
            if (!tried.has(number)) {
                tried.add(number);
                candidates.push(number);
            }
        }
        const free = await Quota.find({ raffleId: raffle._id, number: { $in: candidates }, status: 'available' })
            .select('number').session(session).lean();
        // O banco devolve em ordem crescente: sem embaralhar, os números baixos sairiam mais
        picked.push(...shuffle(free).slice(0, missing));
    }

    const missing = quantity - picked.length;
    if (missing > 0) {
        const rest = await Quota.aggregate([
            { $match: { raffleId: raffle._id, status: 'available', ...(picked.length ? { _id: { $nin: picked.map((q) => q._id) } } : {}) } },
            { $sample: { size: missing } },
            { $project: { _id: 1, number: 1 } },
        ]).session(session);
        picked.push(...rest);
    }
    return picked;
};

module.exports = { pickRandomAvailable };
