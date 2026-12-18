// IP REAL de quem está acessando (alarmes, limites de tentativas, auditoria).
//
// No Render o acesso passa por: visitante → Cloudflare → máquinas internas (10.x) → servidor.
// Cada um acrescenta no FIM do X-Forwarded-For o endereço de quem falou com ele:
//     "<o que o visitante mandou, pode ser mentira>, visitante, Cloudflare, 10.x"
// Então a leitura é de trás para frente: pula as máquinas internas, pula UM endereço
// da Cloudflare e o próximo é o visitante. O que vier antes dele é ignorado, e por
// isso não dá para falsificar. Só UM salto de Cloudflare: quem ataca de dentro da
// própria Cloudflare não consegue usar isso para mostrar outro IP.
const net = require('net');

const PRIVATE_IP = /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)|^(?:::1$|f[cd][0-9a-f]{2}:|fe80:)/i;

// Faixas oficiais: https://www.cloudflare.com/ips-v4 e /ips-v6 (conferidas em 18/12/2026)
const CLOUDFLARE = new net.BlockList();
['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
    '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
    '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'].forEach((range) => {
    const [address, bits] = range.split('/');
    CLOUDFLARE.addSubnet(address, Number(bits), 'ipv4');
});
['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32'].forEach((range) => {
    const [address, bits] = range.split('/');
    CLOUDFLARE.addSubnet(address, Number(bits), 'ipv6');
});

// "::ffff:1.2.3.4" (IPv4 escrito como IPv6) → "1.2.3.4"
const normalize = (value) => String(value || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
const isCloudflare = (ip) => {
    const version = net.isIP(ip);
    return version !== 0 && CLOUDFLARE.check(ip, version === 6 ? 'ipv6' : 'ipv4');
};

/**
 * @param {string} socketIp       endereço de quem abriu a conexão com o servidor
 * @param {string} forwardedFor   cabeçalho X-Forwarded-For
 * @param {number} [extraHops=1]  saltos sempre confiáveis a partir do servidor (TRUST_PROXY)
 */
const resolveClientIp = (socketIp, forwardedFor, extraHops = 1) => {
    const chain = [socketIp, ...String(forwardedFor || '').split(',').reverse()].map(normalize).filter(Boolean);
    const skipInternal = (from) => {
        let i = from;
        while (i < chain.length - 1 && (i < extraHops || PRIVATE_IP.test(chain[i]))) i += 1;
        return i;
    };
    const first = skipInternal(0);
    if (!isCloudflare(chain[first])) return chain[first] || '';
    const next = skipInternal(first + 1);
    // Nada válido antes da Cloudflare: fica o endereço dela (melhor que um texto inventado)
    return net.isIP(chain[next]) ? chain[next] : chain[first];
};

// Liga no Express: todo req.ip do sistema passa a ser o IP real do visitante
const useClientIp = (app, extraHops) => Object.defineProperty(app.request, 'ip', {
    configurable: true,
    enumerable: true,
    get() { return resolveClientIp(this.socket.remoteAddress, this.headers['x-forwarded-for'], extraHops); },
});

// Chave dos limites por IP. No IPv6 cada casa recebe um bloco /64 inteiro (quintilhões
// de endereços): contando por endereço, era só trocar de endereço a cada tentativa.
const limitKey = (value) => {
    const ip = normalize(value);
    if (net.isIP(ip) !== 6) return ip;
    const [head, tail] = ip.split('%')[0].toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
    return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
};

module.exports = { resolveClientIp, useClientIp, limitKey };
