const mongoose = require('mongoose');

const { randomUUID } = require('crypto');

const generateUUID = () => randomUUID();

const raffleSchema = mongoose.Schema({
    // ID Único de Criação (UUID) - Campo crucial
    creationId: {
        type: String,
        required: true,
        unique: true,
        default: () => `RFL-${generateUUID()}`,
        index: true
    },
    // ID Numérico Sequencial para fácil referência
    sequentialId: {
        type: Number,
        required: true,
        unique: true,
        index: true
    },
    title: {
        type: String,
        required: true,
        trim: true,
    },
    description: {
        type: String,
        trim: true,
        default: ''
    },
    pricePerQuota: {
        type: Number,
        required: true,
        min: 0.01,
        default: 0,
    },
    totalQuotas: {
        type: Number,
        required: true,
        min: 1,
        max: 100000,
        default: 0,
    },
    availableQuotas: {
        type: Number,
        required: true,
        min: 0,
        default: function() {
            return this.totalQuotas;
        }
    },
    // Rifa principal: aparece em destaque no topo do site (só uma por vez)
    featured: {
        type: Boolean,
        default: false,
        index: true,
    },
    // Ordem das demais rifas no site (menor primeiro), definida no painel
    displayOrder: {
        type: Number,
        default: 0,
    },
    isActive: {
        type: Boolean,
        required: true,
        default: false,
    },
    status: {
        type: String,
        // 'inactive' é usado ao desativar uma rifa pelo painel; sem ele o
        // toggle falhava na validação e a rifa nunca era desativada.
        enum: ['active', 'inactive', 'completed', 'cancelled', 'draft'],
        default: 'draft'
    },
    imageUrl: {
        type: String,
        default: null,
    },
    imageFileName: {
        type: String,
        default: null,
    },
    quickSelectPackages: [{
        type: Number,
        min: 1,
        max: 100000,
    }],
    // Prêmios em R$ para os maiores compradores da rifa, na ordem [1º, 2º, 3º].
    // Vazio = rifa sem ranking (o site não mostra nada). Ver services/topBuyers.js
    topBuyerPrizes: {
        type: [{ type: Number, min: 0.01, max: 1000000 }],
        default: undefined,
    },
    // Resultado do sorteio (preenchido quando o admin define o vencedor)
    winningNumber: {
        type: String,
        default: null,
    },
    winnerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    drawnAt: {
        type: Date,
        default: null,
    },
    // Quando as vendas foram encerradas (rifa desativada). O sorteio só é aceito
    // com as vendas encerradas, e o número vencedor precisa vir de um pedido
    // feito ANTES disso: ninguém compra depois de o resultado ser conhecido.
    salesClosedAt: {
        type: Date,
        default: null,
    },
    // Concurso da Loteria Federal que vai definir o resultado (ex.: "6122") e a
    // data/hora do sorteio. Obrigatórios ao CRIAR a rifa (validado no controller);
    // rifas antigas podem não ter.
    federalContest: {
        type: String,
        default: null,
        trim: true,
        maxlength: 10,
    },
    drawDate: {
        type: Date,
        default: null,
    },
    // Origem verificável do resultado (ex.: "Loteria Federal, concurso 5912, 29/11/2026").
    // Fica pública na página de resultados para qualquer participante conferir.
    drawReference: {
        type: String,
        default: null,
        trim: true,
        maxlength: 200,
    },
    // Campo para estatísticas
    totalParticipants: {
        type: Number,
        default: 0,
        min: 0
    },
    totalRevenue: {
        type: Number,
        default: 0,
        min: 0
    }
}, {
    timestamps: true,
});

// Gera o sequentialId antes da validação
raffleSchema.pre('validate', async function () {
    if (this.isNew && (!this.sequentialId || isNaN(this.sequentialId))) {
        const lastRaffle = await this.constructor.findOne({}, { sequentialId: 1 }, { sort: { sequentialId: -1 } });
        this.sequentialId = lastRaffle ? (lastRaffle.sequentialId || 0) + 1 : 1;
    }
});

// Garante o creationId
raffleSchema.pre('save', function () {
    if (this.isNew && !this.creationId) {
        this.creationId = `RFL-${generateUUID()}`;
    }
});

// Situação da rifa para quem vê os números: 'finalizada' (sorteada),
// 'encerrada' (vendas fechadas, aguardando sorteio) ou 'ativa'
raffleSchema.statics.phaseOf = function (raffle) {
    if (!raffle) return 'encerrada';
    if (raffle.status === 'completed') return 'finalizada';
    return raffle.status === 'active' && raffle.isActive ? 'ativa' : 'encerrada';
};

// Método para obter ID formatado
raffleSchema.methods.getFormattedId = function() {
    return `RFL-${this.sequentialId.toString().padStart(6, '0')}`;
};

// Método para obter ID completo
raffleSchema.methods.getCompleteId = function() {
    return `${this.creationId} (${this.getFormattedId()})`;
};

const Raffle = mongoose.model('Raffle', raffleSchema);

module.exports = Raffle;