const crypto = require('crypto');

// Resposta das telas que o painel consulta sozinho a cada poucos segundos (sino e alarmes).
// O painel manda a versão que já tem (?v=...). Nada mudou: vai só um aviso curto, em vez
// da lista inteira de novo (com o painel aberto eram ~4 MB por hora repetindo o mesmo).
//  - `content` decide se mudou; `extra` acompanha a resposta completa sem contar como mudança.
const sendIfChanged = (req, res, content, extra = {}) => {
    const version = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
    if (req.query.v === version) return res.json({ success: true, unchanged: true, version });
    return res.json({ success: true, ...extra, ...content, version });
};

module.exports = { sendIfChanged };
