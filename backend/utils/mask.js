// Mascara dados pessoais antes de irem para os logs do servidor
// (os logs ficam no painel do Render, visíveis para quem tiver acesso a ele).
// "joao.silva@gmail.com" → "jo***@gmail.com"
const maskEmail = (email) => {
    const value = String(email || '');
    const at = value.lastIndexOf('@');
    if (at < 1) return value ? '***' : '';
    return `${value.slice(0, Math.min(2, at))}***${value.slice(at)}`;
};

// Nome público de um cliente: primeiro nome + inicial do sobrenome ("Joao J.")
const maskName = (name, fallback = 'Ganhador') => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return fallback;
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
    return parts.length > 1 ? `${cap(parts[0])} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : cap(parts[0]);
};

module.exports = { maskEmail, maskName };
