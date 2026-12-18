const asyncHandler = require('express-async-handler');
const SecurityAlert = require('../models/SecurityAlert');
const { SOUND_SEVERITIES } = require('../utils/securityAlert');
const { audit } = require('../utils/audit');
const { isObjectIdString } = require('../utils/http');
const { sendIfChanged } = require('../utils/pollReply');

const PAGE_SIZE = 30;

// Formato visto pelo painel (o painel escapa todo texto antes de mostrar)
const format = (a) => ({
    id: a._id,
    type: a.type,
    severity: a.severity,
    sound: SOUND_SEVERITIES.has(a.severity),
    title: a.title,
    detail: a.detail,
    note: a.note || '',
    count: a.count,
    at: a.at,
    lastAt: a.lastAt,
    escalatedAt: a.escalatedAt || null,
    ip: a.ip,
    method: a.method,
    path: a.path,
    userAgent: a.userAgent,
    email: a.email,
    acked: Boolean(a.ackAt),
    ackAt: a.ackAt || null,
});

// @desc    Alarmes de segurança (o painel consulta a cada 15 s)
// @route   GET /api/admin/security/alerts?status=abertos|todos&page=1
// @access  Private/Admin
const listAlerts = asyncHandler(async (req, res) => {
    const status = req.query.status === 'todos' ? 'todos' : 'abertos';
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 1000);
    const filter = status === 'abertos' ? { ackAt: null } : {};

    const [items, total, open] = await Promise.all([
        SecurityAlert.find(filter).sort({ lastAt: -1 }).skip((page - 1) * PAGE_SIZE).limit(PAGE_SIZE).lean(),
        SecurityAlert.countDocuments(filter),
        SecurityAlert.aggregate([{ $match: { ackAt: null } }, { $group: { _id: '$severity', n: { $sum: 1 } } }]),
    ]);
    const counts = { critico: 0, alto: 0, medio: 0, baixo: 0 };
    open.forEach((c) => { if (c._id in counts) counts[c._id] = c.n; });

    sendIfChanged(req, res, {
        status,
        page,
        pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
        counts,
        data: items.map(format),
    }, {
        // IP de quem está olhando, como o servidor enxerga: se for um IP interno
        // (10.x, 172.16–31.x, 192.168.x, 100.64.x), o TRUST_PROXY está errado e os
        // alarmes e limites por IP não estão vendo o IP real dos visitantes.
        viewerIp: req.ip,
        // Cadeia completa (do visitante ao servidor), para conferir quando algo parecer errado
        viewerChain: String(req.headers['x-forwarded-for'] || '').slice(0, 300),
    });
});

// @desc    Marca alarmes como vistos (um, vários ou todos os abertos)
// @route   POST /api/admin/security/alerts/ack   body: { ids: [...] } | { all: true }
// @access  Private/Admin
const ackAlerts = asyncHandler(async (req, res) => {
    const all = req.body && req.body.all === true;
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.filter(isObjectIdString).slice(0, 200) : [];
    if (!all && !ids.length) {
        res.status(400);
        throw new Error('Informe quais alarmes marcar como vistos');
    }
    const result = await SecurityAlert.updateMany(
        { ackAt: null, ...(all ? {} : { _id: { $in: ids } }) },
        { $set: { ackAt: new Date(), ackBy: req.user._id } }
    );
    audit('alarmes_vistos', { user: req.user, req, status: 200, detail: all ? `todos (${result.modifiedCount})` : `${result.modifiedCount} alarme(s)` });
    res.json({ success: true, message: `${result.modifiedCount} alarme(s) marcado(s) como visto(s)` });
});

module.exports = { listAlerts, ackAlerts };
