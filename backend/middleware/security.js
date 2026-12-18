// Proteções HTTP sem dependências externas:
//  - headers de segurança (equivalente ao essencial do helmet)
//  - limite de requisições por janela de tempo (contra força bruta e robôs)

const crypto = require('crypto');
const mongoose = require('mongoose');
const RateLimit = require('../models/RateLimit');
const { maskEmail } = require('../utils/mask');
const { raiseAlert } = require('../utils/securityAlert');
const { limitKey } = require('./clientIp');

const isProduction = () => process.env.NODE_ENV === 'production';

// ---------- Headers de segurança ----------
const securityHeaders = (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); // navegador não "adivinha" o tipo do arquivo
    res.setHeader('X-Frame-Options', 'DENY'); // impede o site de ser embutido em iframe (clickjacking)
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProduction()) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    // Respostas da API nunca devem ficar em cache de proxy/navegador (contêm dados pessoais)
    if (req.originalUrl.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store');
    }
    next();
};

// CSP do painel admin: só executa scripts do PRÓPRIO servidor (/admin.js).
// Nenhum script inline nem de terceiros (o CSS do Tailwind é compilado em /admin.css).
const ADMIN_CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
    "font-src 'self' https://cdnjs.cloudflare.com data:",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
].join('; ');

const adminCsp = (req, res, next) => {
    res.setHeader('Content-Security-Policy', ADMIN_CSP);
    next();
};

// Arquivos enviados são servidos como conteúdo inerte: mesmo que alguém
// consiga subir um arquivo malicioso, ele não executa script nenhum.
const uploadsCsp = (req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); // o site (outro domínio) precisa exibir as imagens
    next();
};

// ---------- Limite de requisições ----------
// Contadores dos limites de segurança ficam no MongoDB (sobrevivem a reinícios
// e valeriam mesmo com várias instâncias). Se o banco falhar, cai para a
// memória em vez de deixar passar sem limite.
const memory = new Map();

setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of memory) {
        if (bucket.resetAt <= now) memory.delete(key);
    }
}, 60 * 1000).unref();

const memoryHit = (id, windowMs) => {
    const now = Date.now();
    let bucket = memory.get(id);
    if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + windowMs };
        memory.set(id, bucket);
    }
    bucket.count += 1;
    return { count: bucket.count, resetAt: bucket.resetAt };
};

// Nem e-mail nem IP ficam gravados em texto no banco
const hashKey = (id) => crypto.createHash('sha256').update(id).digest('hex');
const dbReady = () => mongoose.connection.readyState === 1;

// +1 no contador (atômico). Janela vencida = recomeça do 1.
const dbHit = async (id, windowMs) => {
    const now = new Date();
    const active = { $gt: ['$resetAt', now] };
    const doc = await RateLimit.collection.findOneAndUpdate(
        { _id: hashKey(id) },
        [{
            $set: {
                count: { $cond: [active, { $add: ['$count', 1] }, 1] },
                resetAt: { $cond: [active, '$resetAt', new Date(now.getTime() + windowMs)] },
            },
        }],
        { upsert: true, returnDocument: 'after' }
    );
    return { count: doc.count, resetAt: doc.resetAt.getTime() };
};

const hit = async (id, windowMs) => {
    if (dbReady()) {
        try {
            return await dbHit(id, windowMs);
        } catch (error) {
            console.error('[rate-limit] banco indisponível, usando memória:', error.message);
        }
    }
    return memoryHit(id, windowMs);
};

const peek = async (id) => {
    if (dbReady()) {
        try {
            const doc = await RateLimit.collection.findOne({ _id: hashKey(id) });
            return doc ? { count: doc.count, resetAt: doc.resetAt.getTime() } : null;
        } catch (error) {
            console.error('[rate-limit] banco indisponível, usando memória:', error.message);
        }
    }
    return memory.get(id) || null;
};

const clear = async (id) => {
    memory.delete(id);
    if (dbReady()) await RateLimit.collection.deleteOne({ _id: hashKey(id) }).catch(() => {});
};

/**
 * @param {object} opts
 * @param {string} opts.name     nome do limite (separa contadores de rotas diferentes)
 * @param {number} opts.windowMs janela de tempo
 * @param {number} opts.max      máximo de requisições na janela
 * @param {(req) => string} [opts.key] chave extra além do IP (ex.: e-mail)
 * @param {string} opts.message  mensagem de erro
 * @param {boolean} [opts.persistent=true] false = só memória (limite geral, alto volume)
 */
const rateLimit = ({ name, windowMs, max, key, message, persistent = true }) => async (req, res, next) => {
    try {
        const extra = key ? key(req) : '';
        const id = `${name}|${limitKey(req.ip)}|${extra}`;
        const bucket = persistent ? await hit(id, windowMs) : memoryHit(id, windowMs);

        if (bucket.count > max) {
            const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            if (bucket.count === max + 1) {
                console.warn(`[rate-limit] ${name} bloqueado: ${req.ip}${extra ? ` (${maskEmail(extra)})` : ''}`);
                // 1º bloqueio da janela vira alarme (as repetições somam no mesmo alarme)
                raiseAlert(name === 'api' ? 'excesso_requisicoes' : 'forca_bruta', {
                    req,
                    email: extra && extra.includes('@') ? extra : '',
                    detail: `Limite "${name}" atingido: mais de ${max} tentativa(s) em ${Math.round(windowMs / 60000)} min a partir deste IP.`,
                });
            }
            return res.status(429).json({
                success: false,
                message: `${message} Tente novamente em ${waitText(retryAfter)}.`,
            });
        }
        return next();
    } catch (error) {
        return next(error);
    }
};

// ---------- Bloqueio de conta por falhas (de qualquer IP) ----------
// Pega ataques distribuídos (botnet com milhares de IPs) contra UMA conta.
// Conta só falhas; um login certo zera o contador.
const failureLock = ({ name, windowMs, max, label }) => {
    const id = (email) => `${name}|${email}`;
    return {
        max,
        // Segundos restantes de bloqueio (0 = liberado)
        async remaining(email) {
            const entry = await peek(id(email));
            if (!entry || entry.resetAt <= Date.now() || entry.count < max) return 0;
            return Math.ceil((entry.resetAt - Date.now()) / 1000);
        },
        // Devolve quantas falhas a conta já tem na janela (=== max no momento do bloqueio)
        async fail(email) {
            const entry = await hit(id(email), windowMs);
            if (entry.count === max) console.warn(`[segurança] conta ${maskEmail(email)} bloqueada: ${max} ${label}`);
            return entry.count;
        },
        async success(email) {
            await clear(id(email));
        },
    };
};

// ---------- Cota por conta (ex.: quantas trocas de senha por dia) ----------
// Conta só ações que passaram por todas as conferências (senha atual, 2FA...).
// `take` soma 1 de forma atômica e diz se ainda estava dentro do limite.
const accountQuota = ({ name, windowMs }) => ({
    async take(key, max) {
        const entry = await hit(`${name}|${key}`, windowMs);
        return {
            allowed: entry.count <= max,
            count: entry.count,
            retryAfter: Math.max(1, Math.ceil((entry.resetAt - Date.now()) / 1000)),
        };
    },
    async used(key) {
        const entry = await peek(`${name}|${key}`);
        return entry && entry.resetAt > Date.now() ? entry.count : 0;
    },
});

const HOUR = 60 * 60 * 1000;
// Trocas de senha por conta (área do cliente, painel e "Esqueci minha senha" somados)
const passwordChangeQuota = accountQuota({ name: 'troca-senha', windowMs: 24 * HOUR });
// Códigos de troca de e-mail enviados por conta (contra envio em massa de e-mails)
const emailCodeQuota = accountQuota({ name: 'codigo-troca-email', windowMs: 1 * HOUR });
// Códigos de recuperação de senha por conta, por dia: pedir código novo a cada
// minuto não serve para "chutar" milhares de códigos ao longo do mês
const recoveryCodeQuota = accountQuota({ name: 'codigo-recuperacao', windowMs: 24 * HOUR });

// Bloqueio em duas janelas: a curta (30 min) segura o ataque rápido; a longa
// (24 h) pega quem tenta DEVAGAR, logo abaixo do limite curto, o dia inteiro.
const combinedLock = (short, daily) => ({
    max: short.max,
    async remaining(email) {
        const [a, b] = await Promise.all([short.remaining(email), daily.remaining(email)]);
        return Math.max(a, b);
    },
    // Devolve as falhas da janela curta (=== max no momento do bloqueio)
    async fail(email) {
        const [count] = await Promise.all([short.fail(email), daily.fail(email)]);
        return count;
    },
    async success(email) {
        await Promise.all([short.success(email), daily.success(email)]);
    },
});

// Senhas (ou códigos) errados: 15 em 30 min ou 50 em 24 h bloqueiam a conta.
// (O dono sai do bloqueio pelo "Esqueci minha senha"; o admin, com senha + 2FA.)
const accountLock = combinedLock(
    failureLock({ name: 'bloqueio-conta', windowMs: 30 * 60 * 1000, max: 15, label: 'senhas erradas' }),
    failureLock({ name: 'bloqueio-conta-dia', windowMs: 24 * HOUR, max: 50, label: 'senhas erradas em 24 h' })
);
// Códigos 2FA errados COM a senha certa: só quem já tem a senha chega aqui,
// então um estranho não consegue esgotar este limite para trancar o admin.
// 10 em 30 min ou 20 em 24 h: chutar o código devagar o ano todo deixa de compensar.
const twoFactorLock = combinedLock(
    failureLock({ name: 'bloqueio-2fa', windowMs: 30 * 60 * 1000, max: 10, label: 'códigos 2FA errados' }),
    failureLock({ name: 'bloqueio-2fa-dia', windowMs: 24 * HOUR, max: 20, label: 'códigos 2FA errados em 24 h' })
);

// Destrava uma conta (senha e 2FA). Usado pelo "npm run create-admin", que troca
// a senha: é a saída de emergência se um invasor que tem a senha travar o painel.
const unlockAccount = (email) => Promise.all([accountLock.success(email), twoFactorLock.success(email)]);

// "12 minuto(s)" ou, para bloqueios longos, "5 hora(s)"
const waitText = (seconds) => (seconds > 90 * 60 ? `${Math.ceil(seconds / 3600)} hora(s)` : `${Math.ceil(seconds / 60)} minuto(s)`);

const MIN = 60 * 1000;
const emailKey = (req) => (typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase().slice(0, 254) : '');

const limits = {
    // Força bruta numa conta específica: 8 tentativas a cada 15 min por IP+e-mail
    loginPerAccount: rateLimit({ name: 'login-conta', windowMs: 15 * MIN, max: 8, key: emailKey, message: 'Muitas tentativas de login para este e-mail.' }),
    // Varredura de muitas contas a partir do mesmo IP
    loginPerIp: rateLimit({ name: 'login-ip', windowMs: 15 * MIN, max: 40, message: 'Muitas tentativas de login.' }),
    // Criação de contas em massa
    register: rateLimit({ name: 'cadastro', windowMs: 60 * MIN, max: 10, message: 'Muitos cadastros feitos a partir desta conexão.' }),
    // Pedidos/reservas: impede robôs de travar as cotas
    createOrder: rateLimit({ name: 'pedido', windowMs: 10 * MIN, max: 15, message: 'Muitos pedidos em pouco tempo.' }),
    // Fale conosco: novas mensagens (anti-spam) e consultas por protocolo/código (anti-adivinhação)
    supportCreate: rateLimit({ name: 'atendimento', windowMs: 60 * MIN, max: 6, message: 'Muitas mensagens enviadas a partir desta conexão.' }),
    supportLookup: rateLimit({ name: 'atendimento-consulta', windowMs: 15 * MIN, max: 30, message: 'Muitas consultas de atendimento.' }),
    // Recuperação de conta: pedidos de código (por IP e por e-mail) e tentativas
    recoveryPerIp: rateLimit({ name: 'recuperacao-ip', windowMs: 60 * MIN, max: 10, message: 'Muitos pedidos de recuperação a partir desta conexão.' }),
    recoveryPerAccount: rateLimit({ name: 'recuperacao-conta', windowMs: 60 * MIN, max: 5, key: emailKey, message: 'Muitos pedidos de recuperação para este e-mail.' }),
    recoveryReset: rateLimit({ name: 'recuperacao-codigo', windowMs: 15 * MIN, max: 20, message: 'Muitas tentativas de código.' }),
    // Área do cliente: alterar dados e senha
    account: rateLimit({ name: 'minha-conta', windowMs: 15 * MIN, max: 20, message: 'Muitas alterações de conta em pouco tempo.' }),
    // Ativar/desativar 2FA (exige senha): impede adivinhar a senha por aqui
    twoFactor: rateLimit({ name: '2fa', windowMs: 15 * MIN, max: 10, message: 'Muitas tentativas na verificação em duas etapas.' }),
    // Limite geral da API (por IP): só memória — é alto volume e não protege segredo nenhum
    api: rateLimit({ name: 'api', windowMs: 1 * MIN, max: 300, message: 'Muitas requisições.', persistent: false }),
};

module.exports = {
    securityHeaders, adminCsp, uploadsCsp, rateLimit, limits, accountLock, twoFactorLock,
    passwordChangeQuota, emailCodeQuota, recoveryCodeQuota, waitText, unlockAccount,
};
