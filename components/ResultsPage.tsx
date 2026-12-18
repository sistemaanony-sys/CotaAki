import React, { useEffect, useState } from 'react';
import { apiRequest, getErrorMessage } from '../services/api';
import SpinnerIcon from './icons/SpinnerIcon';
import Photo, { PHOTO_SMALL } from './Photo';

interface ResultsPageProps {
  onBack: () => void;
}

// Formato de GET /api/raffles/results (o nome do ganhador já vem abreviado: "Joao S.")
interface DrawResult {
  id: string;
  title: string;
  formattedId: string;
  imageUrl: string | null;
  winningNumber: string;
  winnerName: string;
  drawnAt: string;
  drawReference?: string | null;
  salesClosedAt?: string | null;
}

const ResultsPage: React.FC<ResultsPageProps> = ({ onBack }) => {
  const [results, setResults] = useState<DrawResult[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    apiRequest<{ success: boolean; data: DrawResult[] }>('/raffles/results')
      .then((res) => { if (!cancelled) setResults(res.data); })
      .catch((err) => { if (!cancelled) setError(getErrorMessage(err, 'Não foi possível carregar os resultados.')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const renderContent = () => {
    if (loading) {
      return <div className="flex justify-center p-10 text-emerald-600"><SpinnerIcon className="animate-spin h-8 w-8" /></div>;
    }
    if (error) {
      return <p className="text-center text-red-600">{error}</p>;
    }
    if (results.length === 0) {
      return (
        <div className="bg-gray-50 border border-gray-100 rounded-xl p-8 text-center">
          <i className="fa-solid fa-trophy text-5xl text-amber-400 mb-4"></i>
          <p className="text-gray-700 text-lg">Nenhum sorteio foi realizado ainda.</p>
          <p className="text-gray-500 text-sm mt-2">Os ganhadores serão divulgados aqui após cada sorteio.</p>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        {results.map((r) => (
          <article key={r.id} className="flex gap-4 items-center bg-white border border-gray-200 rounded-xl p-4 shadow-sm">
            <div className="w-20 h-20 shrink-0 rounded-lg overflow-hidden bg-gray-100 flex items-center justify-center">
              {r.imageUrl
                ? <Photo url={r.imageUrl} width={PHOTO_SMALL} alt={r.title} className="w-full h-full object-cover" loading="lazy" />
                : <i className="fa-solid fa-trophy text-3xl text-gray-300"></i>}
            </div>
            <div className="min-w-0">
              <h2 className="font-bold text-gray-900 truncate">{r.title}</h2>
              <p className="text-xs text-gray-500 mb-1">{r.formattedId} · sorteada em {new Date(r.drawnAt).toLocaleDateString('pt-BR')}</p>
              <p className="text-gray-700">
                <i className="fa-solid fa-trophy text-amber-500 mr-1"></i>
                <span className="font-semibold">{r.winnerName}</span> com o número{' '}
                <span className="font-mono font-bold text-emerald-700">{r.winningNumber}</span>
              </p>
              {(r.drawReference || r.salesClosedAt) && (
                <p className="text-xs text-gray-500 mt-1">
                  {r.drawReference && <>Origem do resultado: {r.drawReference}</>}
                  {r.drawReference && r.salesClosedAt && ' · '}
                  {r.salesClosedAt && <>vendas encerradas em {new Date(r.salesClosedAt).toLocaleString('pt-BR')}</>}
                </p>
              )}
            </div>
          </article>
        ))}
      </div>
    );
  };

  return (
    <div className="bg-white border border-gray-200 rounded-2xl shadow-xl p-8 md:p-12 w-full max-w-2xl mx-auto animate-fade-in mt-10">
      <button type="button" onClick={onBack} className="text-emerald-700 hover:text-emerald-800 font-medium mb-6">Voltar para a rifa</button>
      <h1 className="text-3xl font-extrabold text-gray-900 mb-8 text-center">Resultados</h1>
      {renderContent()}
    </div>
  );
};

export default ResultsPage;
