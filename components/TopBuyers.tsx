import React, { useEffect, useState } from 'react';
import { apiRequest } from '../services/api';
import RaffleService from '../services/raffleService';

// Posição do ranking (GET /api/raffles/:id/top-buyers — nome já abreviado pelo servidor)
interface TopBuyer {
  position: number;
  prize: number;
  name: string | null;
  quotas: number;
}

interface TopBuyersResponse {
  data: { prizes: number[]; positions: TopBuyer[]; final: boolean };
}

interface TopBuyersProps {
  raffleId: string;
  // Prêmios definidos no painel (1º, 2º, 3º)
  prizes: number[];
}

const REFRESH_MS = 30000;
const MEDALS = ['bg-amber-400 text-gray-900', 'bg-gray-300 text-gray-900', 'bg-orange-300 text-gray-900'];

// Maiores compradores da rifa: só aparece quando a rifa tem prêmios de ranking
const TopBuyers: React.FC<TopBuyersProps> = ({ raffleId, prizes }) => {
  const [positions, setPositions] = useState<TopBuyer[] | null>(null);
  const [final, setFinal] = useState(false);
  const [failed, setFailed] = useState(false);
  const prizesKey = prizes.join(',');

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const { data } = await apiRequest<TopBuyersResponse>(`/raffles/${raffleId}/top-buyers`);
        if (!active) return;
        setPositions(data.positions);
        setFinal(data.final);
        setFailed(false);
      } catch {
        // Mantém o último ranking na tela; sem nenhum, avisa
        if (active) setFailed(true);
      }
    };
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [raffleId, prizesKey]);

  const rows: TopBuyer[] = positions ?? prizes.map((prize, i) => ({ position: i + 1, prize, name: null, quotas: 0 }));
  if (rows.length === 0) return null;

  const emptyText = positions ? 'Ninguém ainda' : failed ? 'Ranking indisponível agora' : 'Carregando...';

  return (
    <section
      aria-labelledby="top-buyers-title"
      className="bg-white p-6 md:p-8 mt-6 mx-4 md:mx-auto md:max-w-2xl rounded-2xl border border-gray-200 shadow-sm"
    >
      <h2 id="top-buyers-title" className="text-lg font-bold text-center text-gray-900">
        <i className="fa-solid fa-trophy text-amber-500 mr-2" aria-hidden="true"></i>Maiores compradores
      </h2>
      <p className="text-sm text-gray-500 text-center mt-1 mb-4">
        {final ? 'Vendas encerradas: este é o ranking final.' : 'Quem tiver mais cotas quando as vendas encerrarem ganha o prêmio.'}
      </p>

      <ol className="space-y-2">
        {rows.map((row) => (
          <li key={row.position} className="flex items-center gap-3 rounded-xl border border-gray-200 p-3">
            <span className={`shrink-0 w-10 h-10 rounded-full flex items-center justify-center font-extrabold ${MEDALS[row.position - 1] ?? MEDALS[2]}`}>
              {row.position}º
            </span>
            <div className="flex-1 min-w-0">
              <p className={`truncate ${row.name ? 'font-bold text-gray-900' : 'text-gray-500'}`}>{row.name ?? emptyText}</p>
              {row.name && (
                <p className="text-sm text-gray-500">
                  {row.quotas.toLocaleString('pt-BR')} {row.quotas === 1 ? 'cota' : 'cotas'}
                </p>
              )}
            </div>
            <div className="text-right shrink-0">
              <p className="text-xs text-gray-500">Prêmio</p>
              <p className="font-extrabold text-emerald-700">{RaffleService.formatPrice(row.prize)}</p>
            </div>
          </li>
        ))}
      </ol>

      <p className="text-xs text-gray-500 text-center mt-4">
        Só contam cotas pagas. Em caso de empate, fica na frente quem chegou primeiro à quantidade.
      </p>
    </section>
  );
};

export default TopBuyers;
