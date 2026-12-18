const asyncHandler = require('express-async-handler');
const { hashPassword, hashPasswordSync, comparePassword } = require('../utils/passwordHash');
const crypto = require('crypto');
const generateToken = require('../utils/generateToken');
const User = require('../models/User');
const {
    accountLock, twoFactorLock, passwordChangeQuota, emailCodeQuota, recoveryCodeQuota, waitText,
} = require('../middleware/security');
const { require2fa } = require('../middleware/authMiddleware');
const { checkPassword, checkAdminPassword } = require('../utils/passwordPolicy');
const totp = require('../utils/totp');
const { audit } = require('../utils/audit');
const { raiseAlert, downgradeAlerts } = require('../utils/securityAlert');
const { verifyCaptcha } = require('../utils/captcha');
const { normalizeCpf, isValidCpf } = require('../utils/cpf');
const { maskEmail } = require('../utils/mask');
const notify = require('../utils/notify');
// E-mail novo: só caracteres comuns · e-mail de conta antiga (recuperação): regra antiga
const { EMAIL_REGEX, LEGACY_EMAIL_REGEX } = require('../utils/email');
const { stripInvisible } = require('../utils/text');

// Nome: sem caracteres invisíveis (disfarce no painel) e com espaços simples
const cleanName = (value) => (typeof value === 'string' ? stripInvisible(value).trim().replace(/\s+/g, ' ') : '');

// passwordMax (128) vale só no LOGIN: contas antigas podem ter senha longa (o bcrypt
// compara os mesmos 72 bytes). Senhas NOVAS são limitadas a 72 bytes (passwordPolicy).
const LIMITS = { name: 100, email: 254, passwordMin: 8, passwordMax: 128 };
const EMAIL_UNAVAILABLE = 'Não foi possível criar a conta com este e-mail. Se você já tem cadastro, use "Fazer login".';

const envInt = (name, fallback, min, max) => {
    const n = parseInt(process.env[name], 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
// Quantas vezes a senha de uma conta pode ser trocada a cada 24 horas
// (área do cliente + painel + "Esqueci minha senha", somados)
const passwordChangesPerDay = (user) => (user.isAdmin
    ? envInt('ADMIN_PASSWORD_CHANGES_PER_DAY', 2, 1, 20)
    : envInt('PASSWORD_CHANGES_PER_DAY', 3, 1, 50));
// Códigos de troca de e-mail que uma conta pode pedir por hora
const EMAIL_CODES_PER_HOUR = 5;
// Códigos de recuperação de senha que uma conta recebe por dia (5 códigos x 5 tentativas)
const RECOVERY_CODES_PER_DAY = 5;

// Hash fixo usado quando o e-mail não existe: o login leva o mesmo tempo
// nos dois casos, então não dá para descobrir quais e-mails têm conta.
const DUMMY_HASH = hashPasswordSync('senha-inexistente-para-tempo-constante');

// O schema grava o e-mail em minúsculas; a busca precisa fazer o mesmo,
// senão quem se cadastrou com letra maiúscula não consegue logar.
const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

// Código do autenticador vindo do formulário (só texto/número, curto)
const cleanTotp = (value) => (typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\s/g, '').slice(0, 20) : '');

// scope 'admin' = login pelo painel (abre a API do painel); 'site' = site do cliente
const userPayload = (user, { scope = 'site', mfa = false } = {}) => ({
    _id: user._id,
    name: user.name,
    email: user.email,
    isAdmin: user.isAdmin,
    totpEnabled: Boolean(user.totpEnabled),
    token: generateToken(user._id, { isAdmin: user.isAdmin, scope, mfa }),
});

// Confere o código do app autenticador e grava o passo usado de forma atômica
// (o mesmo código não serve duas vezes).
const checkTotp = async (user, code) => {
    let step = null;
    try {
        step = totp.verify(totp.decrypt(user.totpSecret), code, user.totpLastStep);
    } catch (error) {
        console.error('[2fa] segredo ilegível (JWT_SECRET mudou?):', error.message);
    }
    return step !== null && User.updateOne(
        { _id: user._id, totpLastStep: { $lt: step } },
        { $set: { totpLastStep: step } }
    ).then((r) => r.modifiedCount === 1);
};

// Erro com dados extras para a tela ({ needs2fa: true } mostra o campo do código)
const httpError = (status, message, extra) => Object.assign(new Error(message), { status, ...(extra ? { extra } : {}) });

// 3 códigos errados na MESMA CONTA = crítico, mesmo vindo de IPs diferentes
// (contar só por IP deixava quem troca de rede a cada tentativa abaixo do alarme)
const severity2fa = (failures, type = 'codigo_2fa_errado') => (type === 'codigo_2fa_errado' && failures >= 3 ? 'critico' : undefined);

// Conta de ADMIN: ações sensíveis (trocar senha ou e-mail, recuperar a conta)
// exigem também o código do aplicativo autenticador. Sem o código, a resposta
// pede o código; código errado conta no limite do 2FA e dispara o alarme.
const requireAdminTotp = async (user, rawCode, req, { context, alertType = 'codigo_2fa_errado' }) => {
    if (!user.isAdmin) return;
    if (!user.totpEnabled) {
        if (require2fa()) throw httpError(403, 'Ative a verificação em duas etapas no painel antes de fazer esta alteração.');
        return; // desenvolvimento sem 2FA obrigatório
    }
    const code = cleanTotp(rawCode);
    if (!code) throw httpError(400, 'Conta de administrador: digite também o código de 6 dígitos do aplicativo autenticador.', { needs2fa: true });
    const blocked = await twoFactorLock.remaining(user.email);
    if (blocked) throw httpError(429, `Muitos códigos errados. Tente novamente em ${waitText(blocked)}.`, { needs2fa: true });
    if (!(await checkTotp(user, code))) {
        const failures = await twoFactorLock.fail(user.email);
        audit('2fa_codigo_errado', { user, req, status: 400, detail: context });
        raiseAlert(alertType, { req, user, severity: severity2fa(failures, alertType), detail: `Código do autenticador errado (${context}).` });
        throw httpError(400, 'Código do autenticador inválido ou já usado. Aguarde o próximo código e tente de novo.', { needs2fa: true });
    }
};

// Regras da senha nova: admin tem regra mais forte (12+, maiúscula, minúscula e número)
const passwordProblem = (user, password) => (user.isAdmin
    ? checkAdminPassword(password, { email: user.email, name: user.name })
    : checkPassword(password, { min: LIMITS.passwordMin, email: user.email, name: user.name }));

// Controle da QUANTIDADE de trocas de senha: cada conta troca a senha no máximo
// N vezes a cada 24 h. Passou disso = alguém insistindo na conta: bloqueia e
// dispara o alarme (crítico se for a conta de um administrador).
const consumePasswordChange = async (user, req, how) => {
    const max = passwordChangesPerDay(user);
    const quota = await passwordChangeQuota.take(String(user._id), max);
    if (quota.allowed) return;
    const hours = Math.max(1, Math.ceil(quota.retryAfter / 3600));
    audit('troca_senha_bloqueada', { user, req, status: 429, detail: `${quota.count}ª troca em 24 h (${how})` });
    raiseAlert('limite_troca_senha', {
        req,
        user,
        severity: user.isAdmin ? 'critico' : 'medio',
        detail: `${quota.count}ª tentativa de trocar a senha em 24 horas (${how}). Limite: ${max} por dia.`,
    });
    throw httpError(429, `Por segurança, a senha desta conta só pode ser trocada ${max} vez(es) a cada 24 horas. Tente novamente em ${hours} hora(s). Se não foi você que tentou, fale com a nossa equipe.`);
};

// Senha trocada: auditoria, alarme (admin) e e-mail de aviso para o dono da conta
const afterPasswordChanged = (user, req, action, how) => {
    audit(action, { user, req, status: 200, detail: how });
    if (user.isAdmin) {
        raiseAlert('senha_admin_alterada', { req, user, detail: `Senha trocada ${how}. Se não foi você: recupere a conta, troque a senha e o 2FA.` });
    }
    notify.sendPasswordChangedNotice({ to: user.email, name: user.name, how })
        .catch((error) => console.error(`[senha] falha ao avisar ${maskEmail(user.email)} da troca de senha: ${error.message}`));
};

// Admin: guarda (em hash) os IPs dos logins no painel; IP novo gera um aviso
const ipHash = (ip) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`ip:${ip}`).digest('hex').slice(0, 32);
const rememberAdminIp = async (user, req) => {
    const hashValue = ipHash(String(req.ip || ''));
    const doc = await User.findById(user._id).select('+adminLoginIps');
    const known = (doc && doc.adminLoginIps) || [];
    if (known.includes(hashValue)) return;
    if (known.length) {
        raiseAlert('novo_ip_admin', { req, user, detail: `Login no painel a partir de ${req.ip}. Se não foi você, troque a senha e o 2FA agora.` });
    }
    await User.updateOne({ _id: user._id }, { $set: { adminLoginIps: [...known, hashValue].slice(-10) } });
};

const lockedMessage = (seconds) => `Conta bloqueada temporariamente por excesso de senhas erradas. Tente novamente em ${waitText(seconds)} ou use "Esqueci minha senha".`;

// @desc    Login (site do cliente, ou painel admin com { panel: 'admin' })
// @route   POST /api/auth/login
// @access  Public (com limite de tentativas)
const authUser = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const { password } = req.body;
    const code = cleanTotp(req.body.code);
    // Login pelo painel administrativo: só contas de admin recebem esse login
    const panel = req.body.panel === 'admin';

    if (!email || email.length > LIMITS.email || typeof password !== 'string' || !password || password.length > LIMITS.passwordMax) {
        res.status(400);
        throw new Error('Informe e-mail e senha');
    }

    // A senha é sempre conferida (mesmo tempo de resposta em todos os casos)
    const locked = await accountLock.remaining(email);
    const user = await User.findOne({ email }).select('+password +totpSecret +totpLastStep');
    const ok = await comparePassword(password, user ? user.password : DUMMY_HASH);
    const has2fa = Boolean(user && user.isAdmin && user.totpEnabled);
    let codeVerified = false;

    if (locked) {
        // Conta bloqueada (talvez por um estranho tentando senhas). O dono com 2FA
        // ainda entra mandando senha E código certos na MESMA tentativa — senão
        // qualquer um trancaria o admin fora do painel só errando a senha.
        // Para quem não tem os dois, a resposta é sempre igual: não revela se a senha estava certa.
        if (has2fa && ok && code && !(await twoFactorLock.remaining(email))) {
            codeVerified = await checkTotp(user, code);
            if (!codeVerified) {
                const failures2fa = await twoFactorLock.fail(email);
                audit('login_falhou', { user, req, status: 429, detail: 'código 2FA inválido durante bloqueio' });
                raiseAlert('codigo_2fa_errado', { req, user, severity: severity2fa(failures2fa), detail: 'Login com a conta bloqueada: senha certa e código do autenticador errado.' });
            }
        }
        if (!codeVerified) {
            res.setHeader('Retry-After', String(locked));
            return res.status(429).json({ success: false, locked: true, message: lockedMessage(locked) });
        }
        audit('login_durante_bloqueio', { user, req, status: 200, detail: 'senha + código 2FA corretos' });
    }

    if (!user || !ok) {
        const failures = await accountLock.fail(email);
        if (user && user.isAdmin) {
            audit('login_falhou', { user, req, status: 401, detail: 'senha errada' });
            raiseAlert('senha_errada_admin', { req, user, detail: `Login com senha errada (${failures}ª falha nesta conta em 30 min).` });
        }
        if (failures === accountLock.max) {
            raiseAlert('conta_bloqueada', {
                req,
                user,
                email,
                severity: user && user.isAdmin ? 'critico' : 'alto',
                detail: `${failures} senhas erradas em 30 min: a conta ficou bloqueada por 30 min.`,
            });
        }
        res.status(401);
        throw new Error('E-mail ou senha inválidos');
    }

    if (user.status === 'suspended') {
        res.status(403);
        throw new Error('Conta suspensa');
    }

    // Painel admin: conta de cliente (mesmo com a senha certa) não recebe login do painel
    if (panel && !user.isAdmin) {
        audit('login_painel_negado', { user, req, status: 403 });
        raiseAlert('painel_conta_cliente', { req, user, detail: 'Senha certa, mas a conta não é de administrador.' });
        res.status(403);
        throw new Error('Esta conta não tem acesso ao painel administrativo.');
    }

    // Verificação em duas etapas: senha certa ainda não basta
    if (has2fa && !codeVerified) {
        if (!code) {
            // Senha certa, falta o código: é uma etapa do login, não um erro (sem 401 vermelho no console)
            return res.status(200).json({ success: false, needs2fa: true, message: 'Digite o código de 6 dígitos do aplicativo autenticador.' });
        }
        const blocked2fa = await twoFactorLock.remaining(email);
        if (blocked2fa) {
            res.setHeader('Retry-After', String(blocked2fa));
            return res.status(429).json({ success: false, needs2fa: true, message: `Muitos códigos errados. Tente novamente em ${waitText(blocked2fa)}.` });
        }
        if (!(await checkTotp(user, code))) {
            await accountLock.fail(email);
            const failures2fa = await twoFactorLock.fail(email);
            audit('login_falhou', { user, req, status: 401, detail: 'código 2FA inválido' });
            raiseAlert('codigo_2fa_errado', { req, user, severity: severity2fa(failures2fa), detail: `Senha certa + código do autenticador errado (${failures2fa}ª vez em 30 min). Quem está tentando já TEM a senha.` });
            return res.status(401).json({ success: false, needs2fa: true, message: 'Código inválido ou já usado. Aguarde o próximo código e tente de novo.' });
        }
    }
    await accountLock.success(email);
    await twoFactorLock.success(email);

    // Hash antigo (custo menor): atualiza para o custo atual sem derrubar sessões
    if (user.needsRehash()) {
        user.password = password;
        user.$locals.rehashOnly = true;
        await user.save();
    }

    if (user.isAdmin) {
        audit('login', { user, req, status: 200, detail: `${panel ? 'painel' : 'site'} · ${user.totpEnabled ? 'com 2FA' : 'SEM 2FA'}` });
        // Senha/código errados logo antes, do MESMO IP, e agora o login certo: quase
        // sempre é o próprio admin digitando errado. O alarme fica na lista, sem sirene.
        downgradeAlerts({
            types: ['senha_errada_admin', 'codigo_2fa_errado'],
            ip: req.ip,
            userId: user._id,
            note: 'Logo depois, o login deu certo a partir do mesmo IP: provavelmente foi você digitando errado. Se não foi, troque a senha.',
        });
        if (panel) rememberAdminIp(user, req).catch((error) => console.error('[login] falha ao registrar o IP do admin:', error.message));
    }

    res.json({ success: true, data: userPayload(user, { scope: panel ? 'admin' : 'site', mfa: has2fa }) });
});

// @desc    Cadastro
// @route   POST /api/auth/register
// @access  Public (com limite de cadastros por IP)
const registerUser = asyncHandler(async (req, res) => {
    const name = cleanName(req.body.name);
    const email = normalizeEmail(req.body.email);
    const phone = typeof req.body.phone === 'string' ? req.body.phone.replace(/\D/g, '') : '';
    const cpf = typeof req.body.cpf === 'string' ? normalizeCpf(req.body.cpf) : '';
    const { password } = req.body;

    if (!name || name.length < 2) {
        res.status(400);
        throw new Error('Nome é obrigatório');
    }
    if (name.length > LIMITS.name || /[<>]/.test(name)) {
        res.status(400);
        throw new Error(`Nome inválido (máximo ${LIMITS.name} caracteres, sem < ou >)`);
    }
    if (email.length > LIMITS.email || !EMAIL_REGEX.test(email)) {
        res.status(400);
        throw new Error('E-mail inválido');
    }
    if (phone.length < 10 || phone.length > 11) {
        res.status(400);
        throw new Error('Telefone inválido (use DDD + número)');
    }
    // CPF: o gateway PIX exige o de quem paga
    if (!isValidCpf(cpf)) {
        res.status(400);
        throw new Error('CPF inválido. Confira os números digitados.');
    }
    const weak = checkPassword(password, { min: LIMITS.passwordMin, email, name });
    if (weak) {
        res.status(400);
        throw new Error(weak);
    }

    // CAPTCHA por último: o token só pode ser usado uma vez, então não é
    // gasto quando o formulário tem erro de digitação.
    if (!(await verifyCaptcha(req.body.captchaToken, req.ip, 'register'))) {
        res.status(400);
        throw new Error('Confirme que você não é um robô e tente novamente.');
    }

    // Mensagem neutra: não confirma de forma explícita quem tem conta.
    // (O CAPTCHA e o limite de cadastros por IP impedem testar e-mails em massa.)
    if (await User.exists({ email })) {
        res.status(400);
        throw new Error(EMAIL_UNAVAILABLE);
    }

    // Somente estes campos são aceitos (isAdmin nunca vem do cliente).
    // A senha é embaralhada UMA vez, antes de escolher o número do cliente. Antes isso
    // ficava entre escolher o número e gravar: com vários cadastros juntos, quase todos
    // disputavam o mesmo número, refaziam a conta pesada e travavam o servidor.
    const passwordHash = await hashPassword(password);

    // Dois cadastros simultâneos ainda podem disputar o mesmo número sequencial:
    // nesse caso tenta de novo em vez de devolver erro ao cliente.
    let user;
    for (let attempt = 1; ; attempt += 1) {
        try {
            user = new User({ name, email, phone, cpf, password: passwordHash });
            user.$locals.passwordHashed = true;
            await user.save();
            break;
        } catch (error) {
            // Dois cadastros simultâneos com o mesmo e-mail: mesma mensagem neutra
            if (error.code === 11000 && error.keyValue && 'email' in error.keyValue) {
                res.status(400);
                throw new Error(EMAIL_UNAVAILABLE);
            }
            const sequentialClash = error.code === 11000 && error.keyValue && 'sequentialId' in error.keyValue;
            if (!sequentialClash || attempt >= 30) throw error;
            await new Promise((resolve) => { setTimeout(resolve, Math.random() * 25 * attempt); });
        }
    }

    res.status(201).json({
        success: true,
        message: 'Cadastro realizado com sucesso',
        data: userPayload(user),
    });
});

// ---------- Área do cliente ("Minha conta") ----------

// O CPF completo nunca volta para o navegador: só o meio, para conferência
const maskCpf = (cpf) => (cpf ? `***.${cpf.slice(3, 6)}.${cpf.slice(6, 9)}-**` : null);

const profilePayload = (user) => ({
    name: user.name,
    email: user.email,
    phone: user.phone,
    cpf: maskCpf(user.cpf),
    hasCpf: Boolean(user.cpf),
    // Troca de e-mail esperando o código (só enquanto o código vale)
    pendingEmail: user.pendingEmail && user.pendingEmailExpires && user.pendingEmailExpires > new Date() ? user.pendingEmail : null,
});

// Troca de e-mail: código de 6 dígitos enviado ao e-mail NOVO
const EMAIL_CHANGE_MINUTES = 15;
const EMAIL_CHANGE_MAX_ATTEMPTS = 5;
const EMAIL_CHANGE_RESEND_SECONDS = 60;
// HMAC ligado à conta E ao e-mail pedido: o código não serve para outro e-mail
const hashEmailChangeCode = (userId, email, code) => crypto.createHmac('sha256', process.env.JWT_SECRET)
    .update(`email-change:${userId}:${email}:${code}`).digest('hex');
const PROFILE_SELECT = '+cpf +pendingEmail +pendingEmailExpires';

// Confere a senha atual em ações sensíveis, com o mesmo bloqueio por
// excesso de erros do login (não dá para descobrir a senha por aqui).
const confirmCurrentPassword = async (user, password, req, res) => {
    const locked = await accountLock.remaining(user.email);
    if (locked) {
        res.setHeader('Retry-After', String(locked));
        res.status(429);
        throw new Error(lockedMessage(locked));
    }
    if (typeof password !== 'string' || !password) {
        res.status(400);
        throw new Error('Digite sua senha atual para confirmar a alteração');
    }
    if (password.length > LIMITS.passwordMax || !(await user.matchPassword(password))) {
        const failures = await accountLock.fail(user.email);
        // Admin logado errando a própria senha: pode ser alguém com a sessão roubada tentando adivinhar
        if (user.isAdmin) raiseAlert('senha_errada_admin', { req, user, detail: `Senha atual errada ao tentar alterar a conta (${failures}ª falha em 30 min).` });
        if (failures === accountLock.max) {
            raiseAlert('conta_bloqueada', { req, user, severity: user.isAdmin ? 'critico' : 'alto', detail: `${failures} senhas erradas em 30 min (área da conta): bloqueada por 30 min.` });
        }
        res.status(400);
        throw new Error('Senha atual incorreta');
    }
    await accountLock.success(user.email);
};

// @desc    Dados do cliente logado
// @route   GET /api/auth/me
// @access  Private
const getMyProfile = asyncHandler(async (req, res) => {
    const user = await User.findById(req.user._id).select(PROFILE_SELECT);
    if (!user) {
        res.status(404);
        throw new Error('Conta não encontrada');
    }
    res.json({ success: true, data: profilePayload(user) });
});

// @desc    Atualiza os dados do cliente. Nome e telefone: direto.
//          CPF (vai no PIX): pede a senha atual.
//          E-mail (é o login): pede a senha atual E um código enviado ao e-mail
//          novo; só troca depois de confirmado (POST /api/auth/me/email/confirm).
//          Conta de admin: trocar o e-mail pede também o código do autenticador.
// @route   PUT /api/auth/me
// @access  Private
const updateMyProfile = asyncHandler(async (req, res) => {
    const user = await User.findById(req.user._id).select(`${PROFILE_SELECT} +password +pendingEmailSentAt +totpSecret +totpLastStep`);
    if (!user) {
        res.status(404);
        throw new Error('Conta não encontrada');
    }
    const body = req.body || {};
    const changes = {};

    if (body.name !== undefined) {
        const name = cleanName(body.name);
        if (name.length < 2 || name.length > LIMITS.name || /[<>]/.test(name)) {
            res.status(400);
            throw new Error(`Nome inválido (de 2 a ${LIMITS.name} caracteres, sem < ou >)`);
        }
        if (name !== user.name) changes.name = name;
    }
    if (body.phone !== undefined) {
        const phone = typeof body.phone === 'string' ? body.phone.replace(/\D/g, '') : '';
        if (phone.length < 10 || phone.length > 11) {
            res.status(400);
            throw new Error('Telefone inválido (use DDD + número)');
        }
        if (phone !== user.phone) changes.phone = phone;
    }
    if (body.email !== undefined) {
        const email = normalizeEmail(body.email);
        // Só o e-mail NOVO passa pela regra nova (o atual pode ser de uma conta antiga)
        if (email !== user.email) {
            if (email.length > LIMITS.email || !EMAIL_REGEX.test(email)) {
                res.status(400);
                throw new Error('E-mail inválido');
            }
            changes.email = email;
        }
    }
    if (body.cpf !== undefined && body.cpf !== '') {
        if (typeof body.cpf !== 'string' || !isValidCpf(body.cpf)) {
            res.status(400);
            throw new Error('CPF inválido. Confira os números digitados.');
        }
        const cpf = normalizeCpf(body.cpf);
        if (cpf !== user.cpf) changes.cpf = cpf;
    }

    if (Object.keys(changes).length === 0) {
        return res.json({ success: true, message: 'Nada foi alterado', data: profilePayload(user) });
    }

    if (changes.email || changes.cpf) {
        await confirmCurrentPassword(user, body.currentPassword, req, res);
    }
    // O e-mail é o canal de recuperação da conta: no admin, trocar exige também o 2FA
    if (changes.email) {
        await requireAdminTotp(user, body.totpCode, req, { context: 'troca de e-mail' });
    }
    if (changes.email && await User.exists({ email: changes.email, _id: { $ne: user._id } })) {
        res.status(400);
        throw new Error('Este e-mail não pode ser usado. Escolha outro.');
    }

    // E-mail novo: não troca agora. Manda um código para ele e guarda a troca
    // como pendente (confirma que o e-mail existe e é mesmo do cliente).
    const newEmail = changes.email;
    delete changes.email;
    let emailMessage = '';
    if (newEmail) {
        const recentlySent = user.pendingEmail === newEmail && user.pendingEmailSentAt
            && Date.now() - user.pendingEmailSentAt.getTime() < EMAIL_CHANGE_RESEND_SECONDS * 1000
            && user.pendingEmailExpires > new Date();
        if (!recentlySent) {
            if (!notify.availableChannels().email) {
                res.status(503);
                throw new Error('A troca de e-mail está indisponível no momento. Tente mais tarde.');
            }
            // Cada conta pede no máximo N códigos por hora: ninguém usa o site para
            // mandar e-mail em massa para endereços de outras pessoas.
            const quota = await emailCodeQuota.take(String(user._id), EMAIL_CODES_PER_HOUR);
            if (!quota.allowed) {
                if (quota.count === EMAIL_CODES_PER_HOUR + 1) {
                    raiseAlert('limite_codigo_email', { req, user, detail: `Mais de ${EMAIL_CODES_PER_HOUR} códigos de troca de e-mail pedidos em 1 hora (o último para ${newEmail}).` });
                }
                res.status(429);
                throw new Error(`Você pediu muitos códigos de troca de e-mail. Tente novamente em ${Math.ceil(quota.retryAfter / 60)} minuto(s).`);
            }
            const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
            try {
                await notify.sendEmailChangeCode({ to: newEmail, name: user.name, code, minutes: EMAIL_CHANGE_MINUTES });
            } catch (error) {
                console.error(`[troca de e-mail] falha ao enviar o código para ${maskEmail(newEmail)}: ${error.message}`);
                res.status(502);
                throw new Error('Não foi possível enviar o código para o novo e-mail. Confira o endereço e tente de novo.');
            }
            Object.assign(user, {
                pendingEmail: newEmail,
                pendingEmailCodeHash: hashEmailChangeCode(user._id, newEmail, code),
                pendingEmailExpires: new Date(Date.now() + EMAIL_CHANGE_MINUTES * 60 * 1000),
                pendingEmailAttempts: 0,
                pendingEmailSentAt: new Date(),
            });
        }
        emailMessage = `Enviamos um código de 6 dígitos para ${newEmail}. Digite-o abaixo para confirmar a troca do e-mail.`;
    }

    Object.assign(user, changes);
    await user.save();

    const changed = Object.keys(changes);
    if (user.isAdmin && changed.length) {
        audit('perfil_alterado', { user, req, status: 200, detail: `campos: ${changed.join(', ')}` });
    }
    const message = emailMessage
        ? (changed.length ? `Dados atualizados. ${emailMessage}` : emailMessage)
        : 'Dados atualizados';
    res.json({ success: true, message, data: profilePayload(user) });
});

// @desc    Confirma a troca de e-mail com o código enviado ao e-mail novo
// @route   POST /api/auth/me/email/confirm   body: { code }
// @access  Private
const confirmEmailChange = asyncHandler(async (req, res) => {
    const code = typeof req.body.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
    const invalid = 'Código inválido ou expirado. Peça a troca de e-mail de novo.';

    if (code.length !== 6) {
        res.status(400);
        throw new Error('Digite o código de 6 dígitos enviado ao novo e-mail');
    }

    // Reserva UMA tentativa de forma atômica ANTES de conferir o código: vários
    // pedidos disparados ao mesmo tempo não conseguem testar mais de 5 códigos.
    const user = await User.findOneAndUpdate(
        {
            _id: req.user._id,
            pendingEmail: { $ne: null },
            pendingEmailCodeHash: { $ne: null },
            pendingEmailExpires: { $gt: new Date() },
            pendingEmailAttempts: { $lt: EMAIL_CHANGE_MAX_ATTEMPTS },
        },
        { $inc: { pendingEmailAttempts: 1 } },
        { returnDocument: 'after' }
    ).select(`${PROFILE_SELECT} +pendingEmailCodeHash +pendingEmailAttempts`);
    if (!user) {
        res.status(400);
        throw new Error(invalid);
    }

    const expected = Buffer.from(user.pendingEmailCodeHash);
    const received = Buffer.from(hashEmailChangeCode(user._id, user.pendingEmail, code));
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        const left = EMAIL_CHANGE_MAX_ATTEMPTS - user.pendingEmailAttempts;
        if (left <= 0) {
            raiseAlert('codigo_email_forca_bruta', { req, user, detail: `${EMAIL_CHANGE_MAX_ATTEMPTS} códigos errados para confirmar o e-mail ${user.pendingEmail}: o código foi invalidado.` });
        }
        res.status(400);
        throw new Error(left > 0 ? `Código incorreto. Você ainda tem ${left} tentativa(s).` : invalid);
    }

    // Alguém pode ter se cadastrado com esse e-mail enquanto o código estava pendente
    const newEmail = user.pendingEmail;
    if (await User.exists({ email: newEmail, _id: { $ne: user._id } })) {
        res.status(400);
        throw new Error('Este e-mail não pode ser usado. Escolha outro.');
    }

    const oldEmail = user.email;
    Object.assign(user, {
        email: newEmail,
        pendingEmail: null,
        pendingEmailCodeHash: null,
        pendingEmailExpires: null,
        pendingEmailAttempts: 0,
        pendingEmailSentAt: null,
    });
    try {
        await user.save();
    } catch (error) {
        if (error.code === 11000 && error.keyValue && 'email' in error.keyValue) {
            res.status(400);
            throw new Error('Este e-mail não pode ser usado. Escolha outro.');
        }
        throw error;
    }

    audit('email_alterado', { user, req, status: 200, detail: `${maskEmail(oldEmail)} → ${maskEmail(newEmail)} (confirmado por código)` });
    if (user.isAdmin) {
        raiseAlert('email_admin_alterado', { req, user, detail: `${oldEmail} → ${newEmail} (confirmado por código). Se não foi você, a conta de administrador foi tomada.` });
    }
    // Aviso para o e-mail antigo (se a troca não foi do dono, ele fica sabendo)
    notify.sendEmailChangedNotice({ to: oldEmail, name: user.name, newEmail })
        .catch((error) => console.error(`[troca de e-mail] falha ao avisar o e-mail antigo ${maskEmail(oldEmail)}: ${error.message}`));

    res.json({ success: true, message: 'E-mail confirmado e alterado! Use o novo e-mail para entrar.', data: profilePayload(user) });
});

// @desc    Cancela a troca de e-mail pendente
// @route   DELETE /api/auth/me/email/pending
// @access  Private
const cancelEmailChange = asyncHandler(async (req, res) => {
    await User.updateOne({ _id: req.user._id }, {
        $set: { pendingEmail: null, pendingEmailCodeHash: null, pendingEmailExpires: null, pendingEmailAttempts: 0, pendingEmailSentAt: null },
    });
    const user = await User.findById(req.user._id).select(PROFILE_SELECT);
    res.json({ success: true, message: 'Troca de e-mail cancelada', data: profilePayload(user) });
});

// @desc    Troca a senha da conta logada (cliente pelo site; admin pelo painel ou
//          pelo site). Os logins em outros aparelhos deixam de valer; quem trocou
//          recebe um login novo. Admin: senha atual + código do autenticador.
//          Toda conta tem um limite de trocas por dia.
// @route   PUT /api/auth/me/password   body: { currentPassword, newPassword, totpCode? }
// @access  Private
const changeMyPassword = asyncHandler(async (req, res) => {
    const user = await User.findById(req.user._id).select('+password +totpSecret +totpLastStep');
    if (!user) {
        res.status(404);
        throw new Error('Conta não encontrada');
    }
    const { currentPassword, newPassword, totpCode } = req.body || {};
    await confirmCurrentPassword(user, currentPassword, req, res);

    if (typeof newPassword !== 'string') {
        res.status(400);
        throw new Error('Informe a nova senha');
    }
    if (newPassword === currentPassword) {
        res.status(400);
        throw new Error('A nova senha precisa ser diferente da atual');
    }
    const weak = passwordProblem(user, newPassword);
    if (weak) {
        res.status(400);
        throw new Error(weak);
    }

    const panel = Boolean(req.auth && req.auth.scope === 'admin' && user.isAdmin);
    const how = panel ? 'pelo painel administrativo' : 'pela área do cliente';
    await requireAdminTotp(user, totpCode, req, { context: `troca de senha ${how}` });
    await consumePasswordChange(user, req, how);

    user.password = newPassword; // o model gera o hash e marca passwordChangedAt
    await user.save();
    afterPasswordChanged(user, req, 'senha_alterada', how);

    res.json({
        success: true,
        message: 'Senha alterada. Os outros aparelhos foram desconectados.',
        data: userPayload(user, { scope: panel ? 'admin' : 'site', mfa: Boolean(req.auth && req.auth.mfa) }),
    });
});

// ---------- Recuperação de conta ("Esqueci minha senha") ----------
// O cliente informa o e-mail e escolhe onde receber um código de 6 dígitos:
// no e-mail ou no WhatsApp (telefone) do cadastro. Com o código, cria uma
// senha nova. A resposta do pedido é sempre a mesma, exista a conta ou não.
const RESET_MINUTES = 15;
const RESET_MAX_ATTEMPTS = 5;
const RESET_RESEND_SECONDS = 60;
const RECOVERY_SENT = 'Se existir uma conta com esse e-mail, enviamos um código de 6 dígitos para o canal escolhido. Ele vale por 15 minutos.';
const RESET_INVALID = 'Código inválido ou expirado. Peça um novo código.';

// HMAC com o segredo do servidor: o código não pode ser descoberto pelo banco
const hashResetCode = (userId, code) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${userId}:${code}`).digest('hex');

// @desc    Canais disponíveis para receber o código
// @route   GET /api/auth/recovery/options
// @access  Public
const getRecoveryOptions = asyncHandler(async (req, res) => {
    res.json({ success: true, data: notify.availableChannels() });
});

// @desc    Envia o código de recuperação
// @route   POST /api/auth/recovery/request
// @access  Public (CAPTCHA + limite por IP e por e-mail)
const requestRecovery = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const channel = req.body.channel === 'whatsapp' ? 'whatsapp' : req.body.channel === 'email' ? 'email' : null;

    if (!email || email.length > LIMITS.email || !LEGACY_EMAIL_REGEX.test(email)) {
        res.status(400);
        throw new Error('Informe o e-mail da sua conta');
    }
    if (!channel) {
        res.status(400);
        throw new Error('Escolha onde quer receber o código: e-mail ou WhatsApp');
    }
    if (!notify.availableChannels()[channel]) {
        res.status(503);
        throw new Error(`O envio por ${channel === 'email' ? 'e-mail' : 'WhatsApp'} não está disponível no momento. Escolha a outra opção.`);
    }
    if (!(await verifyCaptcha(req.body.captchaToken, req.ip, 'recovery'))) {
        res.status(400);
        throw new Error('Confirme que você não é um robô e tente novamente.');
    }

    const user = await User.findOne({ email }).select('+resetCodeSentAt');
    // Admin só recupera pelo site se tiver 2FA ligado: depois de trocar a senha
    // ele ainda precisa do código do autenticador para entrar, então quem tomar
    // o e-mail do admin não chega ao painel. Admin sem 2FA: npm run create-admin.
    let eligible = user && (!user.isAdmin || user.totpEnabled) && user.status !== 'suspended'
        && !(user.resetCodeSentAt && Date.now() - user.resetCodeSentAt.getTime() < RESET_RESEND_SECONDS * 1000);

    // No máximo N códigos por conta por dia (de qualquer IP): ninguém fica pedindo
    // código novo o mês inteiro para ir "chutando". Resposta continua igual.
    if (eligible) {
        const quota = await recoveryCodeQuota.take(String(user._id), RECOVERY_CODES_PER_DAY);
        if (!quota.allowed) {
            eligible = false;
            console.warn(`[recuperação] limite diário de códigos atingido para ${maskEmail(user.email)}: pedido ignorado`);
            if (quota.count === RECOVERY_CODES_PER_DAY + 1) {
                raiseAlert('recuperacao_abuso', {
                    req,
                    user,
                    severity: user.isAdmin ? 'alto' : 'medio',
                    detail: `Mais de ${RECOVERY_CODES_PER_DAY} pedidos de código de recuperação em 24 h para esta conta: novos pedidos estão sendo ignorados.`,
                });
            }
        }
    }

    if (eligible) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        await User.updateOne({ _id: user._id }, {
            $set: {
                resetCodeHash: hashResetCode(user._id, code),
                resetCodeExpires: new Date(Date.now() + RESET_MINUTES * 60 * 1000),
                resetCodeAttempts: 0,
                resetCodeSentAt: new Date(),
            },
        });
        // Enviado sem esperar: o tempo de resposta não revela se a conta existe
        notify.sendRecoveryCode({ channel, user, code, minutes: RESET_MINUTES })
            .then(() => console.log(`[recuperação] código enviado por ${channel} para ${maskEmail(user.email)}`))
            .catch((error) => console.error(`[recuperação] falha ao enviar por ${channel} para ${maskEmail(user.email)}: ${error.message}`));
        if (user.isAdmin) {
            raiseAlert('recuperacao_admin', { req, user, detail: `Código de recuperação enviado por ${channel}. Se não foi você que pediu, alguém está tentando entrar na conta de administrador.` });
        }
    } else if (user && user.isAdmin && !user.totpEnabled) {
        console.warn(`[recuperação] pedido para conta de admin SEM 2FA ${maskEmail(email)} ignorado (ative o 2FA no painel ou use npm run create-admin)`);
        raiseAlert('recuperacao_admin', { req, user, detail: 'Pedido ignorado: a conta de administrador está sem 2FA (só recupera pelo terminal).' });
    }

    // Resposta sempre igual (exista a conta ou não). O motivo de cada pedido
    // fica só no log do servidor ("[recuperação] ...").
    res.json({ success: true, message: RECOVERY_SENT });
});

// @desc    Confere o código e define a senha nova (já entra na conta).
//          Admin: também o código do autenticador (quem tomou só o e-mail do
//          admin não troca a senha dele), e depois entra pelo login normal.
// @route   POST /api/auth/recovery/reset   body: { email, code, newPassword, totpCode? }
// @access  Public (limite por IP e por e-mail)
const resetPasswordWithCode = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const code = typeof req.body.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
    const { newPassword } = req.body;

    if (!email || email.length > LIMITS.email || code.length !== 6) {
        res.status(400);
        throw new Error('Informe o e-mail e o código de 6 dígitos');
    }

    // Reserva UMA tentativa de forma atômica ANTES de conferir o código: vários
    // pedidos ao mesmo tempo não conseguem testar mais de 5 códigos (antes, a
    // contagem vinha depois da conferência e pedidos em paralelo furavam o limite).
    const user = await User.findOneAndUpdate(
        {
            email,
            resetCodeHash: { $ne: null },
            resetCodeExpires: { $gt: new Date() },
            resetCodeAttempts: { $lt: RESET_MAX_ATTEMPTS },
        },
        { $inc: { resetCodeAttempts: 1 } },
        { returnDocument: 'after' }
    ).select('+password +resetCodeHash +resetCodeExpires +resetCodeAttempts +totpSecret +totpLastStep');
    if (!user || (user.isAdmin && !user.totpEnabled)) {
        res.status(400);
        throw new Error(RESET_INVALID);
    }

    const expected = Buffer.from(user.resetCodeHash);
    const received = Buffer.from(hashResetCode(user._id, code));
    if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
        const left = RESET_MAX_ATTEMPTS - user.resetCodeAttempts;
        if (left <= 0) {
            raiseAlert('codigo_recuperacao_forca_bruta', {
                req,
                user,
                severity: user.isAdmin ? 'critico' : 'alto',
                detail: `${RESET_MAX_ATTEMPTS} códigos de recuperação errados: o código foi invalidado.`,
            });
        }
        res.status(400);
        throw new Error(left > 0 ? `Código incorreto. Você ainda tem ${left} tentativa(s).` : RESET_INVALID);
    }
    // Código certo: esta tentativa não conta (a pessoa pode corrigir a senha nova ou o 2FA)
    await User.updateOne({ _id: user._id, resetCodeAttempts: { $gt: 0 } }, { $inc: { resetCodeAttempts: -1 } });

    if (typeof newPassword !== 'string') {
        res.status(400);
        throw new Error('Informe a nova senha');
    }
    const weak = passwordProblem(user, newPassword);
    if (weak) {
        res.status(400);
        throw new Error(weak);
    }

    const how = 'pela recuperação de conta ("Esqueci minha senha")';
    await requireAdminTotp(user, req.body.totpCode, req, { context: 'recuperação de senha pelo e-mail', alertType: 'recuperacao_admin_sem_2fa' });
    await consumePasswordChange(user, req, how);

    user.password = newPassword; // hash + passwordChangedAt (derruba as sessões antigas)
    user.resetCodeHash = null;
    user.resetCodeExpires = null;
    user.resetCodeAttempts = 0;
    await user.save();
    await accountLock.success(user.email);
    afterPasswordChanged(user, req, 'senha_recuperada', how);

    // Admin NÃO entra direto: precisa fazer login com a senha nova + código do 2FA
    if (user.isAdmin) {
        return res.json({ success: true, needsLogin: true, message: 'Senha alterada! Entre com a nova senha e o código do aplicativo autenticador.' });
    }
    res.json({ success: true, message: 'Senha alterada! Você já está conectado.', data: userPayload(user) });
});

// @desc    Sair: invalida TODOS os tokens deste usuário (em todos os aparelhos)
// @route   POST /api/auth/logout
// @access  Private
const logoutUser = asyncHandler(async (req, res) => {
    // Arredonda para o segundo (o "iat" do token é em segundos)
    await User.updateOne({ _id: req.user._id }, { $set: { tokensValidAfter: new Date(Math.floor(Date.now() / 1000) * 1000 + 1000) } });
    if (req.user.isAdmin) audit('logout', { user: req.user, req, status: 200 });
    res.json({ success: true, message: 'Sessão encerrada em todos os aparelhos' });
});

module.exports = {
    authUser, registerUser, logoutUser, getMyProfile, updateMyProfile, changeMyPassword,
    getRecoveryOptions, requestRecovery, resetPasswordWithCode, confirmEmailChange, cancelEmailChange,
};
