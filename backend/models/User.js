const mongoose = require('mongoose');
const { hashPassword, comparePassword, isOutdatedHash } = require('../utils/passwordHash');

const { randomUUID } = require('crypto');

const generateUUID = () => randomUUID();

const userSchema = mongoose.Schema({
    leadId: {
        type: String,
        required: true,
        unique: true,
        default: () => `LED-${generateUUID()}`,
        index: true
    },
    sequentialId: {
        type: Number,
        required: true,
        unique: true,
        index: true
    },
    name: {
        type: String,
        required: true,
        trim: true,
    },
    email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true,
    },
    phone: {
        type: String,
        required: true,
        trim: true,
    },
    // CPF (só dígitos), pedido na primeira compra porque o gateway PIX exige.
    // Dado pessoal: não sai do banco em consultas comuns (select: false).
    cpf: {
        type: String,
        default: null,
        select: false,
    },
    // Hash da senha: nunca sai do banco, a não ser quando pedido explicitamente
    // com .select('+password') (login e ações que conferem a senha).
    password: {
        type: String,
        required: true,
        minlength: 6,
        select: false,
    },
    isAdmin: {
        type: Boolean,
        required: true,
        default: false,
    },
    firstRaffleAccessed: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Raffle',
        default: null
    },
    participatedRaffles: [{
        raffleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Raffle',
            required: true
        },
        participatedAt: {
            type: Date,
            default: Date.now
        },
        quotasPurchased: {
            type: Number,
            default: 0
        },
        totalSpent: {
            type: Number,
            default: 0
        }
    }],
    totalQuotasPurchased: {
        type: Number,
        default: 0,
        min: 0
    },
    totalSpent: {
        type: Number,
        default: 0,
        min: 0
    },
    status: {
        type: String,
        enum: ['active', 'inactive', 'suspended'],
        default: 'active'
    },
    lastActivityAt: {
        type: Date,
        default: Date.now
    },
    // Quando a senha muda, todos os logins (tokens) emitidos antes deixam de valer
    passwordChangedAt: {
        type: Date,
        default: null
    },
    // "Sair" no painel: todos os tokens emitidos antes desta data deixam de valer
    tokensValidAfter: {
        type: Date,
        default: null
    },
    // Recuperação de conta ("Esqueci minha senha"): só o HASH do código fica
    // salvo, com validade e contador de tentativas erradas.
    resetCodeHash: {
        type: String,
        default: null,
        select: false
    },
    resetCodeExpires: {
        type: Date,
        default: null,
        select: false
    },
    resetCodeAttempts: {
        type: Number,
        default: 0,
        select: false
    },
    resetCodeSentAt: {
        type: Date,
        default: null,
        select: false
    },
    // Troca de e-mail aguardando confirmação: o código vai para o e-mail NOVO e
    // a troca só vale depois de confirmada (só o HASH do código fica salvo).
    pendingEmail: {
        type: String,
        default: null,
        select: false
    },
    pendingEmailCodeHash: {
        type: String,
        default: null,
        select: false
    },
    pendingEmailExpires: {
        type: Date,
        default: null,
        select: false
    },
    pendingEmailAttempts: {
        type: Number,
        default: 0,
        select: false
    },
    pendingEmailSentAt: {
        type: Date,
        default: null,
        select: false
    },
    // Verificação em duas etapas (admins). O segredo fica criptografado e nunca
    // sai do banco em consultas comuns (select: false).
    totpEnabled: {
        type: Boolean,
        default: false
    },
    totpSecret: {
        type: String,
        default: null,
        select: false
    },
    // Segredo gerado mas ainda não confirmado com um código
    totpPendingSecret: {
        type: String,
        default: null,
        select: false
    },
    // Último passo de 30 s aceito: impede reutilizar o mesmo código
    totpLastStep: {
        type: Number,
        default: -1,
        select: false
    },
    // Admins: IPs (em hash) dos últimos logins no painel. Login de um IP novo
    // gera um aviso em "Segurança".
    adminLoginIps: {
        type: [String],
        default: undefined,
        select: false
    }
}, {
    timestamps: true,
});

// Gera o sequentialId antes da validação
userSchema.pre('validate', async function () {
    if (this.isNew && !this.sequentialId) {
        const lastUser = await this.constructor.findOne({}, { sequentialId: 1 }, { sort: { sequentialId: -1 } });
        this.sequentialId = lastUser ? lastUser.sequentialId + 1 : 1;
    }
});

// Garante o leadId
userSchema.pre('save', function () {
    if (this.isNew && !this.leadId) {
        this.leadId = `LED-${generateUUID()}`;
    }
});

userSchema.methods.getFormattedLeadId = function() {
    return `LED-${this.sequentialId.toString().padStart(6, '0')}`;
};

userSchema.methods.addRaffleParticipation = function(raffleId, quotasPurchased, totalSpent) {
    const existingParticipation = this.participatedRaffles.find(
        p => p.raffleId.toString() === raffleId.toString()
    );
    
    if (existingParticipation) {
        existingParticipation.quotasPurchased += quotasPurchased;
        existingParticipation.totalSpent += totalSpent;
        existingParticipation.participatedAt = new Date();
    } else {
        this.participatedRaffles.push({
            raffleId,
            quotasPurchased,
            totalSpent,
            participatedAt: new Date()
        });
        
        // Se for a primeira participação, registrar
        if (!this.firstRaffleAccessed) {
            this.firstRaffleAccessed = raffleId;
        }
    }
    
    this.totalQuotasPurchased += quotasPurchased;
    this.totalSpent += totalSpent;
    this.lastActivityAt = new Date();
    
    return this.save();
};

userSchema.methods.matchPassword = async function (enteredPassword) {
    if (!this.password) throw new Error('Senha não carregada: use .select(\'+password\') na consulta');
    return comparePassword(enteredPassword, this.password);
};

// Criptografa a senha apenas quando ela foi alterada. O `return` é essencial:
// sem ele o hash era recalculado sobre o hash anterior a cada save(),
// corrompendo a senha e impedindo o login do usuário.
userSchema.pre('save', async function () {
    if (!this.isModified('password')) {
        return;
    }
    // Cadastro: a senha já chega embaralhada (ver registerUser), para a conta não ser
    // refeita a cada disputa pelo número do cliente
    if (this.isNew && this.$locals.passwordHashed) return;

    this.password = await hashPassword(this.password);
    // 1 s de folga: o token emitido logo após a troca continua válido.
    // Na atualização automática do hash (mesma senha) os logins não caem.
    if (!this.isNew && !this.$locals.rehashOnly) this.passwordChangedAt = new Date(Date.now() - 1000);
});

// Hash antigo (custo menor) → recalcula com o custo atual no próximo login certo
userSchema.methods.needsRehash = function () {
    return isOutdatedHash(this.password);
};

const User = mongoose.model('User', userSchema);

module.exports = User;