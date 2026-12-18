// Qual gateway PIX gera os pedidos NOVOS.
//  - PAYMENT_GATEWAY=efi | pushinpay | alphahub (variável no Render).
//  - Sem PAYMENT_GATEWAY: AlphaHub, a não ser que só a PushinPay esteja configurada.
// Cada pedido grava o gateway em que foi gerado (Order.gateway). Pedidos antigos
// (sem o campo) são da AlphaHub: continuam sendo confirmados, consultados e
// estornados por ela mesmo depois da troca. Por isso, ao trocar de gateway,
// as variáveis da AlphaHub devem ficar no Render por alguns dias.
const alphahubService = require('./alphahubService');
const pushinpayService = require('./pushinpayService');
const efiService = require('./efiService');

const SERVICES = { alphahub: alphahubService, pushinpay: pushinpayService, efi: efiService };

const activeGateway = () => {
    const chosen = String(process.env.PAYMENT_GATEWAY || '').trim().toLowerCase();
    if (SERVICES[chosen]) return chosen;
    return process.env.PUSHINPAY_TOKEN && !process.env.ALPHAHUB_SECRET_KEY ? 'pushinpay' : 'alphahub';
};

// Gateway de um pedido já existente
const gatewayOf = (order) => (order && SERVICES[order.gateway] ? order.gateway : 'alphahub');

const serviceFor = (gateway) => SERVICES[gateway] || alphahubService;

// Aviso que o gateway exige mostrar ao cliente antes de pagar (só a PushinPay tem)
const processorNotice = (gateway) => serviceFor(gateway).PROCESSOR_NOTICE || null;

module.exports = { activeGateway, gatewayOf, serviceFor, processorNotice, GATEWAYS: Object.keys(SERVICES) };
