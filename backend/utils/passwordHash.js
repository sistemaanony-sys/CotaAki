// Embaralhamento (hash) das senhas com bcrypt.
//  - "bcrypt" (nativo) faz a conta fora da fila principal do Node e ~2,5x mais rápido:
//    com vários clientes se cadastrando juntos, o site continua respondendo.
//  - "bcryptjs" (JavaScript puro) fica de reserva: se o nativo não carregar nesta
//    máquina, o servidor sobe do mesmo jeito, só mais lento.
// Os dois geram e leem o mesmo formato: senhas antigas continuam valendo.
const slow = require('bcryptjs');

let fast = null;
try {
    fast = require('bcrypt');
} catch (error) {
    console.warn(`⚠️  bcrypt nativo indisponível (${error.code || error.message}): usando bcryptjs, mais lento`);
}
const engine = fast || slow;

// Custo do bcrypt: cada +1 dobra o tempo para "quebrar" uma senha se o banco vazar.
// 12 = ~4x mais lento para o atacante que o antigo 10.
const BCRYPT_ROUNDS = 12;

// Fila das senhas: uma conta pesada por vez. Sem ela, muitos cadastros (ou um ataque de
// logins) tomam a CPU toda e até quem já está pagando o PIX fica sem resposta.
// Fila cheia: avisa o cliente na hora em vez de deixá-lo esperando por minutos.
const MAX_WAITING = 60;
let running = false;
const waiting = [];

const overloaded = () => {
    // require aqui dentro: securityAlert usa o modelo User, que usa este arquivo
    require('./securityAlert').raiseAlert('servidor_sobrecarregado', {
        ip: 'servidor',
        detail: `Mais de ${MAX_WAITING} cadastros/logins esperando ao mesmo tempo: os próximos recebem "tente em alguns segundos". Se for divulgação, o servidor está pequeno para o movimento (Render → plano maior). Se não for, pode ser ataque.`,
    });
    return Object.assign(new Error('Muita gente entrando ao mesmo tempo. Aguarde alguns segundos e toque de novo.'), { status: 503 });
};

const next = () => {
    const job = waiting.shift();
    if (!job) {
        running = false;
        return;
    }
    running = true;
    Promise.resolve().then(job.work).then(job.resolve, job.reject).finally(next);
};

const enqueue = (work) => new Promise((resolve, reject) => {
    if (waiting.length >= MAX_WAITING) {
        reject(overloaded());
        return;
    }
    waiting.push({ work, resolve, reject });
    if (!running) next();
});

const hashPassword = (password) => enqueue(() => engine.hash(password, BCRYPT_ROUNDS));
const comparePassword = (password, hash) => enqueue(() => engine.compare(password, hash));
const hashPasswordSync = (password) => engine.hashSync(password, BCRYPT_ROUNDS);

// Hash antigo (custo menor): precisa ser recalculado no próximo login certo
const isOutdatedHash = (hash) => {
    try {
        return slow.getRounds(hash) < BCRYPT_ROUNDS;
    } catch {
        return false;
    }
};

module.exports = { hashPassword, hashPasswordSync, comparePassword, isOutdatedHash, isNative: Boolean(fast), MAX_WAITING };
