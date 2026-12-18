'use strict';
// Código do painel administrativo (servido em /admin.js).
// Fica fora do HTML para que o CSP possa bloquear qualquer script inline.

// O painel é servido pelo próprio backend: as chamadas usam a mesma origem.
const API = window.location.origin;
const LEADS_PAGE = 20;

let authToken = null;
let currentUser = null;
const rafflesById = new Map();

const $ = (id) => document.getElementById(id);

// Todo texto vindo do banco passa por aqui antes de entrar no HTML (evita XSS).
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Rifa sorteada: números em cinza e etiqueta "FINALIZADA" (o vencedor continua dourado)
const FINAL_CHIP = 'bg-gray-300 text-gray-600';
const finalBadge = '<span class="text-xs font-bold px-2 py-0.5 rounded-full bg-gray-700 text-white"><i class="fas fa-flag-checkered mr-1"></i>FINALIZADA</span>';

const brl = (n) => Number(n || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const formatPhone = (phone) => {
    const d = String(phone || '').replace(/\D/g, '');
    if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
    if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
    return phone || '—';
};

async function api(path, { method = 'GET', body, isForm = false } = {}) {
    const headers = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    if (body && !isForm) headers['Content-Type'] = 'application/json';

    const res = await fetch(API + path, {
        method,
        headers,
        body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
    });

    let data = null;
    try { data = await res.json(); } catch { /* resposta sem JSON */ }

    if (res.status === 401 && authToken) {
        logout('Sua sessão expirou. Faça login novamente.', { skipServer: true });
    }
    // 2FA obrigatório e ainda não ativado: o painel mostra só a configuração
    if (res.status === 403 && data && data.needs2faSetup) {
        setLocked(true);
    }
    if (!res.ok || !data || data.success === false) {
        const error = new Error((data && data.message) || `Erro ${res.status}`);
        error.data = data;
        throw error;
    }
    return data;
}

function showStatus(elementId, message, type = 'info') {
    const styles = {
        success: 'bg-emerald-50 text-emerald-800 border border-emerald-200',
        error: 'bg-red-50 text-red-700 border border-red-200',
        info: 'bg-blue-50 text-blue-800 border border-blue-200',
    };
    const el = $(elementId);
    el.innerHTML = `<div class="p-4 rounded-lg ${styles[type] || styles.info}">${escapeHtml(message)}</div>`;
    if (type === 'success') setTimeout(() => { el.innerHTML = ''; }, 6000);
}

function notify(message, type = 'info') {
    const colors = { success: 'bg-green-600', error: 'bg-red-600', info: 'bg-blue-600' };
    const el = document.createElement('div');
    el.className = `fixed bottom-4 right-4 z-50 max-w-sm p-4 rounded-lg shadow-lg text-white ${colors[type] || colors.info}`;
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3500);
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        notify(`Copiado: ${text}`, 'success');
    } catch {
        notify('Não foi possível copiar', 'error');
    }
}

// ---------- Navegação (menu lateral, uma página por vez) ----------
const PAGES = {
    'visao-geral': ['Visão geral', 'O resumo das vendas e do atendimento, em tempo real.'],
    seguranca: ['Segurança', 'Tentativas de invasão detectadas e bloqueadas pelo sistema, em tempo real.'],
    rifas: ['Rifas', 'Crie, ative, sorteie e acompanhe as vendas de cada rifa.'],
    numeros: ['Buscar número', 'Descubra de quem é qualquer número, em qualquer rifa.'],
    trocas: ['Trocas', 'Troca 1 por 1 de números pagos entre clientes e o histórico.'],
    clientes: ['Clientes', 'Todos os cadastros, com busca, números e exportação.'],
    atendimento: ['Atendimento', 'Dúvidas enviadas pelo "Fale conosco" do site.'],
    reembolsos: ['Reembolsos', 'Pagamentos que precisam ser devolvidos aos clientes.'],
    configuracoes: ['Configurações', 'Segurança da sua conta e a logo do site.'],
};
let currentPage = 'visao-geral';

function closeSidebar() {
    $('sidebar').classList.add('-translate-x-full');
    $('sidebarOverlay').classList.add('hidden');
}

function showPage(name) {
    if (!PAGES[name]) name = 'visao-geral';
    if (locked) name = 'configuracoes'; // 2FA obrigatório pendente: só a segurança
    currentPage = name;
    document.querySelectorAll('[data-page]').forEach((el) => {
        if (el.dataset.page !== name) el.classList.add('hidden');
        else if (!el.dataset.optional) el.classList.remove('hidden'); // painéis "abrir/fechar" mantêm o estado
    });
    document.querySelectorAll('#sideNav .nav-item').forEach((a) => {
        const on = a.dataset.nav === name;
        a.classList.toggle('bg-emerald-50', on);
        a.classList.toggle('text-emerald-800', on);
        a.classList.toggle('font-semibold', on);
        a.classList.toggle('text-gray-600', !on);
        a.classList.toggle('hover:bg-gray-50', !on);
    });
    const [title, subtitle] = PAGES[name];
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = subtitle;
    if (location.hash !== `#/${name}`) history.replaceState(null, '', `#/${name}`);
    closeSidebar();
    window.scrollTo({ top: 0 });
    if (name === 'seguranca' && authToken && !locked) loadSecurityList();
}

window.addEventListener('hashchange', () => showPage(location.hash.replace(/^#\/?/, '')));
$('menuBtn').addEventListener('click', () => {
    $('sidebar').classList.remove('-translate-x-full');
    $('sidebarOverlay').classList.remove('hidden');
});
$('sidebarOverlay').addEventListener('click', closeSidebar);
$('toggleCreateBtn').addEventListener('click', () => openRaffleForm(null));
$('closeCreateBtn').addEventListener('click', () => {
    $('createRaffleSection').classList.add('hidden');
    setRaffleFormMode(null);
});

const setBadge = (id, n) => {
    const el = $(id);
    el.textContent = String(n);
    el.classList.toggle('hidden', !n);
};

// Variação contra ontem: ▲ verde, ▼ vermelho, "—" sem base de comparação
const deltaHtml = (todayValue, yesterdayValue) => {
    if (!yesterdayValue) {
        return todayValue ? '<span class="text-emerald-700 font-semibold"><i class="fas fa-caret-up"></i> novo</span> <span class="text-gray-400">vs ontem</span>' : '<span class="text-gray-400">— vs ontem</span>';
    }
    const pct = Math.round(((todayValue - yesterdayValue) / yesterdayValue) * 100);
    const up = pct >= 0;
    return `<span class="${up ? 'text-emerald-700' : 'text-red-600'} font-semibold"><i class="fas fa-caret-${up ? 'up' : 'down'}"></i> ${Math.abs(pct)}%</span> <span class="text-gray-400">vs ontem</span>`;
};

function renderWeekChart(week) {
    const max = Math.max(1, ...week.map((d) => d.revenue));
    $('weekChart').innerHTML = week.map((d, i) => {
        const h = d.revenue > 0 ? Math.max(6, Math.round((d.revenue / max) * 100)) : 3;
        const today = i === week.length - 1;
        return `
            <div class="flex-1 h-full flex flex-col justify-end items-center gap-2" title="${escapeHtml(`${d.label} ${d.date.split('-').reverse().slice(0, 2).join('/')}: ${brl(d.revenue)} · ${d.orders} pedido(s)`)}">
                <span class="text-[11px] text-gray-500 ${d.revenue ? '' : 'invisible'}">${escapeHtml(brl(d.revenue).replace(/,00$/, ''))}</span>
                <div class="w-full rounded-t-md ${today ? 'bg-emerald-600' : 'bg-emerald-200'}" style="height:${h}%"></div>
                <span class="text-xs ${today ? 'font-bold text-gray-900' : 'text-gray-500'}">${escapeHtml(d.label)}</span>
            </div>`;
    }).join('');
}

// Lista "Rifas em andamento" da Visão geral (vem da lista de rifas)
function renderOverviewRaffles(raffles) {
    const active = raffles.filter((r) => r.isActive && r.status === 'active');
    $('overviewRaffles').innerHTML = active.length
        ? active.slice(0, 6).map((r) => {
            const pct = r.totalQuotas ? Math.round((r.soldQuotas / r.totalQuotas) * 100) : 0;
            return `
                <div>
                    <div class="flex justify-between text-sm mb-1">
                        <span class="font-semibold text-gray-900 truncate">${escapeHtml(r.title)} <span class="font-mono text-xs text-blue-600">${escapeHtml(r.formattedId)}</span></span>
                        <span class="text-gray-500 whitespace-nowrap ml-2">${r.soldQuotas.toLocaleString('pt-BR')} / ${r.totalQuotas.toLocaleString('pt-BR')} · <strong class="text-gray-900">${pct}%</strong></span>
                    </div>
                    <div class="w-full bg-gray-100 rounded-full h-2"><div class="bg-emerald-500 h-2 rounded-full" style="width:${pct}%"></div></div>
                </div>`;
        }).join('')
        : '<p class="text-sm text-gray-500">Nenhuma rifa ativa no momento. <a href="#/rifas" class="text-emerald-700 font-semibold">Criar ou ativar uma rifa</a></p>';

}

function paintHeader() {
    const email = (currentUser && currentUser.email) || '';
    const name = (currentUser && currentUser.name) || email;
    $('userInitials').textContent = name.split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '—';
}

// Foto de celular ou arte pronta chega com 1 a 5 MB, e cada visitante do site baixa a
// imagem inteira do servidor. Antes de enviar, o próprio navegador reduz para o tamanho
// em que ela aparece (WebP). Se não der para reduzir, vai a original.
async function lightImage(file, maxSide) {
    if (!file || file.type === 'image/gif') return file; // GIF pode ser animado
    try {
        const bitmap = await createImageBitmap(file);
        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        bitmap.close();
        const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/webp', 0.82); });
        if (!blob || blob.type !== 'image/webp' || blob.size >= file.size) return file;
        return new File([blob], 'imagem.webp', { type: 'image/webp' });
    } catch {
        return file;
    }
}
const PHOTO_SIDE = 1280; // foto da rifa (tela cheia do celular, com nitidez)
const LOGO_SIDE = 600; // logo e selos do rodapé

// ---------- Notificações (sino): vendas, estornos, reembolsos, atendimento ----------
// O "lido" fica neste navegador (cada admin tem o seu).
const NOTIF_SEEN_KEY = 'rafflehub.admin.notifSeenAt';
const NOTIF_POLL_MS = 30 * 1000;
const NOTIF_STYLE = {
    venda: ['fa-shopping-cart', 'bg-emerald-100 text-emerald-700'],
    estorno: ['fa-undo-alt', 'bg-red-100 text-red-700'],
    reembolso: ['fa-hand-holding-usd', 'bg-amber-100 text-amber-700'],
    atendimento: ['fa-headset', 'bg-blue-100 text-blue-700'],
};
const notif = { items: [], known: null, timer: null, seenAt: 0, last: null };
const BASE_TITLE = document.title;

// Estado dos alarmes de segurança (declarado aqui: o sino também consulta)
const sec = {
    status: 'abertos', page: 1, pages: 1, listItems: [], openItems: [], counts: null,
    known: null, // id → gravidade já vista (null = primeira consulta após o login)
    timer: null, flashTimer: null, audio: null, osc: null,
    soundOn: true, snoozed: false, lastSirenAt: 0,
    pendingSeverity: null, pendingForce: false, resumeWaiting: false,
    last: null, // última resposta completa: "nada mudou" reaproveita
};

const readSeen = () => { try { return Number(localStorage.getItem(NOTIF_SEEN_KEY)) || 0; } catch { return 0; } };
const writeSeen = (t) => { try { localStorage.setItem(NOTIF_SEEN_KEY, String(t)); } catch { /* só nesta aba */ } };

const timeAgo = (d) => {
    const s = Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000));
    if (s < 60) return 'agora';
    if (s < 3600) return `há ${Math.floor(s / 60)} min`;
    if (s < 86400) return `há ${Math.floor(s / 3600)} h`;
    return new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
};

function renderNotifications() {
    const unread = notif.items.filter((n) => new Date(n.at).getTime() > notif.seenAt);
    const count = unread.length;
    $('bellBadge').textContent = count > 99 ? '99+' : String(count);
    $('bellBadge').classList.toggle('hidden', !count);
    // Com alarme de segurança tocando, o título da aba fica piscando "ALERTA"
    if (!sec.flashTimer) document.title = count ? `(${count}) ${BASE_TITLE}` : BASE_TITLE;

    $('notifList').innerHTML = notif.items.length
        ? notif.items.map((n) => {
            const [icon, color] = NOTIF_STYLE[n.type] || ['fa-bell', 'bg-gray-100 text-gray-600'];
            const isNew = new Date(n.at).getTime() > notif.seenAt;
            return `
                <button type="button" data-notif-page="${escapeHtml(n.page)}" class="w-full text-left flex gap-3 px-4 py-3 hover:bg-gray-50 ${isNew ? 'bg-emerald-50/60' : ''}">
                    <span class="w-9 h-9 shrink-0 rounded-full ${color} flex items-center justify-center"><i class="fas ${icon} text-sm"></i></span>
                    <span class="min-w-0 flex-1">
                        <span class="flex items-center gap-2"><span class="font-semibold text-sm text-gray-900 truncate">${escapeHtml(n.title)}</span>${isNew ? '<span class="w-2 h-2 rounded-full bg-emerald-500 shrink-0"></span>' : ''}</span>
                        <span class="block text-xs text-gray-500 truncate">${escapeHtml(n.text)}</span>
                        <span class="block text-[11px] text-gray-400 mt-0.5">${escapeHtml(timeAgo(n.at))}</span>
                    </span>
                </button>`;
        }).join('')
        : '<p class="text-sm text-gray-500 text-center py-8"><i class="far fa-bell-slash block text-2xl mb-2 text-gray-300"></i>Nenhuma notificação nos últimos 7 dias.</p>';
}

async function loadNotifications() {
    if (!authToken || locked) return;
    try {
        const res = await api(`/api/admin/notifications?v=${notif.last ? notif.last.version : ''}`);
        if (!res.unchanged) notif.last = res;
        if (!notif.last) return;
        const { data } = notif.last;
        // Avisos que chegaram desde a última consulta (não na primeira carga)
        const fresh = notif.known ? data.filter((n) => !notif.known.has(n.id)) : [];
        notif.known = new Set(data.map((n) => n.id));
        notif.items = data;
        renderNotifications();
        if (fresh.length) {
            const first = fresh[0];
            notify(fresh.length > 1 ? `${first.title} e mais ${fresh.length - 1} aviso(s)` : `${first.title} — ${first.text}`, first.type === 'estorno' ? 'error' : 'success');
            // Números da tela acompanham o que acabou de acontecer
            loadDashboardStats();
            if (fresh.some((n) => n.type === 'venda' || n.type === 'estorno')) loadAllRaffles();
            if (fresh.some((n) => n.type === 'atendimento')) loadSupport(support.page);
            if (fresh.some((n) => n.type === 'reembolso')) loadRefunds();
        }
    } catch (error) {
        console.error('Erro ao carregar notificações:', error);
    }
}

function startNotifications() {
    notif.seenAt = readSeen();
    notif.known = null;
    notif.last = null;
    clearInterval(notif.timer);
    loadNotifications();
    notif.timer = setInterval(loadNotifications, NOTIF_POLL_MS);
}

function stopNotifications() {
    clearInterval(notif.timer);
    notif.timer = null;
    notif.items = [];
    notif.known = null;
    notif.last = null;
    if (!sec.flashTimer) document.title = BASE_TITLE;
    $('notifPanel').classList.add('hidden');
}

function toggleNotifPanel(open) {
    const panel = $('notifPanel');
    const show = typeof open === 'boolean' ? open : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    $('bellBtn').setAttribute('aria-expanded', String(show));
    if (show) renderNotifications();
}

const markAllRead = () => {
    notif.seenAt = Date.now();
    writeSeen(notif.seenAt);
    renderNotifications();
};

$('bellBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleNotifPanel(); });
$('notifReadAll').addEventListener('click', (e) => { e.stopPropagation(); markAllRead(); });
$('notifList').addEventListener('click', (e) => {
    const item = e.target.closest('[data-notif-page]');
    if (!item) return;
    toggleNotifPanel(false);
    markAllRead();
    showPage(item.dataset.notifPage);
});
document.addEventListener('click', (e) => {
    if (!$('notifPanel').classList.contains('hidden') && !e.target.closest('#notifPanel')) toggleNotifPanel(false);
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleNotifPanel(false); });

// ---------- Alarmes de segurança ----------
// Tentativas de invasão que o servidor detectou e bloqueou (página "Segurança").
// Crítico e alto: alarme sonoro, faixa vermelha piscando, título da aba piscando,
// aviso de PERIGO na tela e (se permitido) aviso do computador. Crítico sem ver
// toca a sirene de novo a cada minuto, até alguém ver ou silenciar.
const SEC_POLL_MS = 15 * 1000;
const SEC_SIREN_REPEAT_MS = 60 * 1000;
const SEC_SOUND_KEY = 'rafflehub.admin.alarmSound';
const SEC_RANK = { baixo: 0, medio: 1, alto: 2, critico: 3 };
const SEC_STYLE = {
    critico: ['CRÍTICO', 'bg-red-700 text-white', 'border-l-red-600'],
    alto: ['ALTO', 'bg-orange-600 text-white', 'border-l-orange-500'],
    medio: ['MÉDIO', 'bg-amber-100 text-amber-800', 'border-l-amber-400'],
    baixo: ['BAIXO', 'bg-gray-100 text-gray-700', 'border-l-gray-300'],
};
try { sec.soundOn = localStorage.getItem(SEC_SOUND_KEY) !== 'off'; } catch { sec.soundOn = true; }

const openLoudCount = () => (sec.counts ? (sec.counts.critico || 0) + (sec.counts.alto || 0) : 0);

// Som gerado no próprio navegador (Web Audio): nenhum arquivo de fora
function audioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!sec.audio) {
        try { sec.audio = new Ctx(); } catch { return null; }
    }
    if (sec.audio.state === 'suspended') sec.audio.resume().catch(() => {});
    return sec.audio;
}
// O navegador só libera som depois de um clique/tecla na página: libera no 1º gesto
['pointerdown', 'keydown'].forEach((evt) => document.addEventListener(evt, () => audioContext(), { passive: true }));

function stopAlarmSound() {
    if (sec.osc) {
        try { sec.osc.stop(); } catch { /* já parou */ }
        sec.osc = null;
    }
}

// Crítico: sirene de dois tons (~3 s). Alto: três bipes curtos.
function scheduleAlarm(ctx, severity) {
    stopAlarmSound();
    const t0 = ctx.currentTime + 0.05;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, t0);
    const osc = ctx.createOscillator();
    osc.type = 'square';
    osc.connect(gain);
    let end;
    if (severity === 'critico') {
        for (let i = 0; i < 8; i += 1) osc.frequency.setValueAtTime(i % 2 ? 620 : 980, t0 + i * 0.38);
        end = t0 + 8 * 0.38;
        gain.gain.exponentialRampToValueAtTime(0.2, t0 + 0.04);
        gain.gain.setValueAtTime(0.2, end - 0.05);
        gain.gain.exponentialRampToValueAtTime(0.0001, end);
    } else {
        osc.frequency.setValueAtTime(880, t0);
        for (let i = 0; i < 3; i += 1) {
            const t = t0 + i * 0.3;
            gain.gain.setValueAtTime(0.0001, t);
            gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
            gain.gain.setValueAtTime(0.18, t + 0.15);
            gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
        }
        end = t0 + 0.95;
    }
    osc.start(t0);
    osc.stop(end + 0.02);
    osc.onended = () => { if (sec.osc === osc) sec.osc = null; };
    sec.osc = osc;
}

function playAlarm(severity, { force = false } = {}) {
    if (!sec.soundOn && !force) return;
    const ctx = audioContext();
    if (!ctx) return;
    if (ctx.state === 'running') {
        scheduleAlarm(ctx, severity);
        return;
    }
    // Som ainda bloqueado pelo navegador (ninguém clicou na página): toca assim que liberar,
    // se o alarme ainda estiver aberto
    sec.pendingSeverity = severity;
    sec.pendingForce = force;
    if (sec.resumeWaiting) return;
    sec.resumeWaiting = true;
    ctx.resume().then(() => {
        sec.resumeWaiting = false;
        const pending = sec.pendingSeverity;
        const forced = sec.pendingForce;
        sec.pendingSeverity = null;
        sec.pendingForce = false;
        if (pending && (forced || (sec.soundOn && !sec.snoozed && openLoudCount() > 0))) scheduleAlarm(ctx, pending);
    }).catch(() => { sec.resumeWaiting = false; });
}

// Título da aba piscando "ALERTA" (dá para ver mesmo com o painel em outra aba)
function setAlarmTitle(on) {
    if (on && !sec.flashTimer) {
        let flip = false;
        sec.flashTimer = setInterval(() => {
            flip = !flip;
            document.title = flip ? '🚨 ALERTA DE SEGURANÇA' : BASE_TITLE;
        }, 1000);
    } else if (!on && sec.flashTimer) {
        clearInterval(sec.flashTimer);
        sec.flashTimer = null;
        document.title = BASE_TITLE;
        if (authToken) renderNotifications(); // volta o título normal (com o contador do sino)
    }
}

// Aviso do sistema operacional (só se o admin permitiu em "Avisar no computador")
function desktopNotify(alert) {
    try {
        if (!('Notification' in window) || Notification.permission !== 'granted') return;
        const n = new Notification(`🚨 Cota Aki · alarme ${(SEC_STYLE[alert.severity] || SEC_STYLE.medio)[0]}`, {
            body: `${alert.title}${alert.ip ? ` (IP ${alert.ip})` : ''}`,
            tag: `alarme-${alert.id}`,
            requireInteraction: alert.severity === 'critico',
        });
        n.onclick = () => { window.focus(); showPage('seguranca'); n.close(); };
    } catch { /* navegador sem suporte */ }
}

// Aviso de PERIGO na tela: vermelho, diferente das notificações de venda
let dangerToastEl = null;
function dangerToast(alert, total = 1) {
    if (dangerToastEl) dangerToastEl.remove();
    const [label] = SEC_STYLE[alert.severity] || SEC_STYLE.medio;
    const el = document.createElement('button');
    el.type = 'button';
    // Canto de baixo: não cobre os botões "Ver agora" / "Silenciar" da faixa do topo
    el.className = `danger-toast fixed bottom-6 right-6 z-[60] w-[22rem] max-w-[calc(100vw-2rem)] text-left p-4 rounded-2xl text-white ${SEC_RANK[alert.severity] >= 2 ? 'alarm-flash' : 'bg-red-700'}`;
    el.innerHTML = `
        <span class="block font-extrabold uppercase tracking-wide text-sm"><i class="fas fa-exclamation-triangle mr-2 alarm-shake"></i>Perigo · ${escapeHtml(label)}</span>
        <span class="block font-semibold mt-1">${escapeHtml(alert.title)}</span>
        <span class="block text-xs text-red-100 mt-1">${alert.ip ? `IP ${escapeHtml(alert.ip)} · ` : ''}${total > 1 ? `e mais ${total - 1} alarme(s) · ` : ''}clique para ver</span>`;
    el.addEventListener('click', () => { el.remove(); showPage('seguranca'); });
    document.body.appendChild(el);
    dangerToastEl = el;
    setTimeout(() => {
        el.remove();
        if (dangerToastEl === el) dangerToastEl = null;
    }, 15000);
}

// Alarmes novos (ou que subiram de gravidade) desde a última consulta
function detectFresh(items) {
    const first = sec.known === null;
    const known = sec.known || new Map();
    const fresh = items.filter((a) => !known.has(a.id) || SEC_RANK[a.severity] > SEC_RANK[known.get(a.id)]);
    items.forEach((a) => known.set(a.id, a.severity));
    if (known.size > 1000) [...known.keys()].slice(0, known.size - 1000).forEach((k) => known.delete(k));
    sec.known = known;
    return { first, fresh };
}

function handleFresh({ first, fresh }) {
    const visible = fresh.filter((a) => a.severity !== 'baixo');
    if (!visible.length) return;
    const top = [...visible].sort((x, y) => SEC_RANK[y.severity] - SEC_RANK[x.severity])[0];
    const loud = SEC_RANK[top.severity] >= 2;
    if (loud) {
        sec.snoozed = false; // alarme novo acorda de novo, mesmo se estava silenciado
        playAlarm(top.severity);
        sec.lastSirenAt = Date.now();
        desktopNotify(top);
    }
    // Ao entrar, só alarmes médios (ex.: robôs da madrugada): ficam no contador, sem aviso
    if (loud || !first) dangerToast(top, visible.length);
}

function updateAlarmUi() {
    const c = sec.counts || {};
    const loud = openLoudCount();
    setBadge('navBadgeSecurity', loud + (c.medio || 0));
    $('alarmBtn').classList.toggle('hidden', !loud);
    $('alarmBadge').textContent = loud > 99 ? '99+' : String(loud);
    $('dangerBanner').classList.toggle('hidden', !loud);
    if (loud) {
        const last = sec.openItems.find((a) => a.sound);
        const blocked = sec.soundOn && !sec.snoozed && (!sec.audio || sec.audio.state !== 'running');
        $('dangerBannerText').textContent = `${loud} alarme(s) crítico/alto sem ver`
            + `${last ? ` · último: ${last.title} (IP ${last.ip || '—'}, ${timeAgo(last.lastAt)})` : ''}.`
            + `${blocked ? ' Clique em qualquer lugar do painel para liberar o som do alarme.' : ''}`;
    }
    setAlarmTitle(Boolean(loud) && !sec.snoozed);
    // Crítico sem ver: a sirene repete a cada minuto até alguém ver ou silenciar
    if (c.critico && !sec.snoozed && Date.now() - sec.lastSirenAt >= SEC_SIREN_REPEAT_MS) {
        playAlarm('critico');
        sec.lastSirenAt = Date.now();
    }
}

// Consulta periódica: sempre os alarmes NÃO vistos (detecta os novos)
async function pollSecurity() {
    if (!authToken || locked) return;
    try {
        const answer = await api(`/api/admin/security/alerts?status=abertos&page=1&v=${sec.last ? sec.last.version : ''}`);
        if (!answer.unchanged) sec.last = answer;
        const res = sec.last;
        if (!res) return;
        sec.counts = res.counts;
        sec.openItems = res.data;
        const fresh = detectFresh(res.data);
        if (sec.status === 'abertos' && sec.page === 1) {
            sec.listItems = res.data;
            sec.pages = res.pages;
            if (currentPage === 'seguranca') renderSecurityList();
        } else if (currentPage === 'seguranca') {
            renderSecCounts();
        }
        handleFresh(fresh);
        updateAlarmUi();
    } catch (error) {
        console.error('Erro ao carregar alarmes de segurança:', error);
    }
}

function startSecurity() {
    clearInterval(sec.timer);
    sec.known = null;
    sec.last = null;
    sec.snoozed = false;
    sec.lastSirenAt = 0;
    pollSecurity();
    sec.timer = setInterval(pollSecurity, SEC_POLL_MS);
}

function stopSecurity() {
    clearInterval(sec.timer);
    sec.timer = null;
    sec.known = null;
    sec.last = null;
    sec.counts = null;
    sec.listItems = [];
    sec.openItems = [];
    sec.pendingSeverity = null;
    stopAlarmSound();
    setAlarmTitle(false);
    $('dangerBanner').classList.add('hidden');
    $('alarmBtn').classList.add('hidden');
    setBadge('navBadgeSecurity', 0);
    if (dangerToastEl) {
        dangerToastEl.remove();
        dangerToastEl = null;
    }
}

// Lista da página "Segurança" (não vistos ou histórico)
async function loadSecurityList() {
    if (!authToken || locked) return;
    const list = $('secList');
    if (!sec.listItems.length) list.innerHTML = '<p class="text-gray-600 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando alarmes...</p>';
    try {
        const params = new URLSearchParams({ status: sec.status, page: String(sec.page) });
        const res = await api(`/api/admin/security/alerts?${params}`);
        sec.listItems = res.data;
        sec.pages = res.pages;
        sec.counts = res.counts;
        if (sec.status === 'abertos' && sec.page === 1) sec.openItems = res.data;
        renderSecurityList();
        updateAlarmUi();
        // Conferência do TRUST_PROXY: o IP precisa ser o seu IP de verdade (não um IP interno)
        const internal = /^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|::ffff:(?:10|127)\.|fc|fd)/i.test(String(res.viewerIp || ''));
        $('secViewerIp').textContent = `Seu IP, como o servidor enxerga: ${res.viewerIp || '—'}.`
            + (internal ? ' Atenção: é um IP interno (os alarmes e limites não estão vendo o IP real do visitante).' : ' Os alarmes mostram o IP de quem fez a tentativa.')
            + (res.viewerChain ? ` Cadeia recebida: ${res.viewerChain}` : '');
    } catch (error) {
        list.innerHTML = `<p class="text-red-600 text-sm">Erro ao carregar alarmes: ${escapeHtml(error.message)}</p>`;
    }
}

function paintSecTabs() {
    document.querySelectorAll('#secTabs .sec-tab').forEach((b) => {
        const active = b.dataset.secStatus === sec.status;
        b.className = `sec-tab px-3 py-1.5 rounded-lg text-sm font-semibold ${active ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`;
    });
    $('secSoundBtn').innerHTML = sec.soundOn
        ? '<i class="fas fa-volume-up mr-1"></i>Som do alarme: ligado'
        : '<i class="fas fa-volume-mute mr-1"></i>Som do alarme: desligado';
    const granted = 'Notification' in window && Notification.permission === 'granted';
    $('secDesktopBtn').innerHTML = granted
        ? '<i class="fas fa-desktop mr-1"></i>Aviso no computador: ligado'
        : '<i class="fas fa-desktop mr-1"></i>Avisar no computador';
}

function renderSecCounts() {
    const c = sec.counts || { critico: 0, alto: 0, medio: 0, baixo: 0 };
    $('secCounts').innerHTML = ['critico', 'alto', 'medio', 'baixo'].map((k) => {
        const [label, badge] = SEC_STYLE[k];
        const n = Number(c[k] || 0);
        const hot = n > 0 && SEC_RANK[k] >= 2;
        return `
            <div class="rounded-xl border p-3 ${hot ? 'bg-red-50 border-red-300' : 'bg-white border-gray-200'}">
                <span class="text-[11px] font-extrabold px-2 py-0.5 rounded-full ${badge}">${label}</span>
                <p class="text-2xl font-extrabold ${hot ? 'text-red-700' : 'text-gray-900'} mt-2">${n.toLocaleString('pt-BR')}</p>
                <p class="text-xs text-gray-500">sem ver</p>
            </div>`;
    }).join('');
}

// Um alarme. Todo texto vem do servidor (e parte dele, do atacante): sempre escapado.
function alertCard(a) {
    const [label, badge, border] = SEC_STYLE[a.severity] || SEC_STYLE.medio;
    const route = `${a.method || ''} ${a.path || ''}`.trim();
    return `
        <div class="bg-white border border-gray-200 border-l-8 ${border} rounded-xl p-4 ${a.acked ? 'opacity-70' : ''}">
            <div class="flex flex-wrap items-center gap-2">
                <span class="text-[11px] font-extrabold px-2 py-0.5 rounded-full ${badge}">${escapeHtml(label)}</span>
                <strong class="text-gray-900">${escapeHtml(a.title)}</strong>
                ${a.count > 1 ? `<span class="text-xs font-bold bg-gray-900 text-white rounded-full px-2 py-0.5" title="Repetições do mesmo ataque, do mesmo IP">${Number(a.count).toLocaleString('pt-BR')}×</span>` : ''}
                <span class="ml-auto text-xs text-gray-500" title="${escapeHtml(fmtDate(a.lastAt))}">${escapeHtml(timeAgo(a.lastAt))}</span>
            </div>
            ${a.detail ? `<p class="text-sm text-gray-700 mt-2 break-words">${escapeHtml(a.detail)}</p>` : ''}
            ${a.note ? `<p class="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2 py-1 mt-2"><i class="fas fa-info-circle mr-1"></i>${escapeHtml(a.note)}</p>` : ''}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs text-gray-500 mt-3">
                <span><i class="fas fa-network-wired mr-1"></i>IP: <span class="font-mono text-gray-800">${escapeHtml(a.ip || '—')}</span></span>
                <span class="break-all"><i class="fas fa-route mr-1"></i>${escapeHtml(route || '—')}</span>
                ${a.email ? `<span class="break-all"><i class="fas fa-user mr-1"></i>${escapeHtml(a.email)}</span>` : ''}
                <span><i class="far fa-clock mr-1"></i>1ª vez ${escapeHtml(fmtDate(a.at))}${a.count > 1 ? ` · última ${escapeHtml(fmtDate(a.lastAt))}` : ''}</span>
                ${a.userAgent ? `<span class="sm:col-span-2 break-all"><i class="fas fa-desktop mr-1"></i>${escapeHtml(a.userAgent)}</span>` : ''}
            </div>
            <div class="mt-3 flex flex-wrap gap-2 items-center">
                ${a.ip && a.ip !== 'terminal' ? `<button type="button" data-action="copy" data-value="${escapeHtml(a.ip)}" class="text-xs bg-gray-100 hover:bg-gray-200 text-gray-700 px-2 py-1 rounded"><i class="fas fa-copy mr-1"></i>Copiar IP</button>` : ''}
                ${a.acked
                    ? `<span class="text-xs text-emerald-700"><i class="fas fa-check mr-1"></i>Visto em ${escapeHtml(fmtDate(a.ackAt))}</span>`
                    : `<button type="button" data-sec-ack="${escapeHtml(a.id)}" class="text-xs bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1 rounded font-semibold"><i class="fas fa-check mr-1"></i>Marcar como visto</button>`}
            </div>
        </div>`;
}

function renderSecurityList() {
    paintSecTabs();
    renderSecCounts();
    const list = $('secList');
    if (!sec.listItems.length) {
        list.innerHTML = sec.status === 'abertos'
            ? '<p class="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-6 text-center"><i class="fas fa-check-circle text-emerald-600 mr-2"></i>Nenhum alarme sem ver. Tudo tranquilo por aqui.</p>'
            : '<p class="text-sm text-gray-500 bg-gray-50 rounded-lg p-6 text-center">Nenhum alarme registrado nos últimos 180 dias.</p>';
        $('secPager').innerHTML = '';
        return;
    }
    list.innerHTML = sec.listItems.map(alertCard).join('');
    const btn = (p, label, disabled) => `<button type="button" data-sec-page="${p}" ${disabled ? 'disabled' : ''} class="px-3 py-1 rounded-lg ${disabled ? 'bg-gray-100 text-gray-400' : 'bg-blue-600 text-white hover:bg-blue-700'}">${label}</button>`;
    $('secPager').innerHTML = sec.pages > 1
        ? `${btn(sec.page - 1, '← Anterior', sec.page <= 1)}<span class="text-gray-500">página ${sec.page} de ${sec.pages}</span>${btn(sec.page + 1, 'Próxima →', sec.page >= sec.pages)}`
        : '';
}

async function ackAlerts(body) {
    const res = await api('/api/admin/security/alerts/ack', { method: 'POST', body });
    await loadSecurityList();
    await pollSecurity();
    return res;
}

$('secTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sec-status]');
    if (!b) return;
    sec.status = b.dataset.secStatus;
    sec.page = 1;
    sec.listItems = [];
    loadSecurityList();
});
$('secPager').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sec-page]');
    if (!b || b.disabled) return;
    sec.page = Number(b.dataset.secPage);
    loadSecurityList();
});
$('secList').addEventListener('click', async (e) => {
    const copy = e.target.closest('button[data-action="copy"]');
    if (copy) return copyText(copy.dataset.value);
    const ack = e.target.closest('button[data-sec-ack]');
    if (!ack) return undefined;
    ack.disabled = true;
    try {
        await ackAlerts({ ids: [ack.dataset.secAck] });
    } catch (error) {
        notify(error.message, 'error');
        ack.disabled = false;
    }
    return undefined;
});
$('secAckAllBtn').addEventListener('click', async () => {
    if (!confirm('Marcar todos os alarmes como vistos? Eles continuam no histórico.')) return;
    try {
        stopAlarmSound();
        const res = await ackAlerts({ all: true });
        notify(res.message, 'success');
    } catch (error) {
        notify(error.message, 'error');
    }
});
$('secSoundBtn').addEventListener('click', () => {
    sec.soundOn = !sec.soundOn;
    try { localStorage.setItem(SEC_SOUND_KEY, sec.soundOn ? 'on' : 'off'); } catch { /* vale só nesta aba */ }
    if (!sec.soundOn) stopAlarmSound();
    paintSecTabs();
    updateAlarmUi();
});
$('secTestBtn').addEventListener('click', () => {
    playAlarm('critico', { force: true });
    dangerToast({ id: 'teste', severity: 'critico', title: 'Teste: é assim que o painel avisa de uma tentativa de invasão', ip: '' });
});
$('secDesktopBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) return notify('Este navegador não mostra avisos do computador.', 'error');
    const permission = await Notification.requestPermission();
    paintSecTabs();
    if (permission === 'granted') {
        notify('Pronto: alarmes crítico e alto também aparecem como aviso do computador.', 'success');
    } else {
        notify('O navegador bloqueou os avisos. Libere nas configurações do site (ícone do cadeado).', 'error');
    }
    return undefined;
});
$('dangerSilenceBtn').addEventListener('click', () => {
    sec.snoozed = true;
    sec.pendingSeverity = null;
    stopAlarmSound();
    setAlarmTitle(false);
    notify('Alarme silenciado. Ele volta a tocar se chegar um alarme novo.', 'info');
});

// ---------- Sessão ----------
// A sessão fica no sessionStorage: fechar a aba/navegador já desloga o painel.
const SESSION = window.sessionStorage;
const IDLE_LIMIT_MS = 15 * 60 * 1000; // sai sozinho após 15 min sem uso
let idleTimer = null;

function resetIdleTimer() {
    if (!authToken) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => logout('Sessão encerrada por 15 minutos sem uso.'), IDLE_LIMIT_MS);
}
['click', 'keydown', 'mousemove', 'scroll', 'touchstart'].forEach((evt) => {
    document.addEventListener(evt, resetIdleTimer, { passive: true });
});

// Com o 2FA obrigatório ainda não ativado, esconde tudo menos a seção de segurança
let locked = false;
function setLocked(value) {
    if (value === locked) return;
    locked = value;
    document.querySelectorAll('#sideNav .nav-item').forEach((a) => {
        a.classList.toggle('hidden', value && a.dataset.nav !== 'configuracoes');
    });
    $('twoFactorRequired').classList.toggle('hidden', !value);
    showPage(value ? 'configuracoes' : (location.hash.replace(/^#\/?/, '') || 'visao-geral'));
}

function saveSession() {
    SESSION.setItem('adminToken', authToken);
    SESSION.setItem('currentUser', JSON.stringify(currentUser));
}

function showDashboard() {
    $('loginSection').classList.add('hidden');
    $('dashboardSection').classList.remove('hidden');
    $('userBox').classList.remove('hidden');
    $('userName').textContent = currentUser.email;
    paintHeader();
    showPage(location.hash.replace(/^#\/?/, '') || 'visao-geral');
    resetIdleTimer();
    loadTwoFactor();
    // Confere primeiro se o painel está liberado (2FA obrigatório); travado,
    // não adianta disparar todas as outras consultas.
    api('/api/admin/stats')
        .then(() => loadAllData())
        .catch((error) => { if (!(error.data && error.data.needs2faSetup)) loadAllData(); });
}

function logout(message, { skipServer = false } = {}) {
    // Invalida o token no servidor: mesmo que alguém o tenha copiado, não vale mais
    if (authToken && !skipServer) {
        fetch(`${API}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${authToken}` } }).catch(() => {});
    }
    clearTimeout(idleTimer);
    stopNotifications();
    authToken = null;
    currentUser = null;
    stopSecurity();
    SESSION.removeItem('adminToken');
    SESSION.removeItem('currentUser');
    localStorage.removeItem('adminToken'); // versões antigas guardavam aqui
    localStorage.removeItem('currentUser');
    $('dashboardSection').classList.add('hidden');
    $('userBox').classList.add('hidden');
    $('loginSection').classList.remove('hidden');
    $('loginForm').reset();
    $('codeField').classList.add('hidden');
    $('loginStatus').innerHTML = '';
    if (message) showStatus('loginStatus', message, 'error');
}

$('logoutBtn').addEventListener('click', () => logout());

$('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('loginBtn');
    btn.disabled = true;
    showStatus('loginStatus', 'Autenticando...', 'info');

    try {
        // panel: 'admin' → o servidor só entrega o login do PAINEL para contas de administrador
        const body = { email: $('email').value, password: $('password').value, panel: 'admin' };
        if (!$('codeField').classList.contains('hidden')) body.code = $('loginCode').value.trim();
        const { data } = await api('/api/auth/login', { method: 'POST', body });
        if (!data.isAdmin) throw new Error('Este usuário não é administrador');

        authToken = data.token;
        currentUser = { _id: data._id, name: data.name, email: data.email, isAdmin: data.isAdmin, totpEnabled: data.totpEnabled };
        saveSession();
        $('loginStatus').innerHTML = '';
        $('loginCode').value = '';
        showDashboard();
    } catch (error) {
        if (error.data && error.data.needs2fa) {
            // Senha certa: agora pede o código do celular
            $('codeField').classList.remove('hidden');
            $('loginCode').value = '';
            $('loginCode').focus();
            showStatus('loginStatus', error.message, body2faInfo(error));
        } else if (error.data && error.data.locked) {
            // Conta bloqueada (talvez por um estranho errando a senha): com 2FA ativo,
            // senha + código certos na mesma tentativa ainda entram
            $('codeField').classList.remove('hidden');
            $('loginCode').focus();
            showStatus('loginStatus', `${error.message} Se a sua conta tem verificação em duas etapas, digite a senha E o código do autenticador para entrar mesmo assim.`, 'error');
        } else {
            showStatus('loginStatus', error.message, 'error');
        }
    } finally {
        btn.disabled = false;
    }
});

// 1º pedido do código = informação; código errado = erro
const body2faInfo = (error) => (/inválido/i.test(error.message) ? 'error' : 'info');

// ---------- Verificação em duas etapas ----------
async function loadTwoFactor() {
    try {
        const { data } = await api('/api/admin/2fa');
        currentUser.totpEnabled = data.enabled;
        renderTwoFactor();
    } catch (error) {
        showStatus('twoFactorStatus', error.message, 'error');
    }
}

function renderTwoFactor(setupData) {
    const box = $('twoFactorBox');
    if (currentUser.totpEnabled) {
        box.innerHTML = `
            <p class="text-emerald-700 font-semibold mb-4"><i class="fas fa-check-circle mr-2"></i>Verificação em duas etapas ATIVA</p>
            <details class="text-sm">
                <summary class="cursor-pointer text-gray-600">Desativar (não recomendado)</summary>
                <div class="grid grid-cols-1 md:grid-cols-3 gap-2 mt-3">
                    <input type="password" id="tfDisablePassword" class="field" placeholder="Sua senha" autocomplete="current-password">
                    <input type="text" id="tfDisableCode" class="field font-mono" placeholder="Código de 6 dígitos" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
                    <button type="button" data-action="tf-disable" class="bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded-lg">Desativar</button>
                </div>
            </details>`;
        return;
    }
    if (setupData) {
        box.innerHTML = `
            <ol class="list-decimal list-inside text-sm text-gray-700 space-y-1 mb-4">
                <li>Abra o aplicativo autenticador no celular e escaneie o QR Code.</li>
                <li>Digite abaixo o código de 6 dígitos que aparecer.</li>
            </ol>
            <div class="flex flex-wrap gap-6 items-center">
                <img id="tfQr" alt="QR Code da verificação em duas etapas" class="w-48 h-48 border border-gray-200 rounded-lg p-2 bg-white">
                <div class="space-y-3 flex-1 min-w-[220px]">
                    <p class="text-xs text-gray-500">Não consegue escanear? Digite esta chave no app:</p>
                    <p class="font-mono text-sm break-all bg-gray-50 border border-gray-200 rounded p-2">${escapeHtml(setupData.secret.replace(/(.{4})/g, '$1 ').trim())}</p>
                    <div class="flex gap-2">
                        <input type="text" id="tfEnableCode" class="field font-mono text-center text-xl tracking-widest" placeholder="000000" inputmode="numeric" maxlength="6" autocomplete="one-time-code">
                        <button type="button" data-action="tf-enable" class="bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-lg whitespace-nowrap">Ativar</button>
                    </div>
                </div>
            </div>`;
        window.QRCode.toDataURL(setupData.otpauthUrl, { width: 192, margin: 1 })
            .then((url) => { $('tfQr').src = url; })
            .catch(() => showStatus('twoFactorStatus', 'Não foi possível gerar o QR Code: use a chave escrita.', 'error'));
        $('tfEnableCode').focus();
        return;
    }
    box.innerHTML = `
        <p class="text-amber-700 font-semibold mb-4"><i class="fas fa-exclamation-triangle mr-2"></i>Verificação em duas etapas DESATIVADA</p>
        <div class="flex flex-wrap gap-2">
            <input type="password" id="tfSetupPassword" class="field flex-1 min-w-[220px]" placeholder="Confirme sua senha" autocomplete="current-password">
            <button type="button" data-action="tf-setup" class="bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-lg"><i class="fas fa-qrcode mr-2"></i>Configurar</button>
        </div>`;
}

$('twoFactorBox').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    btn.disabled = true;
    try {
        if (btn.dataset.action === 'tf-setup') {
            const { data } = await api('/api/admin/2fa/setup', { method: 'POST', body: { password: $('tfSetupPassword').value } });
            $('twoFactorStatus').innerHTML = '';
            renderTwoFactor(data);
        } else if (btn.dataset.action === 'tf-enable') {
            const res = await api('/api/admin/2fa/enable', { method: 'POST', body: { code: $('tfEnableCode').value.trim() } });
            authToken = res.data.token; // as outras sessões foram encerradas; esta continua
            currentUser.totpEnabled = true;
            saveSession();
            renderTwoFactor();
            setLocked(false);
            showStatus('twoFactorStatus', res.message, 'success');
            loadAllData();
        } else if (btn.dataset.action === 'tf-disable') {
            if (!confirm('Desativar a verificação em duas etapas deixa a conta protegida só pela senha. Continuar?')) return;
            const res = await api('/api/admin/2fa/disable', { method: 'POST', body: { password: $('tfDisablePassword').value, code: $('tfDisableCode').value.trim() } });
            currentUser.totpEnabled = false;
            saveSession();
            renderTwoFactor();
            showStatus('twoFactorStatus', res.message, 'info');
        }
    } catch (error) {
        showStatus('twoFactorStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

// ---------- Identidade visual ----------
function renderBrand(data) {
    $('logoPreview').innerHTML = data.logoUrl
        ? `<img src="${escapeHtml(data.logoUrl)}" alt="Logo" class="max-h-full max-w-full object-contain">`
        : '<span class="text-gray-400 text-sm text-center">Nenhuma logo enviada (o site usa a logo padrão Cota Aki)</span>';
    renderFooterLogos(data.footerLogos || []);
}

function renderFooterLogos(logos) {
    $('footerLogosList').innerHTML = logos.length
        ? logos.map((l) => `
            <div class="border border-gray-200 rounded-lg p-2 flex flex-col gap-2">
                <div class="h-16 bg-gray-50 rounded flex items-center justify-center p-2">
                    <img src="${escapeHtml(l.url)}" alt="${escapeHtml(l.name || 'Logo')}" class="max-h-full max-w-full object-contain">
                </div>
                <p class="text-xs text-gray-600 truncate" title="${escapeHtml(l.name)}">${escapeHtml(l.name || 'Sem nome')}</p>
                <p class="text-[11px] text-gray-400 truncate">${l.group ? `<i class="fas fa-layer-group mr-1"></i>${escapeHtml(l.group)}` : 'Sem grupo'}${l.link ? ' · <i class="fas fa-link"></i>' : ''}</p>
                <button type="button" data-action="remove-footer-logo" data-id="${escapeHtml(l.id)}" class="text-xs bg-gray-100 hover:bg-red-50 hover:text-red-700 text-gray-700 py-1 rounded"><i class="fas fa-trash mr-1"></i>Remover</button>
            </div>`).join('')
        : '<p class="col-span-full text-sm text-gray-400">Nenhuma logo no rodapé ainda.</p>';
    // Sugere os grupos já usados (para não criar "Segurança" e "Seguranca" separados)
    const groups = [...new Set(logos.map((l) => l.group).filter(Boolean))];
    $('footerLogoGroups').innerHTML = groups.map((g) => `<option value="${escapeHtml(g)}"></option>`).join('');
}

$('footerLogoAddBtn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const file = $('footerLogoFile').files[0];
    if (!file) return showStatus('footerLogosStatus', 'Escolha a imagem da logo', 'error');
    const form = new FormData();
    form.append('image', await lightImage(file, LOGO_SIDE));
    form.append('name', $('footerLogoName').value.trim());
    form.append('group', $('footerLogoGroup').value.trim());
    form.append('link', $('footerLogoLink').value.trim());
    btn.disabled = true;
    try {
        const data = await api('/api/admin/settings/footer-logos', { method: 'POST', body: form, isForm: true });
        $('footerLogoFile').value = '';
        $('footerLogoName').value = '';
        $('footerLogoLink').value = '';
        // O grupo fica preenchido: facilita enviar vários selos do mesmo grupo
        renderFooterLogos(data.data.footerLogos);
        showStatus('footerLogosStatus', data.message, 'success');
    } catch (error) {
        showStatus('footerLogosStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

$('footerLogosList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action="remove-footer-logo"]');
    if (!btn) return;
    if (!confirm('Remover esta logo do rodapé?')) return;
    btn.disabled = true;
    try {
        const data = await api(`/api/admin/settings/footer-logos/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        renderFooterLogos(data.data.footerLogos);
        showStatus('footerLogosStatus', data.message, 'success');
    } catch (error) {
        showStatus('footerLogosStatus', error.message, 'error');
        btn.disabled = false;
    }
});

async function loadSiteSettings() {
    try {
        const { data } = await api('/api/settings');
        renderBrand(data);
    } catch (error) {
        showStatus('brandStatus', `Erro ao carregar identidade visual: ${error.message}`, 'error');
    }
}

document.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action="upload-brand"], button[data-action="remove-brand"]');
    if (!btn) return;
    const { kind, action } = btn.dataset;

    try {
        let data;
        if (action === 'upload-brand') {
            const file = $('logoFile').files[0];
            if (!file) return showStatus('brandStatus', 'Escolha a imagem da logo', 'error');
            const form = new FormData();
            form.append('image', await lightImage(file, LOGO_SIDE));
            btn.disabled = true;
            data = await api(`/api/admin/settings/${kind}`, { method: 'POST', body: form, isForm: true });
            $('logoFile').value = '';
        } else {
            if (!confirm('Remover a logo? O site volta à logo padrão.')) return;
            data = await api(`/api/admin/settings/${kind}`, { method: 'DELETE' });
        }
        renderBrand(data.data);
        showStatus('brandStatus', data.message, 'success');
    } catch (error) {
        showStatus('brandStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

async function loadRefunds() {
    try {
        const { data } = await api('/api/admin/refunds');
        setBadge('navBadgeRefunds', data.length);
        if (!data.length) {
            $('refundsList').innerHTML = '<p class="text-sm text-gray-500 bg-gray-50 rounded-lg p-6 text-center"><i class="fas fa-check-circle text-emerald-500 mr-2"></i>Nenhum reembolso pendente.</p>';
            return;
        }
        $('refundsList').innerHTML = data.map((r) => `
            <div class="bg-white border border-red-100 rounded-lg p-3 text-sm text-gray-700">
                <strong>${escapeHtml(r.customer ? r.customer.name : 'Cliente removido')}</strong>
                ${r.customer ? `· ${escapeHtml(r.customer.email)} · ${escapeHtml(formatPhone(r.customer.phone))}` : ''}<br>
                ${escapeHtml(r.raffle)} — faltaram <strong>${Number(r.missing)}</strong> de ${Number(r.quantity)} cota(s)
                · reembolsar <strong class="text-red-700">${brl(r.refundAmount)}</strong><br>
                <span class="text-xs text-gray-500">Pago em ${escapeHtml(new Date(r.paidAt).toLocaleString('pt-BR'))} · transação ${escapeHtml(r.transactionId)}</span>
            </div>`).join('');
    } catch (error) {
        console.error('Erro ao carregar reembolsos:', error);
    }
}

function loadAllData() {
    loadRefunds();
    loadSiteSettings();
    loadDashboardStats();
    loadAllRaffles();
    loadLeads();
    loadSwaps();
    loadSupport(1);
    startNotifications();
    startSecurity();
}

// ---------- Trocar a senha do administrador ----------
// Senha atual + código do autenticador. O servidor limita as trocas por dia,
// dispara um alarme em Segurança e manda um e-mail de aviso a cada troca.
$('adminPasswordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const current = $('pwCurrent').value;
    const next = $('pwNew').value;
    const code = $('pwCode').value.replace(/\D/g, '');
    if (next !== $('pwConfirm').value) return showStatus('adminPasswordStatus', 'A confirmação não confere com a nova senha.', 'error');
    if (next.length < 12 || !/[a-z]/.test(next) || !/[A-Z]/.test(next) || !/\d/.test(next)) {
        return showStatus('adminPasswordStatus', 'A nova senha precisa ter pelo menos 12 caracteres, com letra maiúscula, minúscula e número.', 'error');
    }
    if (currentUser && currentUser.totpEnabled && code.length !== 6) {
        return showStatus('adminPasswordStatus', 'Digite o código de 6 dígitos do aplicativo autenticador.', 'error');
    }
    if (!confirm('Trocar a senha do administrador? As outras sessões abertas serão encerradas.')) return undefined;

    const btn = $('pwSubmitBtn');
    btn.disabled = true;
    try {
        const res = await api('/api/auth/me/password', { method: 'PUT', body: { currentPassword: current, newPassword: next, totpCode: code } });
        // A troca derruba os logins antigos: esta sessão continua com o login novo
        authToken = res.data.token;
        saveSession();
        $('adminPasswordForm').reset();
        showStatus('adminPasswordStatus', `${res.message} Um aviso foi enviado para ${currentUser.email}.`, 'success');
        pollSecurity();
    } catch (error) {
        showStatus('adminPasswordStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
    return undefined;
});

// ---------- Estatísticas ----------
async function loadDashboardStats() {
    try {
        const { data } = await api('/api/admin/stats');
        const n = (v) => Number(v || 0).toLocaleString('pt-BR');
        $('kpiOrders').textContent = n(data.today.orders);
        $('kpiOrdersDelta').innerHTML = deltaHtml(data.today.orders, data.yesterday.orders);
        $('kpiRevenue').textContent = brl(data.today.revenue);
        $('kpiRevenueDelta').innerHTML = deltaHtml(data.today.revenue, data.yesterday.revenue);
        $('kpiTicket').textContent = brl(data.today.avgTicket);
        $('kpiTicketDelta').innerHTML = deltaHtml(data.today.avgTicket, data.yesterday.avgTicket);
        $('statUsers').textContent = n(data.customers);
        $('kpiNewCustomers').innerHTML = `<span class="${data.today.newCustomers ? 'text-emerald-700 font-semibold' : 'text-gray-400'}">+${n(data.today.newCustomers)}</span> <span class="text-gray-400">cadastro(s) hoje</span>`;
        $('weekRevenue').textContent = brl(data.weekRevenue);
        renderWeekChart(data.week);
        $('statQuotas').textContent = `${n(data.soldQuotas)} / ${n(data.totalQuotas)}`;
        $('statRaffles').textContent = `${data.activeRaffles} / ${data.totalRaffles}`;
        $('statTickets').textContent = n(data.openTickets);
        $('statRefunds').textContent = n(data.refunds);
        $('statPending').textContent = n(data.pendingOrders);
        $('statTotalRevenue').textContent = brl(data.totalRevenue);
        setBadge('navBadgeSupport', data.openTickets);
        setBadge('navBadgeRefunds', data.refunds);
    } catch (error) {
        console.error('Erro ao carregar estatísticas:', error);
    }
}

// ---------- Rifas ----------
async function loadAllRaffles() {
    const container = $('rafflesList');
    container.innerHTML = '<p class="text-gray-600"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando rifas...</p>';

    try {
        const { data } = await api('/api/raffles/admin/all');
        rafflesById.clear();
        data.forEach((r) => rafflesById.set(String(r.id), r));
        renderRaffles(data);
        fillLookupRaffles(data);
        renderOverviewRaffles(data);
    } catch (error) {
        container.innerHTML = `<p class="text-red-600"><i class="fas fa-exclamation-triangle mr-2"></i>Erro ao carregar rifas: ${escapeHtml(error.message)}</p>`;
    }
}

function renderRaffles(raffles) {
    const container = $('rafflesList');

    if (!raffles.length) {
        container.innerHTML = '<p class="text-gray-500 text-center py-8"><i class="fas fa-inbox text-4xl block mb-3"></i>Nenhuma rifa cadastrada ainda.</p>';
        return;
    }

    // Posição no site: a principal no topo, depois as outras na ordem (sorteadas ficam fora)
    const ordered = raffles.filter((r) => !r.featured && r.status !== 'completed');
    const cards = raffles.map((r) => {
        const id = escapeHtml(r.id);
        const pct = r.totalQuotas > 0 ? Math.round((r.soldQuotas / r.totalQuotas) * 100) : 0;
        const pos = ordered.findIndex((o) => o.id === r.id);
        return `
            <div class="bg-white border ${r.featured ? 'border-amber-400 ring-2 ring-amber-200' : 'border-gray-200'} rounded-xl p-6 shadow-sm">
                ${r.status !== 'completed' ? `
                <div class="flex items-center justify-between gap-2 mb-3 pb-3 border-b border-gray-100">
                    ${r.featured
                        ? '<span class="text-amber-700 text-xs font-bold"><i class="fas fa-star mr-1"></i>RIFA PRINCIPAL (destaque no topo do site)</span>'
                        : `<span class="text-gray-500 text-xs font-semibold">Posição no site: ${pos + 2}ª</span>`}
                    <div class="flex items-center gap-1">
                        ${!r.featured ? `
                        <button type="button" data-action="move-up" data-id="${id}" title="Subir na lista" ${pos === 0 ? 'disabled' : ''}
                            class="w-8 h-8 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:cursor-not-allowed"><i class="fas fa-arrow-up"></i></button>
                        <button type="button" data-action="move-down" data-id="${id}" title="Descer na lista" ${pos === ordered.length - 1 ? 'disabled' : ''}
                            class="w-8 h-8 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-30 disabled:cursor-not-allowed"><i class="fas fa-arrow-down"></i></button>` : ''}
                        <button type="button" data-action="featured" data-id="${id}"
                            class="${r.featured ? 'bg-amber-100 text-amber-800 hover:bg-amber-200' : 'bg-amber-500 text-white hover:bg-amber-600'} text-xs font-semibold px-3 h-8 rounded-lg whitespace-nowrap">
                            <i class="fas fa-star mr-1"></i>${r.featured ? 'Tirar destaque' : 'Tornar principal'}
                        </button>
                    </div>
                </div>` : ''}
                <div class="flex justify-between items-start gap-3 mb-4">
                    <div class="min-w-0">
                        <h3 class="text-gray-900 font-bold text-lg mb-1 break-words">${escapeHtml(r.title)}</h3>
                        <p class="text-xs text-blue-600 font-mono">${escapeHtml(r.formattedId)}</p>
                        <button type="button" data-action="copy" data-value="${id}" class="text-xs text-gray-500 hover:text-gray-900 font-mono" title="Copiar ID">
                            ${id} <i class="fas fa-copy ml-1"></i>
                        </button>
                        ${r.federalContest ? `<p class="text-xs text-gray-700 mt-1"><i class="fas fa-landmark mr-1 text-emerald-700"></i>Loteria Federal · concurso <strong>${escapeHtml(r.federalContest)}</strong>${r.drawDate ? ` · ${escapeHtml(new Date(r.drawDate).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }))}` : ''}</p>` : ''}
                        ${(r.topBuyerPrizes || []).length ? `<p class="text-xs text-gray-700 mt-1"><i class="fas fa-medal mr-1 text-amber-500"></i>Maiores compradores: <strong>${escapeHtml(prizesText(r.topBuyerPrizes))}</strong></p>` : ''}
                    </div>
                    <span class="${r.status === 'completed' ? 'bg-gray-700' : r.isActive ? 'bg-green-500' : r.salesClosedAt ? 'bg-amber-500' : 'bg-gray-400'} text-white text-xs px-3 py-1 rounded-full whitespace-nowrap">
                        ${r.status === 'completed' ? '<i class="fas fa-flag-checkered mr-1"></i>FINALIZADA' : r.isActive ? 'ATIVA' : r.salesClosedAt ? 'VENDAS ENCERRADAS' : 'INATIVA'}
                    </span>
                </div>
                <div class="grid grid-cols-2 gap-3 mb-4">
                    <div class="bg-gray-50 rounded-lg p-3">
                        <p class="text-xs text-gray-500 mb-1">Preço/cota</p>
                        <p class="text-gray-900 font-bold">${brl(r.pricePerQuota)}</p>
                    </div>
                    <div class="bg-gray-50 rounded-lg p-3">
                        <p class="text-xs text-gray-500 mb-1">Vendidas</p>
                        <p class="text-gray-900 font-bold">${r.soldQuotas.toLocaleString('pt-BR')} / ${r.totalQuotas.toLocaleString('pt-BR')} (${pct}%)</p>
                    </div>
                </div>
                <div class="w-full bg-gray-100 rounded-full h-2 ${r.reservedQuotas > 0 ? 'mb-2' : 'mb-4'}">
                    <div class="bg-green-500 h-2 rounded-full" style="width: ${pct}%"></div>
                </div>
                ${r.reservedQuotas > 0 ? `<p class="text-xs text-amber-700 mb-4"><i class="fas fa-clock mr-1"></i>${r.reservedQuotas} reservada(s) aguardando pagamento</p>` : ''}
                ${r.status === 'completed' ? `
                <div class="bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4 text-sm">
                    <p class="font-bold text-amber-800 mb-1"><i class="fas fa-trophy mr-1"></i>Vencedor — número <span class="font-mono">${escapeHtml(r.winningNumber)}</span></p>
                    ${r.winner ? `<p class="text-gray-900 font-semibold">${escapeHtml(r.winner.name)} <span class="text-xs text-blue-700">${escapeHtml(r.winner.formattedLeadId)}</span></p>
                    <p class="text-gray-600">${escapeHtml(r.winner.email)} · ${escapeHtml(formatPhone(r.winner.phone))}</p>` : '<p class="text-gray-600">Cliente removido</p>'}
                    <p class="text-xs text-gray-500 mt-1">Sorteada em ${escapeHtml(new Date(r.drawnAt).toLocaleString('pt-BR'))}</p>
                </div>` : ''}
                <div class="grid grid-cols-2 gap-2">
                    ${r.status !== 'completed' ? `
                    <button type="button" data-action="edit" data-id="${id}"
                        class="col-span-2 bg-white border border-gray-300 hover:bg-gray-50 text-gray-800 px-3 py-2 rounded-lg text-sm font-medium">
                        <i class="fas fa-pen mr-1"></i>Editar rifa
                    </button>
                    <button type="button" data-action="toggle" data-id="${id}"
                        class="${r.isActive ? 'bg-orange-600 hover:bg-orange-700' : 'bg-green-600 hover:bg-green-700'} text-white px-3 py-2 rounded-lg text-sm font-medium">
                        <i class="fas fa-power-off mr-1"></i>${r.isActive ? 'Desativar' : 'Ativar'}
                    </button>` : ''}
                    <button type="button" data-action="delete" data-id="${id}"
                        class="${r.status === 'completed' ? 'col-span-2 ' : ''}bg-red-600 hover:bg-red-700 text-white px-3 py-2 rounded-lg text-sm font-medium">
                        <i class="fas fa-trash mr-1"></i>Excluir
                    </button>
                    <button type="button" data-action="buyers" data-id="${id}"
                        class="col-span-2 bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-2 rounded-lg text-sm font-medium">
                        <i class="fas fa-list-ol mr-1"></i>Ver números dos clientes
                    </button>
                    ${r.status !== 'completed' ? `
                    <button type="button" data-action="draw" data-id="${id}"
                        class="col-span-2 bg-amber-500 hover:bg-amber-600 text-white px-3 py-2 rounded-lg text-sm font-semibold">
                        <i class="fas fa-trophy mr-1"></i>Sortear vencedor
                    </button>` : ''}
                </div>
            </div>`;
    }).join('');

    container.innerHTML = `
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">${cards}</div>
        <p class="mt-6 text-center text-gray-500 text-sm">${raffles.length} rifa(s)</p>`;
}

$('rafflesList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id, value } = btn.dataset;
    if (action === 'copy') copyText(value);
    if (action === 'edit') openRaffleForm(id);
    if (action === 'toggle') toggleRaffle(id, btn);
    if (action === 'delete') deleteRaffle(id, btn);
    if (action === 'buyers') loadBuyers(id);
    if (action === 'draw') openDraw(id);
    if (action === 'featured') setFeatured(id, btn);
    if (action === 'move-up' || action === 'move-down') moveRaffle(id, action === 'move-up' ? 'up' : 'down', btn);
});

async function setFeatured(id, btn) {
    const raffle = rafflesById.get(id);
    if (!raffle) return;
    if (!raffle.featured && !confirm(`Tornar "${raffle.title}" a rifa principal?\n\nEla aparece em destaque no topo do site. A principal atual (se houver) volta para a lista.`)) return;
    btn.disabled = true;
    try {
        const data = await api(`/api/raffles/${encodeURIComponent(id)}/featured`, { method: 'PATCH' });
        notify(data.message, 'success');
        loadAllRaffles();
    } catch (error) {
        notify(`Erro: ${error.message}`, 'error');
        btn.disabled = false;
    }
}

async function moveRaffle(id, direction, btn) {
    btn.disabled = true;
    try {
        await api(`/api/raffles/${encodeURIComponent(id)}/move`, { method: 'PATCH', body: { direction } });
        loadAllRaffles();
    } catch (error) {
        notify(`Erro: ${error.message}`, 'error');
        btn.disabled = false;
    }
}

// ---------- Buscar número ----------
// Aceita qualquer colagem: "42", "0042", "Nº 42", "000.042 " → só os dígitos contam
const onlyDigits = (value) => String(value || '').replace(/\D/g, '');
// Texto parece um número (dígitos, espaços, pontos, "Nº")? Então a busca é por número.
const looksLikeNumber = (value) => Boolean(onlyDigits(value)) && !/[a-zà-ú@]/i.test(String(value).replace(/n\s*[ºo°.]/gi, ''));

function fillLookupRaffles(raffles) {
    const select = $('lookupRaffle');
    const previous = select.value;
    const label = (r) => `${r.title} (${r.formattedId}) — ${r.status === 'completed' ? 'sorteada' : r.isActive ? 'ativa' : 'inativa'} · 1 a ${r.totalQuotas}`;
    select.innerHTML = '<option value="">Todas as rifas</option>'
        + raffles.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(label(r))}</option>`).join('');
    select.required = false;
    if (previous && rafflesById.has(previous)) select.value = previous;
}

const fmtDate = (d) => (d ? new Date(d).toLocaleString('pt-BR') : '—');

// Uma troca do histórico em uma linha (busca de número)
const swapText = (s) => (s.kind === 'reserved'
    ? `${s.userA ? s.userA.name : 'Cliente'} trocou o número reservado ${s.numberA} → ${s.numberB}`
    : `${s.userA ? s.userA.name : 'Cliente'} entregou ${s.numberA} ↔ ${s.userB ? s.userB.name : 'Cliente'} entregou ${s.numberB}`);

function lookupCard(item) {
    const styles = {
        sold: ['PAGO', 'bg-emerald-600 text-white'],
        reserved: ['RESERVADO — aguardando pagamento', 'bg-amber-100 text-amber-800 border border-amber-300'],
        available: ['DISPONÍVEL — ninguém está com ele', 'bg-gray-100 text-gray-700 border border-gray-300'],
        missing: ['NÃO EXISTE NESTA RIFA', 'bg-gray-100 text-gray-500'],
    };
    const finished = item.raffle.status === 'completed';
    if (finished) styles.sold = ['PAGO — RIFA FINALIZADA (não sorteado)', 'bg-gray-300 text-gray-700'];
    const [label, cls] = styles[item.status] || [item.status, 'bg-gray-100 text-gray-700'];
    const o = item.owner;
    const order = item.order;
    const orderStatus = { pending: 'aguardando pagamento', paid: 'pago', expired: 'expirado', cancelled: 'cancelado', refunded: 'estornado' };
    const win = item.isWinner;
    // Ganhador: cartão dourado, nome em destaque
    const box = win
        ? 'bg-gradient-to-br from-amber-50 to-yellow-100 border-2 border-amber-400 shadow-lg'
        : 'bg-white border border-gray-200';

    return `
        <div class="${box} rounded-xl p-5">
            ${win ? `<p class="text-amber-700 font-extrabold text-lg mb-3"><i class="fas fa-trophy mr-2"></i>NÚMERO SORTEADO — ${o ? `GANHADOR(A): ${escapeHtml(o.name)}` : 'GANHADOR'}</p>` : ''}
            <div class="flex flex-wrap items-center gap-3 mb-4">
                <span class="font-mono text-3xl font-extrabold ${win ? 'bg-amber-400 text-gray-900 px-3 py-1 rounded-lg' : finished ? 'bg-gray-300 text-gray-600 px-3 py-1 rounded-lg' : 'text-gray-900'}">${escapeHtml(item.number)}</span>
                ${finished ? finalBadge : ''}
                <span class="text-xs font-bold px-3 py-1 rounded-full ${cls}">${escapeHtml(label)}</span>
                <span class="text-sm text-gray-600 font-medium">${escapeHtml(item.raffle.title)} (${escapeHtml(item.raffle.formattedId)})</span>
                ${!win && item.raffle.winningNumber ? `<span class="text-xs text-gray-500">· rifa já sorteada (vencedor: <span class="font-mono font-bold text-amber-700">${escapeHtml(item.raffle.winningNumber)}</span>)</span>` : ''}
            </div>
            ${o ? `
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm mb-4">
                <div><span class="text-gray-500">Cliente:</span><p class="${win ? 'text-amber-800 text-lg font-extrabold' : 'text-gray-900 font-semibold'}">${escapeHtml(o.name)}
                    <span class="text-xs bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full">${escapeHtml(o.formattedLeadId)}</span></p></div>
                <div><span class="text-gray-500">E-mail:</span><p class="text-gray-900 break-all">${escapeHtml(o.email)}</p></div>
                <div><span class="text-gray-500">Telefone:</span><p class="text-gray-900">${escapeHtml(formatPhone(o.phone))}</p></div>
                <div><span class="text-gray-500">ID do cliente (troca):</span>
                    <button type="button" data-action="copy" data-value="${escapeHtml(o.id)}" class="block text-gray-700 font-mono text-xs hover:text-blue-600 break-all text-left">${escapeHtml(o.id)} <i class="fas fa-copy ml-1"></i></button></div>
            </div>` : (item.status === 'available' ? '<p class="text-sm text-gray-500 mb-2">Nenhum cliente está com este número.</p>' : '')}
            ${order ? `
            <p class="text-sm text-gray-600 mb-2"><i class="fas fa-receipt mr-1 text-gray-400"></i>
                Pedido ${escapeHtml(orderStatus[order.status] || order.status)} · ${Number(order.quantity)} cota(s) · ${brl(order.amount)}
                · feito em ${escapeHtml(fmtDate(order.createdAt))}
                ${order.paidAt ? ` · pago em ${escapeHtml(fmtDate(order.paidAt))}` : ''}
                ${item.status === 'reserved' ? ` · reserva vence ${escapeHtml(fmtDate(order.expiresAt))}` : ''}
                ${order.transactionId ? `<br><span class="text-xs text-gray-400">Transação: ${escapeHtml(order.transactionId)}</span>` : ''}
            </p>` : ''}
            ${item.swaps.length ? `
            <div class="mt-3 border-t border-gray-100 pt-3">
                <p class="text-xs font-semibold text-gray-500 mb-1"><i class="fas fa-history mr-1"></i>Trocas envolvendo este número</p>
                ${item.swaps.map((s) => `<p class="text-xs text-gray-600">${escapeHtml(fmtDate(s.createdAt))} · ${escapeHtml(swapText(s))}${s.reason ? ` · motivo: ${escapeHtml(s.reason)}` : ''}</p>`).join('')}
            </div>` : ''}
        </div>`;
}

function renderLookup(data) {
    const withOwner = data.results.filter((r) => r.owner).length;
    $('lookupResult').innerHTML = `
        <p class="text-sm text-gray-500 mb-3">Número <strong class="font-mono">${escapeHtml(data.number)}</strong> em ${data.results.length} rifa(s) · ${withOwner} com dono</p>
        <div class="space-y-3">${data.results.map(lookupCard).join('')}</div>`;
}

async function runLookup() {
    const raffleId = $('lookupRaffle').value;
    const number = onlyDigits($('lookupNumber').value);
    if (!number) return showStatus('lookupResult', 'Cole ou digite um número (ex.: 42)', 'error');
    $('lookupNumber').value = number; // mostra o que foi entendido da colagem
    const btn = $('lookupBtn');
    btn.disabled = true;
    $('lookupResult').innerHTML = '<p class="text-gray-600"><i class="fas fa-spinner fa-spin mr-2"></i>Buscando...</p>';
    try {
        const params = new URLSearchParams({ number });
        if (raffleId) params.set('raffleId', raffleId);
        const { data } = await api(`/api/admin/number?${params}`);
        renderLookup(data);
    } catch (error) {
        showStatus('lookupResult', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

$('numberLookupForm').addEventListener('submit', (e) => { e.preventDefault(); runLookup(); });
// Colou o número? Já busca, sem precisar clicar
$('lookupNumber').addEventListener('paste', () => setTimeout(() => { if (onlyDigits($('lookupNumber').value)) runLookup(); }, 0));

$('lookupResult').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="copy"]');
    if (btn) copyText(btn.dataset.value);
});

// ---------- Sorteio ----------
let drawRaffleId = null;
let drawChecked = null; // número verificado e liberado para confirmar

function openDraw(id) {
    const raffle = rafflesById.get(id);
    if (!raffle) return;
    drawRaffleId = id;
    drawChecked = null;
    $('drawTitle').textContent = `${raffle.title} (${raffle.formattedId}) — números de ${'1'.padStart(String(raffle.totalQuotas).length, '0')} a ${raffle.totalQuotas}`;
    $('drawNumber').value = '';
    // Referência já preenchida com o concurso cadastrado na rifa (dá para editar)
    $('drawReference').value = raffle.federalContest
        ? `Loteria Federal, concurso ${raffle.federalContest}${raffle.drawDate ? ` (${new Date(raffle.drawDate).toLocaleDateString('pt-BR')})` : ''}`
        : '';
    $('drawResult').innerHTML = '';
    $('drawConfirmBtn').classList.add('hidden');
    $('drawReferenceBox').classList.add('hidden');
    $('drawSection').classList.remove('hidden');
    $('drawSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('drawNumber').focus();
}

$('drawNumber').addEventListener('input', () => {
    drawChecked = null;
    $('drawConfirmBtn').classList.add('hidden');
    $('drawReferenceBox').classList.add('hidden');
});

$('drawCheckBtn').addEventListener('click', async () => {
    const number = onlyDigits($('drawNumber').value);
    if (!number) return showStatus('drawResult', 'Digite o número sorteado', 'error');
    drawChecked = null;
    $('drawConfirmBtn').classList.add('hidden');
    $('drawReferenceBox').classList.add('hidden');
    $('drawResult').innerHTML = '<p class="text-gray-600"><i class="fas fa-spinner fa-spin mr-2"></i>Verificando...</p>';
    try {
        const { data } = await api(`/api/admin/raffle/${encodeURIComponent(drawRaffleId)}/draw?number=${encodeURIComponent(number)}`);
        const owner = data.owner;
        $('drawResult').innerHTML = `
            <div class="${data.canConfirm ? 'bg-emerald-50 border-emerald-200' : 'bg-red-50 border-red-200'} border rounded-xl p-4">
                <p class="text-sm text-gray-600 mb-1">Número <span class="font-mono font-bold text-gray-900">${escapeHtml(data.number)}</span></p>
                ${owner ? `<p class="text-lg font-bold text-gray-900">${escapeHtml(owner.name)} <span class="text-xs text-blue-700">${escapeHtml(owner.formattedLeadId)}</span></p>
                    <p class="text-sm text-gray-600">${escapeHtml(owner.email)} · ${escapeHtml(formatPhone(owner.phone))}</p>` : ''}
                ${data.canConfirm
                    ? '<p class="text-sm text-emerald-800 mt-2"><i class="fas fa-check-circle mr-1"></i>Número pago. Confira os dados e confirme o vencedor.</p>'
                    : `<p class="text-sm text-red-700 mt-2"><i class="fas fa-times-circle mr-1"></i>${escapeHtml(data.reason || 'Este número não pode ser o vencedor.')}</p>`}
            </div>`;
        if (data.canConfirm) {
            drawChecked = { number: data.number, name: owner.name };
            $('drawReferenceBox').classList.remove('hidden');
            $('drawConfirmBtn').classList.remove('hidden');
            $('drawReference').focus();
        }
    } catch (error) {
        showStatus('drawResult', error.message, 'error');
    }
});

$('drawConfirmBtn').addEventListener('click', async () => {
    if (!drawChecked) return;
    const reference = $('drawReference').value.trim();
    if (reference.length < 5) return showStatus('drawResult', 'Informe a origem do resultado (ex.: Loteria Federal, concurso e data)', 'error');
    const raffle = rafflesById.get(drawRaffleId);
    if (!confirm(`Confirmar ${drawChecked.name} como vencedor(a) com o número ${drawChecked.number}?\nOrigem: ${reference}\n\nA rifa "${raffle ? raffle.title : ''}" será ENCERRADA. Esta ação não pode ser desfeita.`)) return;
    const btn = $('drawConfirmBtn');
    btn.disabled = true;
    try {
        const data = await api(`/api/admin/raffle/${encodeURIComponent(drawRaffleId)}/draw`, { method: 'POST', body: { winningNumber: drawChecked.number, drawReference: reference } });
        $('drawResult').innerHTML = '';
        $('drawConfirmBtn').classList.add('hidden');
        $('drawReferenceBox').classList.add('hidden');
        showStatus('drawResult', data.message, 'success');
        notify('Vencedor definido e rifa encerrada', 'success');
        drawChecked = null;
        loadAllRaffles();
        loadDashboardStats();
    } catch (error) {
        showStatus('drawResult', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

$('closeDrawBtn').addEventListener('click', () => {
    $('drawSection').classList.add('hidden');
    drawRaffleId = null;
    drawChecked = null;
});

// ---------- Números dos clientes ----------
let buyersData = null;

async function loadBuyers(id) {
    const section = $('buyersSection');
    section.classList.remove('hidden');
    $('buyersSearch').value = '';
    $('buyersTop').classList.add('hidden');
    $('buyersList').innerHTML = '<p class="text-gray-600"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando números...</p>';
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });

    try {
        const { data } = await api(`/api/admin/raffle/${encodeURIComponent(id)}/buyers`);
        buyersData = data;
        $('buyersTitle').textContent = `${data.raffle.title} (${data.raffle.formattedId})`;
        $('buyersSummary').innerHTML = (data.raffle.raffleStatus === 'finalizada'
            ? `${finalBadge}<span class="text-gray-600 text-sm">Sorteada${data.raffle.drawnAt ? ` em ${escapeHtml(new Date(data.raffle.drawnAt).toLocaleString('pt-BR'))}` : ''} · número vencedor <strong class="font-mono text-amber-700">${escapeHtml(data.raffle.winningNumber || '')}</strong></span>`
            : '') + `
            <span class="bg-emerald-50 text-emerald-800 border border-emerald-200 px-3 py-1 rounded-full">${data.totals.sold.toLocaleString('pt-BR')} pagos</span>
            <span class="bg-amber-50 text-amber-800 border border-amber-200 px-3 py-1 rounded-full">${data.totals.reserved.toLocaleString('pt-BR')} aguardando pagamento</span>
            <span class="bg-gray-50 text-gray-700 border border-gray-200 px-3 py-1 rounded-full">${data.totals.buyers} cliente(s)</span>`;
        renderTopBuyers(data);
        renderBuyers();
    } catch (error) {
        $('buyersList').innerHTML = `<p class="text-red-600">Erro ao carregar números: ${escapeHtml(error.message)}</p>`;
    }
}

// Ranking dos maiores compradores (só em rifas com prêmio): aqui com nome e contato
// completos, para pagar os prêmios. No site o nome aparece abreviado.
function renderTopBuyers(data) {
    const top = data.topBuyers || [];
    $('buyersTop').classList.toggle('hidden', !top.length);
    if (!top.length) return;
    const open = data.raffle.raffleStatus === 'ativa';
    $('buyersTop').innerHTML = `
        <div class="bg-amber-50 border border-amber-200 rounded-lg p-4">
            <h3 class="text-gray-900 font-bold mb-1"><i class="fas fa-medal text-amber-500 mr-2"></i>Maiores compradores</h3>
            <p class="text-xs text-gray-600 mb-3">${open ? 'Parcial: as posições ainda podem mudar até as vendas encerrarem.' : 'Vendas encerradas: confira antes de pagar os prêmios.'} Só contam cotas pagas.</p>
            <div class="space-y-2">${top.map((t) => `
                <div class="bg-white border border-gray-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
                    <div class="min-w-0">
                        <p class="text-gray-900 font-semibold break-words">${t.position}º ${t.name ? escapeHtml(t.name) : '<span class="text-gray-500">Ninguém ainda</span>'}
                            ${t.formattedLeadId ? `<span class="text-xs text-blue-700">${escapeHtml(t.formattedLeadId)}</span>` : ''}</p>
                        ${t.name ? `<p class="text-sm text-gray-600 break-words">${t.quotas.toLocaleString('pt-BR')} cota(s) paga(s)${t.email ? ` · ${escapeHtml(t.email)} · ${escapeHtml(formatPhone(t.phone))}` : ''}</p>` : ''}
                    </div>
                    <p class="text-gray-900 font-bold whitespace-nowrap">${escapeHtml(brl(t.prize))}</p>
                </div>`).join('')}
            </div>
        </div>`;
}

function renderBuyers() {
    if (!buyersData) return;
    wasAutofilled($('buyersSearch'));
    const term = $('buyersSearch').value.trim().toLowerCase();
    const digits = looksLikeNumber(term) ? Number(onlyDigits(term)) : null;
    const winning = buyersData.raffle.winningNumber;
    const isWinning = (n) => Boolean(winning) && n === winning;
    // Busca por número (aceita "42" para "0042") ou por nome/e-mail/telefone
    const matchesNumber = (n) => digits !== null && Number(n) === digits;

    const buyers = buyersData.buyers.filter((b) => {
        if (!term) return true;
        if (digits !== null) return b.numbers.some(matchesNumber) || b.pendingNumbers.some(matchesNumber) || (onlyDigits(term).length >= 7 && (b.phone || '').includes(onlyDigits(term)));
        return [b.name, b.email, b.formattedLeadId].some((f) => (f || '').toLowerCase().includes(term));
    });

    if (!buyersData.buyers.length) {
        $('buyersList').innerHTML = '<p class="text-gray-500 text-center py-6">Nenhum número vendido ou reservado nesta rifa ainda.</p>';
        return;
    }
    if (!buyers.length) {
        $('buyersList').innerHTML = `<p class="text-gray-500 text-center py-6">Nenhum cliente encontrado para "${escapeHtml(term)}".</p>`;
        return;
    }

    const chip = (n, pending) => {
        const hit = matchesNumber(n) ? ' ring-2 ring-offset-1 ring-blue-500' : '';
        if (isWinning(n)) {
            return `<span class="inline-block font-mono text-xs font-extrabold px-2 py-1 rounded bg-amber-400 text-gray-900 ring-2 ring-amber-500${hit}" title="Número sorteado"><i class="fas fa-trophy mr-1"></i>${escapeHtml(n)}</span>`;
        }
        return pending
            ? `<span class="inline-block font-mono text-xs font-bold px-2 py-1 rounded border border-amber-300 bg-amber-50 text-amber-800${hit}">${escapeHtml(n)}</span>`
            : `<span class="inline-block font-mono text-xs font-bold px-2 py-1 rounded ${buyersData.raffle.raffleStatus === 'finalizada' ? FINAL_CHIP : 'bg-emerald-600 text-white'}${hit}">${escapeHtml(n)}</span>`;
    };

    const isWinner = (b) => b.numbers.some(isWinning);
    buyers.sort((x, y) => Number(isWinner(y)) - Number(isWinner(x)));
    $('buyersList').innerHTML = buyers.map((b) => `
        <div class="${isWinner(b) ? 'bg-gradient-to-br from-amber-50 to-yellow-100 border-2 border-amber-400 shadow-lg' : 'bg-white border border-gray-200'} rounded-lg p-4">
            ${isWinner(b) ? `<p class="text-amber-700 font-extrabold mb-2"><i class="fas fa-trophy mr-2"></i>GANHADOR(A) — número ${escapeHtml(winning)}</p>` : ''}
            <div class="flex flex-wrap items-center gap-2 mb-1">
                <h3 class="${isWinner(b) ? 'text-amber-800 font-extrabold text-lg' : 'text-gray-900 font-semibold'}">${escapeHtml(b.name)}</h3>
                ${b.formattedLeadId ? `<span class="text-xs bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full">${escapeHtml(b.formattedLeadId)}</span>` : ''}
                <span class="text-xs text-gray-500">${b.numbers.length} pago(s)${b.pendingNumbers.length ? ` · ${b.pendingNumbers.length} aguardando` : ''}</span>
            </div>
            <p class="text-sm text-gray-600 mb-3">${escapeHtml(b.email)} · ${escapeHtml(formatPhone(b.phone))}</p>
            ${b.numbers.length ? `<div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto mb-2">${b.numbers.map((n) => chip(n, false)).join('')}</div>` : ''}
            ${b.pendingNumbers.length ? `<p class="text-xs text-amber-700 mb-1"><i class="fas fa-clock mr-1"></i>Reservados, aguardando pagamento:</p>
                <div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">${b.pendingNumbers.map((n) => chip(n, true)).join('')}</div>` : ''}
        </div>`).join('');
}

$('buyersSearch').addEventListener('input', renderBuyers);
$('closeBuyersBtn').addEventListener('click', () => {
    $('buyersSection').classList.add('hidden');
    buyersData = null;
});

$('reloadRafflesBtn').addEventListener('click', () => { loadAllRaffles(); loadDashboardStats(); });

async function toggleRaffle(id, btn) {
    const raffle = rafflesById.get(id);
    if (!raffle) return;
    const action = raffle.isActive ? 'desativar' : 'ativar';
    const effect = raffle.isActive ? 'A rifa deixará de aparecer no site.' : 'A rifa passará a aparecer no site.';
    if (!confirm(`Deseja ${action} a rifa "${raffle.title}"?\n\n${effect}`)) return;

    btn.disabled = true;
    try {
        const data = await api(`/api/raffles/${encodeURIComponent(id)}/toggle`, { method: 'PATCH' });
        notify(data.message, 'success');
        loadAllRaffles();
        loadDashboardStats();
    } catch (error) {
        notify(`Erro: ${error.message}`, 'error');
        btn.disabled = false;
    }
}

async function deleteRaffle(id, btn) {
    const raffle = rafflesById.get(id);
    if (!raffle) return;
    if (raffle.soldQuotas > 0) {
        notify(`Esta rifa tem ${raffle.soldQuotas} cota(s) paga(s) e não pode ser excluída. Desative-a para tirá-la do site.`, 'error');
        return;
    }
    const sold = '';
    if (!confirm(`EXCLUIR a rifa "${raffle.title}"?${sold}\n\nEsta ação é irreversível.`)) return;

    btn.disabled = true;
    try {
        const data = await api(`/api/raffles/${encodeURIComponent(id)}`, { method: 'DELETE' });
        notify(data.message, 'success');
        loadAllRaffles();
        loadDashboardStats();
    } catch (error) {
        notify(`Erro: ${error.message}`, 'error');
        btn.disabled = false;
    }
}

// ---------- Formulário de rifa: criar ou editar ----------
let editingRaffleId = null; // null = criando uma rifa nova

// Data salva (ISO) → valor do campo datetime-local, no horário deste computador
const toLocalInput = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

// Prêmios do ranking dos maiores compradores (campos 1º, 2º e 3º lugar).
// Devolve { prizes } (vazios no fim saem) ou { error } se houver posição pulada.
const TOP_PRIZE_FIELDS = ['topPrize1', 'topPrize2', 'topPrize3'];
function readTopPrizes() {
    const values = TOP_PRIZE_FIELDS.map((id) => {
        const raw = $(id).value.trim();
        return raw === '' ? 0 : Math.round(parseFloat(raw) * 100) / 100;
    });
    if (values.some((v) => !Number.isFinite(v) || v < 0)) return { error: 'Prêmio do ranking inválido: use só valores positivos em R$.' };
    while (values.length && values[values.length - 1] === 0) values.pop();
    if (values.includes(0)) return { error: 'Preencha os prêmios do ranking em ordem: o 2º lugar precisa do 1º, e o 3º precisa do 2º.' };
    return { prizes: values };
}
const prizesText = (prizes) => prizes.map((v, i) => `${i + 1}º ${brl(v)}`).join(' · ');

function setRaffleFormMode(raffle) {
    editingRaffleId = raffle ? String(raffle.id) : null;
    const sales = raffle ? (raffle.soldQuotas || 0) + (raffle.reservedQuotas || 0) : 0;
    $('raffleFormHeading').innerHTML = raffle
        ? `<i class="fas fa-pen text-emerald-600 mr-2"></i>Editar rifa <span class="text-sm font-mono text-blue-600">${escapeHtml(raffle.formattedId)}</span>`
        : '<i class="fas fa-plus-circle text-emerald-600 mr-2"></i>Criar nova rifa';
    $('createRaffleBtnLabel').innerHTML = raffle
        ? '<i class="fas fa-save mr-2"></i>Salvar alterações'
        : '<i class="fas fa-plus-circle mr-2"></i>Criar Rifa';
    $('totalQuotas').disabled = Boolean(raffle);
    $('totalHint').classList.toggle('hidden', !raffle);
    $('imageHint').classList.toggle('hidden', !raffle);
    // Quem já comprou pagou o preço atual: o preço trava (o servidor também confere)
    $('pricePerQuota').disabled = sales > 0;
    $('priceHint').textContent = sales > 0 ? `Já tem ${sales} cota(s) vendida(s)/reservada(s): o preço não muda mais.` : '';
    $('priceHint').classList.toggle('hidden', !(sales > 0));
    $('raffleStatus').innerHTML = '';
    $('createRaffleForm').reset();
    if (!raffle) return;
    $('raffleTitle').value = raffle.title || '';
    $('raffleDescription').value = raffle.description || '';
    $('federalContest').value = raffle.federalContest || '';
    $('drawDate').value = raffle.drawDate ? toLocalInput(raffle.drawDate) : '';
    $('pricePerQuota').value = Number(raffle.pricePerQuota).toFixed(2);
    $('totalQuotas').value = raffle.totalQuotas;
    $('quickSelectPackages').value = (raffle.quickSelectPackages || []).join(', ');
    TOP_PRIZE_FIELDS.forEach((id, i) => {
        const prize = (raffle.topBuyerPrizes || [])[i];
        $(id).value = prize ? Number(prize).toFixed(2) : '';
    });
}

function openRaffleForm(id) {
    const raffle = id ? rafflesById.get(id) : null;
    if (id && !raffle) return;
    setRaffleFormMode(raffle);
    $('createRaffleSection').classList.remove('hidden');
    $('createRaffleSection').scrollIntoView({ block: 'start' });
    $('raffleTitle').focus();
}

// Edição: manda só o que mudou (o servidor confere as regras de cada campo)
async function saveRaffleEdits() {
    const raffle = rafflesById.get(editingRaffleId);
    if (!raffle) return showStatus('raffleStatus', 'Rifa não encontrada: atualize a lista', 'error');

    const title = $('raffleTitle').value.trim();
    const description = $('raffleDescription').value.trim();
    const contest = onlyDigits($('federalContest').value).replace(/^0+(?=\d)/, '');
    const drawLocal = $('drawDate').value;
    const drawAt = drawLocal ? new Date(drawLocal) : null;
    const price = parseFloat($('pricePerQuota').value);
    const packages = $('quickSelectPackages').value.split(',').map((p) => parseInt(p.trim(), 10)).filter((p) => Number.isInteger(p) && p > 0);
    const image = $('raffleImage').files[0];

    if (!title) return showStatus('raffleStatus', 'Título é obrigatório', 'error');
    if (!contest || contest.length > 6) return showStatus('raffleStatus', 'Informe o número do concurso da Loteria Federal (ex.: 6122)', 'error');
    if (!drawAt || Number.isNaN(drawAt.getTime())) return showStatus('raffleStatus', 'Informe a data e a hora do sorteio', 'error');
    if (!(price >= 0.01)) return showStatus('raffleStatus', 'Preço deve ser no mínimo R$ 0,01', 'error');
    const top = readTopPrizes();
    if (top.error) return showStatus('raffleStatus', top.error, 'error');
    const oldPrizes = raffle.topBuyerPrizes || [];
    const prizesChanged = top.prizes.join(',') !== oldPrizes.join(',');

    const form = new FormData();
    if (title !== raffle.title) form.append('title', title);
    if (prizesChanged) form.append('topBuyerPrizes', JSON.stringify(top.prizes));
    if (description !== (raffle.description || '')) form.append('description', description);
    if (!$('pricePerQuota').disabled && Math.round(price * 100) !== Math.round(raffle.pricePerQuota * 100)) form.append('pricePerQuota', String(price));
    if (packages.join(',') !== (raffle.quickSelectPackages || []).join(',')) form.append('quickSelectPackages', JSON.stringify(packages));
    const contestChanged = contest !== (raffle.federalContest || '');
    const dateChanged = drawLocal !== (raffle.drawDate ? toLocalInput(raffle.drawDate) : '');
    if (dateChanged && drawAt.getTime() <= Date.now()) return showStatus('raffleStatus', 'A data do sorteio precisa ser no futuro', 'error');
    if (contestChanged) form.append('federalContest', contest);
    if (dateChanged) form.append('drawDate', drawAt.toISOString());
    if (image) form.append('image', await lightImage(image, PHOTO_SIDE));

    if (![...form.keys()].length) return showStatus('raffleStatus', 'Nada foi alterado.', 'info');
    if ((contestChanged || dateChanged) && raffle.soldQuotas > 0
        && !confirm(`Esta rifa já tem ${raffle.soldQuotas} cota(s) vendida(s).\n\nQuem comprou viu o concurso/data anteriores. Mudar mesmo assim? (Fica registrado nos alarmes de segurança.)`)) return;
    if (prizesChanged && raffle.soldQuotas > 0
        && !confirm(`Esta rifa já tem ${raffle.soldQuotas} cota(s) vendida(s).\n\nPrêmios do ranking: ${oldPrizes.length ? prizesText(oldPrizes) : 'nenhum'}\n→ ${top.prizes.length ? prizesText(top.prizes) : 'nenhum'}\n\nQuem comprou pode estar disputando o prêmio anunciado. Mudar mesmo assim? (Fica registrado nos alarmes de segurança.)`)) return;

    const btn = $('createRaffleBtn');
    btn.disabled = true;
    showStatus('raffleStatus', 'Salvando alterações...', 'info');
    try {
        const data = await api(`/api/admin/raffle/${encodeURIComponent(editingRaffleId)}`, { method: 'PATCH', body: form, isForm: true });
        notify(data.message, 'success');
        setRaffleFormMode(null);
        $('createRaffleSection').classList.add('hidden');
        loadAllRaffles();
    } catch (error) {
        showStatus('raffleStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
}

$('createRaffleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (editingRaffleId) return saveRaffleEdits();

    const title = $('raffleTitle').value.trim();
    const price = parseFloat($('pricePerQuota').value);
    const total = parseInt($('totalQuotas').value, 10);
    const packages = $('quickSelectPackages').value
        .split(',')
        .map((p) => parseInt(p.trim(), 10))
        .filter((p) => Number.isInteger(p) && p > 0);
    const image = $('raffleImage').files[0];

    const contest = onlyDigits($('federalContest').value);
    // datetime-local vem no horário do computador (Brasília): vira data completa (ISO)
    const drawLocal = $('drawDate').value;
    const drawAt = drawLocal ? new Date(drawLocal) : null;

    if (!title) return showStatus('raffleStatus', 'Título é obrigatório', 'error');
    if (!contest || contest.length > 6) return showStatus('raffleStatus', 'Informe o número do concurso da Loteria Federal (ex.: 6122)', 'error');
    if (!drawAt || Number.isNaN(drawAt.getTime())) return showStatus('raffleStatus', 'Informe a data e a hora do sorteio', 'error');
    if (drawAt.getTime() <= Date.now()) return showStatus('raffleStatus', 'A data do sorteio precisa ser no futuro', 'error');
    if (!(price >= 0.01)) return showStatus('raffleStatus', 'Preço deve ser no mínimo R$ 0,01', 'error');
    if (!Number.isInteger(total) || total < 1 || total > 100000) {
        return showStatus('raffleStatus', 'Total de cotas deve ser entre 1 e 100.000', 'error');
    }
    const top = readTopPrizes();
    if (top.error) return showStatus('raffleStatus', top.error, 'error');

    const form = new FormData();
    form.append('title', title);
    form.append('description', $('raffleDescription').value.trim());
    form.append('pricePerQuota', String(price));
    form.append('totalQuotas', String(total));
    form.append('quickSelectPackages', JSON.stringify(packages));
    form.append('federalContest', contest);
    form.append('drawDate', drawAt.toISOString());
    if (top.prizes.length) form.append('topBuyerPrizes', JSON.stringify(top.prizes));
    const btn = $('createRaffleBtn');
    btn.disabled = true;
    if (image) form.append('image', await lightImage(image, PHOTO_SIDE));
    showStatus('raffleStatus', `Criando rifa e gerando ${total.toLocaleString('pt-BR')} cotas... isso pode levar alguns segundos.`, 'info');

    try {
        const data = await api('/api/admin/create-raffle', { method: 'POST', body: form, isForm: true });
        showStatus('raffleStatus', data.message, 'success');
        $('createRaffleForm').reset();
        loadAllRaffles();
        loadDashboardStats();
    } catch (error) {
        showStatus('raffleStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

// ---------- Troca de cota ----------
$('swapQuotaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {
        raffleId: $('swapRaffleId').value.trim(),
        userAId: $('userAId').value.trim(),
        numberA: $('numberA').value.trim(),
        userBId: $('userBId').value.trim(),
        numberB: $('numberB').value.trim(),
        reason: $('swapReason').value.trim(),
    };
    if (!confirm(`Confirmar a troca?\n\nNúmero ${body.numberA} (cliente A) ↔ número ${body.numberB} (cliente B)`)) return;

    showStatus('swapStatus', 'Processando...', 'info');
    try {
        const data = await api('/api/admin/swap-quota', { method: 'POST', body });
        showStatus('swapStatus', data.message, 'success');
        $('swapQuotaForm').reset();
        loadSwaps();
    } catch (error) {
        showStatus('swapStatus', error.message, 'error');
    }
});

async function loadSwaps() {
    const list = $('swapsList');
    try {
        const { data } = await api('/api/admin/swaps');
        if (!data.length) {
            list.innerHTML = '<p class="text-gray-500 text-sm">Nenhuma troca realizada ainda.</p>';
            return;
        }
        list.innerHTML = data.map((s) => `
            <div class="bg-gray-50 border border-gray-100 rounded-lg p-3 text-sm text-gray-700">
                <span class="text-gray-500">${escapeHtml(new Date(s.createdAt).toLocaleString('pt-BR'))}</span> ·
                <span class="font-medium">${escapeHtml(s.raffle)}</span><br>
                ${s.kind === 'reserved'
                    ? `<span class="text-xs bg-amber-50 text-amber-800 px-2 py-0.5 rounded-full">cliente · reserva</span>
                       <strong>${escapeHtml(s.userA.name)}</strong> trocou o número reservado <span class="font-mono font-bold">${escapeHtml(s.numberA)}</span>
                       → <span class="font-mono font-bold">${escapeHtml(s.numberB)}</span>`
                    : `<strong>${escapeHtml(s.userA.name)}</strong> entregou <span class="font-mono font-bold">${escapeHtml(s.numberA)}</span>
                       ↔ <strong>${escapeHtml(s.userB ? s.userB.name : '')}</strong> entregou <span class="font-mono font-bold">${escapeHtml(s.numberB)}</span>
                       <span class="text-gray-500">(por ${escapeHtml(s.admin ? (s.admin.email || s.admin.name) : '—')})</span>
                       ${s.reason ? `<br><span class="text-xs text-gray-500">Motivo: ${escapeHtml(s.reason)}</span>` : ''}`}
            </div>`).join('');
    } catch (error) {
        list.innerHTML = `<p class="text-red-600 text-sm">Erro ao carregar histórico: ${escapeHtml(error.message)}</p>`;
    }
}

// ---------- Clientes ----------
let leadsPage = 1;
let leadsSearchTimer = null;

async function loadLeads(page = leadsPage) {
    const container = $('leadsList');
    const pager = $('leadsPager');
    wasAutofilled($('leadsSearch'));
    const term = $('leadsSearch').value.trim();
    leadsPage = page;
    container.innerHTML = '<p class="text-gray-600"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando clientes...</p>';
    pager.innerHTML = '';

    try {
        const params = new URLSearchParams({ page: String(page), limit: String(LEADS_PAGE) });
        if (term) params.set('q', term);
        const { data, total, pages } = await api(`/api/customers?${params}`);
        if (!data.length) {
            container.innerHTML = term
                ? `<p class="text-gray-500 text-center py-8">Nenhum cliente encontrado para "${escapeHtml(term)}".</p>`
                : '<p class="text-gray-500 text-center py-8">Nenhum cliente cadastrado ainda.</p>';
            return;
        }

        const rows = data.map((lead) => `
            <div class="bg-white rounded-lg p-4 border border-gray-200">
                <div class="flex flex-wrap items-center gap-2 mb-2">
                    <h3 class="text-gray-900 font-semibold text-lg break-words">${escapeHtml(lead.name)}</h3>
                    <span class="text-xs bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full">${escapeHtml(lead.formattedLeadId)}</span>
                    ${lead.isAdmin ? '<span class="text-xs bg-purple-50 text-purple-700 px-2 py-0.5 rounded-full">Admin</span>' : ''}
                </div>
                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
                    <div><span class="text-gray-500">E-mail:</span><p class="text-gray-900 break-all">${escapeHtml(lead.email)}</p></div>
                    <div><span class="text-gray-500">Telefone:</span><p class="text-gray-900">${escapeHtml(formatPhone(lead.phone))}</p></div>
                    <div><span class="text-gray-500">Cadastro:</span><p class="text-gray-900">${escapeHtml(lead.registrationDate)} ${escapeHtml(lead.registrationTime)}</p></div>
                    <div>
                        <span class="text-gray-500">ID (para troca de cota):</span>
                        <button type="button" data-action="copy" data-value="${escapeHtml(lead.id)}" class="block text-gray-700 font-mono text-xs hover:text-blue-600 break-all text-left">
                            ${escapeHtml(lead.id)} <i class="fas fa-copy ml-1"></i>
                        </button>
                    </div>
                </div>
                <button type="button" data-action="numbers" data-id="${escapeHtml(lead.id)}"
                    class="mt-3 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 px-3 py-1.5 rounded-lg text-sm font-medium">
                    <i class="fas fa-list-ol mr-1"></i><span>Ver números</span>
                </button>
                <div data-numbers-for="${escapeHtml(lead.id)}" class="hidden mt-3"></div>
            </div>`).join('');

        container.innerHTML = `<div class="space-y-4">${rows}</div>`;
        const from = (page - 1) * LEADS_PAGE + 1;
        const btn = (p, label, disabled) => `<button type="button" data-page="${p}" ${disabled ? 'disabled' : ''}
            class="px-4 py-2 rounded-lg text-sm font-medium ${disabled ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-blue-600 hover:bg-blue-700 text-white'}">${label}</button>`;
        pager.innerHTML = `
            ${btn(page - 1, '← Anterior', page <= 1)}
            <span class="text-gray-600 text-sm">Clientes ${from}–${from + data.length - 1} de ${Number(total).toLocaleString('pt-BR')} · página ${page} de ${pages}</span>
            ${btn(page + 1, 'Próxima →', page >= pages)}`;
    } catch (error) {
        container.innerHTML = `<p class="text-red-600"><i class="fas fa-exclamation-triangle mr-2"></i>Erro ao carregar clientes: ${escapeHtml(error.message)}</p>`;
    }
}

$('leadsList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'copy') copyText(btn.dataset.value);
    if (btn.dataset.action === 'numbers') toggleCustomerNumbers(btn);
});

// Mostra/oculta os números de um cliente em todas as rifas
async function toggleCustomerNumbers(btn) {
    const id = btn.dataset.id;
    const box = document.querySelector(`[data-numbers-for="${CSS.escape(id)}"]`);
    const label = btn.querySelector('span');
    if (!box.classList.contains('hidden')) {
        box.classList.add('hidden');
        label.textContent = 'Ver números';
        return;
    }

    box.classList.remove('hidden');
    label.textContent = 'Ocultar números';
    box.innerHTML = '<p class="text-gray-600 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando...</p>';

    try {
        const { data } = await api(`/api/admin/customer/${encodeURIComponent(id)}/numbers`);
        if (!data.raffles.length) {
            box.innerHTML = '<p class="text-gray-500 text-sm bg-gray-50 rounded-lg p-3">Este cliente ainda não tem números em nenhuma rifa.</p>';
            return;
        }
        box.innerHTML = data.raffles.map((r) => `
            <div class="${r.raffleStatus === 'finalizada' ? 'bg-gray-100 border-gray-300' : 'bg-gray-50 border-gray-100'} border rounded-lg p-3 mb-2">
                <p class="text-sm font-semibold ${r.raffleStatus === 'finalizada' ? 'text-gray-500' : 'text-gray-900'} mb-2">${escapeHtml(r.title)}
                    ${r.raffleStatus === 'finalizada' ? finalBadge : r.raffleStatus === 'encerrada' ? '<span class="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">VENDAS ENCERRADAS</span>' : ''}
                    <span class="font-mono text-xs text-blue-600 ml-1">${escapeHtml(r.formattedId)}</span>
                    <span class="text-xs font-normal text-gray-500 ml-1">${r.numbers.length} pago(s)${r.pendingNumbers.length ? ` · ${r.pendingNumbers.length} aguardando` : ''}</span>
                </p>
                ${r.numbers.length ? `<div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto mb-2">${r.numbers.map((n) => (r.winningNumber && n === r.winningNumber
                    ? `<span class="font-mono text-xs font-extrabold px-2 py-1 rounded bg-amber-400 text-gray-900 ring-2 ring-amber-500" title="Número sorteado"><i class="fas fa-trophy mr-1"></i>${escapeHtml(n)} GANHOU</span>`
                    : `<span class="font-mono text-xs font-bold px-2 py-1 rounded ${r.raffleStatus === 'finalizada' ? FINAL_CHIP : 'bg-emerald-600 text-white'}">${escapeHtml(n)}</span>`)).join('')}</div>` : ''}
                ${r.pendingNumbers.length ? `<p class="text-xs text-amber-700 mb-1"><i class="fas fa-clock mr-1"></i>Reservados, aguardando pagamento:</p>
                    <div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">${r.pendingNumbers.map((n) => `<span class="font-mono text-xs font-bold px-2 py-1 rounded border border-amber-300 bg-amber-50 text-amber-800">${escapeHtml(n)}</span>`).join('')}</div>` : ''}
            </div>`).join('');
    } catch (error) {
        box.innerHTML = `<p class="text-red-600 text-sm">Erro: ${escapeHtml(error.message)}</p>`;
    }
}

$('reloadLeadsBtn').addEventListener('click', () => loadLeads(leadsPage));
$('leadsPager').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (btn && !btn.disabled) loadLeads(Number(btn.dataset.page));
});
$('leadsSearch').addEventListener('input', () => {
    clearTimeout(leadsSearchTimer);
    if (wasAutofilled($('leadsSearch'))) return;
    leadsSearchTimer = setTimeout(() => loadLeads(1), 350);
});

// Exporta todos os clientes em CSV (abre no Excel com acentos corretos)
$('exportLeadsBtn').addEventListener('click', async () => {
    try {
        // Busca todas as páginas (antes o arquivo parava em 1.000 clientes)
        const data = [];
        for (let page = 1; ; page += 1) {
            const res = await api(`/api/customers?limit=1000&page=${page}`);
            data.push(...res.data);
            if (page >= res.pages) break;
        }
        // Escapa aspas e impede que o Excel execute células como fórmula
        const cell = (v) => {
            let t = String(v ?? '');
            if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
            return `"${t.replace(/"/g, '""')}"`;
        };
        const header = ['ID', 'Código', 'Nome', 'E-mail', 'Telefone', 'Cadastro', 'Hora', 'Admin', 'Status'];
        const rows = data.map((c) => [c.id, c.formattedLeadId, c.name, c.email, formatPhone(c.phone), c.registrationDate, c.registrationTime, c.isAdmin ? 'Sim' : 'Não', c.status]);
        const csv = [header, ...rows].map((r) => r.map(cell).join(',')).join('\n');
        const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `clientes_${new Date().toISOString().split('T')[0]}.csv`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        notify(`${data.length} cliente(s) exportado(s)`, 'success');
    } catch (error) {
        notify(`Erro ao exportar: ${error.message}`, 'error');
    }
});

// O navegador às vezes preenche campos de busca com o e-mail salvo do login
// (e a lista some, filtrada por esse e-mail). Valor vindo do preenchimento
// automático é apagado e ignorado.
function wasAutofilled(input) {
    let auto = false;
    try { auto = input.matches(':autofill'); } catch { /* navegador antigo */ }
    try { auto = auto || input.matches(':-webkit-autofill'); } catch { /* idem */ }
    const loginEmail = currentUser && currentUser.email ? String(currentUser.email).toLowerCase() : '';
    if (auto || (loginEmail && input.value.trim().toLowerCase() === loginEmail)) {
        input.value = '';
        return true;
    }
    return false;
}

// ---------- Atendimento (Fale conosco) ----------
const support = { status: 'aberto', q: '', page: 1, selected: null, timer: null };
const SUPPORT_BADGE = {
    aberto: 'bg-amber-100 text-amber-800',
    respondido: 'bg-emerald-100 text-emerald-800',
    fechado: 'bg-gray-200 text-gray-600',
};
const shortDateTime = (d) => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function paintSupportTabs(counts) {
    document.querySelectorAll('#supportTabs .support-tab').forEach((b) => {
        const active = b.dataset.status === support.status;
        b.className = `support-tab px-3 py-1.5 rounded-lg text-sm font-semibold ${active ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}`;
    });
    if (counts) {
        document.querySelectorAll('#supportTabs [data-count]').forEach((el) => { el.textContent = `(${Number(counts[el.dataset.count] || 0)})`; });
        $('statTickets').textContent = Number(counts.aberto || 0).toLocaleString('pt-BR');
        setBadge('navBadgeSupport', Number(counts.aberto || 0));
    }
}

async function loadSupport(page = support.page) {
    support.page = page;
    if (wasAutofilled($('supportSearch'))) support.q = '';
    const list = $('supportList');
    list.innerHTML = '<p class="text-gray-600 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando...</p>';
    $('supportPager').innerHTML = '';
    try {
        const params = new URLSearchParams({ page: String(page) });
        if (support.status) params.set('status', support.status);
        if (support.q) params.set('q', support.q);
        const res = await api(`/api/admin/support?${params}`);
        paintSupportTabs(res.counts);
        if (!res.data.length) {
            list.innerHTML = support.q
                ? `<div class="text-gray-500 text-sm bg-gray-50 rounded-lg p-4 text-center">Nada encontrado para "${escapeHtml(support.q)}".<br><button type="button" data-support-clear class="mt-2 text-blue-700 font-semibold hover:underline"><i class="fas fa-times mr-1"></i>Limpar busca</button></div>`
                : '<p class="text-gray-500 text-sm bg-gray-50 rounded-lg p-4 text-center">Nenhuma mensagem aqui.</p>';
            return;
        }
        list.innerHTML = res.data.map((t) => `
            <button type="button" data-ticket="${escapeHtml(t.id)}" class="w-full text-left rounded-lg p-3 border ${support.selected === String(t.id) ? 'border-blue-500 bg-blue-50' : 'border-gray-200 bg-white hover:border-blue-300'}">
                <div class="flex flex-wrap items-center gap-2 mb-1">
                    <span class="font-mono text-xs font-bold text-gray-900">${escapeHtml(t.protocol)}</span>
                    <span class="text-[11px] font-bold px-2 py-0.5 rounded-full ${SUPPORT_BADGE[t.status] || ''}">${escapeHtml(t.statusLabel)}</span>
                    <span class="text-[11px] text-gray-400 ml-auto">${escapeHtml(shortDateTime(t.lastMessageAt))}</span>
                </div>
                <p class="text-sm font-semibold text-gray-900 truncate">${escapeHtml(t.socialName || t.name)} <span class="font-normal text-gray-500">· ${escapeHtml(t.subjectLabel)}</span></p>
                <p class="text-xs text-gray-500 truncate">${t.lastFrom === 'equipe' ? '<i class="fas fa-reply mr-1"></i>' : ''}${escapeHtml(t.lastPreview)}</p>
            </button>`).join('');
        if (res.pages > 1) {
            const btn = (p, label, disabled) => `<button type="button" data-support-page="${p}" ${disabled ? 'disabled' : ''} class="px-3 py-1 rounded-lg ${disabled ? 'bg-gray-100 text-gray-400' : 'bg-blue-600 text-white hover:bg-blue-700'}">${label}</button>`;
            $('supportPager').innerHTML = `${btn(page - 1, '← Anterior', page <= 1)}<span class="text-gray-500">página ${page} de ${res.pages}</span>${btn(page + 1, 'Próxima →', page >= res.pages)}`;
        }
    } catch (error) {
        list.innerHTML = `<p class="text-red-600 text-sm">Erro ao carregar atendimentos: ${escapeHtml(error.message)}</p>`;
    }
}

function renderTicket(t) {
    const phone = String(t.phone || '').replace(/\D/g, '');
    const greeting = `Olá, ${(t.socialName || t.name).split(' ')[0]}! Aqui é a equipe Cota Aki, sobre o atendimento ${t.protocol}.`;
    const wa = phone ? `https://wa.me/55${phone}?text=${encodeURIComponent(greeting)}` : '';
    const closed = t.status === 'fechado';

    $('supportDetail').innerHTML = `
        <div class="flex flex-wrap items-center gap-2 mb-3">
            <span class="font-mono font-bold text-gray-900">${escapeHtml(t.protocol)}</span>
            <span class="text-xs font-bold px-2 py-0.5 rounded-full ${SUPPORT_BADGE[t.status] || ''}">${escapeHtml(t.statusLabel)}</span>
            <span class="text-xs text-gray-400">aberto em ${escapeHtml(new Date(t.createdAt).toLocaleString('pt-BR'))}</span>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm mb-3">
            <div><span class="text-gray-500">Cliente:</span> <strong class="text-gray-900">${escapeHtml(t.name)}</strong>
                ${t.socialName ? `<br><span class="text-gray-500">Nome social:</span> <strong>${escapeHtml(t.socialName)}</strong>` : ''}
                ${t.customerCode ? ` <span class="text-xs bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full">${escapeHtml(t.customerCode)}</span>` : ' <span class="text-xs text-gray-400">(visitante)</span>'}</div>
            <div><span class="text-gray-500">Assunto:</span> ${escapeHtml(t.subjectLabel)}${t.raffle ? `<br><span class="text-gray-500">Rifa:</span> ${escapeHtml(t.raffle.title)}` : ''}</div>
            <div><span class="text-gray-500">Telefone:</span> ${phone ? escapeHtml(formatPhone(phone)) : '—'}</div>
            <div class="break-all"><span class="text-gray-500">E-mail:</span> ${t.email ? escapeHtml(t.email) : '—'}</div>
        </div>
        <div class="flex flex-wrap gap-2 mb-4">
            ${wa ? `<a href="${escapeHtml(wa)}" target="_blank" rel="noopener noreferrer" class="bg-green-600 hover:bg-green-700 text-white text-sm px-3 py-1.5 rounded-lg"><i class="fab fa-whatsapp mr-1"></i>WhatsApp</a>` : ''}
            ${t.customerId ? `<button type="button" data-action="copy" data-value="${escapeHtml(t.customerId)}" class="bg-gray-100 hover:bg-gray-200 text-gray-800 text-sm px-3 py-1.5 rounded-lg"><i class="fas fa-copy mr-1"></i>ID do cliente</button>` : ''}
        </div>
        <div id="supportThread" class="space-y-3 max-h-80 overflow-y-auto pr-1 mb-4">
            ${t.messages.map((m) => `
                <div class="flex ${m.from === 'equipe' ? 'justify-end' : 'justify-start'}">
                    <div class="max-w-[85%] rounded-2xl px-4 py-2 text-sm break-words ${m.from === 'equipe' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-800 border border-gray-200'}"><p class="text-[11px] font-semibold mb-0.5 ${m.from === 'equipe' ? 'text-blue-100' : 'text-gray-500'}">${m.from === 'equipe' ? `Equipe${m.admin ? ` (${escapeHtml(m.admin)})` : ''}` : 'Cliente'} · ${escapeHtml(shortDateTime(m.at))}</p><span class="whitespace-pre-wrap">${escapeHtml(m.text)}</span></div>
                </div>`).join('')}
        </div>
        ${closed ? `
        <div class="bg-gray-50 border border-gray-200 rounded-lg p-3 flex flex-wrap items-center gap-3">
            <p class="text-sm text-gray-600 flex-1"><i class="fas fa-lock mr-1"></i>Atendimento encerrado. O cliente não pode mais responder nele.</p>
            <button type="button" data-support-action="reopen" class="bg-amber-500 hover:bg-amber-600 text-white px-4 py-2 rounded-lg font-medium"><i class="fas fa-undo mr-2"></i>Reabrir atendimento</button>
        </div>
        <div id="supportReplyStatus" class="mt-2"></div>` : `
        <textarea id="supportReplyText" rows="3" maxlength="2000" class="field mb-2" placeholder="Escreva a resposta (o cliente vê no site)"></textarea>
        <div id="supportReplyStatus" class="mb-2"></div>
        <div class="flex flex-wrap gap-2">
            <button type="button" data-support-action="reply" class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg font-medium"><i class="fas fa-paper-plane mr-2"></i>Enviar resposta</button>
            <button type="button" data-support-action="reply-close" class="bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 rounded-lg font-medium"><i class="fas fa-check-double mr-2"></i>Responder e encerrar</button>
            <button type="button" data-support-action="close" class="ml-auto bg-gray-200 hover:bg-gray-300 text-gray-800 px-4 py-2 rounded-lg font-medium"><i class="fas fa-check mr-2"></i>Encerrar atendimento</button>
        </div>`}`;
    const thread = $('supportThread');
    thread.scrollTop = thread.scrollHeight;
}

async function openTicket(id) {
    support.selected = String(id);
    $('supportDetail').innerHTML = '<p class="text-gray-600 text-sm"><i class="fas fa-spinner fa-spin mr-2"></i>Carregando conversa...</p>';
    document.querySelectorAll('#supportList [data-ticket]').forEach((b) => {
        const on = b.dataset.ticket === support.selected;
        b.classList.toggle('border-blue-500', on); b.classList.toggle('bg-blue-50', on);
        b.classList.toggle('border-gray-200', !on); b.classList.toggle('bg-white', !on);
    });
    try {
        const { data } = await api(`/api/admin/support/${encodeURIComponent(id)}`);
        renderTicket(data);
    } catch (error) {
        $('supportDetail').innerHTML = `<p class="text-red-600 text-sm">Erro: ${escapeHtml(error.message)}</p>`;
    }
}

$('supportTabs').addEventListener('click', (e) => {
    const b = e.target.closest('.support-tab');
    if (!b) return;
    support.status = b.dataset.status;
    paintSupportTabs();
    loadSupport(1);
});
$('supportSearch').addEventListener('input', () => {
    clearTimeout(support.timer);
    if (wasAutofilled($('supportSearch'))) return;
    support.timer = setTimeout(() => { support.q = $('supportSearch').value.trim(); loadSupport(1); }, 350);
});
$('reloadSupportBtn').addEventListener('click', () => { loadSupport(support.page); if (support.selected) openTicket(support.selected); });
$('supportList').addEventListener('click', (e) => {
    if (e.target.closest('[data-support-clear]')) {
        $('supportSearch').value = '';
        support.q = '';
        loadSupport(1);
        return;
    }
    const b = e.target.closest('[data-ticket]');
    if (b) openTicket(b.dataset.ticket);
});
$('supportPager').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-support-page]');
    if (b && !b.disabled) loadSupport(Number(b.dataset.supportPage));
});
$('supportDetail').addEventListener('click', async (e) => {
    const copy = e.target.closest('button[data-action="copy"]');
    if (copy) return copyText(copy.dataset.value);
    const btn = e.target.closest('button[data-support-action]');
    if (!btn || !support.selected) return;
    const action = btn.dataset.supportAction;
    btn.disabled = true;
    try {
        let res;
        if (action === 'reply' || action === 'reply-close') {
            const text = $('supportReplyText').value.trim();
            if (text.length < 2) { showStatus('supportReplyStatus', 'Escreva a resposta', 'error'); return; }
            res = await api(`/api/admin/support/${encodeURIComponent(support.selected)}/reply`, { method: 'POST', body: { text, close: action === 'reply-close' } });
        } else {
            if (action === 'close' && !confirm('Encerrar este atendimento? O cliente não poderá mais responder nele.')) return;
            res = await api(`/api/admin/support/${encodeURIComponent(support.selected)}`, { method: 'PATCH', body: { status: action === 'close' ? 'fechado' : 'aberto' } });
        }
        renderTicket(res.data);
        notify(res.message, 'success');
        loadSupport(support.page);
    } catch (error) {
        showStatus('supportReplyStatus', error.message, 'error');
    } finally {
        btn.disabled = false;
    }
});

// ---------- Restaurar sessão ----------
(function init() {
    // Sessões antigas guardadas no localStorage (sobreviviam a fechar o navegador) são descartadas
    localStorage.removeItem('adminToken');
    localStorage.removeItem('currentUser');
    const savedToken = SESSION.getItem('adminToken');
    const savedUser = SESSION.getItem('currentUser');
    if (!savedToken || !savedUser) return;
    try {
        currentUser = JSON.parse(savedUser);
        authToken = savedToken;
        showDashboard();
    } catch {
        logout();
    }
})();
