// Ponto único de configuração da API.
// Produção: VITE_API_URL é OBRIGATÓRIO (painel da Netlify/Vercel, ex.: https://meu-backend.onrender.com/api);
// o build falha sem ele (ver vite.config.ts). Não existe endereço fixo no código: um backend
// apagado cujo nome outra pessoa registrasse passaria a receber as senhas dos clientes.
// Desenvolvimento: usa o backend local se .env.local não definir outro.
const DEV_API_URL = 'http://localhost:5000/api';

export const API_BASE_URL = (import.meta.env.VITE_API_URL || (import.meta.env.DEV ? DEV_API_URL : '')).replace(/\/+$/, '');

// Origem do backend (sem o sufixo /api) — usada no link do painel admin.
export const BACKEND_ORIGIN = API_BASE_URL.replace(/\/api$/, '');

export const SESSION_EXPIRED_EVENT = 'rafflehub:session-expired';

export class ApiError extends Error {
  status: number;
  // Corpo da resposta (ex.: { needs2fa: true } no login de admin com 2FA)
  data: Record<string, unknown> | null;

  constructor(message: string, status: number, data: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
}

export async function apiRequest<T>(path: string, { method = 'GET', body, token }: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    // Sem resposta: ou o cliente está sem internet, ou o nosso servidor está fora do ar
    // (o navegador não mostra ao site o erro 502 do provedor, só "falhou").
    throw new ApiError(navigator.onLine === false
      ? 'Você está sem internet. Confira sua conexão e tente de novo.'
      : 'Nosso servidor não respondeu agora. Tente de novo em alguns segundos.', 0);
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    // resposta sem corpo JSON
  }

  const payload = data as { success?: boolean; message?: string } | null;

  // Login recusado pelo servidor (expirado, senha trocada, conta removida):
  // avisa o App para encerrar a sessão salva no navegador.
  if (response.status === 401 && token) {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
  }

  if (!response.ok || payload?.success === false) {
    throw new ApiError(payload?.message || `Erro ${response.status} ao comunicar com o servidor`, response.status, payload as Record<string, unknown> | null);
  }

  return data as T;
}

// O servidor não atendeu: caiu, está ligando ou a conexão falhou. É diferente de uma
// recusa do sistema (que sempre vem com mensagem em JSON).
export const isServerUnreachable = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 0 || ([502, 503, 504].includes(error.status) && !error.data));

// Espera o servidor voltar a responder (ligar do zero leva cerca de 1 minuto).
// Devolve false se não voltou em `maxMs` ou se `isCancelled` disser para parar.
export async function waitForServer(maxMs: number, isCancelled: () => boolean): Promise<boolean> {
  const end = Date.now() + maxMs;
  while (Date.now() < end && !isCancelled()) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1000, end - Date.now()));
    try {
      const response = await fetch(`${API_BASE_URL}/health`, { signal: controller.signal, cache: 'no-store' });
      if (response.ok) return !isCancelled();
    } catch {
      // ainda fora do ar
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => { setTimeout(resolve, 3000); });
  }
  return false;
}

export const getErrorMessage = (error: unknown, fallback = 'Ocorreu um erro. Tente novamente.'): string =>
  error instanceof Error && error.message ? error.message : fallback;
