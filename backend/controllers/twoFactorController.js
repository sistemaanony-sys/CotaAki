const asyncHandler = require('express-async-handler');
const User = require('../models/User');
const totp = require('../utils/totp');
const generateToken = require('../utils/generateToken');
const { audit } = require('../utils/audit');
const { raiseAlert } = require('../utils/securityAlert');
const { accountLock, twoFactorLock, waitText } = require('../middleware/security');

const tooMany = (res, seconds, message) => {
    res.setHeader('Retry-After', String(seconds));
    res.status(429);
    throw new Error(`${message} Tente novamente em ${waitText(seconds)}.`);
};

// Confere a senha atual (ações sensíveis exigem a senha, não só a sessão aberta:
// quem roubar um token não consegue trocar/desligar o 2FA e trancar o dono fora).
// Senha errada aqui conta para o mesmo bloqueio do login: sem isso, quem roubasse
// o token poderia adivinhar a senha por esta tela, usando vários IPs.
const requirePassword = async (req, res, user) => {
    const locked = await accountLock.remaining(user.email);
    if (locked) tooMany(res, locked, 'Conta bloqueada temporariamente por excesso de senhas erradas.');
    const { password } = req.body;
    if (typeof password !== 'string' || !password || password.length > 128 || !(await user.matchPassword(password))) {
        const failures = await accountLock.fail(user.email);
        audit('2fa_senha_errada', { user, req, status: 401 });
        raiseAlert('senha_errada_admin', { req, user, detail: `Senha errada na configuração do 2FA (${failures}ª falha em 30 min).` });
        // 400, não 401: 401 faz o painel achar que a sessão caiu e desconectar o admin
        res.status(400);
        throw new Error('Senha incorreta');
    }
};

const loadUser = (id) => User.findById(id).select('+password +totpSecret +totpPendingSecret +totpLastStep');

// @desc    Situação do 2FA do admin logado
// @route   GET /api/admin/2fa
const getStatus = asyncHandler(async (req, res) => {
    res.json({ success: true, data: { enabled: Boolean(req.user.totpEnabled) } });
});

// @desc    Passo 1: gera um segredo novo (ainda não ativo) e devolve o link do QR Code
// @route   POST /api/admin/2fa/setup   { password }
const setup = asyncHandler(async (req, res) => {
    const user = await loadUser(req.user._id);
    if (user.totpEnabled) {
        res.status(409);
        throw new Error('A verificação em duas etapas já está ativa. Desative antes de configurar de novo.');
    }
    await requirePassword(req, res, user);

    const secret = totp.generateSecret();
    user.totpPendingSecret = totp.encrypt(secret);
    await user.save();

    res.json({
        success: true,
        data: { secret, otpauthUrl: totp.otpauthUrl(secret, user.email) },
    });
});

// @desc    Passo 2: confirma com um código do app e ativa o 2FA
// @route   POST /api/admin/2fa/enable   { code }
const enable = asyncHandler(async (req, res) => {
    const user = await loadUser(req.user._id);
    if (user.totpEnabled) {
        res.status(409);
        throw new Error('A verificação em duas etapas já está ativa');
    }
    if (!user.totpPendingSecret) {
        res.status(400);
        throw new Error('Gere o QR Code primeiro');
    }

    const secret = totp.decrypt(user.totpPendingSecret);
    const step = totp.verify(secret, req.body.code);
    if (step === null) {
        audit('2fa_codigo_errado', { user, req, status: 400, detail: 'ativação' });
        res.status(400);
        throw new Error('Código inválido. Confira se o horário do celular está automático e tente o próximo código.');
    }

    user.totpSecret = user.totpPendingSecret;
    user.totpPendingSecret = null;
    user.totpEnabled = true;
    user.totpLastStep = step;
    // Derruba as outras sessões abertas (abertas sem 2FA)
    user.tokensValidAfter = new Date(Math.floor(Date.now() / 1000) * 1000);
    await user.save();
    audit('2fa_ativado', { user, req, status: 200 });

    res.json({
        success: true,
        message: 'Verificação em duas etapas ativada. Outras sessões abertas foram encerradas.',
        // Login do painel, já com o 2FA comprovado (o código acabou de ser conferido)
        data: { token: generateToken(user._id, { isAdmin: true, scope: 'admin', mfa: true }), enabled: true },
    });
});

// @desc    Desativa o 2FA (exige senha E um código válido)
// @route   POST /api/admin/2fa/disable   { password, code }
const disable = asyncHandler(async (req, res) => {
    const user = await loadUser(req.user._id);
    if (!user.totpEnabled) {
        res.status(409);
        throw new Error('A verificação em duas etapas não está ativa');
    }
    await requirePassword(req, res, user);

    const blocked = await twoFactorLock.remaining(user.email);
    if (blocked) tooMany(res, blocked, 'Muitos códigos errados.');
    const step = totp.verify(totp.decrypt(user.totpSecret), req.body.code, user.totpLastStep);
    if (step === null) {
        await twoFactorLock.fail(user.email);
        audit('2fa_codigo_errado', { user, req, status: 400, detail: 'desativação' });
        raiseAlert('twofa_codigo_errado_config', { req, user, detail: 'Senha certa, código errado ao tentar DESATIVAR o 2FA.' });
        res.status(400);
        throw new Error('Código inválido');
    }

    user.totpEnabled = false;
    user.totpSecret = null;
    user.totpPendingSecret = null;
    user.totpLastStep = -1;
    await user.save();
    audit('2fa_desativado', { user, req, status: 200 });
    raiseAlert('twofa_desativado', { req, user, detail: 'Desativado pelo painel (com senha e código). Se não foi você, a conta de administrador está em perigo.' });

    res.json({ success: true, message: 'Verificação em duas etapas desativada', data: { enabled: false } });
});

module.exports = { getStatus, setup, enable, disable };
