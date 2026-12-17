import { apiRequest } from './api';
import type { Raffle } from '../types';

export type { Raffle };

interface RaffleListResponse {
  success: boolean;
  count: number;
  data: Raffle[];
}

class RaffleService {
  static async getRaffles(): Promise<Raffle[]> {
    const response = await apiRequest<RaffleListResponse>('/raffles');
    return response.data;
  }

  static formatPrice(price: number): string {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(price);
  }

  static getRaffleStatus(raffle: Pick<Raffle, 'availableQuotas' | 'progressPercentage'>): string {
    if (raffle.availableQuotas <= 0) return 'Esgotada';
    if (raffle.progressPercentage >= 75) return 'Quase esgotada';
    if (raffle.progressPercentage >= 50) return 'Metade vendida';
    return 'Disponível';
  }

  static getProgressColor(progressPercentage: number): string {
    if (progressPercentage >= 100) return 'bg-gray-500';
    if (progressPercentage >= 75) return 'bg-orange-500';
    if (progressPercentage >= 50) return 'bg-yellow-500';
    if (progressPercentage >= 25) return 'bg-blue-500';
    return 'bg-green-500';
  }
}

export default RaffleService;
