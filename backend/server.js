const path = require('path');
const dotenv = require('dotenv');

// Carregar variáveis de ambiente antes de qualquer outro módulo
dotenv.config();

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const connectDB = require('./config/db');
const { configureUploads } = require('./middleware/uploadMiddleware');
const userRoutes = require('./routes/userRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const adminRoutes = require('./routes/adminRoutes');
const raffleRoutes = require('./routes/raffleRoutes');
const customerRoutes = require('./routes/customerRoutes');
const supportRoutes = require('./routes/supportRoutes');
const { getSiteSettings } = require('./controllers/settingsController');
const { securityHeaders, adminCsp, limits } = require('./middleware/security');
const { trap, watchOrigin, inspectRequest } = require('./middleware/intrusion');
const { useClientIp } = require('./middleware/clientIp');
const { startReservationJanitor } = require('./services/reservationService');
const { audit } = require('./utils/audit');

for (const name of ['MONGO_URI', 'JWT_SECRET']) {
    if (!process.env[name]) {
        console.error(`❌ FATAL: variável de ambiente ${name} não definida`);
        process.exit(1);
    }
}

// Segredo curto = token de login falsificável por força bruta (offline).
// Em produção o servidor se recusa a subir com segredo fraco.
const weakSecrets = [
    ['JWT_SECRET', 32],
    ['ALPHAHUB_WEBHOOK_SECRET', 16],
    ['PUSHINPAY_WEBHOOK_TOKEN', 24],
    ['TOTP_ENCRYPTION_KEY', 32],
].filter(([name, min]) => process.env[name] && process.env[name].length < min);
for (const [name, min] of weakSecrets) {
    const msg = `${name} tem menos de ${min} caracteres. Gere um novo: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`;
    if (process.env.NODE_ENV === 'production') {
        console.error(`❌ FATAL: ${msg}`);
        process.exit(1);
    }
    console.warn(`⚠️  ${msg}`);
}

const isProduction = process.env.NODE_ENV === 'production';
// CAPTCHA do cadastro: em produção é obrigatório (esquecer a chave deixaria robôs
// criarem contas em massa sem ninguém perceber). Desligar exige ALLOW_NO_CAPTCHA=true.
if (!process.env.TURNSTILE_SECRET_KEY) {
    const msg = 'TURNSTILE_SECRET_KEY não definida: cadastro SEM CAPTCHA (robôs podem criar contas em massa).';
    if (isProduction && process.env.ALLOW_NO_CAPTCHA !== 'true') {
        console.error(`❌ FATAL: ${msg} Configure a chave (DEPLOY.md, passo 3.5) ou, por sua conta e risco, ALLOW_NO_CAPTCHA=true.`);
        process.exit(1);
    }
    console.warn(`⚠️  ${msg}`);
}
// As credenciais do gateway vão nessa conexão: em produção, só https
if (isProduction && process.env.ALPHAHUB_API_URL && !/^https:\/\//i.test(process.env.ALPHAHUB_API_URL)) {
    console.error('❌ FATAL: ALPHAHUB_API_URL precisa começar com https:// (a chave do gateway iria sem criptografia)');
    process.exit(1);
}
// Gateway ligado sem segredo do webhook = o site gera PIX, o cliente paga e as
// cotas NUNCA são entregues (todo webhook seria recusado).
if (isProduction && process.env.ALPHAHUB_SECRET_KEY && !process.env.ALPHAHUB_WEBHOOK_SECRET) {
    console.error('❌ FATAL: ALPHAHUB_SECRET_KEY definida sem ALPHAHUB_WEBHOOK_SECRET: pagamentos seriam cobrados e nunca confirmados');
    process.exit(1);
}
// A chave pública (pk_) é só leitura: com ela nenhum PIX seria gerado
if (process.env.ALPHAHUB_SECRET_KEY && /^pk_/i.test(process.env.ALPHAHUB_SECRET_KEY)) {
    const msg = 'ALPHAHUB_SECRET_KEY recebeu a chave PÚBLICA (pk_...). Use a chave secreta (sk_live_...).';
    if (isProduction) {
        console.error(`❌ FATAL: ${msg}`);
        process.exit(1);
    }
    console.warn(`⚠️  ${msg}`);
}
if (isProduction && process.env.EFI_API_URL && !/^https:\/\//i.test(process.env.EFI_API_URL)) {
    console.error('❌ FATAL: EFI_API_URL precisa começar com https:// (as credenciais do gateway iriam sem criptografia)');
    process.exit(1);
}
// Só aviso: na Efí o webhook não é prova de pagamento (o sistema sempre consulta a Efí)
if (process.env.EFI_WEBHOOK_TOKEN && process.env.EFI_WEBHOOK_TOKEN.length < 24) {
    console.warn('⚠️  EFI_WEBHOOK_TOKEN tem menos de 24 caracteres: troque por um segredo maior');
}
// PushinPay: mesmas proteções. O webhook dela não tem assinatura: sem o segredo
// PUSHINPAY_WEBHOOK_TOKEN os pagamentos seriam cobrados e nunca confirmados.
if (isProduction && process.env.PUSHINPAY_API_URL && !/^https:\/\//i.test(process.env.PUSHINPAY_API_URL)) {
    console.error('❌ FATAL: PUSHINPAY_API_URL precisa começar com https:// (o token do gateway iria sem criptografia)');
    process.exit(1);
}
{
    const { activeGateway } = require('./services/paymentGateway');
    const chosen = String(process.env.PAYMENT_GATEWAY || '').trim().toLowerCase();
    if (chosen && !['alphahub', 'pushinpay', 'efi'].includes(chosen)) {
        const msg = `PAYMENT_GATEWAY="${process.env.PAYMENT_GATEWAY}" não existe (use efi, pushinpay ou alphahub)`;
        if (isProduction) {
            console.error(`❌ FATAL: ${msg}`);
            process.exit(1);
        }
        console.warn(`⚠️  ${msg}`);
    }
    if (activeGateway() === 'pushinpay') {
        const missing = ['PUSHINPAY_TOKEN', 'PUSHINPAY_WEBHOOK_TOKEN'].filter((name) => !process.env[name]);
        if (missing.length && isProduction) {
            console.error(`❌ FATAL: PAYMENT_GATEWAY=pushinpay sem ${missing.join(' e ')}: os PIX não seriam gerados ou nunca seriam confirmados`);
            process.exit(1);
        }
        if (missing.length) console.warn(`⚠️  Gateway PushinPay sem ${missing.join(' e ')}`);
    }
    // Efí: sem credenciais, chave Pix ou certificado nenhum PIX é gerado
    if (activeGateway() === 'efi') {
        const missing = ['EFI_CLIENT_ID', 'EFI_CLIENT_SECRET', 'EFI_PIX_KEY'].filter((name) => !process.env[name]);
        if (!process.env.EFI_CERT_PATH && !process.env.EFI_CERT_BASE64) missing.push('EFI_CERT_PATH (certificado)');
        if (process.env.EFI_CERT_PATH && !require('fs').existsSync(process.env.EFI_CERT_PATH)) missing.push(`certificado em ${process.env.EFI_CERT_PATH} (arquivo não existe)`);
        if (missing.length && isProduction) {
            console.error(`❌ FATAL: PAYMENT_GATEWAY=efi sem ${missing.join(', ')}: nenhum PIX seria gerado`);
            process.exit(1);
        }
        if (missing.length) console.warn(`⚠️  Gateway Efí sem ${missing.join(', ')}`);
        if (isProduction && String(process.env.EFI_SANDBOX).toLowerCase() === 'true') {
            console.warn('⚠️  EFI_SANDBOX=true em produção: os PIX são de TESTE (homologação), ninguém paga de verdade');
        }
    }
    console.log(`💳 Gateway PIX dos pedidos novos: ${activeGateway()}`);
}
const app = express();

// O servidor fica atrás do proxy do Render: confia no salto mais próximo para
// req.protocol === 'https'. O IP do visitante (req.ip) é lido da cadeia inteira,
// pulando as máquinas internas do Render e a Cloudflare: ver middleware/clientIp.js.
const trustedHops = /^\d+$/.test(process.env.TRUST_PROXY || '') ? Number(process.env.TRUST_PROXY) : 1;
app.set('trust proxy', trustedHops);
useClientIp(app, trustedHops);
// Query string "simples": ?a[b]=1 não vira objeto (bloqueia injeção de operadores via URL)
app.set('query parser', 'simple');
app.disable('x-powered-by');
app.use(securityHeaders);
// Iscas e varredura (.env, .git, WordPress, rotas de admin falsas): alarme no painel
app.use(trap);

// ---------- CORS ----------
// Não existe lista fixa no código: endereços antigos esquecidos aqui viram
// porta de entrada quando o domínio é apagado e outra pessoa o registra.
// Produção: CORS_ORIGINS é obrigatório. Desenvolvimento: só localhost.
const DEV_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5000', 'http://127.0.0.1:5000'];

// Aceita só uma origem exata ("https://site.com"): sem caminho, sem curinga.
// Em produção, só https e nunca localhost.
const parseOrigin = (raw, name) => {
    const value = String(raw).trim().replace(/\/+$/, '');
    let url;
    try {
        url = new URL(value);
    } catch {
        return { error: `${name}: "${value}" não é um endereço válido (ex.: https://meusite.netlify.app)` };
    }
    // Curinga (*.vercel.app) liberaria sites de qualquer pessoa: não existe aqui
    if (value.includes('*') || !/^[a-z0-9.-]+$|^\[[0-9a-f:.]+\]$/i.test(url.hostname)) {
        return { error: `${name}: "${value}" não é permitido (curinga * ou domínio inválido); liste cada site completo` };
    }
    if (url.origin !== value) {
        return { error: `${name}: "${value}" deve ser só o endereço do site, sem caminho (ex.: ${url.origin})` };
    }
    if (isProduction && (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
        return { error: `${name}: "${value}" não é permitido em produção (use https:// e o domínio público)` };
    }
    return { origin: url.origin };
};

const corsErrors = [];
// PUBLIC_URL monta o link das imagens. Sem ele, o link viria do cabeçalho Host
// da requisição, que qualquer um pode falsificar (ex.: imagem apontando para outro site).
if (isProduction && !process.env.PUBLIC_URL) {
    corsErrors.push('PUBLIC_URL não definido: informe o endereço deste backend (ex.: https://meu-backend.onrender.com)');
}
const configuredOrigins = (process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
if (isProduction && !configuredOrigins.length) {
    corsErrors.push('CORS_ORIGINS não definido: informe o endereço do site (ex.: https://meusite.netlify.app)');
}
const allowedOrigins = new Set(configuredOrigins.length || isProduction ? [] : DEV_ORIGINS);
for (const [name, raw] of [...configuredOrigins.map((o) => ['CORS_ORIGINS', o]), ...(process.env.PUBLIC_URL ? [['PUBLIC_URL', process.env.PUBLIC_URL]] : [])]) {
    const { origin, error } = parseOrigin(raw, name);
    if (error) corsErrors.push(error); else allowedOrigins.add(origin);
}
if (corsErrors.length) {
    for (const error of corsErrors) console.error(`❌ ${isProduction ? 'FATAL: ' : ''}${error}`);
    if (isProduction) process.exit(1);
}
console.log(`🌐 Sites autorizados (CORS): ${[...allowedOrigins].join(', ') || 'nenhum'}`);

// Site fora da lista chamando a API (ex.: clone do site para golpe): fica registrado
app.use(watchOrigin((origin) => allowedOrigins.has(origin)));
app.use(cors({
    // Requisições sem Origin (curl, webhooks, mesmo domínio) são permitidas.
    origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));

// ---------- Body parsing ----------
// O corpo bruto é guardado para validar a assinatura do webhook de pagamento.
app.use(express.json({
    limit: '200kb',
    verify: (req, res, buf) => {
        if (req.originalUrl.startsWith('/api/payment/webhook')) {
            req.rawBody = buf;
        }
    },
}));
app.use(express.urlencoded({ limit: '100kb', extended: false }));

// ---------- Log enxuto (nunca registra corpo nem headers: contêm senhas e tokens) ----------
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        // O Render confere a saúde a cada 5 s: só a resposta com PROBLEMA vai para o log
        // (senão são ~17 mil linhas por dia escondendo o que importa)
        if (res.statusCode === 200 && req.originalUrl.split('?')[0] === '/api/health') return;
        console.log(`${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - start}ms`);
    });
    next();
});

// ---------- API ----------
// Limite geral por IP (o webhook do gateway fica de fora)
app.use('/api', (req, res, next) => (req.path.startsWith('/payment/webhook') ? next() : limits.api(req, res, next)));
// Detector de invasão: injeção, XSS, path traversal, campos de privilégio... → bloqueia e dispara o alarme
app.use('/api', inspectRequest);
app.get('/api/health', (req, res) => {
    const dbOk = mongoose.connection.readyState === 1;
    res.status(dbOk ? 200 : 503).json({ success: dbOk, status: dbOk ? 'ok' : 'degraded', database: dbOk });
});

// Registro de auditoria: toda ação de administrador que altera dados
app.use(['/api/admin', '/api/raffles'], (req, res, next) => {
    // Marcar alarmes como vistos já tem registro próprio ("alarmes_vistos")
    if (req.method !== 'GET' && !req.originalUrl.startsWith('/api/admin/security/alerts/ack')) {
        res.on('finish', () => {
            if (req.user && req.user.isAdmin) {
                audit(`${req.method} ${req.originalUrl.split('?')[0]}`, { user: req.user, req, status: res.statusCode });
            }
        });
    }
    next();
});

app.use('/api/auth', userRoutes);
app.use('/api/payment', paymentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/raffles', raffleRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/support', supportRoutes);
app.get('/api/settings', getSiteSettings);

app.use('/api', (req, res) => {
    res.status(404).json({ success: false, message: 'Rota da API não encontrada' });
});

// ---------- Arquivos públicos ----------
// Somente /uploads e a pasta public/ são servidos. (Antes a pasta inteira do
// backend era pública, expondo código-fonte e credenciais.)
configureUploads(app);

const publicDir = path.join(__dirname, 'public');
const adminPanel = path.join(publicDir, 'index-unificado.html');

// O painel tem UM endereço só: /admin. Os endereços antigos redirecionam para ele.
app.get('/admin', adminCsp, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(adminPanel);
});
app.get(['/', '/admin.html', '/admin-panel.html', '/admin-painel'], (req, res) => res.redirect(301, '/admin'));
// no-cache: o navegador sempre confere se o painel mudou (código de segurança
// novo vale na hora, sem ficar rodando um admin.js antigo guardado)
app.use(adminCsp, express.static(publicDir, {
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));

app.use((req, res) => {
    res.status(404).json({ success: false, message: 'Não encontrado' });
});

// ---------- Tratamento de erros ----------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    let status = err.status || err.statusCode || (res.statusCode >= 400 ? res.statusCode : 500);
    let message = err.message || 'Erro interno do servidor';

    if (err.name === 'ValidationError') {
        status = 400;
        message = Object.values(err.errors).map((e) => e.message).join(', ');
    } else if (err.name === 'CastError') {
        status = 400;
        message = 'Identificador inválido';
    } else if (err.code === 11000) {
        status = 409;
        // Sem nomes de campos/índices na resposta (revelam a estrutura do banco)
        console.warn(`[409] duplicado em ${req.method} ${req.originalUrl.split('?')[0]}: ${Object.keys(err.keyValue || {}).join(', ')}`);
        message = 'Registro duplicado. Atualize a página e tente novamente.';
    } else if (err.code === 'LIMIT_FILE_SIZE') {
        status = 400;
        message = 'Arquivo muito grande. Tamanho máximo: 10MB';
    } else if (err.type === 'entity.parse.failed') {
        status = 400;
        message = 'JSON inválido no corpo da requisição';
    }

    if (status >= 500) {
        // Só o caminho: a query string pode ter dados pessoais (ex.: busca por e-mail)
        console.error(`💥 ${req.method} ${req.originalUrl.split('?')[0]}:`, err);
        if (isProduction && !err.status) message = 'Erro interno do servidor';
    }

    // Dados extras para a tela (ex.: { needs2fa: true } pede o código do autenticador)
    const extra = status < 500 && err.extra && typeof err.extra === 'object' ? err.extra : {};
    res.status(status).json({ ...extra, success: false, message });
});

// ---------- Inicialização ----------
const PORT = process.env.PORT || 5000;
let server;

process.on('unhandledRejection', (reason) => {
    console.error('❌ UNHANDLED REJECTION:', reason);
    process.exit(1);
});

process.on('uncaughtException', (error) => {
    console.error('❌ UNCAUGHT EXCEPTION:', error);
    process.exit(1);
});

const shutdown = (signal) => {
    console.log(`🔄 ${signal} recebido. Encerrando...`);
    const finish = () => mongoose.connection.close(false).finally(() => process.exit(0));
    if (server) server.close(finish); else finish();
    setTimeout(() => process.exit(0), 10000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
    connectDB().then(() => {
        // Efí: confere sozinho os PIX pendentes e as devoluções (não depende do webhook)
        const { startEfiReconciler, sweepEfiOrders } = require('./controllers/paymentController');
        startEfiReconciler();
        // Voltando de uma queda: primeiro confere quem pagou enquanto o servidor estava
        // fora (recebe os MESMOS números), só depois expira os pedidos vencidos.
        Promise.race([sweepEfiOrders(), new Promise((resolve) => { setTimeout(resolve, 60 * 1000); })])
            .catch((error) => console.error('[efi] conferência ao iniciar:', error.message))
            .finally(startReservationJanitor);
        server = app.listen(PORT, () => {
            console.log(`✅ Servidor rodando na porta ${PORT} (${process.env.NODE_ENV || 'development'})`);
        });
    });
}

module.exports = app;
