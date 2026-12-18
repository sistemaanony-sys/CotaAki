// Formato de rifa devolvido pela API (backend/controllers/raffleController.js -> formatRaffle)
export interface Raffle {
  id: string;
  creationId: string;
  sequentialId: number;
  formattedId: string;
  completeId: string;

  title: string;
  description: string;
  imageUrl: string | null;
  pricePerQuota: number;
  totalQuotas: number;
  availableQuotas: number;
  soldQuotas: number;
  progressPercentage: number;
  quickSelectPackages: number[];
  // Máximo de cotas num único pedido (definido pelo servidor)
  maxPerOrder?: number;
  // Rifa principal (destaque no topo do site), escolhida no painel
  featured?: boolean;
  // Concurso da Loteria Federal que define o resultado e a data/hora do sorteio
  federalContest?: string | null;
  drawDate?: string | null;
  // Prêmios em R$ dos maiores compradores [1º, 2º, 3º] (vazio = rifa sem ranking)
  topBuyerPrizes?: number[];
  status: string;
  isActive?: boolean;

  totalParticipants: number;
  createdAt: string;
}

// Identidade visual configurada no painel admin (GET /api/settings)
export interface FooterLogo {
  id: string;
  name: string;
  url: string;
  // Título do grupo no rodapé (ex.: "Certificado", "Segurança")
  group?: string;
  // Link de verificação do selo (https)
  link?: string;
}

export interface SiteSettings {
  logoUrl: string | null;
  // Logos do rodapé (parceiros, selos...), enviadas pelo painel
  footerLogos?: FooterLogo[];
}

export enum AppView {
  RAFFLE,
  AUTH,
  PAYMENT,
  MY_NUMBERS,
  RESULTS,
  RULES,
  CONTACT,
  ACCOUNT,
}

export enum AuthMode {
  LOGIN = 'login',
  REGISTER = 'register',
}

export interface User {
  _id?: string;
  name: string;
  email: string;
  isAdmin?: boolean;
}

// Dados da área do cliente (GET/PUT /api/auth/me). O CPF vem mascarado.
export interface UserProfile {
  name: string;
  email: string;
  phone: string;
  cpf: string | null;
  hasCpf: boolean;
  // Troca de e-mail esperando o código enviado ao e-mail novo
  pendingEmail?: string | null;
}

// Resposta da sessão (login/cadastro)
export interface AuthData extends User {
  token: string;
}

// Números do usuário agrupados por rifa (GET /api/auth/my-numbers)
export interface Purchase {
  id: string;
  raffleTitle: string;
  quotas: number;
  numbers: string[];
  pendingNumbers: string[];
  date: string;
  // Número sorteado da rifa (null enquanto não houver sorteio)
  winningNumber?: string | null;
  // ativa | encerrada (vendas fechadas, aguardando sorteio) | finalizada (sorteada)
  raffleStatus?: 'ativa' | 'encerrada' | 'finalizada';
  drawnAt?: string | null;
}
