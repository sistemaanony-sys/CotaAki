// Alarmes de segurança: toda tentativa de ataque que o sistema bloqueia vira um
// alarme no painel (página "Segurança"). Crítico e alto tocam um alarme sonoro
// no painel; crítico também manda e-mail para o(s) administrador(es).
//
// Uso: raiseAlert('xss', { req, user, detail: 'campo name' })
// Nunca derruba a requisição: falhas ao gravar só aparecem no log.
const crypto = require('crypto');
const mongoose = require('mongoose');
const SecurityAlert = require('../models/SecurityAlert');
const User = require('../models/User');
const notify = require('./notify');
const { maskEmail } = require('./mask');

// Catálogo dos ataques que o sistema reconhece. `escalate`: a gravidade sobe
// quando o mesmo alarme se repete (ex.: o 3º código 2FA errado vira crítico).
const TYPES = {
    // Ataques na própria requisição (bloqueados antes de chegar ao sistema)
    injecao_nosql: { severity: 'alto', title: 'Tentativa de injeção no banco de dados (NoSQL)' },
    poluicao_prototipo: { severity: 'alto', title: 'Tentativa de poluição de protótipo (JavaScript)' },
    xss: { severity: 'alto', title: 'Tentativa de injetar código na página (XSS)' },
    sql_injection: { severity: 'medio', title: 'Tentativa de injeção SQL' },
    path_traversal: { severity: 'alto', title: 'Tentativa de ler arquivos do servidor (path traversal)' },
    injecao_comando: { severity: 'alto', title: 'Tentativa de executar comandos no servidor' },
    campo_proibido: { severity: 'alto', title: 'Tentativa de virar administrador (campo proibido enviado)' },
    varredura: { severity: 'medio', title: 'Robô procurando falhas (arquivos e painéis conhecidos)' },
    isca: { severity: 'alto', title: 'Alguém tentou uma rota de admin falsa (isca)' },
    origem_desconhecida: { severity: 'baixo', title: 'Site desconhecido tentando usar a API (possível clone/golpe)' },
    // Login e sessão
    token_forjado: { severity: 'alto', title: 'Token de login falsificado ou adulterado' },
    acesso_admin_negado: { severity: 'alto', title: 'Conta sem permissão tentou usar a API do painel admin' },
    token_admin_fora_do_painel: { severity: 'alto', title: 'Login de admin feito no SITE usado na API do painel' },
    painel_conta_cliente: { severity: 'medio', title: 'Conta de cliente tentou entrar no painel admin' },
    senha_errada_admin: { severity: 'medio', title: 'Senha errada na conta de administrador', escalate: { at: 5, to: 'alto' } },
    codigo_2fa_errado: { severity: 'alto', title: 'Senha do admin CERTA, mas código 2FA errado', escalate: { at: 3, to: 'critico' } },
    conta_bloqueada: { severity: 'alto', title: 'Conta bloqueada por excesso de senhas erradas (força bruta)' },
    forca_bruta: { severity: 'medio', title: 'Limite de tentativas atingido (força bruta / robô)' },
    excesso_requisicoes: { severity: 'medio', title: 'Excesso de requisições (robô / tentativa de derrubar o site)' },
    novo_ip_admin: { severity: 'baixo', title: 'Login de administrador a partir de um IP novo' },
    // Senha, e-mail e 2FA
    codigo_recuperacao_forca_bruta: { severity: 'alto', title: 'Força bruta no código de recuperação de senha' },
    codigo_email_forca_bruta: { severity: 'medio', title: 'Força bruta no código de troca de e-mail' },
    recuperacao_admin: { severity: 'alto', title: 'Pedido de recuperação de senha da conta de administrador' },
    recuperacao_abuso: { severity: 'medio', title: 'Excesso de pedidos de código de recuperação para a mesma conta' },
    recuperacao_admin_sem_2fa: { severity: 'critico', title: 'Tentativa de trocar a senha do admin pelo e-mail SEM o código 2FA certo' },
    limite_troca_senha: { severity: 'alto', title: 'Limite de trocas de senha atingido' },
    senha_admin_alterada: { severity: 'alto', title: 'A senha de um administrador foi alterada' },
    email_admin_alterado: { severity: 'alto', title: 'O e-mail de um administrador foi alterado' },
    limite_codigo_email: { severity: 'medio', title: 'Excesso de códigos de troca de e-mail (envio em massa)' },
    twofa_desativado: { severity: 'critico', title: 'Verificação em duas etapas (2FA) DESATIVADA' },
    admin_criado: { severity: 'alto', title: 'Nova conta de administrador criada' },
    twofa_codigo_errado_config: { severity: 'alto', title: 'Código 2FA errado ao tentar desativar o 2FA' },
    // Dados dos clientes
    exportacao_clientes: { severity: 'medio', title: 'Lista completa de clientes exportada' },
    // Pagamento
    webhook_forjado: { severity: 'critico', title: 'Webhook de pagamento FALSO (assinatura inválida)' },
    webhook_ip_nao_autorizado: { severity: 'alto', title: 'Webhook de pagamento vindo de IP não autorizado' },
    pagamento_valor_menor: { severity: 'alto', title: 'Confirmação de pagamento com valor menor que o pedido' },
    gateway_recusou_pix: { severity: 'alto', title: 'O gateway de pagamento recusou gerar PIX (vendas paradas)' },
    servidor_sobrecarregado: { severity: 'alto', title: 'Servidor lotado: gente demais se cadastrando ou entrando ao mesmo tempo' },
    gateway_sem_resposta: { severity: 'alto', title: 'O gateway de pagamento não responde à conferência dos PIX (pagamentos demoram a ser confirmados)' },
    pagamento_devolvido: { severity: 'alto', title: 'Pix devolvido ao cliente (estorno ou MED): cotas retiradas' },
    pagamento_evento_desconhecido: { severity: 'medio', title: 'Aviso do gateway de pagamento que o sistema não reconheceu (conferir no painel do gateway)' },
    quantidade_fora_das_opcoes: { severity: 'medio', title: 'Pedido com quantidade de cotas fora das opções do site (pedido alterado por fora)' },
    // Rifas (painel)
    rifa_preco_bloqueado: { severity: 'medio', title: 'Tentativa de mudar o preço de uma rifa que já tem compras (bloqueado)' },
    rifa_premio_ranking_alterado: { severity: 'medio', title: 'Prêmios do ranking de maiores compradores alterados numa rifa que já tem cotas vendidas' },
    rifa_sorteio_alterado: { severity: 'alto', title: 'Concurso ou data do sorteio alterados numa rifa que já tem cotas vendidas' },
};

const RANK = { baixo: 0, medio: 1, alto: 2, critico: 3 };
const SOUND_SEVERITIES = new Set(['alto', 'critico']);

// Repetição do mesmo ataque (mesmo tipo, IP e conta) dentro desta janela soma no mesmo alarme
const DEDUP_MS = 10 * 60 * 1000;
// Teto de alarmes NOVOS por minuto (um ataque de milhares de IPs não enche o banco)
const MAX_NEW_PER_MINUTE = 120;
// E-mail de alarme crítico: no máximo 1 por tipo a cada 15 min
const EMAIL_EVERY_MS = 15 * 60 * 1000;

let minuteStart = 0;
let createdThisMinute = 0;
let suppressed = 0;
const lastEmailAt = new Map();

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

// Texto puro e curto: sem caracteres de controle (quebram o log)
const clean = (value, max) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

const canCreate = () => {
    const now = Date.now();
    if (now - minuteStart > 60 * 1000) {
        if (suppressed) console.warn(`🚨 [alarme] ${suppressed} alarme(s) novo(s) descartado(s) no último minuto (excesso)`);
        minuteStart = now;
        createdThisMinute = 0;
        suppressed = 0;
    }
    if (createdThisMinute >= MAX_NEW_PER_MINUTE) {
        suppressed += 1;
        return false;
    }
    createdThisMinute += 1;
    return true;
};

// Alarme crítico → e-mail (SECURITY_ALERT_EMAIL ou, sem ele, os e-mails dos admins)
const emailCritical = async (alert) => {
    const last = lastEmailAt.get(alert.type) || 0;
    if (Date.now() - last < EMAIL_EVERY_MS) return;
    lastEmailAt.set(alert.type, Date.now());
    try {
        if (!notify.availableChannels().email) return;
        let to = String(process.env.SECURITY_ALERT_EMAIL || '').split(',').map((e) => e.trim()).filter(Boolean);
        if (!to.length) {
            const admins = await User.find({ isAdmin: true, status: { $ne: 'suspended' } }).select('email').limit(5).lean();
            to = admins.map((a) => a.email).filter(Boolean);
        }
        if (to.length) await notify.sendSecurityAlert({ to, alert });
    } catch (error) {
        console.error(`[alarme] falha ao enviar o e-mail do alarme ${alert.type}: ${error.message}`);
    }
};

/**
 * Registra uma tentativa de ataque.
 * @param {string} type  chave do catálogo TYPES
 * @param {object} [opts]
 * @param {import('express').Request} [opts.req]
 * @param {object} [opts.user]      usuário envolvido (alvo ou autor)
 * @param {string} [opts.email]     e-mail envolvido (quando não há usuário)
 * @param {string} [opts.detail]    o que aconteceu (texto curto)
 * @param {string} [opts.severity]  sobrescreve a gravidade do catálogo
 * @param {string} [opts.ip]        IP (quando não há req)
 * @param {boolean} [opts.notifyEmail=true] false = não manda e-mail mesmo se crítico
 * @returns {Promise<object|null>} o alarme gravado (ou null)
 */
const raiseAlert = async (type, opts = {}) => {
    try {
        const def = TYPES[type] || { severity: 'medio', title: type };
        const { req = null, user = null } = opts;
        const sendEmail = opts.notifyEmail !== false;
        const severity = RANK[opts.severity] !== undefined ? opts.severity : def.severity;
        const ip = clean(req ? req.ip : opts.ip, 64);
        const email = clean((user && user.email) || opts.email || '', 254);
        const userId = user && user._id ? user._id : null;
        const detail = clean(opts.detail, 500);
        const title = clean(opts.title || def.title, 200);

        console.warn(`🚨 [ALARME ${severity.toUpperCase()}] ${title} — IP ${ip || '-'}${email ? ` (${maskEmail(email)})` : ''}${detail ? `: ${detail.slice(0, 200)}` : ''}`);

        if (mongoose.connection.readyState !== 1) return null;

        const now = new Date();
        const key = hash(`${type}|${ip}|${userId || ''}|${email}`);
        const $set = { lastAt: now };
        if (detail) $set.detail = detail;

        // Mesmo ataque, mesmo IP, ainda não visto: só soma no alarme existente
        let alert = await SecurityAlert.findOneAndUpdate(
            { key, ackAt: null, lastAt: { $gte: new Date(now.getTime() - DEDUP_MS) } },
            { $inc: { count: 1 }, $set },
            { returnDocument: 'after' }
        );

        if (alert) {
            // Sobe pela repetição no mesmo IP ou porque quem chamou já sabe que é mais grave
            const target = def.escalate && alert.count >= def.escalate.at ? def.escalate.to : opts.severity;
            if (RANK[target] !== undefined && RANK[target] > RANK[alert.severity]) {
                alert = await SecurityAlert.findByIdAndUpdate(alert._id, { $set: { severity: target, escalatedAt: now } }, { returnDocument: 'after' });
                if (alert && alert.severity === 'critico' && sendEmail) emailCritical(alert);
            }
            return alert;
        }

        if (!canCreate()) return null;

        alert = await SecurityAlert.create({
            type,
            severity,
            title,
            detail,
            ip,
            method: req ? clean(req.method, 10) : '',
            path: req ? clean(String(req.originalUrl || '').split('?')[0], 200) : '',
            userAgent: req ? clean(req.headers['user-agent'], 200) : '',
            userId,
            email,
            key,
            at: now,
            lastAt: now,
        });
        if (severity === 'critico' && sendEmail) emailCritical(alert);
        return alert;
    } catch (error) {
        console.error(`[alarme] falha ao gravar o alarme ${type}: ${error.message}`);
        return null;
    }
};

/**
 * Rebaixa alarmes abertos que tiveram explicação inocente (ex.: o próprio admin
 * errou o código e logo depois entrou do mesmo IP). Continuam na lista (e no
 * contador), mas sem sirene, com uma observação explicando.
 */
const downgradeAlerts = ({ types, ip, userId, withinMs = 30 * 60 * 1000, note }) => {
    if (mongoose.connection.readyState !== 1) return Promise.resolve();
    return SecurityAlert.updateMany(
        {
            ackAt: null,
            type: { $in: types },
            ...(ip ? { ip } : {}),
            ...(userId ? { userId } : {}),
            lastAt: { $gte: new Date(Date.now() - withinMs) },
        },
        { $set: { severity: 'medio', note: clean(note, 300) } }
    ).catch((error) => console.error('[alarme] falha ao atualizar alarmes:', error.message));
};

module.exports = { raiseAlert, downgradeAlerts, TYPES, SOUND_SEVERITIES, RANK };
