import React, { useState, useEffect, useCallback, useRef } from 'react';
import RaffleService, { Raffle } from '../services/raffleService';
import { apiRequest, getErrorMessage } from '../services/api';

interface RaffleListProps {
  onRaffleSelect?: (raffle: Raffle, quantity?: number) => void;
  // Chamado a cada atualização da lista (mantém a rifa aberta com os números atuais)
  onLoaded?: (raffles: Raffle[]) => void;
  // Outra rifa foi aberta na lista (sanfona: só uma aberta por vez)
  onOpenChange?: (raffleId: string) => void;
}

const REFRESH_MS = 30000;
const MAX_COMBOS = 4;

// Fundo neutro (cinza-claro, pulsando) enquanto a foto carrega; a foto entra com um fade
const RaffleImage: React.FC<{ raffle: Raffle; compact?: boolean }> = ({ raffle, compact = false }) => {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  if (!raffle.imageUrl || failed) {
    return (
      <div className="w-full h-full flex items-center justify-center bg-gray-100">
        <i className={`fa-solid fa-ticket text-gray-300 ${compact ? 'text-2xl' : 'text-6xl'}`}></i>
      </div>
    );
  }

  return (
    <div className={`w-full h-full bg-gray-100 ${loaded ? '' : 'animate-pulse'}`}>
      <img
        src={raffle.imageUrl}
        alt={raffle.title}
        loading="lazy"
        className={`w-full h-full object-cover transition-opacity duration-300 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
    </div>
  );
};

interface RaffleCardProps {
  raffle: Raffle;
  onSelect?: (raffle: Raffle, quantity?: number) => void;
  // Card aberto (grande, com os combos)
  highlight?: boolean;
  // Rifa principal (selo "OFERTA")
  principal?: boolean;
}

const RaffleCard: React.FC<RaffleCardProps> = ({ raffle, onSelect, highlight = false, principal = false }) => {
  const soldOut = raffle.availableQuotas <= 0;
  const combos = (raffle.quickSelectPackages || [])
    .filter((p) => p <= raffle.availableQuotas && (!raffle.maxPerOrder || p <= raffle.maxPerOrder))
    .slice(0, MAX_COMBOS);
  const popular = combos.length > 1 ? combos[Math.floor(combos.length / 2)] : undefined;

  return (
    <article
      className={`flex flex-col bg-white rounded-2xl overflow-hidden border shadow-sm hover:shadow-lg transition-shadow duration-300 ${
        highlight ? 'border-amber-300 ring-2 ring-amber-200 md:flex-row' : 'border-gray-200'
      }`}
    >
      <button
        type="button"
        onClick={() => onSelect?.(raffle)}
        aria-label={`Ver rifa ${raffle.title}`}
        className={`relative w-full shrink-0 bg-gray-100 focus:outline-none focus-visible:ring-4 focus-visible:ring-emerald-300 ${
          highlight ? 'h-60 md:h-auto md:min-h-[360px] md:w-1/2' : 'h-48'
        }`}
      >
        <RaffleImage raffle={raffle} />
        {principal && (
          <span className="absolute top-3 left-3 px-3 py-1 rounded-full text-xs font-extrabold bg-amber-400 text-gray-900 shadow">
            <i className="fa-solid fa-star mr-1"></i>OFERTA
          </span>
        )}
        <span className={`absolute top-3 right-3 px-3 py-1 rounded-full text-xs font-semibold text-white shadow ${soldOut ? 'bg-gray-500' : 'bg-emerald-500'}`}>
          {RaffleService.getRaffleStatus(raffle)}
        </span>
      </button>

      <div className={`p-5 w-full flex flex-col flex-1 ${highlight ? 'md:p-6' : ''}`}>
        <h3 className={`font-extrabold text-gray-900 leading-snug mb-1 line-clamp-2 text-center ${highlight ? 'text-2xl' : 'text-lg'}`}>{raffle.title}</h3>
        {raffle.description && <p className="text-gray-500 text-sm mb-3 line-clamp-2 text-center">{raffle.description}</p>}

        <div className="mb-3 text-center">
          <span className="text-2xl font-extrabold text-emerald-600">{RaffleService.formatPrice(raffle.pricePerQuota)}</span>
          <span className="text-gray-500 text-sm ml-1">por cota</span>
        </div>

        <div className="mb-4">
          <div className="w-full bg-gray-100 rounded-full h-2 overflow-hidden">
            <div
              className={`h-2 rounded-full transition-all duration-500 ${RaffleService.getProgressColor(raffle.progressPercentage)}`}
              style={{ width: `${raffle.progressPercentage}%` }}
            ></div>
          </div>
          <div className="flex justify-between text-xs text-gray-500 mt-1">
            <span>{raffle.soldQuotas.toLocaleString('pt-BR')} vendidas ({raffle.progressPercentage}%)</span>
            <span>{raffle.totalQuotas.toLocaleString('pt-BR')} totais</span>
          </div>
        </div>

        {soldOut ? (
          <p className="text-center font-bold text-gray-500 py-4 mb-4 bg-gray-50 rounded-xl">Rifa esgotada</p>
        ) : combos.length > 0 && (
          <>
            <p className="text-sm font-semibold text-gray-700 mb-2">Escolha seu combo:</p>
            <div className="grid grid-cols-2 gap-2 mb-4">
              {combos.map((pkg) => (
                <button
                  key={pkg}
                  type="button"
                  onClick={() => onSelect?.(raffle, pkg)}
                  aria-label={`Escolher ${pkg} cotas — ${raffle.title}`}
                  className={`relative rounded-xl border-2 px-2 pt-3 pb-2 text-center transition-colors duration-200 focus:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200 ${
                    pkg === popular
                      ? 'border-emerald-500 bg-emerald-50 hover:bg-emerald-100'
                      : 'border-gray-200 bg-white hover:border-emerald-400 hover:bg-emerald-50'
                  }`}
                >
                  {pkg === popular && (
                    <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 whitespace-nowrap bg-amber-400 text-gray-900 text-[10px] font-bold px-2 py-0.5 rounded-full">
                      MAIS POPULAR
                    </span>
                  )}
                  <span className="block text-xl font-extrabold text-gray-900 leading-none">+{pkg.toLocaleString('pt-BR')}</span>
                  <span className="block text-[11px] uppercase tracking-wide text-gray-500 mb-1">cotas</span>
                  <span className="block text-sm font-bold text-emerald-700">{RaffleService.formatPrice(pkg * raffle.pricePerQuota)}</span>
                </button>
              ))}
            </div>
          </>
        )}

        <button
          type="button"
          onClick={() => onSelect?.(raffle)}
          className="mt-auto w-full btn-primary text-white font-semibold py-3 rounded-xl"
        >
          {soldOut ? 'Ver rifa' : 'Escolher outra quantidade'}
        </button>
        <p className="text-[11px] text-gray-400 text-center mt-2">Criada em {RaffleService.formatDate(raffle.createdAt)}</p>
      </div>
    </article>
  );
};

// Rifa sorteada (GET /api/raffles/results — nome do ganhador já abreviado)
interface DrawResult {
  id: string;
  title: string;
  formattedId: string;
  imageUrl: string | null;
  winningNumber: string;
  winnerName: string;
  drawnAt: string;
  // De onde veio o número (ex.: "Loteria Federal, concurso 5928")
  drawReference?: string | null;
}

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
const shortDate = (d: string) => new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });

// Faixa "Últimos ganhadores" (rolagem lateral)
const WinnersStrip: React.FC<{ results: DrawResult[] }> = ({ results }) => (
  <section aria-label="Últimos ganhadores" className="mb-6">
    <h2 className="text-sm font-bold text-gray-700 mb-2"><i className="fa-solid fa-trophy text-amber-500 mr-1.5"></i>Últimos ganhadores</h2>
    <div className="flex gap-3 overflow-x-auto pb-2 snap-x">
      {results.slice(0, 12).map((r) => (
        <div key={r.id} className="snap-start shrink-0 w-64 flex items-center gap-3 bg-white border border-amber-300 rounded-xl p-3 shadow-sm">
          <span className="w-12 h-12 shrink-0 rounded-lg bg-gray-200 text-gray-600 font-extrabold flex items-center justify-center">{initials(r.winnerName)}</span>
          <div className="min-w-0">
            <p className="text-sm font-bold text-gray-900 truncate"><i className="fa-solid fa-trophy text-amber-500 mr-1"></i>{r.winnerName}</p>
            <p className="text-xs text-gray-500 truncate">{r.title}</p>
            <p className="text-xs text-gray-500">
              <span className="font-mono font-bold text-gray-900 bg-amber-100 px-1.5 rounded">{r.winningNumber}</span> · {shortDate(r.drawnAt)}
            </p>
          </div>
        </div>
      ))}
    </div>
  </section>
);

// Cartão de rifa concluída
const ConcludedCard: React.FC<{ result: DrawResult }> = ({ result }) => (
  <article className="flex gap-4 items-center bg-white border border-gray-200 rounded-2xl p-4 shadow-sm">
    <div className="w-20 h-20 shrink-0 rounded-xl overflow-hidden bg-gray-100 flex items-center justify-center">
      {result.imageUrl
        ? <img src={result.imageUrl} alt={result.title} className="w-full h-full object-cover grayscale-[40%]" loading="lazy" />
        : <i className="fa-solid fa-flag-checkered text-2xl text-gray-300"></i>}
    </div>
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-gray-700 text-white">Concluída</span>
        <span className="text-[11px] font-mono text-gray-400">{result.formattedId}</span>
      </div>
      <h3 className="font-extrabold text-gray-900 leading-snug truncate">{result.title}</h3>
      <p className="text-sm text-gray-600">
        <i className="fa-solid fa-trophy text-amber-500 mr-1"></i>{result.winnerName} · nº <span className="font-mono font-bold text-amber-700">{result.winningNumber}</span>
      </p>
      {result.drawReference && (
        <p className="text-xs text-gray-500 truncate"><i className="fa-solid fa-ticket-simple mr-1"></i>{result.drawReference}</p>
      )}
      <p className="text-xs text-gray-400"><i className="fa-regular fa-calendar mr-1"></i>Sorteada em {new Date(result.drawnAt).toLocaleDateString('pt-BR')}</p>
    </div>
  </article>
);

// Rifa ativa em formato compacto (mesmo visual das concluídas): a lista
// continua limpa mesmo com muitas rifas. Tocar abre a página da rifa.
const CompactRaffleCard: React.FC<{ raffle: Raffle; onSelect?: (raffle: Raffle) => void; principal?: boolean }> = ({ raffle, onSelect, principal = false }) => {
  const soldOut = raffle.availableQuotas <= 0;
  return (
    <button
      type="button"
      onClick={() => onSelect?.(raffle)}
      aria-label={`Ver rifa ${raffle.title}`}
      className="w-full flex gap-4 items-center bg-white border border-gray-200 hover:border-emerald-400 rounded-2xl p-4 shadow-sm text-left transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-emerald-200"
    >
      <div className="w-20 h-20 shrink-0 rounded-xl overflow-hidden bg-gray-100">
        <RaffleImage raffle={raffle} compact />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 mb-1">
          {principal && (
            <span className="text-[11px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-gray-900">
              <i className="fa-solid fa-star mr-1"></i>Oferta
            </span>
          )}
          <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full text-white ${soldOut ? 'bg-gray-500' : 'bg-emerald-500'}`}>
            {soldOut ? 'Esgotada' : 'Ativa'}
          </span>
          <span className="text-[11px] font-mono text-gray-400">{raffle.formattedId}</span>
        </div>
        <h3 className="font-extrabold text-gray-900 leading-snug truncate">{raffle.title}</h3>
        <p className="text-sm text-gray-600">
          <span className="font-bold text-emerald-600">{RaffleService.formatPrice(raffle.pricePerQuota)}</span> por cota
        </p>
        <div className="flex items-center gap-2 mt-1">
          <div className="flex-1 bg-gray-100 rounded-full h-1.5 overflow-hidden">
            <div className={`h-1.5 rounded-full ${RaffleService.getProgressColor(raffle.progressPercentage)}`} style={{ width: `${raffle.progressPercentage}%` }}></div>
          </div>
          <span className="text-[11px] text-gray-400 whitespace-nowrap">{raffle.progressPercentage}% vendido</span>
        </div>
      </div>
      <i className="fa-solid fa-chevron-right text-gray-300"></i>
    </button>
  );
};

type ListTab = 'ativas' | 'concluidas';

const RaffleList: React.FC<RaffleListProps> = ({ onRaffleSelect, onLoaded, onOpenChange }) => {
  const [raffles, setRaffles] = useState<Raffle[]>([]);
  // Rifa aberta na sanfona (padrão: a primeira da lista, que é a principal)
  const [openId, setOpenId] = useState<string | null>(null);
  const scrollToOpen = useRef(false);
  const [results, setResults] = useState<DrawResult[]>([]);
  const [tab, setTab] = useState<ListTab>('ativas');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  // `silent` = atualização em segundo plano, sem trocar a lista pelo spinner
  const loadRaffles = useCallback(async (silent = false) => {
    if (!silent) {
      setLoading(true);
      setError('');
    }
    try {
      const [list, done] = await Promise.all([
        RaffleService.getRaffles(),
        apiRequest<{ data: DrawResult[] }>('/raffles/results').then((r) => r.data).catch(() => null),
      ]);
      setRaffles(list);
      if (done) setResults(done);
      onLoadedRef.current?.(list);
      setError('');
    } catch (err) {
      if (!silent) setError(getErrorMessage(err, 'Erro ao carregar rifas'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadRaffles();
    const interval = setInterval(() => loadRaffles(true), REFRESH_MS);
    return () => clearInterval(interval);
  }, [loadRaffles]);

  // A rifa aberta saiu da lista (encerrada/desativada)? Volta para a primeira.
  const openRaffleId = raffles.some((r) => r.id === openId) ? openId : (raffles[0]?.id ?? null);

  const openRaffle = (id: string) => {
    setOpenId(id);
    scrollToOpen.current = true;
    onOpenChange?.(id);
  };

  // Depois de abrir outra rifa, rola até ela (o card anterior fechou e a página mudou de altura)
  useEffect(() => {
    if (!scrollToOpen.current || !openRaffleId) return;
    scrollToOpen.current = false;
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById(`rifa-${openRaffleId}`)?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  }, [openRaffleId]);

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-emerald-500 mx-auto mb-4"></div>
          <p className="text-gray-500">Carregando rifas...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <i className="fa-solid fa-circle-exclamation text-5xl text-red-500 mb-4"></i>
          <p className="text-red-600 mb-4">{error}</p>
          <button
            type="button"
            onClick={() => loadRaffles()}
            className="bg-emerald-600 hover:bg-emerald-700 text-white px-6 py-2 rounded-lg transition-colors"
          >
            Tentar novamente
          </button>
        </div>
      </div>
    );
  }

  const tabs: { id: ListTab; label: string; icon: string; count: number }[] = [
    { id: 'ativas', label: 'Ativas', icon: 'fa-bolt', count: raffles.length },
    { id: 'concluidas', label: 'Concluídas', icon: 'fa-circle-check', count: results.length },
  ];

  return (
    <div>
      {results.length > 0 && <WinnersStrip results={results} />}

      <div className="flex gap-1 bg-gray-100 rounded-xl p-1 mb-5 max-w-sm" role="tablist" aria-label="Rifas">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`flex-1 text-sm font-semibold py-2 px-3 rounded-lg transition-colors ${tab === t.id ? 'bg-gray-900 text-white shadow-sm' : 'text-gray-500 hover:text-gray-800'}`}
          >
            <i className={`fa-solid ${t.icon} mr-1.5`}></i>{t.label} <span className="opacity-70">({t.count})</span>
          </button>
        ))}
      </div>

      {tab === 'ativas' && (raffles.length === 0 ? (
        <div className="flex items-center justify-center min-h-[240px]">
          <div className="text-center">
            <i className="fa-solid fa-box-open text-5xl text-gray-300 mb-4"></i>
            <p className="text-gray-500">Nenhuma rifa disponível no momento.</p>
            {results.length > 0 && (
              <button type="button" onClick={() => setTab('concluidas')} className="mt-3 text-emerald-700 font-semibold">Ver rifas concluídas &rarr;</button>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-8">
          {/* A lista vem na ordem do painel (principal, 2ª, 3ª...). Sanfona: só uma
              rifa fica aberta (grande); tocar em outra abre ela e fecha a anterior. */}
          <div id={`rifa-${raffles[0].id}`} className="scroll-mt-4">
            {raffles[0].id === openRaffleId
              ? <RaffleCard raffle={raffles[0]} onSelect={onRaffleSelect} highlight principal />
              : <CompactRaffleCard raffle={raffles[0]} onSelect={(r) => openRaffle(r.id)} principal />}
          </div>
          {raffles.length > 1 && (
            <section>
              <h2 className="text-lg font-extrabold text-gray-900 mb-3">Veja mais rifas</h2>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {raffles.slice(1).map((raffle) => (
                  <div key={raffle.id} id={`rifa-${raffle.id}`} className={`scroll-mt-4 ${raffle.id === openRaffleId ? 'md:col-span-2' : ''}`}>
                    {raffle.id === openRaffleId
                      ? <RaffleCard raffle={raffle} onSelect={onRaffleSelect} highlight />
                      : <CompactRaffleCard raffle={raffle} onSelect={(r) => openRaffle(r.id)} />}
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ))}

      {tab === 'concluidas' && (results.length === 0 ? (
        <p className="text-center text-gray-500 py-12">Nenhuma rifa foi sorteada ainda.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {results.map((r) => <ConcludedCard key={r.id} result={r} />)}
        </div>
      ))}
    </div>
  );
};

export default RaffleList;
